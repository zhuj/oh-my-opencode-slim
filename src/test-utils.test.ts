/// <reference types="bun-types" />

import { expect, spyOn, test } from 'bun:test';
import {
  access,
  copyFile,
  mkdir,
  readdir,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTmpDir, removeTmpDir, withTmpDir } from './test-utils';

test('withTmpDir cleans up after a successful callback', async () => {
  let tmp = '';

  const created = await withTmpDir(async (directory) => {
    tmp = directory;
    await writeFile(join(directory, 'fixture.txt'), 'fixture');
    return access(join(directory, 'fixture.txt')).then(() => true);
  });

  expect(created).toBe(true);
  await expect(access(tmp)).rejects.toThrow();
});

test('withTmpDir cleans up after a failing callback', async () => {
  let tmp = '';

  await expect(
    withTmpDir(async (directory) => {
      tmp = directory;
      throw new Error('fixture failure');
    }),
  ).rejects.toThrow('fixture failure');

  await expect(access(tmp)).rejects.toThrow();
});

test('createTmpDir rejects prefixes that are not one path component', () => {
  for (const prefix of [
    '',
    '.',
    '..',
    '../outside',
    'nested/name',
    'bad\\name',
    'bad\0name',
  ]) {
    expect(() => createTmpDir(prefix)).toThrow();
  }
});

test('removeTmpDir rejects paths outside the system temporary root', () => {
  expect(() => removeTmpDir('/')).toThrow('outside test scratch root');
});

test('parallel leases share the project scratch root, not their contents', async () => {
  const roots = new Set<string>();
  const lease = async (value: string) => {
    // Exercise both the descriptive admission and the existing callback form.
    await withTmpDir('parallel-fixture-', async (directory) => {
      roots.add(directory);
      expect(basename(directory)).toStartWith('parallel-fixture-');
      expect(basename(dirname(directory))).toBe('.tmp');
      const path = join(directory, 'fixture.txt');
      await writeFile(path, value, { flag: 'wx' });
      expect(await Bun.file(path).text()).toBe(value);
    });
  };
  const results = await Promise.allSettled([lease('first'), lease('second')]);
  expect(results.map(({ status }) => status)).toEqual([
    'fulfilled',
    'fulfilled',
  ]);
  expect(roots.size).toBe(2);
  for (const root of roots) await expect(access(root)).rejects.toThrow();
});

test('cleanup retains a cancelled callback failure', async () => {
  const abort = new AbortController();
  let root = '';
  const result = withTmpDir('cancelled-fixture-', async (directory) => {
    root = directory;
    abort.abort();
    abort.signal.throwIfAborted();
  });
  await expect(result).rejects.toBe(abort.signal.reason);
  await expect(access(root)).rejects.toThrow();
});

test.skipIf(process.platform === 'win32')(
  'refuses a scratch root redirected through a symlink',
  async () => {
    await withTmpDir(async (directory) => {
      const mockProject = join(directory, 'project');
      const mockSource = join(mockProject, 'src');
      const redirect = join(directory, 'redirect');
      await mkdir(mockSource, { recursive: true });
      await mkdir(redirect);
      await symlink(redirect, join(mockProject, '.tmp'));
      const helper = join(mockSource, 'test-utils.ts');
      await copyFile(join(import.meta.dir, 'test-utils.ts'), helper);
      const isolated = await import(pathToFileURL(helper).href);
      expect(() => isolated.createTmpDir('unsafe-fixture-')).toThrow(
        'not a real directory',
      );
      expect(await readdir(redirect)).toEqual([]);
    });
  },
);

test.skipIf(process.platform === 'win32')(
  'reports a cleanup failure without masking the callback error',
  async () => {
    await withTmpDir('scratch-cleanup-', async (directory) => {
      const mockSource = join(directory, 'src');
      const helper = join(mockSource, 'test-utils.ts');
      const scratch = join(directory, '.tmp');
      const moved = join(directory, 'moved');
      const redirect = join(directory, 'redirect');
      await mkdir(mockSource);
      await mkdir(redirect);
      await copyFile(join(import.meta.dir, 'test-utils.ts'), helper);
      const isolated = await import(pathToFileURL(helper).href);
      const primary = new Error('callback rejected');
      const report = spyOn(console, 'error').mockImplementation(() => {});
      try {
        await expect(
          isolated.withTmpDir('fixture-', async (fixture: string) => {
            await rename(scratch, moved);
            await symlink(redirect, scratch);
            await mkdir(join(redirect, basename(fixture)));
            throw primary;
          }),
        ).rejects.toBe(primary);
        expect(report).toHaveBeenCalledTimes(1);
        expect(await readdir(redirect)).toHaveLength(1);
      } finally {
        report.mockRestore();
      }
    });
  },
);
