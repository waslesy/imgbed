import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import { createDatabase } from '../src/database.js';
import { createValidatedRemoteUrlFetcher, ImageService } from '../src/image-service.js';

interface IsolatedApp {
  tempDir: string;
  appConfig: AppConfig;
  db: ReturnType<typeof createDatabase>;
  imageService: ImageService;
  server: Server;
  origin: string;
  auth: Record<string, string>;
  stop(): Promise<void>;
}

function isolatedConfig(tempDir: string, token: string): AppConfig {
  return {
    rootDir: tempDir,
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: '',
    dataDir: path.join(tempDir, 'data'),
    uploadDir: path.join(tempDir, 'uploads'),
    uploadTempDir: path.join(tempDir, 'data', 'upload-temp'),
    thumbnailDir: path.join(tempDir, 'data', 'thumbnails'),
    databasePath: path.join(tempDir, 'data', 'imgbed.db'),
    publicDir: path.resolve('public'),
    maxFileBytes: 1024 * 1024,
    maxBatch: 10,
    maxBatchBytes: 2 * 1024 * 1024,
    maxPixels: 1_000_000,
    thumbnailWidth: 160,
    thumbnailQuality: 80,
    apiRateLimit: 60,
    authFailureLimit: 3,
    authCooldownSeconds: 60,
    authHeader: 'authorization',
    authScheme: 'Bearer',
    storageEncryptionKey: '',
    tokens: [token],
    trustProxy: false,
  };
}

async function startIsolatedApp(remoteFetcher?: ConstructorParameters<typeof ImageService>[2]): Promise<IsolatedApp> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-isolated-blackbox-'));
  const token = crypto.randomBytes(24).toString('base64url');
  const appConfig = isolatedConfig(tempDir, token);
  const db = createDatabase(appConfig);
  const imageService = new ImageService(db, appConfig, remoteFetcher);
  const app = createApp(appConfig, imageService);
  const server: Server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    tempDir,
    appConfig,
    db,
    imageService,
    server,
    origin,
    auth: { Authorization: `Bearer ${token}` },
    async stop() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

async function upload(
  app: IsolatedApp,
  bytes: Buffer,
  name: string,
  mimeType: string,
): Promise<{ id: string; url: string; thumbnailUrl: string }> {
  const form = new FormData();
  form.append('files', new Blob([Uint8Array.from(bytes)], { type: mimeType }), name);
  const response = await fetch(`${app.origin}/api/v1/images`, {
    method: 'POST',
    headers: app.auth,
    body: form,
  });
  assert.equal(response.status, 201);
  const payload = await response.json() as {
    images: Array<{ id: string; url: string; thumbnailUrl: string }>;
  };
  assert.equal(payload.images.length, 1);
  return payload.images[0]!;
}

test('隔离 HTTP multipart 上传保留 PNG、JPEG 与 WebP 的格式和公开媒体', async (t) => {
  const app = await startIsolatedApp();
  t.after(() => app.stop());
  const fixtures = await Promise.all([
    sharp({ create: { width: 3, height: 2, channels: 3, background: '#e63946' } }).png().toBuffer(),
    sharp({ create: { width: 3, height: 2, channels: 3, background: '#457b9d' } }).jpeg().toBuffer(),
    sharp({ create: { width: 3, height: 2, channels: 4, background: '#2a9d8f' } }).webp().toBuffer(),
  ]);
  const expected = [
    { name: 'fixture.png', mimeType: 'image/png', extension: 'png' },
    { name: 'fixture.jpg', mimeType: 'image/jpeg', extension: 'jpg' },
    { name: 'fixture.webp', mimeType: 'image/webp', extension: 'webp' },
  ];

  for (const [index, fixture] of fixtures.entries()) {
    const format = expected[index]!;
    const image = await upload(app, fixture, format.name, format.mimeType);
    const original = await fetch(image.url);
    assert.equal(original.status, 200);
    assert.equal(original.headers.get('content-type'), format.mimeType);
    assert.deepEqual(Buffer.from(await original.arrayBuffer()), fixture);

    const thumbnail = await fetch(image.thumbnailUrl);
    assert.equal(thumbnail.status, 200);
    assert.equal(thumbnail.headers.get('content-type'), 'image/webp');
    const thumbnailMeta = await sharp(Buffer.from(await thumbnail.arrayBuffer())).metadata();
    assert.equal(thumbnailMeta.format, 'webp');
    assert.equal(thumbnailMeta.width, 3);
    assert.equal(thumbnailMeta.height, 2);

    const row = app.db.prepare(
      'SELECT mime_type, extension, size, width, height FROM images WHERE id = ?',
    ).get(image.id) as {
      mime_type: string; extension: string; size: number; width: number; height: number;
    };
    assert.deepEqual(row, {
      mime_type: format.mimeType,
      extension: format.extension,
      size: fixture.length,
      width: 3,
      height: 2,
    });
  }
  assert.deepEqual(fs.readdirSync(app.appConfig.uploadTempDir), []);
});

test('隔离的已验证 DNS 与传输替身覆盖 REST 和 MCP URL 导入', async (t) => {
  const remotePng = await sharp({
    create: { width: 2, height: 3, channels: 3, background: '#f4a261' },
  }).png().toBuffer();
  const mcpPng = await sharp({
    create: { width: 3, height: 2, channels: 3, background: '#e76f51' },
  }).png().toBuffer();
  const transports: Array<{ url: string; address: string }> = [];
  const remoteFetcher = createValidatedRemoteUrlFetcher({
    lookup: async (hostname) => {
      if (hostname === 'localhost') return [{ address: '127.0.0.1', family: 4 }];
      if (hostname === 'private.test') return [{ address: '10.0.0.8', family: 4 }];
      if (hostname === 'cgnat.test') return [{ address: '100.64.0.8', family: 4 }];
      return [{ address: '1.1.1.1', family: 4 }];
    },
    transport: async (url, pinned) => {
      transports.push({ url: url.toString(), address: pinned.address });
      assert.equal(pinned.address, '1.1.1.1');
      if (url.hostname === 'redirect.test') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://chunked.test/redirected.png' },
        });
      }
      if (url.hostname === 'chunked.test') {
        return new Response(remotePng, { headers: { 'content-type': 'image/png' } });
      }
      if (url.hostname === 'mcp.test') {
        return new Response(mcpPng, {
          headers: { 'content-type': 'image/png', 'content-length': String(mcpPng.length) },
        });
      }
      return new Response(remotePng, {
        headers: {
          'content-type': 'image/png',
          'content-length': String(remotePng.length),
        },
      });
    },
  });
  const app = await startIsolatedApp(remoteFetcher);
  t.after(() => app.stop());

  for (const [url, name] of [
    ['https://length.test/asset.png', 'length.png'],
    ['https://chunked.test/asset.png', 'chunked.png'],
    ['https://redirect.test/start.png', 'redirected.png'],
  ]) {
    const response = await fetch(`${app.origin}/api/v1/images/from-url`, {
      method: 'POST',
      headers: { ...app.auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, name }),
    });
    assert.equal(response.status, 201);
    const imported = (await response.json()) as { image: { id: string; url: string; mimeType: string } };
    assert.equal(imported.image.mimeType, 'image/png');
    assert.deepEqual(Buffer.from(await (await fetch(imported.image.url)).arrayBuffer()), remotePng);
  }

  for (const url of ['http://localhost/blocked.png', 'http://private.test/blocked.png', 'http://cgnat.test/blocked.png']) {
    const response = await fetch(`${app.origin}/api/v1/images/from-url`, {
      method: 'POST',
      headers: { ...app.auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { error: { code: string } }).error.code, 'private_url');
  }
  assert(transports.every((entry) => entry.address === '1.1.1.1'));
  assert(transports.some((entry) => entry.url.includes('redirect.test')));
  assert(transports.some((entry) => entry.url.includes('chunked.test/redirected.png')));

  const unauthenticatedMcp = await fetch(`${app.origin}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  assert.equal(unauthenticatedMcp.status, 401);

  const client = new Client({ name: 'isolated-blackbox', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${app.origin}/mcp`), {
    requestInit: { headers: app.auth },
  });
  await client.connect(transport);
  t.after(() => client.close());
  const importedByMcp = await client.callTool({
    name: 'upload_image_from_url',
    arguments: { url: 'https://mcp.test/asset.png', filename: 'mcp-import.png' },
  });
  const mcpImage = (importedByMcp.structuredContent as {
    image: { id: string; name: string; url: string };
  }).image;
  assert.equal(mcpImage.name, 'mcp-import.png');
  assert.deepEqual(Buffer.from(await (await fetch(mcpImage.url)).arrayBuffer()), mcpPng);

  const mcpQuery = await client.callTool({
    name: 'query_images', arguments: { id: mcpImage.id },
  });
  assert.equal((mcpQuery.structuredContent as { image: { id: string } }).image.id, mcpImage.id);
  const restQuery = await fetch(`${app.origin}/api/v1/images/${mcpImage.id}`, { headers: app.auth });
  assert.equal(restQuery.status, 200);

  await fetch(`${app.origin}/api/v1/images/${mcpImage.id}/organization`, {
    method: 'PUT', headers: { ...app.auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ tags: ['canonical-tag'], albumIds: [] }),
  });
  const maintained = await client.callTool({
    name: 'maintain_image_index', arguments: { tag: 'canonical-tag', aliases: ['alias-tag'] },
  });
  assert.deepEqual(maintained.structuredContent, { tag: 'canonical-tag', aliases: ['alias-tag'] });
  const aliasQuery = await client.callTool({
    name: 'query_images', arguments: { query: 'alias-tag', page: 1, pageSize: 10 },
  });
  assert((aliasQuery.structuredContent as { items: Array<{ id: string }> }).items.some(
    (item) => item.id === mcpImage.id,
  ));

  const created = await client.callTool({
    name: 'manage_albums', arguments: { action: 'create', name: 'MCP temporary album', description: 'temporary' },
  });
  const album = (created.structuredContent as { album: { id: string } }).album;
  const updated = await client.callTool({
    name: 'manage_albums', arguments: { action: 'update', id: album.id, name: 'MCP updated album' },
  });
  assert.equal((updated.structuredContent as { album: { name: string } }).album.name, 'MCP updated album');
  const listed = await client.callTool({ name: 'manage_albums', arguments: { action: 'list' } });
  assert((listed.structuredContent as { albums: Array<{ id: string }> }).albums.some((entry) => entry.id === album.id));
  const removedAlbum = await client.callTool({
    name: 'manage_albums', arguments: { action: 'delete', id: album.id },
  });
  assert.deepEqual(removedAlbum.structuredContent, { deleted: album.id });

  const deleted = await client.callTool({ name: 'delete_images', arguments: { ids: [mcpImage.id] } });
  assert.deepEqual(deleted.structuredContent, { deleted: [mcpImage.id], missing: [] });
  assert.equal(app.db.prepare('SELECT 1 FROM images WHERE id = ?').get(mcpImage.id), undefined);
  assert.equal((await fetch(mcpImage.url, { redirect: 'manual' })).status, 302);
  assert.equal(fs.existsSync(path.join(app.appConfig.thumbnailDir, `${mcpImage.id}.webp`)), false);
});

test('URL 导入安全解析异常编码的文件名并保留内容格式检测', async (t) => {
  const png = await sharp({
    create: { width: 2, height: 2, channels: 3, background: '#8ecae6' },
  }).png().toBuffer();
  const encodedPng = await sharp({
    create: { width: 2, height: 2, channels: 3, background: '#219ebc' },
  }).png().toBuffer();
  const explicitPng = await sharp({
    create: { width: 2, height: 2, channels: 3, background: '#023047' },
  }).png().toBuffer();
  const jpeg = await sharp({
    create: { width: 2, height: 2, channels: 3, background: '#ffb703' },
  }).jpeg().toBuffer();
  const remoteFetcher = createValidatedRemoteUrlFetcher({
    lookup: async () => [{ address: '1.1.1.1', family: 4 }],
    transport: async (url, pinned) => {
      assert.equal(pinned.address, '1.1.1.1');
      const body = url.pathname.endsWith('pretend.png')
        ? jpeg
        : url.search ? explicitPng : url.pathname.includes('%E4%B8%AD') ? encodedPng : png;
      return new Response(body, {
        headers: { 'content-type': 'image/png', 'content-length': String(body.length) },
      });
    },
  });
  const app = await startIsolatedApp(remoteFetcher);
  t.after(() => app.stop());

  async function importByRest(url: string, name?: string) {
    const response = await fetch(`${app.origin}/api/v1/images/from-url`, {
      method: 'POST',
      headers: { ...app.auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, ...(name === undefined ? {} : { name }) }),
    });
    assert.notEqual(response.status, 500);
    assert.equal(response.status, 201);
    return (await response.json()) as { image: { id: string; name: string; mimeType: string; url: string } };
  }

  const malformed = await importByRest('https://filename.test/%zz');
  assert.equal(malformed.image.name, 'remote-image');
  assert.deepEqual(Buffer.from(await (await fetch(malformed.image.url)).arrayBuffer()), png);

  const explicit = await importByRest('https://filename.test/%zz?explicit=1', 'explicit upload.png');
  assert.equal(explicit.image.name, 'explicit upload.png');

  const encoded = await importByRest('https://filename.test/%E4%B8%AD%E6%96%87%20name.png');
  assert.equal(encoded.image.name, '中文 name.png');

  const root = await importByRest('https://filename.test/');
  assert.equal(root.image.name, 'remote-image');
  const trailing = await importByRest('https://filename.test/folder/');
  assert.equal(trailing.image.name, 'remote-image');

  const disguised = await importByRest('https://filename.test/pretend.png');
  assert.equal(disguised.image.mimeType, 'image/jpeg');
  assert.match(disguised.image.url, /\.jpg$/);

  const client = new Client({ name: 'safe-filename-blackbox', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${app.origin}/mcp`), {
    requestInit: { headers: app.auth },
  });
  await client.connect(transport);
  t.after(() => client.close());
  const mcpImport = await client.callTool({
    name: 'upload_image_from_url',
    arguments: { url: 'https://filename.test/%zz' },
  });
  assert.notEqual(mcpImport.isError, true);
  assert.equal((mcpImport.structuredContent as { image: { name: string } }).image.name, 'remote-image');
});

test('同一临时数据库与目录重启后保留图片、组织、分享和缩略图', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgbed-restart-blackbox-'));
  const token = crypto.randomBytes(24).toString('base64url');
  const appConfig = isolatedConfig(tempDir, token);
  let appA: IsolatedApp | undefined;
  let appB: IsolatedApp | undefined;
  t.after(async () => {
    if (appB) await appB.stop();
    else if (appA) await appA.stop();
    if (fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function launch(): Promise<IsolatedApp> {
    const db = createDatabase(appConfig);
    const imageService = new ImageService(db, appConfig);
    const server: Server = await new Promise((resolve) => {
      const instance = createApp(appConfig, imageService).listen(0, '127.0.0.1', () => resolve(instance));
    });
    const address = server.address();
    assert(address && typeof address === 'object');
    const origin = `http://127.0.0.1:${address.port}`;
    return {
      tempDir, appConfig, db, imageService, server, origin,
      auth: { Authorization: `Bearer ${token}` },
      async stop() {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        db.close();
      },
    };
  }

  appA = await launch();
  const fixture = await sharp({
    create: { width: 4, height: 3, channels: 3, background: '#264653' },
  }).png().toBuffer();
  const image = await upload(appA, fixture, 'restart.png', 'image/png');
  const albumResponse = await fetch(`${appA.origin}/api/v1/albums`, {
    method: 'POST', headers: { ...appA.auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Restart album' }),
  });
  const album = (await albumResponse.json()) as { album: { id: string } };
  await fetch(`${appA.origin}/api/v1/images/${image.id}/organization`, {
    method: 'PUT', headers: { ...appA.auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ tags: ['restart-tag'], albumIds: [album.album.id] }),
  });
  const shareResponse = await fetch(`${appA.origin}/api/v1/shares`, {
    method: 'POST', headers: { ...appA.auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageId: image.id, password: 'restart-pass', expiresInHours: 1 }),
  });
  const share = (await shareResponse.json()) as { share: { url: string } };
  const shareToken = new URL(share.share.url).pathname.split('/').at(-1)!;
  await appA.stop();
  appA = undefined;

  appB = await launch();
  const persisted = await fetch(`${appB.origin}/api/v1/images/${image.id}`, { headers: appB.auth });
  assert.equal(persisted.status, 200);
  const persistedImage = (await persisted.json()) as {
    image: { tags: Array<{ name: string }>; albums: Array<{ id: string }> };
  };
  assert.deepEqual(persistedImage.image.tags.map((tag) => tag.name), ['restart-tag']);
  assert.deepEqual(persistedImage.image.albums.map((entry) => entry.id), [album.album.id]);
  const publicUrl = `${appB.origin}${new URL(image.url).pathname}`;
  const thumbnailUrl = `${appB.origin}${new URL(image.thumbnailUrl).pathname}`;
  assert.deepEqual(Buffer.from(await (await fetch(publicUrl)).arrayBuffer()), fixture);
  assert.equal((await fetch(thumbnailUrl)).status, 200);
  const shared = await fetch(`${appB.origin}/api/public/shares/${shareToken}/access`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'restart-pass' }),
  });
  assert.equal(shared.status, 200);
  const credential = shared.headers.get('set-cookie')!.split(';')[0]!;
  const sharedImage = ((await shared.json()) as {
    share: { image: { originalUrl: string; thumbnailUrl: string } };
  }).share.image;
  assert.equal((await fetch(sharedImage.originalUrl, { headers: { Cookie: credential } })).status, 200);
  assert.equal((await fetch(sharedImage.thumbnailUrl, { headers: { Cookie: credential } })).status, 200);
  await appB.imageService.recoverPendingDeletions();
  const pendingJobs = appB.db.prepare('SELECT COUNT(*) AS count FROM deletion_jobs').get() as { count: number };
  assert.equal(pendingJobs.count, 0);
});
