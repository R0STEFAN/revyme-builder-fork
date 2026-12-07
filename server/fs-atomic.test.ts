import { createHash } from 'node:crypto';
import fs, { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  renameWithRetrySync,
  sha256Bytes,
  writeFileAtomicSync,
  writeJsonAtomicSync,
} from './fs-atomic';

describe('writeFileAtomicSync', () => {
  const tempDirs: string[] = [];

  const makeTempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'revyme-atomic-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes atomically with unique temp names leaving zero .tmp artifacts', () => {
    const dir = makeTempDir();
    const target = join(dir, 'project.json');
    writeFileAtomicSync(target, 'first');
    writeJsonAtomicSync(target, { ok: true });
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ ok: true });
    expect(readdirSync(dir)).toEqual(['project.json']);
  });

  it('creates missing parent directories automatically', () => {
    const dir = makeTempDir();
    const target = join(dir, 'nested', 'deep', 'config.json');
    writeJsonAtomicSync(target, { nested: 1 });
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ nested: 1 });
    expect(readdirSync(join(dir, 'nested', 'deep'))).toEqual(['config.json']);
  });

  it('writes Uint8Array binary payloads and slices accurately', () => {
    const dir = makeTempDir();
    const target = join(dir, 'asset.bin');
    const raw = new Uint8Array([0x00, 0x89, 0x50, 0x4e, 0x47, 0xff]);
    const slice = raw.subarray(1, 5);

    writeFileAtomicSync(target, slice);
    expect(Array.from(readFileSync(target))).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(readdirSync(dir)).toEqual(['asset.bin']);
  });

  it('supports compact JSON when pretty is false and pretty JSON by default', () => {
    const dir = makeTempDir();
    const prettyPath = join(dir, 'pretty.json');
    const compactPath = join(dir, 'compact.json');

    writeJsonAtomicSync(prettyPath, { a: 1 });
    writeJsonAtomicSync(compactPath, { a: 1 }, false);

    expect(readFileSync(prettyPath, 'utf8')).toBe('{\n  "a": 1\n}');
    expect(readFileSync(compactPath, 'utf8')).toBe('{"a":1}');
  });

  it('uses pid+uuid temp path, wx exclusive open, and fsync before rename', () => {
    const dir = makeTempDir();
    const target = join(dir, 'sync.txt');
    const openSpy = vi.spyOn(fs, 'openSync');
    const fsyncSpy = vi.spyOn(fs, 'fsyncSync');
    const renameSpy = vi.spyOn(fs, 'renameSync');

    writeFileAtomicSync(target, 'durable');

    expect(openSpy).toHaveBeenCalledTimes(1);
    const [tmpArg, flagsArg] = openSpy.mock.calls[0];
    expect(String(tmpArg)).toMatch(
      new RegExp(`\\.tmp\\.${process.pid}\\.[0-9a-f-]{36}$`, 'i')
    );
    expect(flagsArg).toBe('wx');
    expect(fsyncSpy).toHaveBeenCalledTimes(1);
    expect(renameSpy).toHaveBeenCalledWith(tmpArg, target);
    expect(readdirSync(dir)).toEqual(['sync.txt']);
  });

  it('cleans up temp file when writeSync fails and preserves existing target', () => {
    const dir = makeTempDir();
    const target = join(dir, 'preserve.json');
    writeJsonAtomicSync(target, { version: 1 });

    vi.spyOn(fs, 'writeSync').mockImplementation(() => {
      throw new Error('simulated disk full');
    });

    expect(() => writeJsonAtomicSync(target, { version: 2 })).toThrow('simulated disk full');
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ version: 1 });
    expect(readdirSync(dir)).toEqual(['preserve.json']);
  });

  it('cleans up temp file when renameSync fails and preserves existing target', () => {
    const dir = makeTempDir();
    const target = join(dir, 'rename-fail.json');
    writeJsonAtomicSync(target, { version: 1 });

    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('simulated rename failure');
    });

    expect(() => writeJsonAtomicSync(target, { version: 2 })).toThrow('simulated rename failure');
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ version: 1 });
    expect(readdirSync(dir)).toEqual(['rename-fail.json']);
  });

  it('retries transient EBUSY on fs.renameSync during writeFileAtomicSync', () => {
    const dir = makeTempDir();
    const target = join(dir, 'retry-ebusy.json');
    const origRename = fs.renameSync.bind(fs);
    let calls = 0;

    vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
      calls++;
      if (calls <= 2) {
        const err = new Error('busy') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        throw err;
      }
      origRename(src, dst);
    });

    writeJsonAtomicSync(target, { retried: true });
    expect(calls).toBe(3);
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ retried: true });
    expect(readdirSync(dir)).toEqual(['retry-ebusy.json']);
  });
});

describe('renameWithRetrySync', () => {
  it('retries transient EPERM, EACCES, and EBUSY and succeeds within 6 attempts', () => {
    const codes = ['EPERM', 'EACCES', 'EBUSY', 'EPERM', 'EBUSY'] as const;
    let attempts = 0;

    renameWithRetrySync('tmp', 'dst', () => {
      attempts++;
      if (attempts <= codes.length) {
        const err = new Error(`transient ${codes[attempts - 1]}`) as NodeJS.ErrnoException;
        err.code = codes[attempts - 1];
        throw err;
      }
    });

    expect(attempts).toBe(6);
  });

  it('stops immediately on non-retryable errors such as ENOENT', () => {
    let attempts = 0;
    const err = new Error('missing source') as NodeJS.ErrnoException;
    err.code = 'ENOENT';

    expect(() =>
      renameWithRetrySync('tmp', 'dst', () => {
        attempts++;
        throw err;
      })
    ).toThrow('missing source');

    expect(attempts).toBe(1);
  });

  it('rethrows after exhausting all 5 retries (6 total attempts)', () => {
    let attempts = 0;
    const err = new Error('persistent EPERM') as NodeJS.ErrnoException;
    err.code = 'EPERM';

    expect(() =>
      renameWithRetrySync('tmp', 'dst', () => {
        attempts++;
        throw err;
      })
    ).toThrow('persistent EPERM');

    expect(attempts).toBe(6);
  });
});

describe('sha256Bytes', () => {
  it('computes SHA-256 hex for UTF-8 strings and custom encodings', () => {
    expect(sha256Bytes('hello world')).toBe(
      createHash('sha256').update('hello world', 'utf8').digest('hex')
    );
    expect(sha256Bytes('68656c6c6f', 'hex')).toBe(
      createHash('sha256').update(Buffer.from('hello', 'utf8')).digest('hex')
    );
  });

  it('computes SHA-256 hex for Uint8Array slices accurately', () => {
    const raw = new Uint8Array([0x00, 0x89, 0x50, 0x4e, 0x47, 0xff]);
    const slice = raw.subarray(1, 5);
    expect(sha256Bytes(slice)).toBe(
      createHash('sha256').update(Buffer.from([0x89, 0x50, 0x4e, 0x47])).digest('hex')
    );
  });
});
