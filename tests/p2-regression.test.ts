import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import test from 'node:test';
import Database from 'better-sqlite3';
import type { AppConfig } from '../src/config.js';
import { config } from '../src/config.js';
import { createDatabase } from '../src/database.js';
import { ImageService } from '../src/image-service.js';
import { createApp } from '../src/app.js';

const onePixelPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function testConfig(tempDir: string, overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...config,
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: '',
    dataDir: path.join(tempDir, 'data'),
    uploadDir: path.join(tempDir, 'uploads'),
    uploadTempDir: path.join(tempDir, 'data', 'upload-temp'),
    thumbnailDir: path.join(tempDir, 'data', 'thumbnails'),
    databasePath: path.join(tempDir, 'data', 'test.db'),
    tokens: ['test-token'],
    authHeader: 'authorization',
    authScheme: 'Bearer',
    ...overrides,
  };
}

async function startTestApp(appConfig: AppConfig) {
  const db = createDatabase(appConfig);
  const service = new ImageService(db, appConfig);
  const app = createApp(appConfig, service);
  const server: Server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  return {
    db,
    service,
    server,
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const auth = { Authorization: 'Bearer test-token' };
const initialize = (id: number) => ({
  jsonrpc: '2.0',
  id,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'rate-test', version: '1.0.0' },
  },
});

test('REST 与 MCP 共享额度，MCP 批量请求按 JSON-RPC 调用数计费', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-rate-shared-'));
  const fixture = await startTestApp(testConfig(tempDir, { apiRateLimit: 3, trustProxy: false }));
  t.after(async () => {
    await fixture.close();
    fixture.db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const rest = await fetch(`${fixture.origin}/api/v1/status`, { headers: auth });
  assert.equal(rest.status, 200);
  assert.equal(rest.headers.get('ratelimit-remaining'), '2');
  const batch = await fetch(`${fixture.origin}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify([initialize(1), initialize(2)]),
  });
  assert.notEqual(batch.status, 429);
  assert.equal(batch.headers.get('ratelimit-remaining'), '0');
  const limited = await fetch(`${fixture.origin}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(initialize(3)),
  });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('ratelimit-limit'), '3');
  assert(limited.headers.get('retry-after'));
});

test('分享访问限速不限制大相册媒体，且媒体不消耗 REST/MCP 额度', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-share-media-rate-'));
  const fixture = await startTestApp(testConfig(tempDir, { apiRateLimit: 2, trustProxy: true }));
  t.after(async () => {
    await fixture.close();
    fixture.db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  const album = fixture.service.createAlbum('large share album');
  const images = [];
  for (let index = 0; index < 4; index += 1) {
    const image = await fixture.service.addBuffer(
      Buffer.concat([onePixelPng, Buffer.from([index])]),
      `share-${index}.png`,
      fixture.origin,
    );
    fixture.service.setImageOrganization(image.id, [], [album.id], fixture.origin);
    images.push(image);
  }
  const share = fixture.service.createShare(fixture.origin, {
    albumId: album.id,
    password: 'share-password',
  });
  const token = new URL(share.url).pathname.split('/').at(-1)!;
  const failedHeaders = {
    'Content-Type': 'application/json',
    'X-Forwarded-For': '198.51.100.80',
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch(`${fixture.origin}/api/public/shares/${token}/access`, {
      method: 'POST', headers: failedHeaders, body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { share: { requiresPassword: boolean } }).share.requiresPassword, true);
  }
  const rateLimited = await fetch(`${fixture.origin}/api/public/shares/${token}/access`, {
    method: 'POST', headers: failedHeaders, body: JSON.stringify({ password: 'wrong-password' }),
  });
  assert.equal(rateLimited.status, 429);

  const mediaIp = '203.0.113.81';
  const access = await fetch(`${fixture.origin}/api/public/shares/${token}/access`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': mediaIp },
    body: JSON.stringify({ password: 'share-password' }),
  });
  assert.equal(access.status, 200);
  const cookie = access.headers.get('set-cookie')!.split(';')[0]!;
  const resolved = (await access.json()) as {
    share: { album: { images: Array<{ thumbnailUrl: string; originalUrl: string }> } };
  };
  assert.equal(resolved.share.album.images.length, images.length);
  for (const image of resolved.share.album.images) {
    const thumbnail = await fetch(image.thumbnailUrl, {
      headers: { Cookie: cookie, 'X-Forwarded-For': mediaIp },
    });
    assert.equal(thumbnail.status, 200);
  }
  for (const image of resolved.share.album.images) {
    const original = await fetch(image.originalUrl, {
      headers: { Cookie: cookie, 'X-Forwarded-For': mediaIp },
    });
    assert.equal(original.status, 200);
  }
  const restOne = await fetch(`${fixture.origin}/api/v1/status`, {
    headers: { ...auth, 'X-Forwarded-For': mediaIp },
  });
  const restTwo = await fetch(`${fixture.origin}/api/v1/status`, {
    headers: { ...auth, 'X-Forwarded-For': mediaIp },
  });
  assert.equal(restOne.status, 200);
  assert.equal(restTwo.status, 200);
});

test('限速按可信来源 IP 隔离，关闭 trust proxy 时伪造转发头无效', async (t) => {
  const trustedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-rate-ips-'));
  const trusted = await startTestApp(testConfig(trustedDir, { apiRateLimit: 1, trustProxy: true }));
  t.after(async () => {
    await trusted.close();
    trusted.db.close();
    fs.rmSync(trustedDir, { recursive: true, force: true });
  });
  for (const ip of ['198.51.100.10', '198.51.100.11']) {
    const response = await fetch(`${trusted.origin}/api/v1/status`, {
      headers: { ...auth, 'X-Forwarded-For': ip },
    });
    assert.equal(response.status, 200);
  }

  const untrustedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-rate-untrusted-'));
  const untrusted = await startTestApp(testConfig(untrustedDir, { apiRateLimit: 1, trustProxy: false }));
  t.after(async () => {
    await untrusted.close();
    untrusted.db.close();
    fs.rmSync(untrustedDir, { recursive: true, force: true });
  });
  const first = await fetch(`${untrusted.origin}/api/v1/status`, {
    headers: { ...auth, 'X-Forwarded-For': '198.51.100.20' },
  });
  const second = await fetch(`${untrusted.origin}/api/v1/status`, {
    headers: { ...auth, 'X-Forwarded-For': '198.51.100.21' },
  });
  assert.equal(first.status, 200);
  assert.equal(second.status, 429);
});

test('MCP 认证失败冷却仍生效且非 POST 请求不消耗调用额度', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-mcp-auth-'));
  const fixture = await startTestApp(testConfig(tempDir, {
    apiRateLimit: 1,
    authFailureLimit: 1,
    authCooldownSeconds: 60,
  }));
  t.after(async () => {
    await fixture.close();
    fixture.db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  const failed = await fetch(`${fixture.origin}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(initialize(1)),
  });
  assert.equal(failed.status, 401);
  const cooled = await fetch(`${fixture.origin}/mcp`, {
    method: 'GET',
    headers: auth,
  });
  assert.equal(cooled.status, 429);
});

test('本地删除在 SQLite 提交失败时恢复原图和缩略图', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-delete-rollback-'));
  const appConfig = testConfig(tempDir);
  const db = createDatabase(appConfig);
  const service = new ImageService(db, appConfig);
  t.after(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  const image = await service.addBuffer(onePixelPng, 'pixel.png', 'http://test');
  const row = service.get(image.id)!;
  const original = path.join(appConfig.uploadDir, row.relative_path);
  const thumbnail = path.join(appConfig.thumbnailDir, `${row.id}.webp`);
  assert(fs.existsSync(original));
  assert(fs.existsSync(thumbnail));
  db.exec("CREATE TRIGGER fail_image_delete BEFORE DELETE ON images BEGIN SELECT RAISE(ABORT, 'forced delete failure'); END");
  await assert.rejects(service.remove([image.id]), /forced delete failure/);
  db.exec('DROP TRIGGER fail_image_delete');
  assert(fs.existsSync(original));
  assert(fs.existsSync(thumbnail));
  assert.equal(service.get(image.id)?.deleting, 0);
  assert.equal((db.prepare('SELECT COUNT(*) AS count FROM deletion_jobs').get() as { count: number }).count, 0);
});

test('删除只按存储策略和实际对象键判断有效引用', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-delete-object-identity-'));
  const appConfig = testConfig(tempDir);
  fs.mkdirSync(appConfig.dataDir, { recursive: true });
  const db = new Database(appConfig.databasePath);
  const secondRoot = path.join(tempDir, 'second-storage');
  fs.mkdirSync(secondRoot, { recursive: true });
  db.exec(`
    CREATE TABLE storage_strategies (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, driver TEXT NOT NULL, config_json TEXT NOT NULL,
      secrets_encrypted TEXT, is_default INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE images (
      id TEXT PRIMARY KEY, original_name TEXT NOT NULL, relative_path TEXT NOT NULL,
      extension TEXT NOT NULL, mime_type TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT,
      width INTEGER, height INTEGER, has_exif INTEGER NOT NULL, has_gps INTEGER NOT NULL,
      archived INTEGER NOT NULL, deleting INTEGER NOT NULL, created_at INTEGER NOT NULL,
      storage_strategy_id TEXT NOT NULL
    );
    CREATE TABLE deleted_images (id TEXT PRIMARY KEY, extension TEXT NOT NULL, deleted_at INTEGER NOT NULL);
    CREATE TABLE deletion_jobs (
      image_id TEXT PRIMARY KEY, storage_strategy_id TEXT NOT NULL, relative_path TEXT NOT NULL,
      extension TEXT NOT NULL, staged_original_path TEXT, staged_thumbnail_path TEXT,
      state TEXT NOT NULL, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
  `);
  const now = Date.now();
  db.prepare(
    'INSERT INTO storage_strategies VALUES (?, ?, ?, ?, NULL, ?, ?, ?)',
  ).run('local', 'local', 'local', '{}', 1, now, now);
  db.prepare(
    'INSERT INTO storage_strategies VALUES (?, ?, ?, ?, NULL, ?, ?, ?)',
  ).run('second-local', 'second-local', 'local', JSON.stringify({ root: secondRoot }), 0, now, now);
  const service = new ImageService(db, appConfig);
  t.after(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  const insert = (id: string, relativePath: string, sha256: string, strategyId = 'local', deleting = 0) => {
    db.prepare(
      `INSERT INTO images
       (id, original_name, relative_path, extension, mime_type, size, sha256, width, height,
        has_exif, has_gps, archived, deleting, created_at, storage_strategy_id)
       VALUES (?, ?, ?, 'png', 'image/png', ?, ?, 1, 1, 0, 0, 0, ?, ?, ?)`,
    ).run(id, `${id}.png`, relativePath, onePixelPng.length, sha256, deleting, Date.now(), strategyId);
  };
  const write = (root: string, relativePath: string) => {
    const target = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, onePixelPng);
    return target;
  };

  // Legacy-style duplicates: same content hash, distinct filenames/keys. Each object is independent.
  const legacyFirst = write(appConfig.uploadDir, 'legacy/first.png');
  const legacySecond = write(appConfig.uploadDir, 'legacy/second.png');
  insert('legacy-first', 'legacy/first.png', 'same-hash');
  insert('legacy-second', 'legacy/second.png', 'same-hash');
  await service.remove(['legacy-first']);
  assert.equal(fs.existsSync(legacyFirst), false);
  assert.equal(fs.existsSync(legacySecond), true);
  await service.remove(['legacy-second']);
  assert.equal(fs.existsSync(legacySecond), false);

  // A controlled legacy schema without the current unique-path constraint verifies real shared-key behavior.
  const sharedObject = write(appConfig.uploadDir, 'shared/object.png');
  insert('shared-first', 'shared/object.png', 'same-hash');
  insert('shared-second', 'shared/object.png', 'same-hash');
  await service.remove(['shared-first']);
  assert.equal(fs.existsSync(sharedObject), true);
  await service.remove(['shared-second']);
  assert.equal(fs.existsSync(sharedObject), false);

  // The same key text in another strategy identifies a different physical object.
  const localObject = write(appConfig.uploadDir, 'same-key/object.png');
  const secondObject = write(secondRoot, 'same-key/object.png');
  insert('local-object', 'same-key/object.png', 'same-hash', 'local');
  insert('second-object', 'same-key/object.png', 'same-hash', 'second-local');
  await service.remove(['local-object']);
  assert.equal(fs.existsSync(localObject), false);
  assert.equal(fs.existsSync(secondObject), true);

  // A deleting row is not an active reference and must not preserve the last object.
  const staleObject = write(appConfig.uploadDir, 'stale/object.png');
  insert('active-object', 'stale/object.png', 'same-hash');
  insert('stale-object', 'stale/object.png', 'same-hash', 'local', 1);
  await service.remove(['active-object']);
  assert.equal(fs.existsSync(staleObject), false);
});

test('暂存失败不删除数据库记录，提交后的清理失败可由维护恢复', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-delete-recovery-'));
  const appConfig = testConfig(tempDir);
  const db = createDatabase(appConfig);
  const service = new ImageService(db, appConfig);
  t.after(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const failedStage = await service.addBuffer(onePixelPng, 'stage.png', 'http://test');
  const storage = (service as unknown as { storage: { stageLocalDelete: (...args: unknown[]) => Promise<unknown> } }).storage;
  const originalStage = storage.stageLocalDelete.bind(storage);
  storage.stageLocalDelete = async () => { throw new Error('forced stage failure'); };
  await assert.rejects(service.remove([failedStage.id]), /forced stage failure/);
  storage.stageLocalDelete = originalStage;
  assert(service.get(failedStage.id));
  assert.equal((db.prepare('SELECT COUNT(*) AS count FROM deletion_jobs WHERE image_id = ?').get(failedStage.id) as { count: number }).count, 0);

  const committed = await service.addBuffer(Buffer.concat([onePixelPng, Buffer.from('different')]), 'cleanup.png', 'http://test');
  const cleanupOwner = service as unknown as { cleanupDeletionJob: (job: unknown) => Promise<void> };
  const originalCleanup = cleanupOwner.cleanupDeletionJob.bind(service);
  cleanupOwner.cleanupDeletionJob = async () => { throw new Error('forced cleanup failure'); };
  const result = await service.remove([committed.id]);
  assert.deepEqual(result, { deleted: [committed.id], missing: [] });
  assert.equal(service.get(committed.id), undefined);
  assert(db.prepare('SELECT 1 FROM deleted_images WHERE id = ?').get(committed.id));
  const pending = db.prepare('SELECT * FROM deletion_jobs WHERE image_id = ?').get(committed.id) as { state: string; staged_original_path: string };
  assert.equal(pending.state, 'committed');
  assert(fs.existsSync(pending.staged_original_path));
  cleanupOwner.cleanupDeletionJob = originalCleanup;
  await service.recoverPendingDeletions();
  assert.equal(db.prepare('SELECT 1 FROM deletion_jobs WHERE image_id = ?').get(committed.id), undefined);
  assert.equal(fs.existsSync(pending.staged_original_path), false);
});

test('重复和并发删除保持幂等且正常删除写入墓碑', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-delete-concurrent-'));
  const appConfig = testConfig(tempDir);
  const db = createDatabase(appConfig);
  const service = new ImageService(db, appConfig);
  t.after(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  const image = await service.addBuffer(onePixelPng, 'pixel.png', 'http://test');
  const [left, right] = await Promise.all([service.remove([image.id]), service.remove([image.id])]);
  assert.equal(left.deleted.length + right.deleted.length, 1);
  assert.equal(left.missing.length + right.missing.length, 1);
  assert(db.prepare('SELECT 1 FROM deleted_images WHERE id = ?').get(image.id));
  assert.deepEqual(await service.remove([image.id]), { deleted: [], missing: [image.id] });
  const audit = await service.auditStorage();
  assert.equal(audit.healthy, true);
});

test('远程删除失败保留 deleting 任务并在恢复时幂等重试', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-delete-remote-retry-'));
  const appConfig = testConfig(tempDir);
  const db = createDatabase(appConfig);
  const service = new ImageService(db, appConfig);
  t.after(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  const image = await service.addBuffer(onePixelPng, 'remote.png', 'http://test');
  const storage = (service as unknown as {
    storage: {
      isLocal: (id: string) => boolean;
      remove: (id: string, key: string) => Promise<void>;
      exists: (id: string, key: string) => Promise<boolean>;
    };
  }).storage;
  const originalIsLocal = storage.isLocal.bind(storage);
  const originalRemove = storage.remove.bind(storage);
  storage.isLocal = () => false;
  storage.remove = async () => { throw new Error('temporary remote failure'); };
  await assert.rejects(service.remove([image.id]), /temporary remote failure/);
  assert.equal(service.get(image.id), undefined);
  const pending = db.prepare('SELECT state FROM deletion_jobs WHERE image_id = ?').get(image.id) as { state: string };
  assert.equal(pending.state, 'deleting');
  storage.remove = originalRemove;
  await service.recoverPendingDeletions();
  storage.isLocal = originalIsLocal;
  assert(db.prepare('SELECT 1 FROM deleted_images WHERE id = ?').get(image.id));
  assert.equal(db.prepare('SELECT 1 FROM deletion_jobs WHERE image_id = ?').get(image.id), undefined);
});
