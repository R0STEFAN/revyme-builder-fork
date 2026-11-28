import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function toBuffer(data: string | Uint8Array, encoding: BufferEncoding = 'utf8'): Buffer {
  if (typeof data === 'string') {
    return Buffer.from(data, encoding);
  }
  return Buffer.isBuffer(data)
    ? data
    : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

/**
 * Write `data` to a unique temporary sibling file with exclusive creation (`wx`),
 * flush it with `fs.fsyncSync`, close the descriptor, and publish via `publish(tmpPath)`.
 * Any leftover temp file is unlinked in `finally`.
 */
export function writeTempAndPublishSync(
  targetPath: string,
  data: string | Uint8Array,
  publish: (tmpPath: string) => void,
  encoding: BufferEncoding = 'utf8'
): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomUUID()}`;
  let fd: number | null = null;
  let created = false;

  try {
    fd = fs.openSync(tmpPath, 'wx');
    created = true;
    const buf = toBuffer(data, encoding);
    let offset = 0;
    while (offset < buf.byteLength) {
      const written = fs.writeSync(fd, buf, offset, buf.byteLength - offset);
      if (written <= 0) {
        throw new Error(`Short write to temporary file: ${tmpPath}`);
      }
      offset += written;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    publish(tmpPath);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure during cleanup
      }
    }
    if (created) {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // ignore unlink failure during cleanup
      }
    }
  }
}

/**
 * Atomically write string or binary data to `targetPath` via temp + fsync + rename.
 */
export function writeFileAtomicSync(
  targetPath: string,
  data: string | Uint8Array,
  encoding?: BufferEncoding
): void {
  writeTempAndPublishSync(
    targetPath,
    data,
    (tmpPath) => {
      fs.renameSync(tmpPath, targetPath);
    },
    encoding
  );
}

/**
 * Atomically write a JSON-serializable value to `targetPath`.
 */
export function writeJsonAtomicSync(
  targetPath: string,
  value: unknown,
  pretty = true
): void {
  const serialized = pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError(`Cannot serialize non-JSON value for ${targetPath}`);
  }
  writeFileAtomicSync(targetPath, serialized, 'utf8');
}
