import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import net from 'node:net';
import type { LookupFunction } from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import type Database from 'better-sqlite3';
import type { AppConfig } from './config.js';
import type { DeletedImageRow, ImageRow } from './database.js';
import { AppError } from './errors.js';
import { inspectImage } from './image-format.js';
import { StorageService, type StagedLocalFile, type StorageStrategy } from './storage.js';

export interface ImageView {
  id: string;
  name: string;
  url: string;
  thumbnailUrl: string;
  markdown: string;
  mimeType: string;
  size: number;
  width: number | null;
  height: number | null;
  aspectRatio: string | null;
  sha256: string | null;
  hasExif: boolean;
  hasGps: boolean;
  tags: Array<{ id: string; name: string }>;
  albums: Array<{ id: string; name: string }>;
  html: string;
  bbcode: string;
  archived: boolean;
  createdAt: string;
  deduplicated?: boolean;
}

export interface ImageList {
  items: ImageView[];
  page: number;
  pageSize: number;
  total: number;
}

export interface ImageListOptions {
  page?: number;
  pageSize?: number;
  query?: string;
  archived?: boolean;
  types?: string[];
  dateFrom?: number;
  dateTo?: number;
  minSize?: number;
  maxSize?: number;
  sort?: 'newest' | 'oldest' | 'largest' | 'smallest' | 'name';
  albumId?: string;
  tag?: string;
  untagged?: boolean;
}

export interface McpImageIndex {
  items: Array<{ id: string; name: string; tags: string[] }>;
  page: number;
  pageSize: number;
  total: number;
}

export interface McpImageDetail {
  id: string;
  name: string;
  url: string;
  tags: string[];
}

export interface SemanticTagIndex {
  tag: string;
  aliases: string[];
}

export interface StorageAudit {
  checkedAt: string;
  missingFiles: Array<{ id: string; path: string; name: string }>;
  orphanFiles: string[];
  healthy: boolean;
  disk: { total: number; free: number; used: number };
}

interface TagRow {
  id: string;
  name: string;
  count?: number;
}

interface AlbumRow {
  id: string;
  name: string;
  description: string;
  created_at: number;
  count?: number;
}

interface DeletionJobRow {
  image_id: string;
  storage_strategy_id: string;
  relative_path: string;
  extension: string;
  staged_original_path: string | null;
  staged_thumbnail_path: string | null;
  state: 'prepared' | 'staged' | 'deleting' | 'committed';
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

interface ShareRow {
  id: string;
  token: string;
  image_id: string | null;
  album_id: string | null;
  password_hash: string | null;
  expires_at: number | null;
}

interface ShareImageView {
  name: string;
  mimeType: string;
  size: number;
  width: number | null;
  height: number | null;
  // Backwards-compatible alias for the protected original media URL.
  url: string;
  originalUrl: string;
  thumbnailUrl: string;
}

interface ShareAccessCredential {
  value: string;
  maxAgeMs: number;
}

export interface ResolvedShare {
  share: {
    requiresPassword: boolean;
    expiresAt: string | null;
    image?: ShareImageView;
    album?: { id: string; name: string; description: string; images: ShareImageView[] };
  };
  credential?: ShareAccessCredential;
}

const SHARE_ACCESS_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function cleanName(value: string): string {
  const basename = path.basename(value || 'image');
  const cleaned = basename.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (cleaned || 'image').slice(0, 200);
}

function safeRemoteFilename(url: URL): string | undefined {
  const segment = url.pathname.split('/').filter(Boolean).at(-1);
  if (!segment) return undefined;
  try {
    const decoded = decodeURIComponent(segment);
    const cleaned = path.basename(decoded).replace(/[\u0000-\u001f\u007f]/g, '').trim();
    return cleaned ? cleaned.slice(0, 200) : undefined;
  } catch {
    return undefined;
  }
}

function cleanLabel(value: string, maxLength = 60): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned) throw new AppError(400, 'invalid_name', '名称不能为空');
  return cleaned.slice(0, maxLength);
}

function greatestCommonDivisor(left: number, right: number): number {
  let a = Math.abs(left);
  let b = Math.abs(right);
  while (b) [a, b] = [b, a % b];
  return a || 1;
}

function parseSize(value: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)(b|kb|mb|gb)?$/i.exec(value);
  if (!match?.[1]) return undefined;
  const units: Record<string, number> = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 };
  return Math.floor(Number(match[1]) * units[(match[2] || 'b').toLowerCase()]!);
}

function parseQuerySyntax(query = ''): {
  text: string;
  types: string[];
  tags: string[];
  dateFrom?: number;
  dateTo?: number;
  minSize?: number;
  maxSize?: number;
} {
  const types: string[] = [];
  const tags: string[] = [];
  let dateFrom: number | undefined;
  let dateTo: number | undefined;
  let minSize: number | undefined;
  let maxSize: number | undefined;
  const text = query
    .split(/\s+/)
    .filter(Boolean)
    .filter((token) => {
      const type = /^\/?type:([a-z0-9]+)$/i.exec(token);
      if (type?.[1]) {
        types.push(type[1].toLowerCase().replace('jpeg', 'jpg'));
        return false;
      }
      const tag = /^\/?tag:(.{1,40})$/iu.exec(token);
      if (tag?.[1]) {
        tags.push(tag[1].toLowerCase());
        return false;
      }
      const date = /^\/?date:(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(token);
      if (date?.[1] && date[2]) {
        const year = Number(date[1]);
        const month = Number(date[2]) - 1;
        const day = date[3] ? Number(date[3]) : 1;
        dateFrom = Date.UTC(year, month, day);
        dateTo = date[3]
          ? Date.UTC(year, month, day + 1)
          : Date.UTC(year, month + 1, 1);
        return false;
      }
      const size = /^\/?size:([<>])(.+)$/i.exec(token);
      if (size?.[1] && size[2]) {
        const bytes = parseSize(size[2]);
        if (bytes !== undefined) {
          if (size[1] === '>') minSize = bytes;
          else maxSize = bytes;
          return false;
        }
      }
      return true;
    })
    .join(' ');
  return { text, types, tags, dateFrom, dateTo, minSize, maxSize };
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 32);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

function safeEqualText(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function verifyPassword(password: string, stored: string): boolean {
  const [saltHex, hashHex] = stored.split(':');
  if (!saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function parsePublicFile(file: string): { id: string; extension: string } | undefined {
  const match = /^([0-9a-f-]{16,64})\.([a-z0-9]+)$/i.exec(file);
  if (!match?.[1] || !match[2]) return undefined;
  return { id: match[1], extension: match[2].toLowerCase() };
}

export function isPrivateAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const [a = 0, b = 0, c = 0] = address.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      (a === 100 && b >= 64 && b <= 127) ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0) ||
      (a === 192 && b === 88 && c === 99) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    );
  }
  const normalized = address.toLowerCase();
  const mapped = /^::ffff:(.+)$/.exec(normalized);
  if (mapped?.[1]) {
    const mappedAddress = mapped[1];
    if (net.isIPv4(mappedAddress)) return isPrivateAddress(mappedAddress);
    const groups = mappedAddress.split(':');
    if (groups.length === 2 && groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) {
      const value = (Number.parseInt(groups[0]!, 16) << 16) | Number.parseInt(groups[1]!, 16);
      const ipv4 = [
        (value >>> 24) & 0xff,
        (value >>> 16) & 0xff,
        (value >>> 8) & 0xff,
        value & 0xff,
      ].join('.');
      return isPrivateAddress(ipv4);
    }
  }
  if (!net.isIPv6(normalized)) return true;
  // Only global unicast (2000::/3) is eligible. Exclude IETF assignments,
  // documentation space, and deprecated 6to4 even though they sit inside it.
  if (!/^[23]/.test(normalized)) return true;
  const secondGroup = Number.parseInt(normalized.split(':')[1] || '0', 16);
  return (
    (normalized.startsWith('2001:') && secondGroup <= 0x01ff) ||
    normalized === '2001:db8::' ||
    normalized.startsWith('2001:db8:') ||
    normalized === '2002::' ||
    normalized.startsWith('2002:')
  );
}

export interface ValidatedRemoteAddress {
  address: string;
  family: 4 | 6;
}

type RemoteDnsLookup = (hostname: string) => Promise<ValidatedRemoteAddress[]>;
export type RemoteUrlFetcher = (url: URL) => Promise<Response>;
export type PinnedRemoteTransport = (
  url: URL,
  pinned: ValidatedRemoteAddress,
) => Promise<Response>;

export function createPinnedLookup(pinned: ValidatedRemoteAddress): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) {
      callback(null, [{ address: pinned.address, family: pinned.family }]);
      return;
    }
    callback(null, pinned.address, pinned.family);
  };
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await mapper(items[index]!, index);
    }
  };
  const workerCount = Math.min(items.length, Math.max(1, Math.floor(limit)));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

async function validateRemoteUrl(
  url: URL,
  lookup: RemoteDnsLookup,
): Promise<ValidatedRemoteAddress> {
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new AppError(400, 'invalid_url', '只允许 HTTP 或 HTTPS 图片地址');
  }
  if (url.username || url.password) {
    throw new AppError(400, 'invalid_url', '图片地址不能包含用户名或密码');
  }
  const addresses = await lookup(url.hostname);
  if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new AppError(400, 'private_url', '不允许访问本机或内网地址');
  }
  const selected = addresses[0]!;
  return { address: selected.address, family: selected.family === 6 ? 6 : 4 };
}

async function fetchPinnedRemoteUrl(
  url: URL,
  pinned: ValidatedRemoteAddress,
): Promise<Response> {
  const signal = AbortSignal.timeout(20_000);
  const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      method: 'GET',
      headers: {
        'accept-encoding': 'identity',
        'user-agent': 'imgbed/2.0',
      },
      signal,
      // Connect to the address that was checked above. TLS still uses the
      // original URL hostname for SNI and certificate verification.
      lookup: createPinnedLookup(pinned),
    }, resolve);
    request.once('error', reject);
    request.end();
  });
  const headers = new Headers();
  for (let index = 0; index < response.rawHeaders.length; index += 2) {
    headers.append(response.rawHeaders[index]!, response.rawHeaders[index + 1]!);
  }
  const status = response.statusCode || 500;
  const hasNoBody = [101, 204, 205, 304].includes(status);
  return new Response(
    hasNoBody ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>,
    { status, statusText: response.statusMessage, headers },
  );
}

/**
 * Builds the URL-import boundary used by ImageService. Production uses the
 * default DNS lookup and pinned core-HTTP transport; tests can substitute only
 * the network edge while retaining protocol and address-classification checks.
 */
export function createValidatedRemoteUrlFetcher(options: {
  lookup?: RemoteDnsLookup;
  transport?: PinnedRemoteTransport;
} = {}): RemoteUrlFetcher {
  const lookup = options.lookup || (async (hostname: string) => {
    const addresses = await dns.lookup(hostname, { all: true });
    return addresses.map(({ address, family }) => ({
      address,
      family: family === 6 ? 6 : 4,
    }));
  });
  const transport = options.transport || fetchPinnedRemoteUrl;
  return async (url: URL) => transport(url, await validateRemoteUrl(url, lookup));
}

export async function readLimitedBody(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > maxBytes) {
    if (response.body) await response.body.cancel().catch(() => undefined);
    throw new AppError(413, 'file_too_large', '远程图片超过大小限制');
  }
  if (!response.body) throw new AppError(400, 'empty_remote_file', '远程地址没有返回内容');
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new AppError(413, 'file_too_large', '远程图片超过大小限制');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export class ImageService {
  private readonly thumbnailJobs = new Map<string, Promise<string>>();
  private readonly storage: StorageService;

  constructor(
    private readonly db: Database.Database,
    private readonly appConfig: AppConfig,
    private readonly remoteUrlFetcher: RemoteUrlFetcher = createValidatedRemoteUrlFetcher(),
  ) {
    fs.mkdirSync(this.appConfig.uploadDir, { recursive: true });
    fs.mkdirSync(this.appConfig.thumbnailDir, { recursive: true });
    this.storage = new StorageService(this.db, this.appConfig);
  }

  private thumbnailPath(id: string): string {
    return path.join(this.appConfig.thumbnailDir, `${id}.webp`);
  }

  private isWithin(root: string, candidate: string): boolean {
    const relative = path.relative(root, candidate);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  }

  private async stageThumbnail(id: string): Promise<StagedLocalFile | undefined> {
    const root = path.resolve(this.appConfig.thumbnailDir);
    const originalPath = path.resolve(this.thumbnailPath(id));
    if (!this.isWithin(root, originalPath) || originalPath === root) {
      throw new AppError(500, 'invalid_thumbnail_path', '缩略图路径超出预期目录');
    }
    const stagedPath = path.join(root, '.imgbed-delete-staging', id, 'thumbnail.webp');
    if (fs.existsSync(stagedPath) && !fs.existsSync(originalPath)) {
      const stagedStat = await fs.promises.lstat(stagedPath);
      if (!stagedStat.isFile() || stagedStat.isSymbolicLink()) {
        throw new AppError(500, 'invalid_thumbnail_path', '缩略图暂存路径不是预期的普通文件');
      }
      return { originalPath, stagedPath };
    }
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(originalPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new AppError(500, 'invalid_thumbnail_path', '缩略图路径不是预期的普通文件');
    }
    const [realRoot, realFile] = await Promise.all([
      fs.promises.realpath(root),
      fs.promises.realpath(originalPath),
    ]);
    if (!this.isWithin(realRoot, realFile)) {
      throw new AppError(500, 'invalid_thumbnail_path', '缩略图真实路径超出预期目录');
    }
    await fs.promises.mkdir(path.dirname(stagedPath), { recursive: true });
    await fs.promises.rename(originalPath, stagedPath);
    return { originalPath, stagedPath };
  }

  private async restoreStagedFile(file: StagedLocalFile | undefined): Promise<void> {
    if (!file || !fs.existsSync(file.stagedPath)) return;
    if (fs.existsSync(file.originalPath)) {
      throw new AppError(500, 'delete_restore_conflict', '删除恢复目标已存在');
    }
    await fs.promises.mkdir(path.dirname(file.originalPath), { recursive: true });
    await fs.promises.rename(file.stagedPath, file.originalPath);
  }

  private async createThumbnail(row: ImageRow): Promise<string> {
    const destination = this.thumbnailPath(row.id);
    if (fs.existsSync(destination)) return destination;
    const existing = this.thumbnailJobs.get(row.id);
    if (existing) return existing;
    const job = (async () => {
      const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
      try {
        await sharp(await this.storage.read(row.storage_strategy_id, row.relative_path), {
          failOn: 'none',
          limitInputPixels: this.appConfig.maxPixels,
        })
          .rotate()
          .resize({
            width: this.appConfig.thumbnailWidth,
            height: this.appConfig.thumbnailWidth,
            fit: 'inside',
            withoutEnlargement: true,
          })
          .webp({
            quality: this.appConfig.thumbnailQuality,
            effort: 4,
            smartSubsample: true,
          })
          .toFile(temporary);
        await fs.promises.rename(temporary, destination);
        return destination;
      } finally {
        await fs.promises.unlink(temporary).catch(() => undefined);
        this.thumbnailJobs.delete(row.id);
      }
    })();
    this.thumbnailJobs.set(row.id, job);
    return job;
  }

  async thumbnailForPublicFile(
    file: string,
  ): Promise<{ row: ImageRow; absolutePath: string } | undefined> {
    const match = /^([0-9a-f-]{16,64})\.webp$/i.exec(file);
    if (!match?.[1]) return undefined;
    const row = this.get(match[1]);
    if (!row) return undefined;
    if (row.archived) return { row, absolutePath: this.thumbnailPath(row.id) };
    return { row, absolutePath: await this.createThumbnail(row) };
  }

  private ensureMetadata(row: ImageRow): ImageRow {
    if (row.width !== null && row.height !== null) return row;
    if (row.storage_strategy_id !== 'local') return row;
    const absolutePath = path.join(this.appConfig.uploadDir, row.relative_path);
    if (!fs.existsSync(absolutePath)) return row;
    try {
      const metadata = inspectImage(fs.readFileSync(absolutePath));
      const enriched = {
        ...row,
        width: metadata.width,
        height: metadata.height,
        has_exif: metadata.hasExif ? 1 : 0,
        has_gps: metadata.hasGps ? 1 : 0,
      };
      this.db
        .prepare(
          'UPDATE images SET width = ?, height = ?, has_exif = ?, has_gps = ? WHERE id = ?',
        )
        .run(enriched.width, enriched.height, enriched.has_exif, enriched.has_gps, row.id);
      return enriched;
    } catch {
      return row;
    }
  }

  private tagsForImage(id: string): TagRow[] {
    return this.db
      .prepare(
        `SELECT tags.id, tags.name
         FROM tags JOIN image_tags ON image_tags.tag_id = tags.id
         WHERE image_tags.image_id = ? ORDER BY tags.name COLLATE NOCASE`,
      )
      .all(id) as TagRow[];
  }

  private albumsForImage(id: string): Array<{ id: string; name: string }> {
    return this.db
      .prepare(
        `SELECT albums.id, albums.name
         FROM albums JOIN album_images ON album_images.album_id = albums.id
         WHERE album_images.image_id = ? ORDER BY albums.name COLLATE NOCASE`,
      )
      .all(id) as Array<{ id: string; name: string }>;
  }

  toView(row: ImageRow, baseUrl: string, deduplicated?: boolean): ImageView {
    row = this.ensureMetadata(row);
    const url = `${baseUrl}/i/${row.id}.${row.extension}`;
    const thumbnailUrl = `${baseUrl}/t/${row.id}.webp`;
    const divisor =
      row.width && row.height ? greatestCommonDivisor(row.width, row.height) : null;
    return {
      id: row.id,
      name: row.original_name,
      url,
      thumbnailUrl,
      markdown: `![${row.original_name.replace(/[\[\]]/g, '')}](${url})`,
      html: `<img src="${url}" alt="${row.original_name.replace(/[<>"&]/g, '')}">`,
      bbcode: `[img]${url}[/img]`,
      mimeType: row.mime_type,
      size: row.size,
      width: row.width,
      height: row.height,
      aspectRatio:
        row.width && row.height && divisor
          ? `${row.width / divisor}:${row.height / divisor}`
          : null,
      sha256: row.sha256,
      hasExif: Boolean(row.has_exif),
      hasGps: Boolean(row.has_gps),
      tags: this.tagsForImage(row.id),
      albums: this.albumsForImage(row.id),
      archived: Boolean(row.archived),
      createdAt: new Date(row.created_at).toISOString(),
      ...(deduplicated === undefined ? {} : { deduplicated }),
    };
  }

  get(id: string): ImageRow | undefined {
    return this.db.prepare('SELECT * FROM images WHERE id = ? AND deleting = 0').get(id) as
      | ImageRow
      | undefined;
  }

  private getIncludingDeleting(id: string): ImageRow | undefined {
    return this.db.prepare('SELECT * FROM images WHERE id = ?').get(id) as
      | ImageRow
      | undefined;
  }

  getMcpImage(id: string, baseUrl: string): McpImageDetail | undefined {
    const row = this.get(id);
    if (!row) return undefined;
    return {
      id: row.id,
      name: row.original_name,
      url: `${baseUrl}/i/${row.id}.${row.extension}`,
      tags: this.tagsForImage(row.id).map((tag) => tag.name),
    };
  }

  private semanticTerms(searchTerm: string): string[] {
    const normalized = searchTerm.toLowerCase();
    const pattern = `%${normalized}%`;
    const rows = this.db
      .prepare(
        `SELECT DISTINCT tag_index.id
         FROM tag_index
         LEFT JOIN tag_index_aliases ON tag_index_aliases.index_id = tag_index.id
         WHERE LOWER(tag_index.tag) LIKE ?
            OR LOWER(tag_index_aliases.alias) LIKE ?
            OR ? LIKE '%' || LOWER(tag_index.tag) || '%'
            OR ? LIKE '%' || LOWER(tag_index_aliases.alias) || '%'`,
      )
      .all(pattern, pattern, normalized, normalized) as Array<{ id: string }>;
    if (!rows.length) return [];
    const ids = rows.map((row) => row.id);
    const placeholders = ids.map(() => '?').join(', ');
    const terms = this.db
      .prepare(
        `SELECT tag AS term FROM tag_index WHERE id IN (${placeholders})
         UNION
         SELECT alias AS term FROM tag_index_aliases WHERE index_id IN (${placeholders})`,
      )
      .all(...ids, ...ids) as Array<{ term: string }>;
    return terms.map((row) => row.term.toLowerCase());
  }

  listMcpIndex(options: {
    query?: string;
    page?: number;
    pageSize?: number;
  }): McpImageIndex {
    const page = Math.max(1, Math.floor(options.page || 1));
    const pageSize = Math.min(100, Math.max(1, Math.floor(options.pageSize || 20)));
    const where: string[] = [];
    const params: string[] = [];
    const searchTerms = (options.query || '').trim().split(/\s+/).filter(Boolean).slice(0, 8);
    for (const searchTerm of searchTerms) {
      const normalized = searchTerm.toLowerCase();
      const expanded = [...new Set(this.semanticTerms(normalized))];
      const tagChecks = ['LOWER(tags.name) LIKE ?'];
      const termParams = [`%${normalized}%`];
      if (expanded.length) {
        tagChecks.push(`LOWER(tags.name) IN (${expanded.map(() => '?').join(', ')})`);
        termParams.push(...expanded);
      }
      where.push(
        `(LOWER(images.original_name) LIKE ?
          OR EXISTS (
            SELECT 1 FROM image_tags
            JOIN tags ON tags.id = image_tags.tag_id
            WHERE image_tags.image_id = images.id
              AND (${tagChecks.join(' OR ')})
          ))`,
      );
      params.push(`%${normalized}%`, ...termParams);
    }
    where.unshift('deleting = 0');
    const clause = `WHERE ${where.join(' AND ')}`;
    const total = (
      this.db.prepare(`SELECT COUNT(*) AS count FROM images ${clause}`).get(...params) as {
        count: number;
      }
    ).count;
    const rows = this.db
      .prepare(
        `SELECT images.id, images.original_name
         FROM images ${clause}
         ORDER BY images.created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, (page - 1) * pageSize) as Array<{
        id: string;
        original_name: string;
      }>;
    return {
      items: rows.map((row) => ({
        id: row.id,
        name: row.original_name,
        tags: this.tagsForImage(row.id).map((tag) => tag.name),
      })),
      page,
      pageSize,
      total,
    };
  }

  maintainImageIndex(
    tagValue: string,
    aliasValues: string[],
    removeAliasValues: string[] = [],
  ): SemanticTagIndex {
    const tag = cleanLabel(tagValue, 40);
    const aliases = new Map<string, string>();
    for (const value of aliasValues) {
      const alias = cleanLabel(value, 40);
      if (alias.toLowerCase() !== tag.toLowerCase()) aliases.set(alias.toLowerCase(), alias);
    }
    const removals = new Map<string, string>();
    for (const value of removeAliasValues) {
      const alias = cleanLabel(value, 40);
      removals.set(alias.toLowerCase(), alias);
    }
    if (aliases.size > 50 || removals.size > 50) {
      throw new AppError(400, 'too_many_aliases', '一次最多维护 50 个标签别名');
    }
    let indexId = '';
    this.db.transaction(() => {
      const existing = this.db
        .prepare('SELECT id FROM tag_index WHERE tag = ? COLLATE NOCASE')
        .get(tag) as { id: string } | undefined;
      indexId = existing?.id || crypto.randomUUID();
      if (!existing) {
        this.db
          .prepare(
            'INSERT INTO tag_index (id, tag, created_at, updated_at) VALUES (?, ?, ?, ?)',
          )
          .run(indexId, tag, Date.now(), Date.now());
      }
      for (const alias of removals.values()) {
        this.db
          .prepare(
            'DELETE FROM tag_index_aliases WHERE index_id = ? AND alias = ? COLLATE NOCASE',
          )
          .run(indexId, alias);
      }
      for (const alias of aliases.values()) {
        this.db
          .prepare('DELETE FROM tag_index_aliases WHERE alias = ? COLLATE NOCASE')
          .run(alias);
        this.db
          .prepare(
            'INSERT INTO tag_index_aliases (index_id, alias, created_at) VALUES (?, ?, ?)',
          )
          .run(indexId, alias, Date.now());
      }
      this.db.prepare('UPDATE tag_index SET updated_at = ? WHERE id = ?').run(Date.now(), indexId);
    })();
    const row = this.db
      .prepare('SELECT tag FROM tag_index WHERE id = ?')
      .get(indexId) as { tag: string };
    const storedAliases = this.db
      .prepare(
        'SELECT alias FROM tag_index_aliases WHERE index_id = ? ORDER BY alias COLLATE NOCASE',
      )
      .all(indexId) as Array<{ alias: string }>;
    return { tag: row.tag, aliases: storedAliases.map((entry) => entry.alias) };
  }

  getByPublicFile(file: string): ImageRow | undefined {
    const parsed = parsePublicFile(file);
    if (!parsed) return undefined;
    const row = this.get(parsed.id);
    return row && row.extension === parsed.extension ? row : undefined;
  }

  isDeletedPublicFile(file: string): boolean {
    const parsed = parsePublicFile(file);
    if (!parsed) return false;
    const row = this.db
      .prepare('SELECT * FROM deleted_images WHERE id = ? AND extension = ?')
      .get(parsed.id, parsed.extension) as DeletedImageRow | undefined;
    return Boolean(row);
  }

  isDeletedImageId(id: string): boolean {
    return Boolean(
      this.db.prepare('SELECT 1 FROM deleted_images WHERE id = ?').get(id),
    );
  }

  list(
    baseUrl: string,
    options: ImageListOptions,
  ): ImageList {
    const page = Math.max(1, Math.floor(options.page || 1));
    const pageSize = Math.min(100, Math.max(1, Math.floor(options.pageSize || 30)));
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (typeof options.archived === 'boolean') {
      where.push('archived = ?');
      params.push(options.archived ? 1 : 0);
    }
    const syntax = parseQuerySyntax(options.query);
    const types = [...new Set([...(options.types || []), ...syntax.types])]
      .map((type) => type.toLowerCase().replace('jpeg', 'jpg'))
      .filter((type) => /^[a-z0-9]+$/.test(type));
    if (syntax.text) {
      where.push('LOWER(original_name) LIKE ?');
      params.push(`%${syntax.text.toLowerCase()}%`);
    }
    if (types.length) {
      where.push(`extension IN (${types.map(() => '?').join(', ')})`);
      params.push(...types);
    }
    const dateFrom = options.dateFrom ?? syntax.dateFrom;
    const dateTo = options.dateTo ?? syntax.dateTo;
    const minSize = options.minSize ?? syntax.minSize;
    const maxSize = options.maxSize ?? syntax.maxSize;
    if (dateFrom !== undefined) {
      where.push('created_at >= ?');
      params.push(dateFrom);
    }
    if (dateTo !== undefined) {
      where.push('created_at < ?');
      params.push(dateTo);
    }
    if (minSize !== undefined) {
      where.push('size >= ?');
      params.push(minSize);
    }
    if (maxSize !== undefined) {
      where.push('size <= ?');
      params.push(maxSize);
    }
    if (options.albumId) {
      where.push(
        'EXISTS (SELECT 1 FROM album_images WHERE album_images.image_id = images.id AND album_images.album_id = ?)',
      );
      params.push(options.albumId);
    }
    const tags = [...new Set([...(options.tag ? [options.tag.toLowerCase()] : []), ...syntax.tags])];
    for (const tag of tags) {
      where.push(
        `EXISTS (
          SELECT 1 FROM image_tags
          JOIN tags ON tags.id = image_tags.tag_id
          WHERE image_tags.image_id = images.id AND LOWER(tags.name) = ?
        )`,
      );
      params.push(tag);
    }
    if (options.untagged) {
      where.push(
        'NOT EXISTS (SELECT 1 FROM image_tags WHERE image_tags.image_id = images.id)',
      );
    }
    where.unshift('images.deleting = 0');
    const clause = `WHERE ${where.join(' AND ')}`;
    const order = {
      newest: 'created_at DESC',
      oldest: 'created_at ASC',
      largest: 'size DESC, created_at DESC',
      smallest: 'size ASC, created_at DESC',
      name: 'original_name COLLATE NOCASE ASC',
    }[options.sort || 'newest'] || 'created_at DESC';
    const total = (
      this.db.prepare(`SELECT COUNT(*) AS count FROM images ${clause}`).get(...params) as {
        count: number;
      }
    ).count;
    const rows = this.db
      .prepare(
        `SELECT * FROM images ${clause}
         ORDER BY ${order}
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, (page - 1) * pageSize) as ImageRow[];
    return { items: rows.map((row) => this.toView(row, baseUrl)), page, pageSize, total };
  }

  stats(): { images: number; bytes: number; archived: number } {
    return this.db
      .prepare(
        `SELECT COUNT(*) AS images,
                COALESCE(SUM(size), 0) AS bytes,
                COALESCE(SUM(archived), 0) AS archived
         FROM images WHERE deleting = 0`,
      )
      .get() as { images: number; bytes: number; archived: number };
  }

  listStorageStrategies(): StorageStrategy[] {
    return this.storage.list();
  }

  createStorageStrategy(input: Parameters<StorageService['create']>[0]): StorageStrategy {
    return this.storage.create(input);
  }

  updateStorageStrategy(id: string, input: Parameters<StorageService['update']>[1]): StorageStrategy {
    return this.storage.update(id, input);
  }

  testStorageStrategy(id: string): Promise<void> {
    return this.storage.test(id);
  }

  async readImage(row: ImageRow): Promise<Buffer> {
    return this.storage.read(row.storage_strategy_id, row.relative_path);
  }

  async addBuffer(buffer: Buffer, originalName: string, baseUrl: string): Promise<ImageView> {
    if (!buffer.length) throw new AppError(400, 'empty_file', '图片文件为空');
    if (buffer.length > this.appConfig.maxFileBytes) {
      throw new AppError(413, 'file_too_large', '图片超过大小限制');
    }
    const detected = inspectImage(buffer);
    if (
      detected.width &&
      detected.height &&
      detected.width * detected.height > this.appConfig.maxPixels
    ) {
      throw new AppError(
        413,
        'image_dimensions_too_large',
        `图片像素总数超过 ${this.appConfig.maxPixels.toLocaleString('zh-CN')} 限制`,
      );
    }
    const hash = crypto.createHash('sha256').update(buffer).digest('hex');
    const strategy = this.storage.defaultStrategy();
    const duplicate = this.db
      .prepare('SELECT * FROM images WHERE sha256 = ? AND storage_strategy_id = ? AND deleting = 0 LIMIT 1')
      .get(hash, strategy.id) as ImageRow | undefined;
    if (duplicate && await this.storage.exists(duplicate.storage_strategy_id, duplicate.relative_path)) {
      return this.toView(duplicate, baseUrl, true);
    }

    const id = crypto.randomUUID();
    const now = new Date();
    const relativeDir = path.posix.join(
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
    );
    // Storage keys are persisted and shared with object stores and remote
    // filesystems, so they must not depend on the host operating system.
    const relativePath = path.posix.join(relativeDir, `${id}.${detected.extension}`);
    await this.storage.write(strategy.id, relativePath, buffer, detected.mimeType);

    const row: ImageRow = {
      id,
      original_name: cleanName(originalName),
      relative_path: relativePath,
      extension: detected.extension,
      mime_type: detected.mimeType,
      size: buffer.length,
      sha256: hash,
      width: detected.width,
      height: detected.height,
      has_exif: detected.hasExif ? 1 : 0,
      has_gps: detected.hasGps ? 1 : 0,
      archived: 0,
      deleting: 0,
      created_at: Date.now(),
      storage_strategy_id: strategy.id,
    };
    try {
      this.db
        .prepare(
          `INSERT INTO images
           (id, original_name, relative_path, extension, mime_type, size, sha256,
            width, height, has_exif, has_gps, archived, deleting, created_at, storage_strategy_id)
           VALUES (@id, @original_name, @relative_path, @extension, @mime_type, @size, @sha256,
                   @width, @height, @has_exif, @has_gps, @archived, @deleting, @created_at, @storage_strategy_id)`,
        )
        .run(row);
    } catch (error) {
      await this.storage.remove(strategy.id, relativePath).catch(() => undefined);
      throw error;
    }
    await this.createThumbnail(row).catch(() => undefined);
    return this.toView(row, baseUrl, false);
  }

  async addFromBase64(
    data: string,
    originalName: string,
    baseUrl: string,
  ): Promise<ImageView> {
    const payload = data.includes(',') ? data.slice(data.indexOf(',') + 1) : data;
    if (!/^[a-zA-Z0-9+/]*={0,2}$/.test(payload.replace(/\s/g, ''))) {
      throw new AppError(400, 'invalid_base64', '图片 Base64 格式无效');
    }
    return this.addBuffer(Buffer.from(payload, 'base64'), originalName, baseUrl);
  }

  async addFromUrl(source: string, originalName: string | undefined, baseUrl: string): Promise<ImageView> {
    let current: URL;
    try {
      current = new URL(source);
    } catch {
      throw new AppError(400, 'invalid_url', '图片地址格式无效');
    }
    for (let redirect = 0; redirect <= 3; redirect += 1) {
      const response = await this.remoteUrlFetcher(current);
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel();
        if (!location || redirect === 3) {
          throw new AppError(400, 'too_many_redirects', '远程图片重定向次数过多');
        }
        current = new URL(location, current);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new AppError(400, 'remote_fetch_failed', `远程地址返回 HTTP ${response.status}`);
      }
      const buffer = await readLimitedBody(response, this.appConfig.maxFileBytes);
      const name = originalName === undefined
        ? safeRemoteFilename(current) || 'remote-image'
        : originalName;
      return this.addBuffer(buffer, name, baseUrl);
    }
    throw new AppError(400, 'remote_fetch_failed', '无法下载远程图片');
  }

  update(
    id: string,
    patch: { name?: string; archived?: boolean },
    baseUrl: string,
  ): ImageView {
    const current = this.get(id);
    if (!current) throw new AppError(404, 'not_found', '图片不存在');
    const name = patch.name === undefined ? current.original_name : cleanName(patch.name);
    const archived = patch.archived === undefined ? current.archived : patch.archived ? 1 : 0;
    this.db
      .prepare('UPDATE images SET original_name = ?, archived = ? WHERE id = ?')
      .run(name, archived, id);
    return this.toView({ ...current, original_name: name, archived }, baseUrl);
  }

  batchUpdate(
    ids: string[],
    patch: { archived?: boolean },
    baseUrl: string,
  ): { images: ImageView[]; missing: string[] } {
    const unique = [...new Set(ids)].slice(0, 100);
    const images: ImageView[] = [];
    const missing: string[] = [];
    this.db.transaction(() => {
      for (const id of unique) {
        const row = this.get(id);
        if (!row) {
          missing.push(id);
          continue;
        }
        const archived = patch.archived === undefined ? row.archived : patch.archived ? 1 : 0;
        this.db.prepare('UPDATE images SET archived = ? WHERE id = ?').run(archived, id);
        images.push(this.toView({ ...row, archived }, baseUrl));
      }
    })();
    return { images, missing };
  }

  listTags(): Array<{ id: string; name: string; count: number }> {
    return this.db
      .prepare(
        `SELECT tags.id, tags.name, COUNT(image_tags.image_id) AS count
         FROM tags LEFT JOIN image_tags ON image_tags.tag_id = tags.id
         GROUP BY tags.id ORDER BY tags.name COLLATE NOCASE`,
      )
      .all() as Array<{ id: string; name: string; count: number }>;
  }

  listAlbums(): Array<{
    id: string;
    name: string;
    description: string;
    createdAt: string;
    count: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT albums.*, COUNT(album_images.image_id) AS count
         FROM albums LEFT JOIN album_images ON album_images.album_id = albums.id
         GROUP BY albums.id ORDER BY albums.name COLLATE NOCASE`,
      )
      .all() as AlbumRow[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      createdAt: new Date(row.created_at).toISOString(),
      count: row.count || 0,
    }));
  }

  createAlbum(name: string, description = ''): ReturnType<ImageService['listAlbums']>[number] {
    const id = crypto.randomUUID();
    try {
      this.db
        .prepare('INSERT INTO albums (id, name, description, created_at) VALUES (?, ?, ?, ?)')
        .run(id, cleanLabel(name), description.trim().slice(0, 500), Date.now());
    } catch (error) {
      if (String(error).includes('UNIQUE')) {
        throw new AppError(409, 'album_exists', '同名相册已经存在');
      }
      throw error;
    }
    return this.listAlbums().find((album) => album.id === id)!;
  }

  updateAlbum(
    id: string,
    patch: { name?: string; description?: string },
  ): ReturnType<ImageService['listAlbums']>[number] {
    const current = this.db.prepare('SELECT * FROM albums WHERE id = ?').get(id) as
      | AlbumRow
      | undefined;
    if (!current) throw new AppError(404, 'not_found', '相册不存在');
    try {
      this.db
        .prepare('UPDATE albums SET name = ?, description = ? WHERE id = ?')
        .run(
          patch.name === undefined ? current.name : cleanLabel(patch.name),
          patch.description === undefined
            ? current.description
            : patch.description.trim().slice(0, 500),
          id,
        );
    } catch (error) {
      if (String(error).includes('UNIQUE')) {
        throw new AppError(409, 'album_exists', '同名相册已经存在');
      }
      throw error;
    }
    return this.listAlbums().find((album) => album.id === id)!;
  }

  deleteAlbum(id: string): void {
    const result = this.db.prepare('DELETE FROM albums WHERE id = ?').run(id);
    if (!result.changes) throw new AppError(404, 'not_found', '相册不存在');
  }

  setImageOrganization(
    id: string,
    tags: string[],
    albumIds: string[],
    baseUrl: string,
  ): ImageView {
    const row = this.get(id);
    if (!row) throw new AppError(404, 'not_found', '图片不存在');
    const normalizedNames = new Map<string, string>();
    for (const value of tags) {
      const name = cleanLabel(value, 40);
      normalizedNames.set(name.toLowerCase(), name);
    }
    const names = [...normalizedNames.values()].slice(0, 20);
    const albums = [...new Set(albumIds)].slice(0, 20);
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM image_tags WHERE image_id = ?').run(id);
      for (const name of names) {
        let tag = this.db.prepare('SELECT id, name FROM tags WHERE name = ? COLLATE NOCASE').get(name) as
          | TagRow
          | undefined;
        if (!tag) {
          tag = { id: crypto.randomUUID(), name };
          this.db
            .prepare('INSERT INTO tags (id, name, created_at) VALUES (?, ?, ?)')
            .run(tag.id, tag.name, Date.now());
        }
        this.db
          .prepare('INSERT OR IGNORE INTO image_tags (image_id, tag_id) VALUES (?, ?)')
          .run(id, tag.id);
      }
      this.db.prepare('DELETE FROM album_images WHERE image_id = ?').run(id);
      for (const albumId of albums) {
        const album = this.db.prepare('SELECT id FROM albums WHERE id = ?').get(albumId);
        if (!album) throw new AppError(400, 'invalid_album', '包含不存在的相册');
        this.db
          .prepare(
            'INSERT OR IGNORE INTO album_images (album_id, image_id, added_at) VALUES (?, ?, ?)',
          )
          .run(albumId, id, Date.now());
      }
      this.db
        .prepare('DELETE FROM tags WHERE NOT EXISTS (SELECT 1 FROM image_tags WHERE tag_id = tags.id)')
        .run();
    })();
    return this.toView(row, baseUrl);
  }

  async auditStorage(): Promise<StorageAudit> {
    await this.recoverPendingDeletions();
    const rows = this.db.prepare('SELECT * FROM images WHERE deleting = 0').all() as ImageRow[];
    const availability = await mapWithConcurrency(rows, 6, async (row) => ({
      row,
      exists: await this.storage.exists(row.storage_strategy_id, row.relative_path).catch(() => false),
    }));
    const missingFiles = availability
      .filter(({ exists }) => !exists)
      .map(({ row }) => ({ id: row.id, path: row.relative_path, name: row.original_name }));
    const expectedByStrategy = new Map<string, Set<string>>();
    for (const row of rows) {
      const expected = expectedByStrategy.get(row.storage_strategy_id) || new Set<string>();
      expected.add(path.normalize(row.relative_path));
      expectedByStrategy.set(row.storage_strategy_id, expected);
    }
    const orphanFiles: string[] = [];
    for (const { id, root } of this.storage.localRoots()) {
      const actual: string[] = [];
      const walk = (directory: string) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const absolute = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(absolute);
          else if (entry.isFile()) actual.push(path.relative(root, absolute));
        }
      };
      if (fs.existsSync(root)) walk(root);
      const expected = expectedByStrategy.get(id) || new Set<string>();
      orphanFiles.push(...actual
        .filter((file) => !expected.has(path.normalize(file)))
        .map((file) => (id === 'local' ? file : `${id}:${file}`)));
    }
    const disk = fs.statfsSync(this.appConfig.uploadDir);
    const total = disk.bsize * disk.blocks;
    const free = disk.bsize * disk.bavail;
    return {
      checkedAt: new Date().toISOString(),
      missingFiles,
      orphanFiles,
      healthy: missingFiles.length === 0 && orphanFiles.length === 0,
      disk: { total, free, used: total - free },
    };
  }

  async backupDatabase(destination: string): Promise<void> {
    await this.db.backup(destination);
    this.db
      .prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)')
      .run('last_database_backup_at', new Date().toISOString());
  }

  lastBackupAt(): string | null {
    const row = this.db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get('last_database_backup_at') as { value: string } | undefined;
    return row?.value || null;
  }

  createShare(
    baseUrl: string,
    input: {
      imageId?: string;
      albumId?: string;
      password?: string;
      expiresInHours?: number;
    },
  ): { id: string; url: string; expiresAt: string | null; passwordProtected: boolean } {
    const imageId = input.imageId || null;
    const albumId = input.albumId || null;
    if (Boolean(imageId) === Boolean(albumId)) {
      throw new AppError(400, 'invalid_share_target', '分享必须且只能指定一张图片或一个相册');
    }
    if (imageId && !this.get(imageId)) throw new AppError(404, 'not_found', '图片不存在');
    if (albumId && !this.db.prepare('SELECT id FROM albums WHERE id = ?').get(albumId)) {
      throw new AppError(404, 'not_found', '相册不存在');
    }
    const id = crypto.randomUUID();
    const token = crypto.randomBytes(24).toString('base64url');
    const password = input.password?.trim();
    const expiresAt =
      input.expiresInHours && input.expiresInHours > 0
        ? Date.now() + Math.min(input.expiresInHours, 24 * 365) * 3_600_000
        : null;
    this.db
      .prepare(
        `INSERT INTO shares
         (id, token, image_id, album_id, password_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        token,
        imageId,
        albumId,
        password ? hashPassword(password) : null,
        expiresAt,
        Date.now(),
      );
    return {
      id,
      url: `${baseUrl}/share/${token}`,
      expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
      passwordProtected: Boolean(password),
    };
  }

  private activeShare(token: string): ShareRow | undefined {
    const share = this.db.prepare('SELECT * FROM shares WHERE token = ?').get(token) as
      | ShareRow
      | undefined;
    if (!share || (share.expires_at !== null && share.expires_at <= Date.now())) return undefined;
    return share;
  }

  private sharePasswordFingerprint(share: ShareRow): string {
    return crypto.createHash('sha256').update(share.password_hash || '').digest('base64url');
  }

  private shareCredentialKey(): Buffer {
    // This is a server-only signing key derived from configured administrator secrets.
    // The signed value is a narrowly scoped share credential, never an administrator token.
    return crypto.createHash('sha256').update(this.appConfig.tokens.join('\0')).digest();
  }

  private issueShareCredential(share: ShareRow): ShareAccessCredential {
    const expiresAt = Math.min(
      Date.now() + SHARE_ACCESS_MAX_AGE_MS,
      share.expires_at === null ? Number.MAX_SAFE_INTEGER : share.expires_at,
    );
    const payload = Buffer.from(JSON.stringify({
      shareId: share.id,
      expiresAt,
      passwordFingerprint: this.sharePasswordFingerprint(share),
    })).toString('base64url');
    const signature = crypto.createHmac('sha256', this.shareCredentialKey()).update(payload).digest('base64url');
    return { value: `${payload}.${signature}`, maxAgeMs: expiresAt - Date.now() };
  }

  private hasValidShareCredential(share: ShareRow, credential: string | undefined): boolean {
    if (!credential) return false;
    const [payload, signature, ...extra] = credential.split('.');
    if (!payload || !signature || extra.length) return false;
    const expected = crypto.createHmac('sha256', this.shareCredentialKey()).update(payload).digest('base64url');
    if (!safeEqualText(signature, expected)) return false;
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
        shareId?: unknown;
        expiresAt?: unknown;
        passwordFingerprint?: unknown;
      };
      return parsed.shareId === share.id &&
        typeof parsed.expiresAt === 'number' &&
        Number.isSafeInteger(parsed.expiresAt) &&
        parsed.expiresAt > Date.now() &&
        parsed.passwordFingerprint === this.sharePasswordFingerprint(share);
    } catch {
      return false;
    }
  }

  private opaqueMediaToken(shareId: string, imageId: string): string {
    this.db.prepare(
      `INSERT OR IGNORE INTO share_media_items (share_id, image_id, opaque_token, created_at)
       VALUES (?, ?, ?, ?)`,
    ).run(shareId, imageId, crypto.randomBytes(24).toString('base64url'), Date.now());
    return (this.db.prepare(
      'SELECT opaque_token FROM share_media_items WHERE share_id = ? AND image_id = ?',
    ).get(shareId, imageId) as { opaque_token: string }).opaque_token;
  }

  private toShareView(row: ImageRow, share: ShareRow, baseUrl: string): ShareImageView {
    row = this.ensureMetadata(row);
    const opaqueToken = this.opaqueMediaToken(share.id, row.id);
    const prefix = `${baseUrl}/api/public/shares/${encodeURIComponent(share.token)}/media/${opaqueToken}`;
    const originalUrl = `${prefix}/original`;
    return {
      name: row.original_name,
      mimeType: row.mime_type,
      size: row.size,
      width: row.width,
      height: row.height,
      url: originalUrl,
      originalUrl,
      thumbnailUrl: `${prefix}/thumbnail`,
    };
  }

  resolveShare(
    token: string,
    password: string | undefined,
    baseUrl: string,
  ): ResolvedShare {
    const share = this.activeShare(token);
    if (!share) throw new AppError(404, 'share_not_found', '分享不存在或已经过期');
    const expiresAt = share.expires_at ? new Date(share.expires_at).toISOString() : null;
    if (share.password_hash && (!password || !verifyPassword(password, share.password_hash))) {
      return { share: { requiresPassword: true, expiresAt } };
    }
    const credential = this.issueShareCredential(share);
    if (share.image_id) {
      const row = this.get(share.image_id);
      if (!row || row.archived) throw new AppError(404, 'share_not_found', '分享内容不可用');
      return {
        credential,
        share: { requiresPassword: false, expiresAt, image: this.toShareView(row, share, baseUrl) },
      };
    }
    const album = this.db.prepare('SELECT * FROM albums WHERE id = ?').get(share.album_id) as
      | AlbumRow
      | undefined;
    if (!album) throw new AppError(404, 'share_not_found', '分享内容不可用');
    const rows = this.db
      .prepare(
        `SELECT images.* FROM images
         JOIN album_images ON album_images.image_id = images.id
         WHERE album_images.album_id = ? AND images.archived = 0 AND images.deleting = 0
         ORDER BY album_images.added_at DESC`,
      )
      .all(album.id) as ImageRow[];
    return {
      credential,
      share: {
        requiresPassword: false,
        expiresAt,
        album: {
          id: album.id,
          name: album.name,
          description: album.description,
          images: rows.map((row) => this.toShareView(row, share, baseUrl)),
        },
      },
    };
  }

  private rowForShareMedia(share: ShareRow, opaqueToken: string): ImageRow | undefined {
    const item = this.db.prepare(
      'SELECT image_id FROM share_media_items WHERE share_id = ? AND opaque_token = ?',
    ).get(share.id, opaqueToken) as { image_id: string } | undefined;
    if (!item) return undefined;
    const row = this.get(item.image_id);
    if (!row || row.archived) return undefined;
    if (share.image_id) return share.image_id === row.id ? row : undefined;
    const membership = this.db.prepare(
      'SELECT 1 FROM album_images WHERE album_id = ? AND image_id = ?',
    ).get(share.album_id, row.id);
    return membership ? row : undefined;
  }

  private authorizedShareMedia(token: string, opaqueToken: string, credential: string | undefined): ImageRow {
    const share = this.activeShare(token);
    if (!share || !this.hasValidShareCredential(share, credential)) {
      throw new AppError(401, 'share_access_required', '需要有效的分享访问凭证');
    }
    const row = this.rowForShareMedia(share, opaqueToken);
    if (!row) throw new AppError(404, 'share_media_not_found', '分享媒体不存在或已不可用');
    return row;
  }

  async originalForShareMedia(
    token: string,
    opaqueToken: string,
    credential: string | undefined,
  ): Promise<{ row: ImageRow; content: Buffer }> {
    const row = this.authorizedShareMedia(token, opaqueToken, credential);
    return { row, content: await this.readImage(row) };
  }

  async thumbnailForShareMedia(
    token: string,
    opaqueToken: string,
    credential: string | undefined,
  ): Promise<{ row: ImageRow; absolutePath: string }> {
    const row = this.authorizedShareMedia(token, opaqueToken, credential);
    return { row, absolutePath: await this.createThumbnail(row) };
  }

  listShares(baseUrl: string): Array<{
    id: string;
    url: string;
    targetName: string;
    expiresAt: string | null;
    passwordProtected: boolean;
  }> {
    const rows = this.db
      .prepare(
        `SELECT shares.*, images.original_name AS image_name, albums.name AS album_name
         FROM shares
         LEFT JOIN images ON images.id = shares.image_id
         LEFT JOIN albums ON albums.id = shares.album_id
         WHERE shares.expires_at IS NULL OR shares.expires_at > ?
         ORDER BY shares.created_at DESC`,
      )
      .all(Date.now()) as Array<{
        id: string;
        token: string;
        image_name: string | null;
        album_name: string | null;
        expires_at: number | null;
        password_hash: string | null;
      }>;
    return rows.map((row) => ({
      id: row.id,
      url: `${baseUrl}/share/${row.token}`,
      targetName: row.image_name || row.album_name || '已删除内容',
      expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
      passwordProtected: Boolean(row.password_hash),
    }));
  }

  revokeShare(id: string): void {
    const result = this.db.prepare('DELETE FROM shares WHERE id = ?').run(id);
    if (!result.changes) throw new AppError(404, 'not_found', '分享不存在');
  }

  private deletionJob(id: string): DeletionJobRow | undefined {
    return this.db.prepare('SELECT * FROM deletion_jobs WHERE image_id = ?').get(id) as
      | DeletionJobRow
      | undefined;
  }

  private commitDeletion(row: ImageRow): void {
    this.db.transaction(() => {
      const current = this.getIncludingDeleting(row.id);
      if (current) {
        if (!current.deleting) throw new AppError(409, 'delete_cancelled', '图片删除状态已改变');
        this.db
          .prepare(
            `INSERT OR REPLACE INTO deleted_images (id, extension, deleted_at)
             VALUES (?, ?, ?)`,
          )
          .run(row.id, row.extension, Date.now());
        this.db.prepare('DELETE FROM images WHERE id = ? AND deleting = 1').run(row.id);
      }
      this.db
        .prepare("UPDATE deletion_jobs SET state = 'committed', last_error = NULL, updated_at = ? WHERE image_id = ?")
        .run(Date.now(), row.id);
    })();
  }

  private async cleanupDeletionJob(job: DeletionJobRow): Promise<void> {
    const allowedRoots = [
      path.join(path.resolve(this.appConfig.thumbnailDir), '.imgbed-delete-staging'),
      ...this.storage.localRoots().map(({ root }) =>
        path.join(path.resolve(root), '.imgbed-delete-staging')),
    ];
    for (const candidate of [job.staged_original_path, job.staged_thumbnail_path]) {
      if (!candidate) continue;
      const resolved = path.resolve(candidate);
      if (!allowedRoots.some((root) => this.isWithin(root, resolved) && resolved !== root)) {
        throw new AppError(500, 'invalid_delete_staging_path', '删除暂存文件超出预期目录');
      }
      await fs.promises.unlink(resolved).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      await fs.promises.rmdir(path.dirname(resolved)).catch(() => undefined);
      await fs.promises.rmdir(path.dirname(path.dirname(resolved))).catch(() => undefined);
    }
    this.db.prepare('DELETE FROM deletion_jobs WHERE image_id = ?').run(job.image_id);
  }

  private recordDeletionError(id: string, error: unknown): void {
    this.db
      .prepare('UPDATE deletion_jobs SET last_error = ?, updated_at = ? WHERE image_id = ?')
      .run(String(error), Date.now(), id);
  }

  private resetFailedLocalDeletion(id: string): void {
    this.db.transaction(() => {
      this.db.prepare('UPDATE images SET deleting = 0 WHERE id = ?').run(id);
      this.db.prepare('DELETE FROM deletion_jobs WHERE image_id = ?').run(id);
    })();
  }

  private async executePreparedDeletion(row: ImageRow): Promise<void> {
    const references = this.db.prepare(
      'SELECT COUNT(*) AS count FROM images WHERE storage_strategy_id = ? AND relative_path = ? AND id != ? AND deleting = 0',
    ).get(row.storage_strategy_id, row.relative_path, row.id) as { count: number };
    if (!this.storage.isLocal(row.storage_strategy_id)) {
      this.db
        .prepare("UPDATE deletion_jobs SET state = 'deleting', updated_at = ? WHERE image_id = ?")
        .run(Date.now(), row.id);
      if (!references.count) {
        try {
          await this.storage.remove(row.storage_strategy_id, row.relative_path);
        } catch (error) {
          const absent = await this.storage.exists(row.storage_strategy_id, row.relative_path).then(
            (exists) => !exists,
            () => false,
          );
          if (!absent) throw error;
        }
      }
      this.commitDeletion(row);
      return;
    }

    let original: StagedLocalFile | undefined;
    let thumbnail: StagedLocalFile | undefined;
    try {
      if (!references.count) {
        original = await this.storage.stageLocalDelete(row.storage_strategy_id, row.relative_path, row.id);
        if (original) {
          this.db.prepare(
            'UPDATE deletion_jobs SET staged_original_path = ?, updated_at = ? WHERE image_id = ?',
          ).run(original.stagedPath, Date.now(), row.id);
        }
      }
      thumbnail = await this.stageThumbnail(row.id);
      if (thumbnail) {
        this.db.prepare(
          "UPDATE deletion_jobs SET staged_thumbnail_path = ?, state = 'staged', updated_at = ? WHERE image_id = ?",
        ).run(thumbnail.stagedPath, Date.now(), row.id);
      } else {
        this.db.prepare(
          "UPDATE deletion_jobs SET state = 'staged', updated_at = ? WHERE image_id = ?",
        ).run(Date.now(), row.id);
      }
      this.commitDeletion(row);
    } catch (error) {
      try {
        await this.restoreStagedFile(thumbnail);
        if (original) await this.storage.restoreLocalDelete(original);
        this.resetFailedLocalDeletion(row.id);
      } catch (restoreError) {
        this.recordDeletionError(row.id, restoreError);
      }
      throw error;
    }
  }

  async recoverPendingDeletions(): Promise<void> {
    const jobs = this.db.prepare('SELECT * FROM deletion_jobs ORDER BY created_at').all() as DeletionJobRow[];
    for (const job of jobs) {
      try {
        if (job.state !== 'committed') {
          const row = this.getIncludingDeleting(job.image_id);
          if (row) await this.executePreparedDeletion(row);
          else this.db.prepare("UPDATE deletion_jobs SET state = 'committed', updated_at = ? WHERE image_id = ?")
            .run(Date.now(), job.image_id);
        }
        const current = this.deletionJob(job.image_id);
        if (current?.state === 'committed') await this.cleanupDeletionJob(current);
      } catch (error) {
        this.recordDeletionError(job.image_id, error);
      }
    }
  }

  async remove(ids: string[]): Promise<{ deleted: string[]; missing: string[] }> {
    const unique = [...new Set(ids)].slice(0, 100);
    const deleted: string[] = [];
    const missing: string[] = [];
    for (const id of unique) {
      const row = this.get(id);
      if (!row) {
        missing.push(id);
        continue;
      }
      this.db.transaction(() => {
        this.db
          .prepare('UPDATE images SET deleting = 1 WHERE id = ? AND deleting = 0')
          .run(id);
        this.db
          .prepare(
            `INSERT OR IGNORE INTO deletion_jobs
             (image_id, storage_strategy_id, relative_path, extension, state, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'prepared', ?, ?)`,
          )
          .run(row.id, row.storage_strategy_id, row.relative_path, row.extension, Date.now(), Date.now());
      })();
      await this.executePreparedDeletion({ ...row, deleting: 1 });
      const job = this.deletionJob(row.id);
      if (job?.state === 'committed') {
        try {
          await this.cleanupDeletionJob(job);
        } catch (error) {
          this.recordDeletionError(row.id, error);
        }
      }
      deleted.push(id);
    }
    return { deleted, missing };
  }
}
