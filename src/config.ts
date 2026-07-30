import path from 'node:path';

const rootDir = path.resolve(process.env.IMGBED_ROOT_DIR || process.cwd());

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveFromRoot(value: string | undefined, fallback: string): string {
  return path.resolve(rootDir, value || fallback);
}

const configuredTokens = (process.env.IMGBED_TOKEN || '')
  .split(',')
  .map((token) => token.trim())
  .filter(Boolean);

// Keep the old personal installation usable while moving from password login to token auth.
const legacyToken = process.env.IMGBED_PASS?.trim();
if (configuredTokens.length === 0 && legacyToken) configuredTokens.push(legacyToken);

export const config = {
  rootDir,
  host: process.env.IMGBED_HOST || '0.0.0.0',
  port: positiveInt(process.env.IMGBED_PORT, 3210),
  publicBaseUrl: process.env.IMGBED_PUBLIC_BASE_URL?.replace(/\/+$/, '') || '',
  dataDir: resolveFromRoot(process.env.IMGBED_DATA_DIR, 'data'),
  uploadDir: resolveFromRoot(process.env.IMGBED_UPLOAD_DIR, 'uploads'),
  uploadTempDir: resolveFromRoot(process.env.IMGBED_UPLOAD_TEMP_DIR, 'data/upload-temp'),
  thumbnailDir: resolveFromRoot(process.env.IMGBED_THUMBNAIL_DIR, 'data/thumbnails'),
  publicDir: path.join(rootDir, 'public'),
  databasePath: resolveFromRoot(process.env.IMGBED_DATABASE, 'data/imgbed.db'),
  maxFileBytes: positiveInt(process.env.IMGBED_MAX_FILE_MB, 30) * 1024 * 1024,
  maxBatch: positiveInt(process.env.IMGBED_MAX_BATCH, 20),
  maxBatchBytes: positiveInt(process.env.IMGBED_MAX_BATCH_MB, 120) * 1024 * 1024,
  maxPixels: positiveInt(process.env.IMGBED_MAX_PIXELS, 80_000_000),
  thumbnailWidth: positiveInt(process.env.IMGBED_THUMBNAIL_WIDTH, 720),
  thumbnailQuality: Math.min(
    100,
    positiveInt(process.env.IMGBED_THUMBNAIL_QUALITY, 84),
  ),
  apiRateLimit: positiveInt(process.env.IMGBED_API_RATE_LIMIT, 240),
  authFailureLimit: positiveInt(process.env.IMGBED_AUTH_FAILURE_LIMIT, 5),
  authCooldownSeconds: positiveInt(process.env.IMGBED_AUTH_COOLDOWN_SECONDS, 300),
  authHeader: (process.env.IMGBED_AUTH_HEADER || 'Authorization').toLowerCase(),
  authScheme: process.env.IMGBED_AUTH_SCHEME ?? 'Bearer',
  // Required before credentials for a remote storage strategy can be persisted.
  // Changing this value makes existing encrypted credentials unreadable.
  storageEncryptionKey: process.env.IMGBED_STORAGE_ENCRYPTION_KEY || '',
  tokens: configuredTokens,
  trustProxy: process.env.IMGBED_TRUST_PROXY === 'true',
};

export type AppConfig = typeof config;
