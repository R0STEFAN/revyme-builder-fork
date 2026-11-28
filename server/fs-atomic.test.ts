import fs, { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFileAtomicSync, writeJsonAtomicSync } from './fs-atomic';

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
});
