import { AppError } from './errors.js';

export interface DetectedImage {
  mimeType: string;
  extension: string;
}

export interface ImageMetadata extends DetectedImage {
  width: number | null;
  height: number | null;
  hasExif: boolean;
  hasGps: boolean;
}

function uint24LE(buffer: Buffer, offset: number): number {
  return buffer[offset]! | (buffer[offset + 1]! << 8) | (buffer[offset + 2]! << 16);
}

function jpegMetadata(buffer: Buffer): Omit<ImageMetadata, keyof DetectedImage> {
  let offset = 2;
  let width: number | null = null;
  let height: number | null = null;
  let hasExif = false;
  let hasGps = false;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1]!;
    offset += 2;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01) continue;
    if (marker >= 0xd0 && marker <= 0xd7) continue;
    if (offset + 2 > buffer.length) break;
    const length = buffer.readUInt16BE(offset);
    if (length < 2 || offset + length > buffer.length) break;
    const payload = offset + 2;
    if (
      [
        0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7,
        0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
      ].includes(marker) &&
      payload + 5 <= buffer.length
    ) {
      height = buffer.readUInt16BE(payload + 1);
      width = buffer.readUInt16BE(payload + 3);
    }
    if (
      marker === 0xe1 &&
      payload + 6 <= buffer.length &&
      buffer.subarray(payload, payload + 6).equals(Buffer.from('Exif\0\0', 'binary'))
    ) {
      hasExif = true;
      const tiff = payload + 6;
      const littleEndian = buffer.subarray(tiff, tiff + 2).toString('ascii') === 'II';
      const read16 = (position: number) =>
        littleEndian ? buffer.readUInt16LE(position) : buffer.readUInt16BE(position);
      const read32 = (position: number) =>
        littleEndian ? buffer.readUInt32LE(position) : buffer.readUInt32BE(position);
      try {
        const ifd0 = tiff + read32(tiff + 4);
        const count = read16(ifd0);
        for (let index = 0; index < count; index += 1) {
          const entry = ifd0 + 2 + index * 12;
          if (entry + 12 > offset + length) break;
          if (read16(entry) !== 0x8825) continue;
          const gpsIfd = tiff + read32(entry + 8);
          const gpsEntries = read16(gpsIfd);
          for (let gpsIndex = 0; gpsIndex < gpsEntries; gpsIndex += 1) {
            const gpsEntry = gpsIfd + 2 + gpsIndex * 12;
            if (gpsEntry + 12 > offset + length) break;
            if ([1, 2, 3, 4].includes(read16(gpsEntry))) {
              hasGps = true;
              break;
            }
          }
        }
      } catch {
        // A malformed EXIF block must not make an otherwise valid JPEG unusable.
      }
    }
    if (marker === 0xda) break;
    offset += length;
  }
  return { width, height, hasExif, hasGps };
}

export function inspectImage(buffer: Buffer): ImageMetadata {
  const detected = detectImage(buffer);
  let width: number | null = null;
  let height: number | null = null;
  let hasExif = false;
  let hasGps = false;
  if (detected.extension === 'png' && buffer.length >= 24) {
    width = buffer.readUInt32BE(16);
    height = buffer.readUInt32BE(20);
  } else if (detected.extension === 'gif' && buffer.length >= 10) {
    width = buffer.readUInt16LE(6);
    height = buffer.readUInt16LE(8);
  } else if (detected.extension === 'bmp' && buffer.length >= 26) {
    width = Math.abs(buffer.readInt32LE(18));
    height = Math.abs(buffer.readInt32LE(22));
  } else if (detected.extension === 'jpg') {
    ({ width, height, hasExif, hasGps } = jpegMetadata(buffer));
  } else if (detected.extension === 'webp' && buffer.length >= 30) {
    const kind = buffer.subarray(12, 16).toString('ascii');
    if (kind === 'VP8X') {
      width = uint24LE(buffer, 24) + 1;
      height = uint24LE(buffer, 27) + 1;
    } else if (kind === 'VP8 ' && buffer.subarray(23, 26).equals(Buffer.from([0x9d, 0x01, 0x2a]))) {
      width = buffer.readUInt16LE(26) & 0x3fff;
      height = buffer.readUInt16LE(28) & 0x3fff;
    } else if (kind === 'VP8L' && buffer[20] === 0x2f) {
      width = 1 + buffer[21]! + ((buffer[22]! & 0x3f) << 8);
      height = 1 + (buffer[22]! >> 6) + (buffer[23]! << 2) + ((buffer[24]! & 0x0f) << 10);
    }
    hasExif = buffer.includes(Buffer.from('EXIF'));
  } else if (detected.extension === 'avif') {
    const ispe = buffer.indexOf(Buffer.from('ispe'));
    if (ispe >= 4 && ispe + 16 <= buffer.length) {
      width = buffer.readUInt32BE(ispe + 8);
      height = buffer.readUInt32BE(ispe + 12);
    }
    hasExif = buffer.includes(Buffer.from('Exif'));
  }
  if (!width || !height || width < 1 || height < 1) {
    width = null;
    height = null;
  }
  return { ...detected, width, height, hasExif, hasGps };
}

export function detectImage(buffer: Buffer): DetectedImage {
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    )
  ) {
    return { mimeType: 'image/png', extension: 'png' };
  }
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return { mimeType: 'image/jpeg', extension: 'jpg' };
  }
  const head6 = buffer.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') {
    return { mimeType: 'image/gif', extension: 'gif' };
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mimeType: 'image/webp', extension: 'webp' };
  }
  if (buffer.length >= 2 && buffer.subarray(0, 2).toString('ascii') === 'BM') {
    return { mimeType: 'image/bmp', extension: 'bmp' };
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(4, 8).toString('ascii') === 'ftyp' &&
    ['avif', 'avis'].includes(buffer.subarray(8, 12).toString('ascii'))
  ) {
    return { mimeType: 'image/avif', extension: 'avif' };
  }
  throw new AppError(
    415,
    'unsupported_image',
    '仅支持 PNG、JPEG、GIF、WebP、BMP 和 AVIF 图片',
  );
}
