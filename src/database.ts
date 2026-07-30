import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { AppConfig } from './config.js';

export interface ImageRow {
  id: string;
  original_name: string;
  relative_path: string;
  extension: string;
  mime_type: string;
  size: number;
  sha256: string | null;
  width: number | null;
  height: number | null;
  has_exif: number;
  has_gps: number;
  archived: number;
  deleting: number;
  created_at: number;
  storage_strategy_id: string;
}

export interface DeletedImageRow {
  id: string;
  extension: string;
  deleted_at: number;
}

export function createDatabase(appConfig: AppConfig): Database.Database {
  fs.mkdirSync(path.dirname(appConfig.databasePath), { recursive: true });
  const db = new Database(appConfig.databasePath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS storage_strategies (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      driver TEXT NOT NULL,
      config_json TEXT NOT NULL DEFAULT '{}',
      secrets_encrypted TEXT,
      is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_storage_strategies_default
      ON storage_strategies(is_default) WHERE is_default = 1;

    CREATE TABLE IF NOT EXISTS images (
      id TEXT PRIMARY KEY,
      original_name TEXT NOT NULL,
      relative_path TEXT NOT NULL UNIQUE,
      extension TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size INTEGER NOT NULL CHECK (size >= 0),
      sha256 TEXT,
      width INTEGER,
      height INTEGER,
      has_exif INTEGER NOT NULL DEFAULT 0 CHECK (has_exif IN (0, 1)),
      has_gps INTEGER NOT NULL DEFAULT 0 CHECK (has_gps IN (0, 1)),
      archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
      deleting INTEGER NOT NULL DEFAULT 0 CHECK (deleting IN (0, 1)),
      created_at INTEGER NOT NULL,
      storage_strategy_id TEXT NOT NULL DEFAULT 'local'
        REFERENCES storage_strategies(id)
    );

    CREATE INDEX IF NOT EXISTS idx_images_created_at ON images(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_images_archived ON images(archived, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_images_sha256 ON images(sha256);

    CREATE TABLE IF NOT EXISTS deleted_images (
      id TEXT PRIMARY KEY,
      extension TEXT NOT NULL,
      deleted_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS deletion_jobs (
      image_id TEXT PRIMARY KEY,
      storage_strategy_id TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      extension TEXT NOT NULL,
      staged_original_path TEXT,
      staged_thumbnail_path TEXT,
      state TEXT NOT NULL CHECK (state IN ('prepared', 'staged', 'deleting', 'committed')),
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tags (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS image_tags (
      image_id TEXT NOT NULL REFERENCES images(id) ON DELETE CASCADE,
      tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      PRIMARY KEY (image_id, tag_id)
    );

    CREATE INDEX IF NOT EXISTS idx_image_tags_tag ON image_tags(tag_id, image_id);

    CREATE TABLE IF NOT EXISTS tag_index (
      id TEXT PRIMARY KEY,
      tag TEXT NOT NULL UNIQUE COLLATE NOCASE,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tag_index_aliases (
      index_id TEXT NOT NULL REFERENCES tag_index(id) ON DELETE CASCADE,
      alias TEXT NOT NULL UNIQUE COLLATE NOCASE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (index_id, alias)
    );

    CREATE INDEX IF NOT EXISTS idx_tag_index_aliases_index
      ON tag_index_aliases(index_id, alias);

    CREATE TABLE IF NOT EXISTS albums (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      description TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS album_images (
      album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
      image_id TEXT NOT NULL REFERENCES images(id) ON DELETE CASCADE,
      added_at INTEGER NOT NULL,
      PRIMARY KEY (album_id, image_id)
    );

    CREATE INDEX IF NOT EXISTS idx_album_images_image ON album_images(image_id, album_id);

    CREATE TABLE IF NOT EXISTS shares (
      id TEXT PRIMARY KEY,
      token TEXT NOT NULL UNIQUE,
      image_id TEXT REFERENCES images(id) ON DELETE CASCADE,
      album_id TEXT REFERENCES albums(id) ON DELETE CASCADE,
      password_hash TEXT,
      expires_at INTEGER,
      created_at INTEGER NOT NULL,
      CHECK ((image_id IS NOT NULL AND album_id IS NULL) OR (image_id IS NULL AND album_id IS NOT NULL))
    );

    CREATE TABLE IF NOT EXISTS share_media_items (
      share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
      image_id TEXT NOT NULL REFERENCES images(id) ON DELETE CASCADE,
      opaque_token TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (share_id, image_id)
    );

    CREATE INDEX IF NOT EXISTS idx_share_media_items_token
      ON share_media_items(share_id, opaque_token);

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  const imageColumns = new Set(
    (db.prepare('PRAGMA table_info(images)').all() as Array<{ name: string }>).map(
      (column) => column.name,
    ),
  );
  const migrations = [
    ['width', 'ALTER TABLE images ADD COLUMN width INTEGER'],
    ['height', 'ALTER TABLE images ADD COLUMN height INTEGER'],
    [
      'has_exif',
      'ALTER TABLE images ADD COLUMN has_exif INTEGER NOT NULL DEFAULT 0 CHECK (has_exif IN (0, 1))',
    ],
    [
      'has_gps',
      'ALTER TABLE images ADD COLUMN has_gps INTEGER NOT NULL DEFAULT 0 CHECK (has_gps IN (0, 1))',
    ],
    [
      'storage_strategy_id',
      "ALTER TABLE images ADD COLUMN storage_strategy_id TEXT NOT NULL DEFAULT 'local'",
    ],
    [
      'deleting',
      'ALTER TABLE images ADD COLUMN deleting INTEGER NOT NULL DEFAULT 0 CHECK (deleting IN (0, 1))',
    ],
  ] as const;
  for (const [column, sql] of migrations) {
    if (!imageColumns.has(column)) db.exec(sql);
  }
  const now = Date.now();
  db.prepare(
    `INSERT OR IGNORE INTO storage_strategies
     (id, name, driver, config_json, is_default, created_at, updated_at)
     VALUES ('local', '本地存储', 'local', '{}', 1, ?, ?)`,
  ).run(now, now);
  db.prepare(
    "UPDATE images SET storage_strategy_id = 'local' WHERE storage_strategy_id IS NULL OR storage_strategy_id = ''",
  ).run();
  return db;
}
