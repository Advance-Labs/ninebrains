import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionImageStore } from './session-image-store';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const SAMPLES: [string, string, Uint8Array][] = [
  ['image/png', 'png', PNG],
  ['image/jpeg', 'jpg', Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0])],
  ['image/gif', 'gif', new TextEncoder().encode('GIF89a...')],
  ['image/webp', 'webp', new TextEncoder().encode('RIFF0000WEBPVP8 ')],
];

const file = (mimeType: string, data: Uint8Array) => ({
  mimeType,
  name: '../../evil.sh',
  bytes: async () => data,
});

describe('SessionImageStore', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'session-images-'));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it.each(SAMPLES)('stores %s under a name the host chose', async (mimeType, ext, data) => {
    const result = await new SessionImageStore(root).put('../../escape', file(mimeType, data));

    if (!result.success) throw new Error(result.error.message);
    expect(relative(root, result.data.path)).toMatch(
      new RegExp(`^[a-f0-9]{64}[\\\\/][a-f0-9-]{36}\\.${ext}$`, 'u')
    );
    expect(new Uint8Array(await readFile(result.data.path))).toEqual(data);
  });

  it.skipIf(process.platform === 'win32')('keeps images private to the host user', async () => {
    const result = await new SessionImageStore(root).put('session', file('image/png', PNG));

    if (!result.success) throw new Error(result.error.message);
    expect((await stat(result.data.path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(result.data.path, '..'))).mode & 0o777).toBe(0o700);
  });

  it.each([
    ['a script declared as an image', 'image/png', new TextEncoder().encode('#!/bin/sh\n')],
    ['a PNG declared as a JPEG', 'image/jpeg', PNG],
    ['an empty file', 'image/png', new Uint8Array()],
    ['an unaccepted type', 'image/svg+xml', new TextEncoder().encode('<svg/>')],
  ])('rejects %s without writing anything', async (_name, mimeType, data) => {
    const result = await new SessionImageStore(root).put('session', file(mimeType, data));

    expect(result).toMatchObject({ success: false, error: { type: 'upload-rejected' } });
    expect(await readdir(root)).toEqual([]);
  });

  it('drops images of sessions that no longer exist, and nothing else in the directory', async () => {
    const store = new SessionImageStore(root);
    await store.put('alive', file('image/png', PNG));
    await store.put('dead', file('image/png', PNG));
    await writeFile(join(root, 'not-ours.txt'), 'x');

    await store.retain(() => ['alive']);

    expect(await readdir(root)).toHaveLength(2);
    expect(await readdir(root)).toContain('not-ours.txt');
    await expect(new SessionImageStore(join(root, 'absent')).retain(() => [])).resolves.toBe(
      undefined
    );
  });

  it("removes only the given session's images", async () => {
    const store = new SessionImageStore(root);
    await store.put('first', file('image/png', PNG));
    const kept = await store.put('second', file('image/png', PNG));

    await store.remove('first');
    await store.remove('never-uploaded');

    expect(await readdir(root)).toHaveLength(1);
    if (!kept.success) throw new Error(kept.error.message);
    await expect(stat(kept.data.path)).resolves.toBeDefined();
  });
});
