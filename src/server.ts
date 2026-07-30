import fs from 'node:fs';
import dotenv from 'dotenv';
import { createApp } from './app.js';
import { createDatabase } from './database.js';
import { ImageService } from './image-service.js';
import { migrateLegacyFiles } from './legacy-migration.js';

// Configuration files belong to the standalone server entry point. Keeping
// this side effect out of config.ts lets embedded/test instances supply an
// explicit isolated AppConfig without reading a caller's .env file.
dotenv.config({ quiet: true });
const { config } = await import('./config.js');

fs.mkdirSync(config.dataDir, { recursive: true });
fs.mkdirSync(config.uploadDir, { recursive: true });

if (!config.tokens.length) {
  console.error('缺少 IMGBED_TOKEN。请复制 .env.example 为 .env 并配置长随机 Token。');
  process.exit(1);
}

const db = createDatabase(config);
const migration = migrateLegacyFiles(db, config);
const imageService = new ImageService(db, config);
await imageService.recoverPendingDeletions();
const app = createApp(config, imageService);
const server = app.listen(config.port, config.host, () => {
  console.log(`图床已启动：http://${config.host}:${config.port}`);
  console.log(`MCP Endpoint：http://${config.host}:${config.port}/mcp`);
  if (migration.imported || migration.skipped) {
    console.log(`旧图片扫描：导入 ${migration.imported}，跳过 ${migration.skipped}`);
  }
  if (!process.env.IMGBED_TOKEN && process.env.IMGBED_PASS) {
    console.warn('当前使用兼容的 IMGBED_PASS 作为 Token，建议改为 IMGBED_TOKEN。');
  }
});

function shutdown() {
  server.close(() => {
    db.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
