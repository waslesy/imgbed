import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { AppConfig } from './config.js';
import type { ImageRow } from './database.js';
import { inspectImage } from './image-format.js';

interface LegacyRecord {
  id?: string;
  filename?: string;
  name?: string;
  size?: number;
  type?: string;
  ts?: number;
  archived?: boolean;
}

function loadLegacyRecords(rootDir: string): Map<string, LegacyRecord> {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(rootDir, 'data.json'), 'utf8')) as LegacyRecord[];
    return new Map(parsed.filter((item) => item.filename).map((item) => [item.filename!, item]));
  } catch {
    return new Map();
  }
}

function walkFiles(directory: string, prefix = ''): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const relative = path.join(prefix, entry.name);
    return entry.isDirectory()
      ? walkFiles(path.join(directory, entry.name), relative)
      : [relative];
  });
}

export function migrateLegacyFiles(
  db: Database.Database,
  appConfig: AppConfig,
): { imported: number; skipped: number } {
  const legacy = loadLegacyRecords(appConfig.rootDir);
  const exists = db.prepare('SELECT 1 FROM images WHERE relative_path = ?');
  const insert = db.prepare(
    `INSERT OR IGNORE INTO images
     (id, original_name, relative_path, extension, mime_type, size, sha256,
      width, height, has_exif, has_gps, archived, created_at)
     VALUES (@id, @original_name, @relative_path, @extension, @mime_type, @size, @sha256,
             @width, @height, @has_exif, @has_gps, @archived, @created_at)`,
  );
  let imported = 0;
  let skipped = 0;
  const transaction = db.transaction(() => {
    for (const relativePath of walkFiles(appConfig.uploadDir)) {
      if (exists.get(relativePath)) continue;
      const absolutePath = path.join(appConfig.uploadDir, relativePath);
      try {
        const buffer = fs.readFileSync(absolutePath);
        const detected = inspectImage(buffer);
        const record = legacy.get(path.basename(relativePath));
        const stats = fs.statSync(absolutePath);
        const legacyId = record?.id?.replace(/[^0-9a-f-]/gi, '');
        const row: ImageRow = {
          id: legacyId && legacyId.length >= 16 ? legacyId : crypto.randomUUID(),
          original_name: record?.name || path.basename(relativePath),
          relative_path: relativePath,
          extension: detected.extension,
          mime_type: detected.mimeType,
          size: buffer.length,
          sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
          width: detected.width,
          height: detected.height,
          has_exif: detected.hasExif ? 1 : 0,
          has_gps: detected.hasGps ? 1 : 0,
          archived: record?.archived ? 1 : 0,
          deleting: 0,
          created_at: record?.ts || stats.mtimeMs,
          storage_strategy_id: 'local',
        };
        insert.run(row);
        imported += 1;
      } catch {
        skipped += 1;
      }
    }
  });
  transaction();
  return { imported, skipped };
}
