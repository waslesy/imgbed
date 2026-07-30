import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { Server } from 'node:http';
import type { Request } from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Client as BasicFtpClient } from 'basic-ftp';
import { createApp } from '../src/app.js';
import { config, type AppConfig } from '../src/config.js';
import { createDatabase } from '../src/database.js';
import {
  createPinnedLookup,
  ImageService,
  isPrivateAddress,
  mapWithConcurrency,
  readLimitedBody,
} from '../src/image-service.js';
import { StorageService } from '../src/storage.js';
import { createBatchDiskStorage } from '../src/upload-storage.js';
import Database from 'better-sqlite3';
import * as qiniu from 'qiniu';
import upyun from 'upyun';

const onePixelPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

test('临时磁盘上传在请求流中止后清理半成品文件', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-upload-abort-'));
  const storage = createBatchDiskStorage(tempDir, 1024);
  const stream = new PassThrough();
  const file = {
    fieldname: 'files',
    originalname: 'aborted.png',
    encoding: '7bit',
    mimetype: 'image/png',
    stream,
  } as unknown as Express.Multer.File;
  try {
    const handled = new Promise<unknown>((resolve) => {
      storage._handleFile({} as Request, file, (error) => resolve(error));
    });
    stream.write(Buffer.alloc(64));
    stream.destroy(new Error('request aborted'));
    assert(await handled);
    assert.deepEqual(fs.readdirSync(tempDir), []);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('远程图片连接始终使用已经验证的 DNS 地址', async () => {
  const lookup = createPinnedLookup({ address: '203.0.113.9', family: 4 });
  const result = await new Promise<{ address: string; family?: number }>((resolve, reject) => {
    lookup('rebinding.example', { all: false }, (error, address, family) => {
      if (error) reject(error);
      else resolve({ address: address as string, family });
    });
  });
  assert.deepEqual(result, { address: '203.0.113.9', family: 4 });
});

test('远程图片拒绝 CGNAT 与其他非全球地址', () => {
  for (const address of [
    '100.64.0.1',
    '100.127.255.254',
    '192.0.2.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '2001:db8::1',
    '::ffff:100.64.0.1',
  ]) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  assert.equal(isPrivateAddress('8.8.8.8'), false);
  assert.equal(isPrivateAddress('2606:4700:4700::1111'), false);
});

test('远程图片按 Content-Length 拒绝时主动取消响应流', async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    cancel() {
      cancelled = true;
    },
  }), {
    headers: { 'content-length': '2048' },
  });
  await assert.rejects(
    readLimitedBody(response, 1024),
    (error: unknown) => (error as { code?: string }).code === 'file_too_large',
  );
  assert.equal(cancelled, true);
});

test('存储审计任务遵守并发上限', async () => {
  let active = 0;
  let peak = 0;
  const results = await mapWithConcurrency(
    Array.from({ length: 24 }, (_, index) => index),
    4,
    async (value) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return value * 2;
    },
  );
  assert.equal(peak, 4);
  assert.deepEqual(results, Array.from({ length: 24 }, (_, index) => index * 2));
});

test('兰空兼容字段可创建全部远程驱动且 FTP 不静默忽略主动模式', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-driver-schema-'));
  const appConfig: AppConfig = {
    ...config,
    dataDir: path.join(tempDir, 'data'),
    uploadDir: path.join(tempDir, 'uploads'),
    thumbnailDir: path.join(tempDir, 'data', 'thumbnails'),
    databasePath: path.join(tempDir, 'data', 'test.db'),
    storageEncryptionKey: 'integration-test-key',
  };
  const db = createDatabase(appConfig);
  const storage = new StorageService(db, appConfig);
  const remote = (extra: Record<string, unknown>) => ({ url: 'https://images.example.com', ...extra });
  try {
    const strategies = [
      storage.create({ name: 'S3', driver: 's3', config: remote({ bucket: 'images', access_key_id: 'ak', secret_access_key: 'sk' }) }),
      storage.create({ name: 'R2', driver: 'r2', config: remote({ endpoint: 'https://r2.example.com', bucket: 'images', access_key_id: 'ak', secret_access_key: 'sk' }) }),
      storage.create({ name: 'OSS', driver: 'oss', config: remote({ endpoint: 'https://oss.example.com', region: 'oss-cn-hangzhou', bucket: 'images', access_key_id: 'ak', access_key_secret: 'sk' }) }),
      storage.create({ name: 'COS', driver: 'cos', config: remote({ app_id: '123', region: 'ap-test', bucket: 'images', secret_id: 'ak', secret_key: 'sk' }) }),
      storage.create({ name: 'Kodo', driver: 'kodo', config: remote({ bucket: 'images', access_key: 'ak', secret_key: 'sk' }) }),
      storage.create({ name: 'USS', driver: 'uss', config: remote({ service: 'images', operator: 'operator', password: 'password' }) }),
      storage.create({ name: 'SFTP', driver: 'sftp', config: remote({ root: '/images', host: 'sftp.example.com', port: 22, username: 'user', password: 'password', use_agent: false }) }),
      storage.create({ name: 'FTP', driver: 'ftp', config: remote({ root: '/images', host: 'ftp.example.com', port: 21, username: 'user', password: 'password', ssl: false, passive: true }) }),
      storage.create({ name: 'WebDAV', driver: 'webdav', config: remote({ base_uri: 'https://dav.example.com/public', auth_type: 'auto' }) }),
      storage.create({ name: 'MinIO', driver: 'minio', config: remote({ endpoint: 'https://minio.example.com', bucket: 'images', access_key: 'ak', secret_key: 'sk', bucket_endpoint: false }) }),
    ];
    assert.deepEqual(strategies.map((strategy) => strategy.driver), [
      's3', 'r2', 'oss', 'cos', 'kodo', 'uss', 'sftp', 'ftp', 'webdav', 'minio',
    ]);
    const oss = storage.get(strategies[2]!.id)!;
    const ossClient = (storage as any).ossClient(oss);
    assert.equal(ossClient.options.authorizationV4, true);
    assert.equal(ossClient.options.region, 'oss-cn-hangzhou');
    assert.throws(
      () => storage.create({
        name: 'FTP 主动模式',
        driver: 'ftp',
        config: remote({ root: '/images', host: 'ftp.example.com', username: 'user', password: 'password', ssl: false, passive: false }),
      }),
      (error: unknown) => (error as { code?: string }).code === 'unsupported_storage_option',
    );
  } finally {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('又拍云未确认上传成功时不会静默返回成功', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-upyun-'));
  const appConfig: AppConfig = {
    ...config,
    dataDir: path.join(tempDir, 'data'),
    uploadDir: path.join(tempDir, 'uploads'),
    thumbnailDir: path.join(tempDir, 'data', 'thumbnails'),
    databasePath: path.join(tempDir, 'data', 'test.db'),
    storageEncryptionKey: 'integration-test-key',
  };
  const db = createDatabase(appConfig);
  const storage = new StorageService(db, appConfig);
  const strategy = storage.create({
    name: '又拍云测试',
    driver: 'uss',
    config: {
      url: 'https://images.example.com',
      service: 'images',
      operator: 'operator',
      password: 'password',
    },
  });
  const originalPutFile = (upyun as any).Client.prototype.putFile;
  (upyun as any).Client.prototype.putFile = async () => false;
  try {
    await assert.rejects(
      storage.write(strategy.id, 'test.png', onePixelPng, 'image/png'),
      (error: unknown) => (error as { code?: string }).code === 'storage_upload_failed',
    );
  } finally {
    (upyun as any).Client.prototype.putFile = originalPutFile;
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('七牛云强制 HTTPS 且不会把已解析的失败响应当成成功', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-kodo-'));
  const appConfig: AppConfig = {
    ...config,
    dataDir: path.join(tempDir, 'data'),
    uploadDir: path.join(tempDir, 'uploads'),
    thumbnailDir: path.join(tempDir, 'data', 'thumbnails'),
    databasePath: path.join(tempDir, 'data', 'test.db'),
    storageEncryptionKey: 'integration-test-key',
  };
  const db = createDatabase(appConfig);
  const storage = new StorageService(db, appConfig);
  const strategy = storage.create({
    name: '七牛云测试',
    driver: 'kodo',
    config: {
      url: 'https://images.example.com',
      bucket: 'images',
      access_key: 'access-key',
      secret_key: 'secret-key',
    },
  });
  const qiniuSdk = (qiniu as any).default ?? qiniu;
  const formPrototype = qiniuSdk.form_up.FormUploader.prototype;
  const bucketPrototype = qiniuSdk.rs.BucketManager.prototype;
  const originalPut = formPrototype.put;
  const originalStat = bucketPrototype.stat;
  const originalDelete = bucketPrototype.delete;
  try {
    formPrototype.put = async function () {
      assert.equal(this.config.useHttpsDomain, true);
      return { data: { error: 'upload rejected' }, resp: { statusCode: 614 } };
    };
    await assert.rejects(
      storage.write(strategy.id, 'test.png', onePixelPng, 'image/png'),
      (error: unknown) => (error as { code?: string }).code === 'storage_provider_error',
    );

    bucketPrototype.stat = async function () {
      assert.equal(this.config.useHttpsDomain, true);
      return { data: { error: 'no such file' }, resp: { statusCode: 612 } };
    };
    assert.equal(await storage.exists(strategy.id, 'missing.png'), false);

    bucketPrototype.delete = async function () {
      assert.equal(this.config.useHttpsDomain, true);
      return { data: { error: 'delete rejected' }, resp: { statusCode: 614 } };
    };
    await assert.rejects(
      storage.remove(strategy.id, 'test.png'),
      (error: unknown) => (error as { code?: string }).code === 'storage_provider_error',
    );
  } finally {
    formPrototype.put = originalPut;
    bucketPrototype.stat = originalStat;
    bucketPrototype.delete = originalDelete;
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('S3 连接测试不会把不存在的桶报告为正常', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-s3-test-'));
  const appConfig: AppConfig = {
    ...config,
    dataDir: path.join(tempDir, 'data'),
    uploadDir: path.join(tempDir, 'uploads'),
    thumbnailDir: path.join(tempDir, 'data', 'thumbnails'),
    databasePath: path.join(tempDir, 'data', 'test.db'),
    storageEncryptionKey: 'integration-test-key',
  };
  const db = createDatabase(appConfig);
  const storage = new StorageService(db, appConfig);
  const strategy = storage.create({
    name: '不存在的 S3 桶',
    driver: 's3',
    config: {
      url: 'https://images.example.com',
      endpoint: 'https://s3.example.com',
      bucket: 'missing-bucket',
      region: 'us-east-1',
      access_key_id: 'access-key',
      secret_access_key: 'secret-key',
    },
  });
  const originalSend = S3Client.prototype.send;
  S3Client.prototype.send = (async (command: unknown) => {
    assert(command instanceof PutObjectCommand);
    assert.match(String(command.input.Key), /^\.imgbed-connection-check-.*\.png$/);
    assert.equal(command.input.ContentType, 'image/png');
    throw Object.assign(new Error('NoSuchBucket'), { $metadata: { httpStatusCode: 404 } });
  }) as typeof S3Client.prototype.send;
  try {
    await assert.rejects(storage.test(strategy.id), /NoSuchBucket/);
  } finally {
    S3Client.prototype.send = originalSend;
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('远程公共读取受超时参数和文件大小上限保护', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-remote-read-'));
  const appConfig: AppConfig = {
    ...config,
    dataDir: path.join(tempDir, 'data'),
    uploadDir: path.join(tempDir, 'uploads'),
    thumbnailDir: path.join(tempDir, 'data', 'thumbnails'),
    databasePath: path.join(tempDir, 'data', 'test.db'),
    maxFileBytes: 1024,
  };
  const db = createDatabase(appConfig);
  const storage = new StorageService(db, appConfig);
  const strategy = storage.create({
    name: 'WebDAV 读取限制',
    driver: 'webdav',
    config: {
      url: 'https://images.example.com',
      base_uri: 'https://dav.example.com/public',
      queries: '?token=test',
    },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    assert.match(String(input), /test\.png\?token=test$/);
    assert(init?.signal);
    return new Response(Buffer.from('x'), { headers: { 'content-length': '2048' } });
  }) as typeof fetch;
  try {
    await assert.rejects(
      storage.read(strategy.id, 'test.png'),
      (error: unknown) => (error as { code?: string }).code === 'storage_read_too_large',
    );
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('S3 系列读取在缓冲对象前执行大小限制', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-s3-read-limit-'));
  const appConfig: AppConfig = {
    ...config,
    dataDir: path.join(tempDir, 'data'),
    uploadDir: path.join(tempDir, 'uploads'),
    thumbnailDir: path.join(tempDir, 'data', 'thumbnails'),
    databasePath: path.join(tempDir, 'data', 'test.db'),
    storageEncryptionKey: 'integration-test-key',
    maxFileBytes: 1024,
  };
  const db = createDatabase(appConfig);
  const storage = new StorageService(db, appConfig);
  const strategy = storage.create({
    name: 'S3 读取限制',
    driver: 's3',
    config: {
      url: 'https://images.example.com',
      bucket: 'images',
      access_key_id: 'access-key',
      secret_access_key: 'secret-key',
    },
  });
  const originalSend = S3Client.prototype.send;
  S3Client.prototype.send = (async (command: unknown) => {
    assert(command instanceof GetObjectCommand);
    return {
      ContentLength: 2048,
      Body: { transformToWebStream: () => { throw new Error('oversized body must not be read'); } },
    };
  }) as typeof S3Client.prototype.send;
  try {
    await assert.rejects(
      storage.read(strategy.id, 'oversized.png'),
      (error: unknown) => (error as { code?: string }).code === 'storage_read_too_large',
    );
    S3Client.prototype.send = (async (command: unknown) => {
      assert(command instanceof GetObjectCommand);
      return {
        Body: {
          transformToWebStream: () => new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(2048));
              controller.close();
            },
          }),
        },
      };
    }) as typeof S3Client.prototype.send;
    await assert.rejects(
      storage.read(strategy.id, 'oversized-without-length.png'),
      (error: unknown) => (error as { code?: string }).code === 'storage_read_too_large',
    );
  } finally {
    S3Client.prototype.send = originalSend;
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('SFTP 和 FTP 接受数值端口且 SFTP 支持纯 Agent 认证', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-transfer-config-'));
  const appConfig: AppConfig = {
    ...config,
    dataDir: path.join(tempDir, 'data'),
    uploadDir: path.join(tempDir, 'uploads'),
    thumbnailDir: path.join(tempDir, 'data', 'thumbnails'),
    databasePath: path.join(tempDir, 'data', 'test.db'),
    storageEncryptionKey: 'integration-test-key',
  };
  const previousAgent = process.env.SSH_AUTH_SOCK;
  process.env.SSH_AUTH_SOCK = '/tmp/imgbed-test-agent.sock';
  const db = createDatabase(appConfig);
  const storage = new StorageService(db, appConfig);
  try {
    const sftp = storage.create({
      name: 'Agent SFTP',
      driver: 'sftp',
      config: {
        url: 'https://images.example.com', root: '/images', host: 'sftp.example.com',
        port: 2202, username: 'user', use_agent: true,
      },
    });
    const ftp = storage.create({
      name: 'Custom Port FTP',
      driver: 'ftp',
      config: {
        url: 'https://images.example.com', root: '/images', host: 'ftp.example.com',
        port: 2121, username: 'user', password: 'password', ssl: false, passive: true,
      },
    });
    const sftpConfig = (storage as any).sftpConfig(storage.get(sftp.id));
    const ftpConfig = (storage as any).ftpConfig(storage.get(ftp.id));
    assert.equal(sftpConfig.port, 2202);
    assert.equal(sftpConfig.agent, '/tmp/imgbed-test-agent.sock');
    assert.equal(sftpConfig.password, undefined);
    assert.equal(sftpConfig.privateKey, undefined);
    assert.equal(ftpConfig.port, 2121);
  } finally {
    if (previousAgent === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = previousAgent;
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('FTP 删除已不存在的远端对象时保持幂等', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-ftp-delete-'));
  const appConfig: AppConfig = {
    ...config,
    dataDir: path.join(tempDir, 'data'),
    uploadDir: path.join(tempDir, 'uploads'),
    thumbnailDir: path.join(tempDir, 'data', 'thumbnails'),
    databasePath: path.join(tempDir, 'data', 'test.db'),
    storageEncryptionKey: 'integration-test-key',
  };
  const db = createDatabase(appConfig);
  const storage = new StorageService(db, appConfig);
  const strategy = storage.create({
    name: 'FTP 删除测试',
    driver: 'ftp',
    config: {
      url: 'https://images.example.com',
      root: '/images',
      host: 'ftp.example.com',
      username: 'user',
      password: 'password',
      ssl: false,
      passive: true,
    },
  });
  const originalAccess = BasicFtpClient.prototype.access;
  const originalRemove = BasicFtpClient.prototype.remove;
  BasicFtpClient.prototype.access = (async () => ({
    code: 230,
    message: '230 Login successful',
  })) as typeof BasicFtpClient.prototype.access;
  BasicFtpClient.prototype.remove = (async () => {
    throw Object.assign(new Error('550 File not found'), { code: 550 });
  }) as typeof BasicFtpClient.prototype.remove;
  try {
    await storage.remove(strategy.id, 'missing.png');
  } finally {
    BasicFtpClient.prototype.access = originalAccess;
    BasicFtpClient.prototype.remove = originalRemove;
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('MinIO 驼峰凭据会加密保存并可供客户端使用', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-minio-test-'));
  const appConfig: AppConfig = {
    ...config,
    dataDir: path.join(tempDir, 'data'),
    uploadDir: path.join(tempDir, 'uploads'),
    thumbnailDir: path.join(tempDir, 'data', 'thumbnails'),
    databasePath: path.join(tempDir, 'data', 'test.db'),
    storageEncryptionKey: 'integration-test-key',
  };
  const db = createDatabase(appConfig);
  const storage = new StorageService(db, appConfig);
  assert.throws(
    () => storage.create({
      name: '缺少 Endpoint 的 MinIO',
      driver: 'minio',
      config: {
        url: 'https://images.example.com',
        bucket: 'images',
        accessKeyId: 'access-key',
        secretAccessKey: 'secret-key',
      },
    }),
    (error: unknown) => (error as { code?: string }).code === 'invalid_storage_config',
  );
  const strategy = storage.create({
    name: 'MinIO 驼峰凭据',
    driver: 'minio',
    config: {
      url: 'https://images.example.com',
      endpoint: 'https://minio.example.com',
      bucket: 'images',
      accessKeyId: 'access-key',
      secretAccessKey: 'secret-key',
    },
  });
  const stored = db.prepare(
    'SELECT config_json, secrets_encrypted FROM storage_strategies WHERE id = ?',
  ).get(strategy.id) as { config_json: string; secrets_encrypted: string | null };
  assert.doesNotMatch(stored.config_json, /accessKeyId|secretAccessKey|access-key|secret-key/);
  assert(stored.secrets_encrypted);
  assert.doesNotMatch(stored.secrets_encrypted, /access-key|secret-key/);

  const originalSend = S3Client.prototype.send;
  S3Client.prototype.send = (async (command: unknown) => {
    assert(command instanceof PutObjectCommand);
    return {};
  }) as typeof S3Client.prototype.send;
  try {
    await storage.write(strategy.id, 'test.png', onePixelPng, 'image/png');
  } finally {
    S3Client.prototype.send = originalSend;
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('旧版 SQLite 会原地迁移元数据与个人整理表', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-migration-'));
  try {
    const databasePath = path.join(tempDir, 'data', 'legacy.db');
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    const legacy = new Database(databasePath);
    legacy.exec(`
      CREATE TABLE images (
        id TEXT PRIMARY KEY,
        original_name TEXT NOT NULL,
        relative_path TEXT NOT NULL UNIQUE,
        extension TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE deleted_images (
        id TEXT PRIMARY KEY,
        extension TEXT NOT NULL,
        deleted_at INTEGER NOT NULL
      );
    `);
    legacy.close();
    const migrated = createDatabase({
      ...config,
      rootDir: tempDir,
      dataDir: path.join(tempDir, 'data'),
      uploadDir: path.join(tempDir, 'uploads'),
      thumbnailDir: path.join(tempDir, 'data', 'thumbnails'),
      publicDir: path.join(tempDir, 'public'),
      databasePath,
    });
    const columns = (
      migrated.prepare('PRAGMA table_info(images)').all() as Array<{ name: string }>
    ).map((column) => column.name);
    assert(columns.includes('width'));
    assert(columns.includes('height'));
    assert(columns.includes('has_exif'));
    assert(columns.includes('has_gps'));
    const tables = (
      migrated
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    for (const table of [
      'tags',
      'image_tags',
      'tag_index',
      'tag_index_aliases',
      'albums',
      'album_images',
      'shares',
    ]) {
      assert(tables.includes(table));
    }
    migrated.close();
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('REST、公开图片与 MCP 完整流程', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-test-'));
  const appConfig: AppConfig = {
    ...config,
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: '',
    dataDir: path.join(tempDir, 'data'),
    uploadDir: path.join(tempDir, 'uploads'),
    uploadTempDir: path.join(tempDir, 'data', 'upload-temp'),
    thumbnailDir: path.join(tempDir, 'data', 'thumbnails'),
    databasePath: path.join(tempDir, 'data', 'test.db'),
    maxBatchBytes: onePixelPng.length * 2,
    tokens: ['test-token'],
    authHeader: 'authorization',
    authScheme: 'Bearer',
  };
  const db = createDatabase(appConfig);
  const imageService = new ImageService(db, appConfig);
  const app = createApp(appConfig, imageService);
  const server: Server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  const auth = { Authorization: 'Bearer test-token' };

  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const managementResponse = await fetch(`${origin}/`);
  assert.equal(managementResponse.status, 200);
  assert.match(managementResponse.headers.get('content-security-policy') || '', /default-src 'self'/);
  const managementHtml = await managementResponse.text();
  assert.match(managementHtml, /\/icons\.svg#photo-library/);
  assert.match(managementHtml, /id="paletteButton"/);
  assert.match(managementHtml, /id="extractPaletteButton"/);
  assert.match(managementHtml, /id="paletteSourceDialog"/);
  assert.match(managementHtml, /id="searchSyntaxMenu"/);
  assert.match(managementHtml, /id="shareExpirySelect"/);
  assert.match(managementHtml, /id="shareExpiryButton"/);
  assert.match(managementHtml, /id="shareExpiryMenu"/);
  assert.match(managementHtml, /id="shareCustomExpiry"/);
  assert.match(managementHtml, /<option value="1">1 小时<\/option>/);
  assert.match(managementHtml, /<option value="custom">自定义时长<\/option>/);
  assert.match(managementHtml, /id="settingsLogoutButton"/);
  assert.match(managementHtml, /\/icons\.svg#mcp/);
  assert.doesNotMatch(managementHtml, /\/icons\.svg#hub/);
  assert.match(managementHtml, /id="detailsDialog"/);
  assert.match(managementHtml, /id="uploadProgress"/);
  assert.match(managementHtml, /id="copyUploadedMarkdown"/);
  assert.match(managementHtml, /id="copySelectedLinksButton"/);
  assert.match(managementHtml, /id="batchAlbumsButton"/);
  assert.match(managementHtml, /id="filterPanel"/);
  assert.match(managementHtml, /id="albumsView"/);
  assert.match(managementHtml, /data-view="albums"/);
  assert.match(managementHtml, /id="newAlbumButton"/);
  assert.match(managementHtml, /id="detailsAlbumsEmpty"/);
  assert.match(managementHtml, /id="storageCheckButton"/);
  assert.match(managementHtml, /id="storageStrategiesButton"/);
  assert.match(managementHtml, /id="storageStrategiesDialog"/);
  const appScriptResponse = await fetch(`${origin}/app.js`);
  assert.equal(appScriptResponse.status, 200);
  const appScript = await appScriptResponse.text();
  assert.match(appScript, /new Date\(`\$\{state\.filters\.dateFrom\}T00:00:00`\)/);
  assert.match(appScript, /createElement\(type === 'textarea' \? 'textarea' : 'input'\)/);
  assert.match(appScript, /#storageConfigFields input, #storageConfigFields textarea/);
  assert.match(appScript, /Region（V4 签名）/);
  assert.match(appScript, /heavy-dialog-open/);
  assert.match(appScript, /storageDriverMenu'\)\.addEventListener\('wheel'/);
  assert.match(appScript, /const STORAGE_DRIVER_LOGOS = Object\.freeze/);
  assert.match(appScript, /Object\.hasOwn\(STORAGE_DRIVER_LOGOS, driver\)/);
  assert.doesNotMatch(appScript, /\/(?:LOGO|logos)\/[^'"]+\.svg/i);
  assert.doesNotMatch(managementHtml, /\/(?:LOGO|logos)\/[^'"]+\.svg/i);
  const embeddedLogos = [
    ...appScript.matchAll(
      /^\s{2}(s3|r2|oss|cos|kodo|uss|sftp|ftp|webdav|minio): '(data:image\/svg\+xml;base64,([^']+))',$/gm,
    ),
  ];
  assert.equal(embeddedLogos.length, 10);
  assert.deepEqual(
    embeddedLogos.map((match) => match[1]),
    ['s3', 'r2', 'oss', 'cos', 'kodo', 'uss', 'sftp', 'ftp', 'webdav', 'minio'],
  );
  for (const match of embeddedLogos) {
    assert.match(
      Buffer.from(match[3]!, 'base64').toString('utf8'),
      /<svg(?:\s|>)/i,
      match[1] || 'embedded logo',
    );
  }
  assert.match(appScript, /auto\/password\/digest\/none/);
  assert.doesNotMatch(appScript, /auto\/basic\/digest\/ntlm/);
  for (const field of ['queries', 'use_agent', 'passive', 'bucket_endpoint']) {
    assert.match(appScript, new RegExp(`'${field}'`));
  }
  assert.match(appScript, /input\.type === 'checkbox' \? input\.checked : input\.value/);
  assert.match(managementHtml, /id="storageDriverButton"/);
  assert.doesNotMatch(managementHtml, /<select id="storageStrategyDriver"/);
  for (const driver of ['oss', 'cos', 'kodo', 'uss', 'sftp', 'ftp', 'webdav']) {
    assert.match(managementHtml, new RegExp(`data-storage-driver="${driver}"`));
  }
  assert.match(managementHtml, /id="albumsDialog"/);
  assert.doesNotMatch(managementHtml, /id="bottomSettingsButton"|id="bottomLogoutButton"/);
  assert.doesNotMatch(managementHtml, /fonts\.googleapis|unpkg\.com|cdn\.jsdelivr/);
  const iconSpriteResponse = await fetch(`${origin}/icons.svg`);
  assert.equal(iconSpriteResponse.status, 200);
  const iconSprite = await iconSpriteResponse.text();
  assert.match(iconSprite, /symbol id="photo-library"/);
  assert.match(iconSprite, /symbol id="palette"/);
  assert.match(iconSprite, /symbol id="settings"/);
  assert.match(iconSprite, /symbol id="mcp"/);
  assert.match(iconSprite, /symbol id="edit"/);
  assert.match(iconSprite, /symbol id="unarchive"/);
  assert.equal((await fetch(`${origin}/logos/aws-color.svg`)).status, 404);
  assert.equal((await fetch(`${origin}/LOGO/aws-color.svg`)).status, 404);
  assert.equal((await fetch(`${origin}/api/v1/status`)).status, 401);

  const strategiesResponse = await fetch(`${origin}/api/v1/storage-strategies`, { headers: auth });
  assert.equal(strategiesResponse.status, 200);
  const strategies = (await strategiesResponse.json()) as {
    strategies: Array<{
      id: string; name: string; driver: string; isDefault: boolean; hasSecrets: boolean;
      config: Record<string, unknown>; createdAt: string; updatedAt: string;
    }>;
  };
  assert.equal(strategies.strategies.length, 1);
  assert.deepEqual(strategies.strategies[0], {
    id: 'local', name: '本地存储', driver: 'local', config: {}, hasSecrets: false,
    isDefault: true,
    createdAt: strategies.strategies[0]!.createdAt,
    updatedAt: strategies.strategies[0]!.updatedAt,
  });
  const invalidDefaultStorageResponse = await fetch(`${origin}/api/v1/storage-strategies`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: '不完整的 S3',
      driver: 's3',
      isDefault: true,
      config: { url: 'https://images.example.com' },
    }),
  });
  assert.equal(invalidDefaultStorageResponse.status, 400);
  assert.equal(
    ((await invalidDefaultStorageResponse.json()) as { error: { code: string } }).error.code,
    'invalid_storage_config',
  );
  const strategiesAfterInvalidDefault = await fetch(`${origin}/api/v1/storage-strategies`, { headers: auth });
  assert.equal(
    ((await strategiesAfterInvalidDefault.json()) as typeof strategies).strategies
      .find((strategy) => strategy.id === 'local')?.isDefault,
    true,
  );
  const anonymousWebDavResponse = await fetch(`${origin}/api/v1/storage-strategies`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: '匿名 WebDAV',
      driver: 'webdav',
      config: {
        url: 'https://images.example.com',
        base_uri: 'https://dav.example.com/public',
        auth_type: 'digest',
      },
    }),
  });
  assert.equal(anonymousWebDavResponse.status, 201);
  const anonymousWebDav = (await anonymousWebDavResponse.json()) as {
    strategy: { config: Record<string, unknown>; hasSecrets: boolean };
  };
  assert.equal(anonymousWebDav.strategy.config.auth_type, 'digest');
  assert.equal(anonymousWebDav.strategy.hasSecrets, false);
  const clearDefaultResponse = await fetch(`${origin}/api/v1/storage-strategies/local`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ isDefault: false }),
  });
  assert.equal(clearDefaultResponse.status, 400);
  assert.equal(
    ((await clearDefaultResponse.json()) as { error: { code: string } }).error.code,
    'default_storage_required',
  );
  const strategiesAfterRejectedUpdate = await fetch(`${origin}/api/v1/storage-strategies`, { headers: auth });
  assert.equal(strategiesAfterRejectedUpdate.status, 200);
  assert.equal(
    ((await strategiesAfterRejectedUpdate.json()) as typeof strategies).strategies.some((strategy) => strategy.isDefault),
    true,
  );
  const protectedStorageResponse = await fetch(`${origin}/api/v1/storage-strategies`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Cloudflare R2',
      driver: 'r2',
      config: {
        url: 'https://images.example.com',
        endpoint: 'https://account.r2.cloudflarestorage.com',
        bucket: 'images',
        accessKeyId: 'test',
        secretAccessKey: 'test',
      },
    }),
  });
  assert.equal(protectedStorageResponse.status, 400);
  assert.equal(
    ((await protectedStorageResponse.json()) as { error: { code: string } }).error.code,
    'storage_encryption_key_missing',
  );
  const mappedLoopbackResponse = await fetch(`${origin}/api/v1/images/from-url`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'http://[::ffff:127.0.0.1]/internal-image.png' }),
  });
  assert.equal(mappedLoopbackResponse.status, 400);
  assert.equal(
    ((await mappedLoopbackResponse.json()) as { error: { code: string } }).error.code,
    'private_url',
  );

  const form = new FormData();
  form.append('files', new Blob([onePixelPng], { type: 'image/png' }), 'pixel.png');
  const uploadResponse = await fetch(`${origin}/api/v1/images`, {
    method: 'POST',
    headers: auth,
    body: form,
  });
  assert.equal(uploadResponse.status, 201);
  const upload = (await uploadResponse.json()) as {
    images: Array<{
      id: string;
      url: string;
      thumbnailUrl: string;
      markdown: string;
      deduplicated: boolean;
    }>;
  };
  assert.equal(upload.images.length, 1);
  const storedUpload = db.prepare('SELECT relative_path FROM images WHERE id = ?')
    .get(upload.images[0]!.id) as { relative_path: string };
  assert.match(storedUpload.relative_path, /^\d{4}\/\d{2}\/\d{2}\//);
  assert.doesNotMatch(storedUpload.relative_path, /\\/);
  assert.match(upload.images[0]!.markdown, /^!\[pixel\.png\]\(http:/);
  const thumbnailResponse = await fetch(upload.images[0]!.thumbnailUrl);
  assert.equal(thumbnailResponse.status, 200);
  assert.equal(thumbnailResponse.headers.get('content-type'), 'image/webp');
  assert.equal(
    thumbnailResponse.headers.get('cache-control'),
    'public, max-age=0, must-revalidate',
  );
  assert.doesNotMatch(thumbnailResponse.headers.get('cache-control') || '', /immutable/);
  const thumbnailEtag = thumbnailResponse.headers.get('etag');
  assert(thumbnailEtag);
  assert((await thumbnailResponse.arrayBuffer()).byteLength > 0);
  const cachedThumbnailResponse = await fetch(upload.images[0]!.thumbnailUrl, {
    headers: { 'If-None-Match': thumbnailEtag },
  });
  assert.equal(cachedThumbnailResponse.status, 304);
  const thumbnailPath = path.join(
    appConfig.thumbnailDir,
    `${upload.images[0]!.id}.webp`,
  );
  assert.equal(fs.existsSync(thumbnailPath), true);
  fs.unlinkSync(thumbnailPath);
  const regeneratedThumbnail = await fetch(
    `${upload.images[0]!.thumbnailUrl}?regenerate=1`,
  );
  assert.equal(regeneratedThumbnail.status, 200);
  assert.equal(fs.existsSync(thumbnailPath), true);
  const currentThumbnailEtag = regeneratedThumbnail.headers.get('etag');
  assert(currentThumbnailEtag);

  const oversizedPixels = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(
    oversizedPixels,
  );
  oversizedPixels.writeUInt32BE(100_000, 16);
  oversizedPixels.writeUInt32BE(100_000, 20);
  const oversizedForm = new FormData();
  oversizedForm.append(
    'files',
    new Blob([oversizedPixels], { type: 'image/png' }),
    'oversized.png',
  );
  const oversizedResponse = await fetch(`${origin}/api/v1/images`, {
    method: 'POST',
    headers: auth,
    body: oversizedForm,
  });
  assert.equal(oversizedResponse.status, 413);
  assert.equal(
    ((await oversizedResponse.json()) as { error: { code: string } }).error.code,
    'image_dimensions_too_large',
  );
  assert.deepEqual(fs.readdirSync(appConfig.uploadTempDir), []);

  const originalAddBuffer = imageService.addBuffer.bind(imageService);
  let activeUploads = 0;
  let peakUploads = 0;
  let processedUploads = 0;
  imageService.addBuffer = async (...args: Parameters<ImageService['addBuffer']>) => {
    activeUploads += 1;
    processedUploads += 1;
    peakUploads = Math.max(peakUploads, activeUploads);
    await new Promise((resolve) => setTimeout(resolve, 5));
    try {
      return await originalAddBuffer(...args);
    } finally {
      activeUploads -= 1;
    }
  };

  const normalBatchForm = new FormData();
  normalBatchForm.append('files', new Blob([onePixelPng]), 'batch-a.png');
  normalBatchForm.append('files', new Blob([onePixelPng]), 'batch-b.png');
  const normalBatchResponse = await fetch(`${origin}/api/v1/images`, {
    method: 'POST',
    headers: auth,
    body: normalBatchForm,
  });
  assert.equal(normalBatchResponse.status, 201);
  assert.equal(
    ((await normalBatchResponse.json()) as { images: unknown[] }).images.length,
    2,
  );
  assert.equal(peakUploads, 1);
  assert.deepEqual(fs.readdirSync(appConfig.uploadTempDir), []);

  const invalidBatchForm = new FormData();
  invalidBatchForm.append('files', new Blob([Buffer.from('not an image')]), 'invalid.png');
  const invalidBatchResponse = await fetch(`${origin}/api/v1/images`, {
    method: 'POST',
    headers: auth,
    body: invalidBatchForm,
  });
  assert.equal(invalidBatchResponse.status, 415);
  assert.deepEqual(fs.readdirSync(appConfig.uploadTempDir), []);

  const processedBeforeOversizedBatch = processedUploads;
  const oversizedBatchForm = new FormData();
  oversizedBatchForm.append('files', new Blob([Buffer.alloc(onePixelPng.length)]), 'one.bin');
  oversizedBatchForm.append('files', new Blob([Buffer.alloc(onePixelPng.length)]), 'two.bin');
  oversizedBatchForm.append('files', new Blob([Buffer.alloc(onePixelPng.length)]), 'three.bin');
  const oversizedBatchResponse = await fetch(`${origin}/api/v1/images`, {
    method: 'POST',
    headers: auth,
    body: oversizedBatchForm,
  });
  assert.equal(oversizedBatchResponse.status, 413);
  assert.equal(
    ((await oversizedBatchResponse.json()) as { error: { code: string } }).error.code,
    'batch_too_large',
  );
  assert.equal(processedUploads, processedBeforeOversizedBatch);
  assert.deepEqual(fs.readdirSync(appConfig.uploadTempDir), []);
  imageService.addBuffer = originalAddBuffer;

  const publicResponse = await fetch(upload.images[0]!.url);
  assert.equal(publicResponse.status, 200);
  assert.equal(publicResponse.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await publicResponse.arrayBuffer()), onePixelPng);
  const etag = publicResponse.headers.get('etag');
  assert(etag);
  const cachedResponse = await fetch(upload.images[0]!.url, {
    headers: { 'If-None-Match': etag },
  });
  assert.equal(cachedResponse.status, 304);

  const secondForm = new FormData();
  secondForm.append('files', new Blob([onePixelPng]), 'same.png');
  const duplicateResponse = await fetch(`${origin}/api/v1/images`, {
    method: 'POST',
    headers: auth,
    body: secondForm,
  });
  const duplicate = (await duplicateResponse.json()) as {
    images: Array<{ id: string; deduplicated: boolean }>;
  };
  assert.equal(duplicate.images[0]!.id, upload.images[0]!.id);
  assert.equal(duplicate.images[0]!.deduplicated, true);

  const listResponse = await fetch(`${origin}/api/v1/images?archived=false`, {
    headers: auth,
  });
  const list = (await listResponse.json()) as {
    total: number;
    items: Array<{
      width: number;
      height: number;
      aspectRatio: string;
      hasExif: boolean;
      hasGps: boolean;
      sha256: string;
      html: string;
      bbcode: string;
    }>;
  };
  assert.equal(list.total, 1);
  assert.equal(list.items[0]!.width, 1);
  assert.equal(list.items[0]!.height, 1);
  assert.equal(list.items[0]!.aspectRatio, '1:1');
  assert.equal(list.items[0]!.hasExif, false);
  assert.equal(list.items[0]!.hasGps, false);
  assert.match(list.items[0]!.sha256, /^[a-f0-9]{64}$/);
  assert.match(list.items[0]!.html, /^<img /);
  assert.match(list.items[0]!.bbcode, /^\[img\]/);

  const albumResponse = await fetch(`${origin}/api/v1/albums`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '博客配图', description: '公开文章所用图片' }),
  });
  assert.equal(albumResponse.status, 201);
  const album = (await albumResponse.json()) as { album: { id: string; count: number } };
  assert.equal(album.album.count, 0);
  const emptyAlbumResponse = await fetch(
    `${origin}/api/v1/images?albumId=${album.album.id}`,
    { headers: auth },
  );
  assert.equal(emptyAlbumResponse.status, 200);
  assert.equal(((await emptyAlbumResponse.json()) as { total: number }).total, 0);
  const organizationResponse = await fetch(
    `${origin}/api/v1/images/${upload.images[0]!.id}/organization`,
    {
      method: 'PUT',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tags: ['博客', '封面'], albumIds: [album.album.id] }),
    },
  );
  assert.equal(organizationResponse.status, 200);
  const organization = (await organizationResponse.json()) as {
    image: { tags: Array<{ name: string }>; albums: Array<{ id: string }> };
  };
  assert.deepEqual(
    organization.image.tags.map((tag) => tag.name),
    ['博客', '封面'],
  );
  assert.equal(organization.image.albums[0]!.id, album.album.id);
  const filteredResponse = await fetch(
    `${origin}/api/v1/images?type=png&tag=${encodeURIComponent('博客')}&albumId=${album.album.id}&sort=largest`,
    { headers: auth },
  );
  assert.equal(filteredResponse.status, 200);
  assert.equal(((await filteredResponse.json()) as { total: number }).total, 1);
  const slashSyntaxResponse = await fetch(
    `${origin}/api/v1/images?q=${encodeURIComponent('/type:png /tag:博客 /tag:封面 /size:<10mb')}`,
    { headers: auth },
  );
  assert.equal(slashSyntaxResponse.status, 200);
  assert.equal(((await slashSyntaxResponse.json()) as { total: number }).total, 1);

  const shareResponse = await fetch(`${origin}/api/v1/shares`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      imageId: upload.images[0]!.id,
      password: 'secret-pass',
      expiresInHours: 24,
    }),
  });
  assert.equal(shareResponse.status, 201);
  const share = (await shareResponse.json()) as {
    share: { id: string; url: string; passwordProtected: boolean };
  };
  assert.equal(share.share.passwordProtected, true);
  const shareToken = new URL(share.share.url).pathname.split('/').at(-1)!;
  const lockedShareResponse = await fetch(
    `${origin}/api/public/shares/${shareToken}/access`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    },
  );
  assert.equal(lockedShareResponse.status, 200);
  assert.equal(
    ((await lockedShareResponse.json()) as { share: { requiresPassword: boolean } }).share
      .requiresPassword,
    true,
  );
  const unlockedShareResponse = await fetch(
    `${origin}/api/public/shares/${shareToken}/access`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'secret-pass' }),
    },
  );
  assert.equal(unlockedShareResponse.status, 200);
  const shareCookie = unlockedShareResponse.headers.get('set-cookie');
  assert(shareCookie);
  assert.match(shareCookie, /HttpOnly/);
  assert.match(shareCookie, /SameSite=Lax/);
  assert.match(shareCookie, new RegExp(`Path=/api/public/shares/${shareToken}/media`));
  const shareCredential = shareCookie.split(';')[0]!;
  const unlockedShare = (await unlockedShareResponse.json()) as {
    share: {
      image: { name: string; originalUrl: string; thumbnailUrl: string; id?: string; url: string };
    };
  };
  const shareImage = unlockedShare.share.image;
  assert.equal(shareImage.name, 'pixel.png');
  assert.match(shareImage.originalUrl, new RegExp(`/api/public/shares/${shareToken}/media/[^/]+/original$`));
  assert.match(shareImage.thumbnailUrl, new RegExp(`/api/public/shares/${shareToken}/media/[^/]+/thumbnail$`));
  assert.equal(shareImage.id, undefined);
  assert.equal(shareImage.url, shareImage.originalUrl);
  assert.match(shareImage.url, new RegExp(`/api/public/shares/${shareToken}/media/[^/]+/original$`));
  assert.doesNotMatch(JSON.stringify(unlockedShare), new RegExp(`/i/${upload.images[0]!.id}`));
  assert.doesNotMatch(JSON.stringify(unlockedShare), new RegExp(`/t/${upload.images[0]!.id}`));
  assert.equal(JSON.stringify(unlockedShare).includes(storedUpload.relative_path), false);
  assert.equal(JSON.stringify(unlockedShare).includes('relative_path'), false);
  const shareDownloadUrl = `${shareImage.originalUrl}?download=1`;
  assert.doesNotMatch(shareDownloadUrl, /\/i\//);
  assert.match(
    fs.readFileSync(path.join(appConfig.publicDir, 'share.js'), 'utf8'),
    /download\.href = `\$\{image\.originalUrl\}\?download=1`/,
  );
  assert.equal((await fetch(shareImage.originalUrl)).status, 401);
  assert.equal((await fetch(shareImage.url)).status, 401);
  assert.equal((await fetch(shareDownloadUrl)).status, 401);
  assert.equal((await fetch(shareImage.thumbnailUrl)).status, 401);
  const sharedOriginal = await fetch(shareImage.originalUrl, { headers: { Cookie: shareCredential } });
  assert.equal(sharedOriginal.status, 200);
  assert.equal(sharedOriginal.headers.get('cache-control'), 'private, no-store');
  assert.equal(sharedOriginal.headers.get('content-disposition'), "inline; filename*=UTF-8''pixel.png");
  assert.equal((await fetch(shareImage.url, { headers: { Cookie: shareCredential } })).status, 200);
  const sharedDownload = await fetch(shareDownloadUrl, { headers: { Cookie: shareCredential } });
  assert.equal(sharedDownload.status, 200);
  assert.equal(sharedDownload.headers.get('content-disposition'), "attachment; filename*=UTF-8''pixel.png");
  const sharedThumbnail = await fetch(shareImage.thumbnailUrl, { headers: { Cookie: shareCredential } });
  assert.equal(sharedThumbnail.status, 200);
  assert.equal(sharedThumbnail.headers.get('cache-control'), 'private, no-store');
  assert.equal((await fetch(upload.images[0]!.url)).status, 200);

  const albumShareResponse = await fetch(`${origin}/api/v1/shares`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ albumId: album.album.id, password: 'album-pass' }),
  });
  assert.equal(albumShareResponse.status, 201);
  const albumShare = (await albumShareResponse.json()) as { share: { url: string } };
  const albumShareToken = new URL(albumShare.share.url).pathname.split('/').at(-1)!;
  const albumAccess = await fetch(`${origin}/api/public/shares/${albumShareToken}/access`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'album-pass' }),
  });
  assert.equal(albumAccess.status, 200);
  const albumPayload = (await albumAccess.json()) as {
    share: { album: { id: string; images: Array<{ url: string; originalUrl: string; thumbnailUrl: string }> } };
  };
  assert.equal(albumPayload.share.album.id, album.album.id);
  assert.equal(albumPayload.share.album.images[0]!.url, albumPayload.share.album.images[0]!.originalUrl);
  assert.match(albumPayload.share.album.images[0]!.url, new RegExp(`/api/public/shares/${albumShareToken}/media/[^/]+/original$`));

  const secondImage = await imageService.addBuffer(
    Buffer.concat([onePixelPng, Buffer.from([0])]),
    'second.png',
    origin,
  );
  const secondShareResponse = await fetch(`${origin}/api/v1/shares`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageId: secondImage.id, password: 'second-pass' }),
  });
  const secondShare = (await secondShareResponse.json()) as { share: { url: string } };
  const secondShareToken = new URL(secondShare.share.url).pathname.split('/').at(-1)!;
  const secondAccess = await fetch(`${origin}/api/public/shares/${secondShareToken}/access`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'second-pass' }),
  });
  const secondImageShare = (await secondAccess.json()) as { share: { image: { originalUrl: string } } };
  const firstOpaque = new URL(shareImage.originalUrl).pathname.split('/').at(-2)!;
  const secondOpaque = new URL(secondImageShare.share.image.originalUrl).pathname.split('/').at(-2)!;
  assert.equal(
    (await fetch(shareImage.originalUrl.replace(firstOpaque, secondOpaque), { headers: { Cookie: shareCredential } })).status,
    404,
  );

  const passwordSalt = crypto.randomBytes(16);
  const replacementPasswordHash = `${passwordSalt.toString('hex')}:${crypto.scryptSync('changed-pass', passwordSalt, 32).toString('hex')}`;
  db.prepare('UPDATE shares SET password_hash = ? WHERE id = ?').run(replacementPasswordHash, share.share.id);
  assert.equal((await fetch(shareImage.originalUrl, { headers: { Cookie: shareCredential } })).status, 401);
  assert.equal((await fetch(shareImage.url, { headers: { Cookie: shareCredential } })).status, 401);
  assert.equal((await fetch(shareDownloadUrl, { headers: { Cookie: shareCredential } })).status, 401);
  const changedPasswordAccess = await fetch(`${origin}/api/public/shares/${shareToken}/access`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'changed-pass' }),
  });
  const changedCredential = changedPasswordAccess.headers.get('set-cookie')!.split(';')[0]!;
  assert.equal(changedPasswordAccess.status, 200);
  const shareArchiveResponse = await fetch(`${origin}/api/v1/images/${upload.images[0]!.id}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ archived: true }),
  });
  assert.equal(shareArchiveResponse.status, 200);
  assert.equal((await fetch(shareImage.originalUrl, { headers: { Cookie: changedCredential } })).status, 404);
  assert.equal((await fetch(shareImage.url, { headers: { Cookie: changedCredential } })).status, 404);
  await fetch(`${origin}/api/v1/images/${upload.images[0]!.id}`, {
    method: 'PATCH', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ archived: false }),
  });
  const revokeResponse = await fetch(`${origin}/api/v1/shares/${share.share.id}`, {
    method: 'DELETE', headers: auth,
  });
  assert.equal(revokeResponse.status, 200);
  assert.equal((await fetch(shareImage.originalUrl, { headers: { Cookie: changedCredential } })).status, 401);
  assert.equal((await fetch(shareImage.url, { headers: { Cookie: changedCredential } })).status, 401);
  assert.equal((await fetch(shareDownloadUrl, { headers: { Cookie: changedCredential } })).status, 401);

  const expiringShareResponse = await fetch(`${origin}/api/v1/shares`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageId: secondImage.id, password: 'expire-pass', expiresInHours: 1 }),
  });
  const expiringShare = (await expiringShareResponse.json()) as { share: { id: string; url: string } };
  const expiringToken = new URL(expiringShare.share.url).pathname.split('/').at(-1)!;
  const expiringAccess = await fetch(`${origin}/api/public/shares/${expiringToken}/access`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'expire-pass' }),
  });
  const expiringCredential = expiringAccess.headers.get('set-cookie')!.split(';')[0]!;
  const expiringPayload = (await expiringAccess.json()) as { share: { image: { originalUrl: string; url: string } } };
  db.prepare('UPDATE shares SET expires_at = ? WHERE id = ?').run(Date.now() - 1, expiringShare.share.id);
  assert.equal((await fetch(expiringPayload.share.image.originalUrl, { headers: { Cookie: expiringCredential } })).status, 401);
  assert.equal((await fetch(expiringPayload.share.image.url, { headers: { Cookie: expiringCredential } })).status, 401);
  assert.equal((await fetch(`${expiringPayload.share.image.originalUrl}?download=1`, { headers: { Cookie: expiringCredential } })).status, 401);

  const deletingShareResponse = await fetch(`${origin}/api/v1/shares`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageId: secondImage.id, password: 'delete-pass' }),
  });
  const deletingShare = (await deletingShareResponse.json()) as { share: { url: string } };
  const deletingToken = new URL(deletingShare.share.url).pathname.split('/').at(-1)!;
  const deletingAccess = await fetch(`${origin}/api/public/shares/${deletingToken}/access`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'delete-pass' }),
  });
  const deletingCredential = deletingAccess.headers.get('set-cookie')!.split(';')[0]!;
  const deletingPayload = (await deletingAccess.json()) as { share: { image: { originalUrl: string } } };
  await imageService.remove([secondImage.id]);
  assert.equal((await fetch(deletingPayload.share.image.originalUrl, { headers: { Cookie: deletingCredential } })).status, 401);
  assert.equal((await fetch(`${origin}/api/v1/shares`)).status, 401);
  assert.equal((await fetch(share.share.url)).status, 200);

  const customLocalRoot = path.join(tempDir, 'custom-local-storage');
  fs.mkdirSync(customLocalRoot, { recursive: true });
  const customStorageResponse = await fetch(`${origin}/api/v1/storage-strategies`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '自定义本地目录', driver: 'local', config: { root: customLocalRoot } }),
  });
  assert.equal(customStorageResponse.status, 201);
  const customStorage = (await customStorageResponse.json()) as { strategy: { id: string } };
  const storedPath = db.prepare('SELECT relative_path FROM images WHERE id = ?').get(upload.images[0]!.id) as { relative_path: string };
  const customFile = path.join(customLocalRoot, storedPath.relative_path);
  fs.mkdirSync(path.dirname(customFile), { recursive: true });
  fs.copyFileSync(path.join(appConfig.uploadDir, storedPath.relative_path), customFile);
  fs.unlinkSync(path.join(appConfig.uploadDir, storedPath.relative_path));
  db.prepare('UPDATE images SET storage_strategy_id = ? WHERE id = ?').run(customStorage.strategy.id, upload.images[0]!.id);

  const changedLocalRoot = path.join(tempDir, 'changed-local-storage');
  fs.mkdirSync(changedLocalRoot, { recursive: true });
  const moveReferencedStrategyResponse = await fetch(
    `${origin}/api/v1/storage-strategies/${customStorage.strategy.id}`,
    {
      method: 'PATCH',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: { root: changedLocalRoot } }),
    },
  );
  assert.equal(moveReferencedStrategyResponse.status, 409);
  assert.equal(
    ((await moveReferencedStrategyResponse.json()) as { error: { code: string } }).error.code,
    'storage_strategy_in_use',
  );
  assert.equal((await fetch(upload.images[0]!.url)).status, 200);

  const auditResponse = await fetch(`${origin}/api/v1/maintenance/storage-check`, {
    headers: auth,
  });
  assert.equal(auditResponse.status, 200);
  const audit = (await auditResponse.json()) as {
    audit: { healthy: boolean; missingFiles: unknown[]; orphanFiles: unknown[] };
  };
  assert.equal(audit.audit.healthy, true);
  assert.deepEqual(audit.audit.missingFiles, []);
  assert.deepEqual(audit.audit.orphanFiles, []);
  const backupResponse = await fetch(`${origin}/api/v1/maintenance/database-backup`, {
    headers: auth,
  });
  assert.equal(backupResponse.status, 200);
  assert.match(backupResponse.headers.get('content-disposition') || '', /imgbed-database-/);
  assert((await backupResponse.arrayBuffer()).byteLength > 0);

  const batchArchiveResponse = await fetch(`${origin}/api/v1/images/batch-update`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: [upload.images[0]!.id], archived: true }),
  });
  assert.equal(batchArchiveResponse.status, 200);
  const batchRestoreResponse = await fetch(`${origin}/api/v1/images/batch-update`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: [upload.images[0]!.id], archived: false }),
  });
  assert.equal(batchRestoreResponse.status, 200);

  const archiveResponse = await fetch(
    `${origin}/api/v1/images/${upload.images[0]!.id}`,
    {
      method: 'PATCH',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    },
  );
  assert.equal(archiveResponse.status, 200);
  const archivedPublicResponse = await fetch(upload.images[0]!.url, {
    redirect: 'manual',
  });
  assert.equal(archivedPublicResponse.status, 302);
  assert.equal(archivedPublicResponse.headers.get('location'), '/system/archived.png');
  const archivedThumbnailResponse = await fetch(upload.images[0]!.thumbnailUrl, {
    redirect: 'manual',
    headers: { 'If-None-Match': currentThumbnailEtag },
  });
  assert.equal(archivedThumbnailResponse.status, 302);
  assert.equal(archivedThumbnailResponse.headers.get('location'), '/system/archived.png');
  const archivedPlaceholder = await fetch(`${origin}/system/archived.png`);
  assert.equal(archivedPlaceholder.status, 200);
  assert.equal(archivedPlaceholder.headers.get('content-type'), 'image/png');

  const restoreResponse = await fetch(
    `${origin}/api/v1/images/${upload.images[0]!.id}`,
    {
      method: 'PATCH',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived: false }),
    },
  );
  assert.equal(restoreResponse.status, 200);
  const restoredPublicResponse = await fetch(upload.images[0]!.url);
  assert.deepEqual(Buffer.from(await restoredPublicResponse.arrayBuffer()), onePixelPng);
  const restoredThumbnailResponse = await fetch(upload.images[0]!.thumbnailUrl);
  assert.equal(restoredThumbnailResponse.status, 200);
  assert.equal(restoredThumbnailResponse.headers.get('content-type'), 'image/webp');

  const client = new Client({ name: 'imgbed-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
    requestInit: { headers: auth },
  });
  await client.connect(transport);
  const tools = await client.listTools();
  assert.deepEqual(
    tools.tools.map((tool) => tool.name).sort(),
    [
      'delete_images',
      'maintain_image_index',
      'manage_albums',
      'query_images',
      'upload_image_from_url',
    ],
  );
  const mcpIndex = await client.callTool({
    name: 'query_images',
    arguments: { page: 1, pageSize: 10 },
  });
  const indexContent = mcpIndex.structuredContent as {
    items: Array<{ id: string; name: string; tags: string[] }>;
    total: number;
  };
  assert.equal(indexContent.total, 1);
  assert.deepEqual(indexContent.items, [
    {
      id: upload.images[0]!.id,
      name: 'pixel.png',
      tags: ['博客', '封面'],
    },
  ]);
  const maintainedIndex = await client.callTool({
    name: 'maintain_image_index',
    arguments: { tag: '博客', aliases: ['文章配图', 'blog'] },
  });
  assert.deepEqual(maintainedIndex.structuredContent, {
    tag: '博客',
    aliases: ['blog', '文章配图'],
  });
  const semanticSearch = await client.callTool({
    name: 'query_images',
    arguments: { query: '文章配图', page: 1, pageSize: 10 },
  });
  assert.equal(
    (semanticSearch.structuredContent as { items: Array<{ id: string }> }).items[0]!.id,
    upload.images[0]!.id,
  );
  const mcpDetail = await client.callTool({
    name: 'query_images',
    arguments: { id: upload.images[0]!.id },
  });
  assert.deepEqual(mcpDetail.structuredContent, {
    image: {
      id: upload.images[0]!.id,
      name: 'pixel.png',
      url: upload.images[0]!.url,
      tags: ['博客', '封面'],
    },
  });
  const missingDetail = await client.callTool({
    name: 'query_images',
    arguments: { id: '00000000-0000-0000-0000-000000000000' },
  });
  assert.equal(missingDetail.isError, true);
  const missingContent = missingDetail.content as Array<{ type: string; text: string }>;
  assert.deepEqual(JSON.parse(missingContent[0]!.text), {
    code: 'image_not_found',
    id: '00000000-0000-0000-0000-000000000000',
  });
  const mcpCreatedAlbum = await client.callTool({
    name: 'manage_albums',
    arguments: {
      action: 'create',
      name: 'MCP 测试相册',
      description: '创建说明',
    },
  });
  const createdAlbum = (
    mcpCreatedAlbum.structuredContent as {
      album: {
        id: string;
        name: string;
        description: string;
        count: number;
      };
    }
  ).album;
  assert.equal(createdAlbum.name, 'MCP 测试相册');
  assert.equal(createdAlbum.description, '创建说明');
  assert.equal(createdAlbum.count, 0);
  const mcpUpdatedAlbum = await client.callTool({
    name: 'manage_albums',
    arguments: {
      action: 'update',
      id: createdAlbum.id,
      name: 'MCP 已编辑相册',
      description: '编辑说明',
    },
  });
  const updatedAlbum = (
    mcpUpdatedAlbum.structuredContent as {
      album: { name: string; description: string };
    }
  ).album;
  assert.equal(updatedAlbum.name, 'MCP 已编辑相册');
  assert.equal(updatedAlbum.description, '编辑说明');
  const mcpAlbums = await client.callTool({
    name: 'manage_albums',
    arguments: { action: 'list' },
  });
  assert.ok(
    (
      mcpAlbums.structuredContent as {
        albums: Array<{ id: string; name: string }>;
      }
    ).albums.some((entry) => entry.id === createdAlbum.id && entry.name === 'MCP 已编辑相册'),
  );
  const mcpDeletedAlbum = await client.callTool({
    name: 'manage_albums',
    arguments: { action: 'delete', id: createdAlbum.id },
  });
  assert.deepEqual(mcpDeletedAlbum.structuredContent, { deleted: createdAlbum.id });
  await client.close();

  const deleteResponse = await fetch(
    `${origin}/api/v1/images/${upload.images[0]!.id}`,
    { method: 'DELETE', headers: auth },
  );
  assert.equal(deleteResponse.status, 200);
  const deletedThumbnailResponse = await fetch(upload.images[0]!.thumbnailUrl, {
    redirect: 'manual',
    headers: { 'If-None-Match': currentThumbnailEtag },
  });
  assert.equal(deletedThumbnailResponse.status, 302);
  assert.equal(deletedThumbnailResponse.headers.get('location'), '/system/deleted.png');
  const deletedPublicResponse = await fetch(upload.images[0]!.url, {
    redirect: 'manual',
  });
  assert.equal(deletedPublicResponse.status, 302);
  assert.equal(deletedPublicResponse.headers.get('location'), '/system/deleted.png');
  assert.equal(
    (await fetch(`${origin}/i/00000000-0000-0000-0000-000000000000.png`)).status,
    404,
  );
});
