import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import OSS from 'ali-oss';
import { Client as FtpClient } from 'basic-ftp';
import COS from 'cos-nodejs-sdk-v5';
import * as qiniu from 'qiniu';
import SftpClient from 'ssh2-sftp-client';
import upyun from 'upyun';
import { AuthType, createClient } from 'webdav';
import type Database from 'better-sqlite3';
import type { AppConfig } from './config.js';
import { AppError } from './errors.js';
import { inspectImage } from './image-format.js';

export const STORAGE_DRIVERS = [
  'local', 's3', 'r2', 'oss', 'cos', 'kodo', 'uss', 'sftp', 'ftp', 'webdav', 'minio',
] as const;

export type StorageDriverName = (typeof STORAGE_DRIVERS)[number];

export interface StorageStrategy {
  id: string;
  name: string;
  driver: StorageDriverName;
  config: Record<string, unknown>;
  hasSecrets: boolean;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StagedLocalFile {
  originalPath: string;
  stagedPath: string;
}

interface StorageStrategyRow {
  id: string;
  name: string;
  driver: StorageDriverName;
  config_json: string;
  secrets_encrypted: string | null;
  is_default: number;
  created_at: number;
  updated_at: number;
}

interface InternalStrategy extends StorageStrategy {
  secrets: Record<string, string>;
}

const secretFields: Partial<Record<StorageDriverName, string[]>> = {
  s3: ['access_key_id', 'secret_access_key', 'accessKeyId', 'secretAccessKey'],
  r2: ['access_key_id', 'secret_access_key', 'accessKeyId', 'secretAccessKey'],
  oss: ['access_key_id', 'access_key_secret'],
  cos: ['secret_id', 'secret_key'],
  kodo: ['access_key', 'secret_key'],
  uss: ['operator', 'password'],
  sftp: ['password', 'private_key', 'passphrase'],
  ftp: ['password'],
  webdav: ['username', 'password'],
  minio: ['access_key', 'secret_key', 'accessKeyId', 'secretAccessKey'],
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function cleanText(value: unknown, maxLength = 1_000): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim();
  return cleaned ? cleaned.slice(0, maxLength) : undefined;
}

function encrypt(value: Record<string, string>, secret: string): string {
  const iv = crypto.randomBytes(12);
  const key = crypto.createHash('sha256').update(secret).digest();
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return JSON.stringify({
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    value: encrypted.toString('base64'),
  });
}

function decrypt(value: string, secret: string): Record<string, string> {
  try {
    const payload = JSON.parse(value) as { iv: string; tag: string; value: string };
    const key = crypto.createHash('sha256').update(secret).digest();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
    return asRecord(JSON.parse(Buffer.concat([
      decipher.update(Buffer.from(payload.value, 'base64')),
      decipher.final(),
    ]).toString('utf8'))) as Record<string, string>;
  } catch {
    throw new AppError(500, 'storage_secret_unreadable', '存储凭据无法解密，请检查 IMGBED_STORAGE_ENCRYPTION_KEY 是否变更');
  }
}

function remoteUrl(base: string, key: string, queries?: string): string {
  const encodedKey = key.split('/').map(encodeURIComponent).join('/');
  return `${base.replace(/\/+$/, '')}/${encodedKey}${queries || ''}`;
}

function required(config: Record<string, unknown>, key: string, label: string): string {
  const value = cleanText(config[key]);
  if (!value) throw new AppError(400, 'invalid_storage_config', `缺少 ${label}`);
  return value;
}

function firstRequired(config: Record<string, unknown>, keys: string[], label: string): string {
  for (const key of keys) {
    const value = cleanText(config[key]);
    if (value) return value;
  }
  throw new AppError(400, 'invalid_storage_config', `缺少 ${label}`);
}

function requireBoolean(config: Record<string, unknown>, key: string, label: string): boolean {
  if (typeof config[key] !== 'boolean') {
    throw new AppError(400, 'invalid_storage_config', `${label} 必须是布尔值`);
  }
  return config[key];
}

function validatePort(config: Record<string, unknown>, key: string, fallback: number, label: string): void {
  const value = config[key] === undefined ? fallback : Number(config[key]);
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new AppError(400, 'invalid_storage_config', `${label} 必须是 1 到 65535 的整数`);
  }
}

async function readStreamLimited(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  tooLargeMessage: string,
): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new AppError(502, 'storage_read_too_large', tooLargeMessage);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

function validateDriverConfig(
  driver: StorageDriverName,
  config: Record<string, unknown>,
  secrets: Record<string, string>,
): void {
  switch (driver) {
    case 'local':
      return;
    case 's3':
      required(config, 'bucket', 'Bucket');
      firstRequired(secrets, ['access_key_id', 'accessKeyId'], 'Access Key ID');
      firstRequired(secrets, ['secret_access_key', 'secretAccessKey'], 'Secret Access Key');
      return;
    case 'r2':
      required(config, 'endpoint', 'R2 S3 Endpoint');
      required(config, 'bucket', 'Bucket');
      firstRequired(secrets, ['access_key_id', 'accessKeyId'], 'Access Key ID');
      firstRequired(secrets, ['secret_access_key', 'secretAccessKey'], 'Secret Access Key');
      return;
    case 'oss':
      required(config, 'endpoint', 'OSS Endpoint');
      required(config, 'region', 'OSS Region');
      required(config, 'bucket', 'Bucket');
      required(secrets, 'access_key_id', 'Access Key ID');
      required(secrets, 'access_key_secret', 'Access Key Secret');
      return;
    case 'cos':
      required(config, 'app_id', 'AppId');
      required(config, 'region', 'Region');
      required(config, 'bucket', 'Bucket');
      required(secrets, 'secret_id', 'SecretId');
      required(secrets, 'secret_key', 'SecretKey');
      return;
    case 'kodo':
      required(config, 'bucket', 'Bucket');
      required(secrets, 'access_key', 'Access Key');
      required(secrets, 'secret_key', 'Secret Key');
      return;
    case 'uss':
      required(config, 'service', '服务名称');
      required(secrets, 'operator', '操作员名称');
      required(secrets, 'password', '操作员密码');
      return;
    case 'sftp':
      required(config, 'root', 'SFTP 根目录');
      required(config, 'host', 'SFTP Host');
      required(config, 'username', 'SFTP 用户名');
      validatePort(config, 'port', 22, 'SFTP Port');
      requireBoolean(config, 'use_agent', 'use_agent');
      if (
        !cleanText(secrets.password) &&
        !cleanText(secrets.private_key) &&
        !(config.use_agent === true && cleanText(process.env.SSH_AUTH_SOCK))
      ) {
        throw new AppError(400, 'invalid_storage_config', 'SFTP 需要密码、私钥或可用的 SSH Agent');
      }
      return;
    case 'ftp':
      required(config, 'root', 'FTP 根目录');
      required(config, 'host', 'FTP Host');
      required(config, 'username', 'FTP 用户名');
      required(secrets, 'password', 'FTP 密码');
      validatePort(config, 'port', 21, 'FTP Port');
      requireBoolean(config, 'ssl', 'ssl');
      if (!requireBoolean(config, 'passive', 'passive')) {
        throw new AppError(400, 'unsupported_storage_option', '当前 FTP 驱动仅支持被动模式');
      }
      return;
    case 'webdav':
      required(config, 'base_uri', 'WebDAV 地址');
      return;
    case 'minio':
      required(config, 'endpoint', 'MinIO Endpoint');
      required(config, 'bucket', 'Bucket');
      firstRequired(secrets, ['access_key', 'accessKeyId'], 'Access Key');
      firstRequired(secrets, ['secret_key', 'secretAccessKey'], 'Secret Key');
      if (config.bucket_endpoint !== undefined) requireBoolean(config, 'bucket_endpoint', 'bucket_endpoint');
      return;
  }
}

export class StorageService {
  constructor(
    private readonly db: Database.Database,
    private readonly appConfig: AppConfig,
  ) {}

  private deserialize(row: StorageStrategyRow): InternalStrategy {
    const config = asRecord(JSON.parse(row.config_json || '{}'));
    const secrets = row.secrets_encrypted
      ? decrypt(row.secrets_encrypted, this.appConfig.storageEncryptionKey)
      : {};
    return {
      id: row.id,
      name: row.name,
      driver: row.driver,
      config,
      secrets,
      hasSecrets: Boolean(row.secrets_encrypted),
      isDefault: Boolean(row.is_default),
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  private rows(): StorageStrategyRow[] {
    return this.db.prepare('SELECT * FROM storage_strategies ORDER BY is_default DESC, name COLLATE NOCASE').all() as StorageStrategyRow[];
  }

  list(): StorageStrategy[] {
    return this.rows().map((row) => {
      const strategy = this.deserialize(row);
      return { ...strategy, secrets: undefined! };
    });
  }

  get(id: string): InternalStrategy | undefined {
    const row = this.db.prepare('SELECT * FROM storage_strategies WHERE id = ?').get(id) as StorageStrategyRow | undefined;
    return row ? this.deserialize(row) : undefined;
  }

  defaultStrategy(): InternalStrategy {
    const row = this.db.prepare('SELECT * FROM storage_strategies WHERE is_default = 1').get() as StorageStrategyRow | undefined;
    if (!row) throw new AppError(500, 'missing_storage_strategy', '未配置默认存储策略');
    return this.deserialize(row);
  }

  localRoots(): Array<{ id: string; root: string }> {
    return this.rows()
      .filter((row) => row.driver === 'local')
      .map((row) => {
        const strategy = this.deserialize(row);
        return { id: strategy.id, root: this.localRoot(strategy) };
      });
  }

  isLocal(strategyId: string): boolean {
    return this.get(strategyId)?.driver === 'local';
  }

  private isWithin(root: string, candidate: string): boolean {
    const relative = path.relative(root, candidate);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  }

  async stageLocalDelete(
    strategyId: string,
    key: string,
    jobId: string,
  ): Promise<StagedLocalFile | undefined> {
    const strategy = this.get(strategyId);
    if (!strategy || strategy.driver !== 'local') {
      throw new AppError(500, 'invalid_local_delete', '删除暂存仅适用于本地存储');
    }
    const root = path.resolve(this.localRoot(strategy));
    const source = path.resolve(root, key);
    if (!this.isWithin(root, source) || source === root) {
      throw new AppError(500, 'invalid_storage_path', '图片存储路径超出预期目录');
    }
    const stagingRoot = path.join(root, '.imgbed-delete-staging');
    const stagedPath = path.join(stagingRoot, jobId, 'original');
    if (fs.existsSync(stagedPath) && !fs.existsSync(source)) {
      const stagedStat = await fs.promises.lstat(stagedPath);
      if (!stagedStat.isFile() || stagedStat.isSymbolicLink()) {
        throw new AppError(500, 'invalid_storage_path', '删除暂存路径不是预期的普通文件');
      }
      return { originalPath: source, stagedPath };
    }
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(source);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new AppError(500, 'invalid_storage_path', '图片路径不是预期的普通文件');
    }
    const [realRoot, realSource] = await Promise.all([
      fs.promises.realpath(root),
      fs.promises.realpath(source),
    ]);
    if (!this.isWithin(realRoot, realSource)) {
      throw new AppError(500, 'invalid_storage_path', '图片真实路径超出预期目录');
    }
    await fs.promises.mkdir(path.dirname(stagedPath), { recursive: true });
    await fs.promises.rename(source, stagedPath);
    return { originalPath: source, stagedPath };
  }

  async restoreLocalDelete(file: StagedLocalFile): Promise<void> {
    if (!fs.existsSync(file.stagedPath)) return;
    if (fs.existsSync(file.originalPath)) {
      throw new AppError(500, 'delete_restore_conflict', '删除恢复目标已存在');
    }
    await fs.promises.mkdir(path.dirname(file.originalPath), { recursive: true });
    await fs.promises.rename(file.stagedPath, file.originalPath);
  }

  private normalizeInput(
    driver: StorageDriverName,
    input: Record<string, unknown>,
    previous?: InternalStrategy,
  ): { config: Record<string, unknown>; encrypted: string | null } {
    if (!STORAGE_DRIVERS.includes(driver)) {
      throw new AppError(400, 'invalid_storage_driver', '不支持的存储驱动');
    }
    const config: Record<string, unknown> = {};
    const secrets = { ...(previous?.secrets || {}) };
    for (const [key, value] of Object.entries(input)) {
      if (secretFields[driver]?.includes(key)) {
        const secret = cleanText(value, 10_000);
        if (secret) secrets[key] = secret;
      } else if (typeof value === 'boolean' || typeof value === 'number') {
        config[key] = value;
      } else {
        const text = cleanText(value, 2_000);
        if (text) config[key] = text;
      }
    }
    if (driver === 'local') {
      const root = cleanText(config.root);
      if (root) {
        const resolved = path.resolve(root);
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
          throw new AppError(400, 'invalid_storage_root', '本地存储目录不存在或不可用');
        }
        config.root = resolved;
      }
    } else {
      const url = cleanText(config.url);
      if (!url) throw new AppError(400, 'invalid_storage_config', '第三方存储必须配置访问域名');
      try {
        const parsed = new URL(url);
        if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('invalid protocol');
      } catch { throw new AppError(400, 'invalid_storage_config', '访问域名必须是完整的 HTTP(S) URL'); }
      config.url = url.replace(/\/+$/, '');
    }
    validateDriverConfig(driver, config, secrets);
    if (Object.keys(secrets).length && !this.appConfig.storageEncryptionKey) {
      throw new AppError(400, 'storage_encryption_key_missing', '请先设置 IMGBED_STORAGE_ENCRYPTION_KEY，再保存第三方存储凭据');
    }
    return {
      config,
      encrypted: Object.keys(secrets).length ? encrypt(secrets, this.appConfig.storageEncryptionKey) : null,
    };
  }

  create(input: { name: string; driver: StorageDriverName; config?: Record<string, unknown>; isDefault?: boolean }): StorageStrategy {
    const name = cleanText(input.name, 60);
    if (!name) throw new AppError(400, 'invalid_storage_name', '存储策略名称不能为空');
    const normalized = this.normalizeInput(input.driver, input.config || {});
    const id = crypto.randomUUID();
    const now = Date.now();
    this.db.transaction(() => {
      if (input.isDefault) this.db.prepare('UPDATE storage_strategies SET is_default = 0').run();
      this.db.prepare(
        `INSERT INTO storage_strategies
         (id, name, driver, config_json, secrets_encrypted, is_default, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, name, input.driver, JSON.stringify(normalized.config), normalized.encrypted, input.isDefault ? 1 : 0, now, now);
    })();
    return this.list().find((strategy) => strategy.id === id)!;
  }

  update(id: string, input: { name?: string; config?: Record<string, unknown>; isDefault?: boolean }): StorageStrategy {
    const existing = this.get(id);
    if (!existing) throw new AppError(404, 'storage_strategy_not_found', '存储策略不存在');
    // A PATCH only changes this strategy.  Do not let a separate request
    // clear the active default and leave subsequent uploads without a target.
    if (existing.isDefault && input.isDefault === false) {
      throw new AppError(400, 'default_storage_required', '必须保留一个默认存储策略');
    }
    const name = input.name === undefined ? existing.name : cleanText(input.name, 60);
    if (!name) throw new AppError(400, 'invalid_storage_name', '存储策略名称不能为空');
    const normalized = this.normalizeInput(existing.driver, { ...existing.config, ...(input.config || {}) }, existing);
    const referenced = this.db
      .prepare('SELECT COUNT(*) AS count FROM images WHERE storage_strategy_id = ?')
      .get(id) as { count: number };
    if (referenced.count > 0 && JSON.stringify(normalized.config) !== JSON.stringify(existing.config)) {
      throw new AppError(
        409,
        'storage_strategy_in_use',
        '该策略已有图片，不能修改存储位置或读取配置；请新建策略并迁移图片',
      );
    }
    this.db.transaction(() => {
      if (input.isDefault) this.db.prepare('UPDATE storage_strategies SET is_default = 0').run();
      this.db.prepare(
        `UPDATE storage_strategies
         SET name = ?, config_json = ?, secrets_encrypted = ?, is_default = ?, updated_at = ?
         WHERE id = ?`,
      ).run(name, JSON.stringify(normalized.config), normalized.encrypted, input.isDefault === undefined ? Number(existing.isDefault) : Number(input.isDefault), Date.now(), id);
    })();
    return this.list().find((strategy) => strategy.id === id)!;
  }

  async test(id: string): Promise<void> {
    const strategy = this.get(id);
    if (!strategy) throw new AppError(404, 'storage_strategy_not_found', '存储策略不存在');
    if (strategy.driver === 'local') {
      const root = this.localRoot(strategy);
      await fs.promises.access(root, fs.constants.R_OK | fs.constants.W_OK);
      return;
    }
    // A missing probe object also returns 404 when the bucket itself is
    // missing, so exists() cannot validate a strategy. Exercise the exact
    // write/delete capabilities ImgBed needs with a collision-free object.
    const probeKey = `.imgbed-connection-check-${crypto.randomUUID()}.png`;
    const probe = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    let written = false;
    try {
      await this.write(strategy.id, probeKey, probe, 'image/png');
      written = true;
      let lastReadError: unknown;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const readBack = await this.read(strategy.id, probeKey);
          inspectImage(readBack);
          lastReadError = undefined;
          break;
        } catch (error) {
          lastReadError = error;
          if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
        }
      }
      if (lastReadError) throw lastReadError;
    } finally {
      if (written) await this.remove(strategy.id, probeKey);
    }
  }

  private localRoot(strategy: InternalStrategy): string {
    const root = cleanText(strategy.config.root);
    return root ? path.resolve(root) : this.appConfig.uploadDir;
  }

  private s3Client(strategy: InternalStrategy): S3Client {
    const config = strategy.config;
    const minio = strategy.driver === 'minio';
    const accessKeyId = firstRequired(
      strategy.secrets,
      minio ? ['access_key', 'accessKeyId'] : ['access_key_id', 'accessKeyId'],
      'Access Key ID',
    );
    const secretAccessKey = firstRequired(
      strategy.secrets,
      minio ? ['secret_key', 'secretAccessKey'] : ['secret_access_key', 'secretAccessKey'],
      'Secret Access Key',
    );
    const endpoint = cleanText(config.endpoint);
    return new S3Client({
      region: cleanText(config.region) || (strategy.driver === 'r2' ? 'auto' : 'us-east-1'),
      ...(endpoint ? { endpoint } : {}),
      ...(strategy.driver === 'minio' && config.bucket_endpoint === true ? { bucketEndpoint: true } : {}),
      forcePathStyle: Boolean(config.forcePathStyle ?? (
        strategy.driver === 'r2' || (strategy.driver === 'minio' && config.bucket_endpoint !== true)
      )),
      credentials: { accessKeyId, secretAccessKey },
    });
  }

  private ossClient(strategy: InternalStrategy): any {
    return new OSS({
      endpoint: required(strategy.config, 'endpoint', 'OSS Endpoint'),
      region: required(strategy.config, 'region', 'OSS Region'),
      bucket: required(strategy.config, 'bucket', '储存桶名称'),
      accessKeyId: required(strategy.secrets, 'access_key_id', 'Access Key ID'),
      accessKeySecret: required(strategy.secrets, 'access_key_secret', 'Access Key Secret'),
      authorizationV4: true,
    });
  }

  private cosClient(strategy: InternalStrategy): COS {
    return new COS({
      SecretId: required(strategy.secrets, 'secret_id', 'SecretId'),
      SecretKey: required(strategy.secrets, 'secret_key', 'SecretKey'),
    });
  }

  private cosBucket(strategy: InternalStrategy): string {
    const bucket = required(strategy.config, 'bucket', '储存桶名称');
    const appId = required(strategy.config, 'app_id', 'AppId');
    return bucket.endsWith(`-${appId}`) ? bucket : `${bucket}-${appId}`;
  }

  private kodoClient(strategy: InternalStrategy): {
    sdk: any; mac: any; bucket: string; config: any; bucketManager: any;
  } {
    const imported = qiniu as any;
    const sdk = imported.default ?? imported['module.exports'] ?? imported;
    const config = new sdk.conf.Config({ useHttpsDomain: true });
    const mac = new sdk.auth.digest.Mac(
      required(strategy.secrets, 'access_key', 'Access Key'),
      required(strategy.secrets, 'secret_key', 'Secret Key'),
    );
    return {
      sdk,
      mac,
      bucket: required(strategy.config, 'bucket', '储存桶名称'),
      config,
      bucketManager: new sdk.rs.BucketManager(mac, config),
    };
  }

  private kodoStatus(result: any, operation: string): number {
    const status = Number(result?.resp?.statusCode);
    if (!Number.isInteger(status)) {
      throw new AppError(502, 'storage_provider_error', `七牛云${operation}未返回有效状态码`);
    }
    return status;
  }

  private assertKodoSuccess(result: any, operation: string): void {
    const status = this.kodoStatus(result, operation);
    if (status < 200 || status >= 300) {
      throw new AppError(502, 'storage_provider_error', `七牛云${operation}失败（HTTP ${status}）`);
    }
  }

  private ussClient(strategy: InternalStrategy): any {
    const service = new (upyun as any).Service(
      required(strategy.config, 'service', '服务名称'),
      required(strategy.secrets, 'operator', '操作员名称'),
      required(strategy.secrets, 'password', '操作员密码'),
    );
    return new (upyun as any).Client(service);
  }

  private remotePath(strategy: InternalStrategy, key: string): string {
    const root = cleanText(strategy.config.root) || cleanText(strategy.config.prefix) || '';
    return path.posix.join('/', root, key);
  }

  private sftpConfig(strategy: InternalStrategy): Record<string, unknown> {
    const password = cleanText(strategy.secrets.password);
    const privateKey = cleanText(strategy.secrets.private_key);
    const agent = strategy.config.use_agent === true ? cleanText(process.env.SSH_AUTH_SOCK) : undefined;
    if (!password && !privateKey && !agent) {
      throw new AppError(400, 'invalid_storage_config', 'SFTP 需要密码、私钥或可用的 SSH Agent');
    }
    return {
      host: required(strategy.config, 'host', 'SFTP Host'),
      port: Number(strategy.config.port ?? 22),
      username: required(strategy.config, 'username', 'SFTP 用户名'),
      ...(password ? { password } : {}),
      ...(privateKey ? { privateKey } : {}),
      ...(cleanText(strategy.secrets.passphrase) ? { passphrase: cleanText(strategy.secrets.passphrase) } : {}),
      ...(agent ? { agent } : {}),
    };
  }

  private ftpConfig(strategy: InternalStrategy): any {
    if (strategy.config.passive !== true) {
      throw new AppError(400, 'unsupported_storage_option', '当前 FTP 驱动仅支持被动模式');
    }
    return {
      host: required(strategy.config, 'host', 'FTP Host'),
      port: Number(strategy.config.port ?? 21),
      user: required(strategy.config, 'username', 'FTP 用户名'),
      password: required(strategy.secrets, 'password', 'FTP 密码'),
      secure: strategy.config.ssl === true,
    };
  }

  private webdavClient(strategy: InternalStrategy) {
    const configuredAuthType = (cleanText(strategy.config.auth_type) || 'auto').toLowerCase();
    const authTypes: Record<string, AuthType> = {
      auto: AuthType.Auto,
      basic: AuthType.Password,
      password: AuthType.Password,
      digest: AuthType.Digest,
      none: AuthType.None,
    };
    const authType = authTypes[configuredAuthType];
    if (!authType) {
      throw new AppError(400, 'invalid_storage_config', 'WebDAV 认证方式仅支持 auto、password、digest 或 none');
    }
    return createClient(required(strategy.config, 'base_uri', 'WebDAV 地址'), {
      authType,
      ...(cleanText(strategy.secrets.username) ? { username: cleanText(strategy.secrets.username) } : {}),
      ...(cleanText(strategy.secrets.password) ? { password: cleanText(strategy.secrets.password) } : {}),
    });
  }

  private isNotFound(error: unknown): boolean {
    const candidate = error as {
      status?: number; statusCode?: number; code?: string | number; $metadata?: { httpStatusCode?: number };
    };
    return candidate.status === 404 ||
      candidate.statusCode === 404 ||
      candidate.$metadata?.httpStatusCode === 404 ||
      candidate.code === 'ENOENT' ||
      candidate.code === 550;
  }

  private async remoteRead(strategy: InternalStrategy, key: string): Promise<Buffer> {
    const publicUrl = cleanText(strategy.config.url);
    if (!publicUrl) throw new AppError(500, 'storage_url_missing', '第三方存储缺少访问域名');
    const response = await fetch(remoteUrl(publicUrl, key, cleanText(strategy.config.queries)), {
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new AppError(502, 'storage_read_failed', `无法读取第三方存储文件（HTTP ${response.status}）`);
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > this.appConfig.maxFileBytes) {
      await response.body?.cancel();
      throw new AppError(502, 'storage_read_too_large', '第三方存储返回的文件超过大小限制');
    }
    if (!response.body) throw new AppError(502, 'storage_read_failed', '第三方存储未返回文件内容');
    return readStreamLimited(
      response.body,
      this.appConfig.maxFileBytes,
      '第三方存储返回的文件超过大小限制',
    );
  }

  async exists(strategyId: string, key: string): Promise<boolean> {
    const strategy = this.get(strategyId);
    if (!strategy) return false;
    if (strategy.driver === 'local') return fs.existsSync(path.join(this.localRoot(strategy), key));
    try {
      if (['s3', 'r2', 'minio'].includes(strategy.driver)) {
        await this.s3Client(strategy).send(new HeadObjectCommand({ Bucket: required(strategy.config, 'bucket', '储存桶名称'), Key: key }));
      } else if (strategy.driver === 'oss') {
        await this.ossClient(strategy).head(key);
      } else if (strategy.driver === 'cos') {
        await this.cosClient(strategy).headObject({ Bucket: this.cosBucket(strategy), Region: required(strategy.config, 'region', 'COS Region'), Key: key });
      } else if (strategy.driver === 'kodo') {
        const { bucket, bucketManager } = this.kodoClient(strategy);
        const result = await bucketManager.stat(bucket, key);
        const status = this.kodoStatus(result, '对象检查');
        if (status === 404 || status === 612) return false;
        if (status < 200 || status >= 300) {
          throw new AppError(502, 'storage_provider_error', `七牛云对象检查失败（HTTP ${status}）`);
        }
      } else if (strategy.driver === 'uss') {
        const result = await this.ussClient(strategy).headFile(this.remotePath(strategy, key));
        return Boolean(result);
      } else if (strategy.driver === 'sftp') {
        const client = new SftpClient();
        try {
          await client.connect(this.sftpConfig(strategy) as any);
          return Boolean(await client.exists(this.remotePath(strategy, key)));
        } finally { await client.end().catch(() => undefined); }
      } else if (strategy.driver === 'ftp') {
        const client = new FtpClient(20_000);
        try {
          await client.access(this.ftpConfig(strategy));
          await client.size(this.remotePath(strategy, key));
        } finally { client.close(); }
      } else if (strategy.driver === 'webdav') {
        return await this.webdavClient(strategy).exists(this.remotePath(strategy, key));
      }
      return true;
    } catch (error) {
      if (this.isNotFound(error)) return false;
      throw error;
    }
  }

  async write(strategyId: string, key: string, buffer: Buffer, mimeType: string): Promise<void> {
    const strategy = this.get(strategyId);
    if (!strategy) throw new AppError(500, 'storage_strategy_not_found', '图片关联的存储策略不存在');
    if (strategy.driver === 'local') {
      const destination = path.resolve(this.localRoot(strategy), key);
      const root = path.resolve(this.localRoot(strategy));
      if (!destination.startsWith(`${root}${path.sep}`)) throw new AppError(500, 'invalid_storage_path', '图片存储路径异常');
      await fs.promises.mkdir(path.dirname(destination), { recursive: true });
      await fs.promises.writeFile(destination, buffer, { flag: 'wx' });
      return;
    }
    if (['s3', 'r2', 'minio'].includes(strategy.driver)) {
      await this.s3Client(strategy).send(new PutObjectCommand({
        Bucket: required(strategy.config, 'bucket', '储存桶名称'), Key: key, Body: buffer, ContentType: mimeType,
      }));
      return;
    }
    if (strategy.driver === 'oss') {
      await this.ossClient(strategy).put(key, buffer, { headers: { 'Content-Type': mimeType } });
      return;
    }
    if (strategy.driver === 'cos') {
      await this.cosClient(strategy).putObject({ Bucket: this.cosBucket(strategy), Region: required(strategy.config, 'region', 'COS Region'), Key: key, Body: buffer, ContentType: mimeType });
      return;
    }
    if (strategy.driver === 'kodo') {
      const { sdk, mac, bucket, config } = this.kodoClient(strategy);
      const token = new sdk.rs.PutPolicy({ scope: `${bucket}:${key}` }).uploadToken(mac);
      const extra = new sdk.form_up.PutExtra();
      extra.mimeType = mimeType;
      const result = await new sdk.form_up.FormUploader(config).put(token, key, buffer, extra);
      this.assertKodoSuccess(result, '上传');
      return;
    }
    if (strategy.driver === 'uss') {
      const uploaded = await this.ussClient(strategy).putFile(
        this.remotePath(strategy, key),
        buffer,
        { 'Content-Type': mimeType },
      );
      if (uploaded !== true) {
        throw new AppError(502, 'storage_upload_failed', '又拍云未确认文件上传成功');
      }
      return;
    }
    if (strategy.driver === 'sftp') {
      const client = new SftpClient();
      const destination = this.remotePath(strategy, key);
      try {
        await client.connect(this.sftpConfig(strategy) as any);
        await client.mkdir(path.posix.dirname(destination), true);
        await client.put(buffer, destination);
      } finally { await client.end().catch(() => undefined); }
      return;
    }
    if (strategy.driver === 'ftp') {
      const client = new FtpClient(20_000);
      const destination = this.remotePath(strategy, key);
      try {
        await client.access(this.ftpConfig(strategy));
        await client.ensureDir(path.posix.dirname(destination));
        await client.uploadFrom(Readable.from(buffer), path.posix.basename(destination));
      } finally { client.close(); }
      return;
    }
    if (strategy.driver === 'webdav') {
      const client = this.webdavClient(strategy);
      const destination = this.remotePath(strategy, key);
      await client.createDirectory(path.posix.dirname(destination), { recursive: true });
      const uploaded = await client.putFileContents(destination, buffer, { overwrite: false, contentLength: buffer.length });
      if (!uploaded) {
        throw new AppError(502, 'storage_upload_failed', 'WebDAV 未确认文件上传成功');
      }
      return;
    }
    throw new AppError(400, 'invalid_storage_driver', '不支持的存储驱动');
  }

  async read(strategyId: string, key: string): Promise<Buffer> {
    const strategy = this.get(strategyId);
    if (!strategy) throw new AppError(500, 'storage_strategy_not_found', '图片关联的存储策略不存在');
    if (strategy.driver === 'local') {
      const root = path.resolve(this.localRoot(strategy));
      const source = path.resolve(root, key);
      if (!this.isWithin(root, source) || source === root) {
        throw new AppError(500, 'invalid_storage_path', '图片存储路径超出预期目录');
      }
      return fs.promises.readFile(source);
    }
    if (!['s3', 'r2', 'minio'].includes(strategy.driver)) return this.remoteRead(strategy, key);
    const response = await this.s3Client(strategy).send(new GetObjectCommand({
      Bucket: required(strategy.config, 'bucket', '储存桶名称'), Key: key,
    }));
    if (!response.Body) throw new AppError(502, 'storage_read_failed', '第三方存储未返回文件内容');
    if (Number(response.ContentLength || 0) > this.appConfig.maxFileBytes) {
      throw new AppError(502, 'storage_read_too_large', 'S3 对象超过大小限制');
    }
    return readStreamLimited(
      response.Body.transformToWebStream(),
      this.appConfig.maxFileBytes,
      'S3 对象超过大小限制',
    );
  }

  async remove(strategyId: string, key: string): Promise<void> {
    const strategy = this.get(strategyId);
    if (!strategy) return;
    if (strategy.driver === 'local') {
      await fs.promises.unlink(path.resolve(this.localRoot(strategy), key)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      return;
    }
    if (['s3', 'r2', 'minio'].includes(strategy.driver)) {
      await this.s3Client(strategy).send(new DeleteObjectCommand({ Bucket: required(strategy.config, 'bucket', '储存桶名称'), Key: key }));
      return;
    }
    if (strategy.driver === 'oss') { await this.ossClient(strategy).delete(key); return; }
    if (strategy.driver === 'cos') {
      await this.cosClient(strategy).deleteObject({ Bucket: this.cosBucket(strategy), Region: required(strategy.config, 'region', 'COS Region'), Key: key });
      return;
    }
    if (strategy.driver === 'kodo') {
      const { bucket, bucketManager } = this.kodoClient(strategy);
      const result = await bucketManager.delete(bucket, key);
      const status = this.kodoStatus(result, '删除');
      if (status !== 404 && status !== 612) this.assertKodoSuccess(result, '删除');
      return;
    }
    if (strategy.driver === 'uss') { await this.ussClient(strategy).deleteFile(this.remotePath(strategy, key)); return; }
    if (strategy.driver === 'sftp') {
      const client = new SftpClient();
      try { await client.connect(this.sftpConfig(strategy) as any); await client.delete(this.remotePath(strategy, key), true); }
      finally { await client.end().catch(() => undefined); }
      return;
    }
    if (strategy.driver === 'ftp') {
      const client = new FtpClient(20_000);
      try { await client.access(this.ftpConfig(strategy)); await client.remove(this.remotePath(strategy, key)); }
      catch (error) { if (!this.isNotFound(error)) throw error; }
      finally { client.close(); }
      return;
    }
    if (strategy.driver === 'webdav') {
      await this.webdavClient(strategy).deleteFile(this.remotePath(strategy, key));
      return;
    }
  }
}
