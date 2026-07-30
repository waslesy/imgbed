import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express, { type ErrorRequestHandler, type Request } from 'express';
import multer from 'multer';
import type { AppConfig } from './config.js';
import { authMiddleware, rateLimitMiddleware, type RateLimitWindows } from './auth.js';
import type { ImageService } from './image-service.js';
import { AppError } from './errors.js';
import { handleMcpRequest } from './mcp.js';
import { createBatchDiskStorage } from './upload-storage.js';

function baseUrl(req: Request, appConfig: AppConfig): string {
  return appConfig.publicBaseUrl || `${req.protocol}://${req.get('host')}`;
}

function optionalNumber(value: unknown): number | undefined {
  const parsed = typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

function optionalDate(value: unknown): number | undefined {
  const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const normalized = etag.replace(/^W\//, '');
  return header
    .split(',')
    .map((candidate) => candidate.trim())
    .some((candidate) => candidate === '*' || candidate.replace(/^W\//, '') === normalized);
}

function cookieValue(req: Request, name: string): string | undefined {
  const prefix = `${name}=`;
  for (const part of (req.get('cookie') || '').split(';')) {
    const candidate = part.trim();
    if (!candidate.startsWith(prefix)) continue;
    return candidate.slice(prefix.length);
  }
  return undefined;
}

function mcpRequestCost(req: Request): number {
  const messages = Array.isArray(req.body) ? req.body : [req.body];
  const calls = messages.filter(
    (message) =>
      message &&
      typeof message === 'object' &&
      typeof (message as { method?: unknown }).method === 'string',
  );
  return Math.max(1, calls.length);
}

async function removeTemporaryUpload(file: Express.Multer.File): Promise<void> {
  await fs.promises.unlink(file.path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

export function createApp(appConfig: AppConfig, imageService: ImageService) {
  const app = express();
  const startedAt = Date.now();
  app.disable('x-powered-by');
  app.set('trust proxy', appConfig.trustProxy);
  app.use((_req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Content-Security-Policy': [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "connect-src 'self'",
        "font-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join('; '),
    });
    next();
  });
  app.use(
    express.json({
      limit: Math.ceil((appConfig.maxFileBytes * 4) / 3 + 1024 * 1024),
    }),
  );

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok', version: '2.0.0' });
  });

  app.get('/t/:file', async (req, res, next) => {
    try {
      const thumbnail = await imageService.thumbnailForPublicFile(req.params.file);
      if (!thumbnail) {
        const id = /^([0-9a-f-]{16,64})\.webp$/i.exec(req.params.file)?.[1];
        if (id && imageService.isDeletedImageId(id)) {
          res.set('Cache-Control', 'no-store');
          return res.redirect(302, '/system/deleted.png');
        }
        return res.status(404).end();
      }
      if (thumbnail.row.archived) {
        res.set('Cache-Control', 'no-store');
        return res.redirect(302, '/system/archived.png');
      }
      const thumbnailStat = await fs.promises.stat(thumbnail.absolutePath);
      const thumbnailEtag =
        `W/"${thumbnailStat.size.toString(16)}-${Math.trunc(thumbnailStat.mtimeMs).toString(16)}"`;
      res.set({
        'Content-Type': 'image/webp',
        'Cache-Control': 'public, max-age=0, must-revalidate',
        ETag: thumbnailEtag,
      });
      if (etagMatches(req.get('if-none-match'), thumbnailEtag)) {
        return res.status(304).end();
      }
      return res.sendFile(thumbnail.absolutePath, {
        dotfiles: 'allow',
      });
    } catch (error) {
      return next(error);
    }
  });

  app.get('/i/:file', async (req, res, next) => {
    const row = imageService.getByPublicFile(req.params.file);
    if (!row) {
      if (imageService.isDeletedPublicFile(req.params.file)) {
        res.set('Cache-Control', 'no-store');
        return res.redirect(302, '/system/deleted.png');
      }
      return res.status(404).end();
    }
    if (row.archived) {
      res.set('Cache-Control', 'no-store');
      return res.redirect(302, '/system/archived.png');
    }
    const etag = `"${row.sha256 || `${row.id}-${row.size}`}"`;
    res.set({
      'Content-Type': row.mime_type,
      'Cache-Control': 'public, no-cache',
      'Content-Disposition': `${req.query.download === '1' ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(row.original_name)}`,
      ETag: etag,
    });
    if (req.get('if-none-match') === etag) return res.status(304).end();
    try {
      const content = await imageService.readImage(row);
      res.set('Content-Length', String(content.length));
      return res.end(content);
    } catch (error) {
      return next(error);
    }
  });

  const requireAuth = authMiddleware(appConfig);
  const sharedRateWindows: RateLimitWindows = new Map();
  const sharedApiLimit = rateLimitMiddleware(appConfig, sharedRateWindows);
  const sharedMcpLimit = rateLimitMiddleware(appConfig, sharedRateWindows, mcpRequestCost);
  const api = express.Router();
  api.use(sharedApiLimit);
  api.use(requireAuth);

  api.get('/status', (req, res) => {
    res.json({
      authenticated: true,
      mcpEndpoint: `${baseUrl(req, appConfig)}/mcp`,
      authHeader: appConfig.authHeader,
      authScheme: appConfig.authScheme,
      limits: {
        maxFileBytes: appConfig.maxFileBytes,
        maxBatch: appConfig.maxBatch,
        maxBatchBytes: appConfig.maxBatchBytes,
        maxPixels: appConfig.maxPixels,
      },
      stats: imageService.stats(),
      runtime: {
        version: '2.0.0',
        startedAt: new Date(startedAt).toISOString(),
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        tokenStrong: appConfig.tokens.every(
          (token) =>
            token.length >= 24 &&
            !/^(replace-with|change-?me|password|123456|admin)/i.test(token),
        ),
        lastBackupAt: imageService.lastBackupAt(),
      },
    });
  });

  api.get('/images', (req, res) => {
    const archived =
      req.query.archived === undefined ? undefined : req.query.archived === 'true';
    res.json(
      imageService.list(baseUrl(req, appConfig), {
        query: typeof req.query.q === 'string' ? req.query.q : undefined,
        page: Number(req.query.page) || 1,
        pageSize: Number(req.query.pageSize) || 30,
        types:
          typeof req.query.type === 'string'
            ? req.query.type.split(',').filter(Boolean)
            : undefined,
        dateFrom: optionalDate(req.query.dateFrom),
        dateTo: optionalDate(req.query.dateTo),
        minSize: optionalNumber(req.query.minSize),
        maxSize: optionalNumber(req.query.maxSize),
        sort:
          typeof req.query.sort === 'string'
            ? (req.query.sort as 'newest' | 'oldest' | 'largest' | 'smallest' | 'name')
            : undefined,
        albumId: typeof req.query.albumId === 'string' ? req.query.albumId : undefined,
        tag: typeof req.query.tag === 'string' ? req.query.tag : undefined,
        untagged: req.query.untagged === 'true',
        archived,
      }),
    );
  });

  api.get('/images/:id', (req, res) => {
    const row = imageService.get(req.params.id);
    if (!row) throw new AppError(404, 'not_found', '图片不存在');
    res.json({ image: imageService.toView(row, baseUrl(req, appConfig)) });
  });

  const upload = multer({
    storage: createBatchDiskStorage(appConfig.uploadTempDir, appConfig.maxBatchBytes),
    limits: {
      files: appConfig.maxBatch,
      fileSize: appConfig.maxFileBytes,
      fields: 10,
    },
  });
  api.post('/images', upload.array('files', appConfig.maxBatch), async (req, res) => {
    const files = (req.files || []) as Express.Multer.File[];
    if (!files.length) throw new AppError(400, 'missing_files', '没有收到图片文件');
    const images = [];
    try {
      for (const file of files) {
        try {
          const buffer = await fs.promises.readFile(file.path);
          images.push(
            await imageService.addBuffer(buffer, file.originalname, baseUrl(req, appConfig)),
          );
        } finally {
          await removeTemporaryUpload(file);
        }
      }
    } finally {
      await Promise.all(files.map((file) => removeTemporaryUpload(file)));
    }
    res.status(201).json({ images });
  });

  api.post('/images/from-url', async (req, res) => {
    if (typeof req.body?.url !== 'string') {
      throw new AppError(400, 'invalid_url', '缺少图片 URL');
    }
    const image = await imageService.addFromUrl(
      req.body.url,
      typeof req.body.name === 'string' ? req.body.name : undefined,
      baseUrl(req, appConfig),
    );
    res.status(201).json({ image });
  });

  api.patch('/images/:id', (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name : undefined;
    const archived =
      typeof req.body?.archived === 'boolean' ? req.body.archived : undefined;
    res.json({
      image: imageService.update(
        req.params.id,
        { ...(name === undefined ? {} : { name }), ...(archived === undefined ? {} : { archived }) },
        baseUrl(req, appConfig),
      ),
    });
  });

  api.post('/images/batch-update', (req, res) => {
    if (!Array.isArray(req.body?.ids) || !req.body.ids.every((id: unknown) => typeof id === 'string')) {
      throw new AppError(400, 'invalid_ids', 'ids 必须是图片 ID 数组');
    }
    const archived =
      typeof req.body?.archived === 'boolean' ? req.body.archived : undefined;
    if (archived === undefined) {
      throw new AppError(400, 'invalid_patch', '没有可更新的批量字段');
    }
    res.json(imageService.batchUpdate(req.body.ids, { archived }, baseUrl(req, appConfig)));
  });

  api.put('/images/:id/organization', (req, res) => {
    const tags = Array.isArray(req.body?.tags)
      ? req.body.tags.filter((tag: unknown): tag is string => typeof tag === 'string')
      : [];
    const albumIds = Array.isArray(req.body?.albumIds)
      ? req.body.albumIds.filter((id: unknown): id is string => typeof id === 'string')
      : [];
    res.json({
      image: imageService.setImageOrganization(
        req.params.id,
        tags,
        albumIds,
        baseUrl(req, appConfig),
      ),
    });
  });

  api.delete('/images/:id', async (req, res) => {
    const result = await imageService.remove([req.params.id]);
    if (!result.deleted.length) throw new AppError(404, 'not_found', '图片不存在');
    res.json(result);
  });

  api.post('/images/batch-delete', async (req, res) => {
    if (!Array.isArray(req.body?.ids) || !req.body.ids.every((id: unknown) => typeof id === 'string')) {
      throw new AppError(400, 'invalid_ids', 'ids 必须是图片 ID 数组');
    }
    res.json(await imageService.remove(req.body.ids));
  });

  api.get('/tags', (_req, res) => res.json({ tags: imageService.listTags() }));
  api.get('/albums', (_req, res) => res.json({ albums: imageService.listAlbums() }));
  api.post('/albums', (req, res) => {
    if (typeof req.body?.name !== 'string') {
      throw new AppError(400, 'invalid_name', '缺少相册名称');
    }
    res.status(201).json({
      album: imageService.createAlbum(
        req.body.name,
        typeof req.body.description === 'string' ? req.body.description : '',
      ),
    });
  });
  api.patch('/albums/:id', (req, res) => {
    res.json({
      album: imageService.updateAlbum(req.params.id, {
        ...(typeof req.body?.name === 'string' ? { name: req.body.name } : {}),
        ...(typeof req.body?.description === 'string'
          ? { description: req.body.description }
          : {}),
      }),
    });
  });
  api.delete('/albums/:id', (req, res) => {
    imageService.deleteAlbum(req.params.id);
    res.json({ deleted: req.params.id });
  });

  api.get('/shares', (req, res) => {
    res.json({ shares: imageService.listShares(baseUrl(req, appConfig)) });
  });
  api.post('/shares', (req, res) => {
    res.status(201).json({
      share: imageService.createShare(baseUrl(req, appConfig), {
        ...(typeof req.body?.imageId === 'string' ? { imageId: req.body.imageId } : {}),
        ...(typeof req.body?.albumId === 'string' ? { albumId: req.body.albumId } : {}),
        ...(typeof req.body?.password === 'string' ? { password: req.body.password } : {}),
        ...(Number.isFinite(req.body?.expiresInHours)
          ? { expiresInHours: Number(req.body.expiresInHours) }
          : {}),
      }),
    });
  });
  api.delete('/shares/:id', (req, res) => {
    imageService.revokeShare(req.params.id);
    res.json({ deleted: req.params.id });
  });

  api.get('/maintenance/storage-check', async (_req, res) => {
    res.json({ audit: await imageService.auditStorage() });
  });

  api.get('/storage-strategies', (_req, res) => {
    res.json({ strategies: imageService.listStorageStrategies() });
  });
  api.post('/storage-strategies', (req, res) => {
    if (typeof req.body?.name !== 'string' || typeof req.body?.driver !== 'string') {
      throw new AppError(400, 'invalid_storage_strategy', '缺少存储策略名称或驱动类型');
    }
    res.status(201).json({
      strategy: imageService.createStorageStrategy({
        name: req.body.name,
        driver: req.body.driver,
        config: req.body.config && typeof req.body.config === 'object' ? req.body.config : {},
        isDefault: req.body.isDefault === true,
      }),
    });
  });
  api.patch('/storage-strategies/:id', (req, res) => {
    res.json({
      strategy: imageService.updateStorageStrategy(req.params.id, {
        ...(typeof req.body?.name === 'string' ? { name: req.body.name } : {}),
        ...(req.body?.config && typeof req.body.config === 'object' ? { config: req.body.config } : {}),
        ...(typeof req.body?.isDefault === 'boolean' ? { isDefault: req.body.isDefault } : {}),
      }),
    });
  });
  api.post('/storage-strategies/:id/test', async (req, res) => {
    await imageService.testStorageStrategy(req.params.id);
    res.json({ healthy: true });
  });
  api.get('/maintenance/database-backup', async (_req, res, next) => {
    const filename = `imgbed-database-${new Date().toISOString().slice(0, 10)}.db`;
    const destination = path.join(
      appConfig.dataDir,
      `backup-${crypto.randomUUID()}.db`,
    );
    try {
      await fs.promises.mkdir(appConfig.dataDir, { recursive: true });
      await imageService.backupDatabase(destination);
      res.download(destination, filename, (error) => {
        void fs.promises.unlink(destination).catch(() => undefined);
        if (error && !res.headersSent) next(error);
      });
    } catch (error) {
      await fs.promises.unlink(destination).catch(() => undefined);
      next(error);
    }
  });

  app.use('/api/v1', api);

  const publicShareLimit = rateLimitMiddleware(appConfig);
  app.post('/api/public/shares/:token/access', publicShareLimit, (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const token = req.params.token as string;
    const resolved = imageService.resolveShare(
      token,
      typeof req.body?.password === 'string' ? req.body.password : undefined,
      baseUrl(req, appConfig),
    );
    if (resolved.credential) {
      res.cookie('imgbed_share_access', resolved.credential.value, {
        httpOnly: true,
        sameSite: 'lax',
        secure: req.secure || appConfig.publicBaseUrl.startsWith('https://'),
        maxAge: resolved.credential.maxAgeMs,
        path: `/api/public/shares/${encodeURIComponent(token)}/media`,
      });
    }
    res.json({ share: resolved.share });
  });
  app.get('/api/public/shares/:token/media/:opaqueToken/original', async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const media = await imageService.originalForShareMedia(
        req.params.token as string,
        req.params.opaqueToken as string,
        cookieValue(req, 'imgbed_share_access'),
      );
      res.set({
        'Content-Type': media.row.mime_type,
        'Content-Length': String(media.content.length),
        'Content-Disposition': `${req.query.download === '1' ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(media.row.original_name)}`,
        'Cache-Control': 'private, no-store',
      });
      return res.end(media.content);
    } catch (error) {
      return next(error);
    }
  });
  app.get('/api/public/shares/:token/media/:opaqueToken/thumbnail', async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const media = await imageService.thumbnailForShareMedia(
        req.params.token as string,
        req.params.opaqueToken as string,
        cookieValue(req, 'imgbed_share_access'),
      );
      res.set({ 'Content-Type': 'image/webp', 'Cache-Control': 'private, no-store' });
      return res.sendFile(media.absolutePath, { dotfiles: 'deny' });
    } catch (error) {
      return next(error);
    }
  });
  app.get('/share/:token', (_req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.sendFile(path.join(appConfig.publicDir, 'share.html'));
  });
  app.post('/mcp', sharedMcpLimit, requireAuth, async (req, res) => {
    await handleMcpRequest(req, res, imageService, baseUrl(req, appConfig));
  });
  app.all('/mcp', requireAuth, (_req, res) => {
    return res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed' },
      id: null,
    });
  });

  app.use(
    express.static(appConfig.publicDir, {
      index: 'index.html',
      dotfiles: 'deny',
      maxAge: '1h',
    }),
  );

  app.use((_req, res) => res.status(404).json({ error: { code: 'not_found', message: '接口不存在' } }));

  const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
    if (res.headersSent) return;
    if (error instanceof multer.MulterError) {
      const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      res.status(status).json({ error: { code: error.code.toLowerCase(), message: error.message } });
      return;
    }
    if (error instanceof AppError) {
      res.status(error.status).json({ error: { code: error.code, message: error.message } });
      return;
    }
    console.error(error);
    res.status(500).json({ error: { code: 'internal_error', message: '服务器内部错误' } });
  };
  app.use(errorHandler);
  return app;
}
