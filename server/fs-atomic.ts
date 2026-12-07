import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RENAME_RETRY_DELAYS_MS = [20, 40, 80, 160, 320] as const;
const RETRYABLE_RENAME_ERROR_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

function toBuffer(data: string | Uint8Array, encoding: BufferEncoding = 'utf8'): Buffer {
  if (typeof data === 'string') {
    return Buffer.from(data, encoding);
  }
  return Buffer.isBuffer(data)
    ? data
    : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

/**
 * Compute the lowercase hex SHA-256 digest for string or binary byte input.
 */
export function sha256Bytes(data: string | Uint8Array, encoding: BufferEncoding = 'utf8'): string {
  return createHash('sha256').update(toBuffer(data, encoding)).digest('hex');
}

/**
 * Rename `tmpPath` onto `targetPath`, retrying transient Windows file-lock errors
 * (`EPERM`, `EACCES`, `EBUSY`) with exponential backoff across up to 6 total attempts.
 */
export function renameWithRetrySync(
  tmpPath: string,
  targetPath: string,
  renameImpl: (src: string, dst: string) => void = (src, dst) => fs.renameSync(src, dst)
): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameImpl(tmpPath, targetPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      if (!code || !RETRYABLE_RENAME_ERROR_CODES.has(code) || attempt >= RENAME_RETRY_DELAYS_MS.length) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_RETRY_DELAYS_MS[attempt]);
    }
  }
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
      renameWithRetrySync(tmpPath, targetPath);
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
