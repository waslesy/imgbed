import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Request } from 'express';
import type multer from 'multer';
import { AppError } from './errors.js';

export function createBatchDiskStorage(
  directory: string,
  maxBatchBytes: number,
): multer.StorageEngine {
  fs.mkdirSync(directory, { recursive: true });
  const totals = new WeakMap<Request, number>();

  return {
    _handleFile(req, file, callback) {
      const filename = `${crypto.randomUUID()}.upload`;
      const absolutePath = path.join(directory, filename);
      let size = 0;
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          const nextTotal = (totals.get(req) || 0) + chunk.length;
          if (nextTotal > maxBatchBytes) {
            done(
              new AppError(
                413,
                'batch_too_large',
                `批次文件累计大小超过 ${maxBatchBytes} 字节限制`,
              ),
            );
            return;
          }
          totals.set(req, nextTotal);
          size += chunk.length;
          done(null, chunk);
        },
      });

      void pipeline(
        file.stream,
        meter,
        fs.createWriteStream(absolutePath, { flags: 'wx' }),
      ).then(
        () => {
          callback(null, {
            destination: directory,
            filename,
            path: absolutePath,
            size,
          });
        },
        async (error: unknown) => {
          await fs.promises.unlink(absolutePath).catch(() => undefined);
          callback(error);
        },
      );
    },

    _removeFile(_req, file, callback) {
      fs.promises.unlink(file.path).then(
        () => callback(null),
        (error: NodeJS.ErrnoException) => callback(error.code === 'ENOENT' ? null : error),
      );
    },
  };
}
