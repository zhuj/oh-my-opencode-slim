import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const DEFAULT_PREFIX = 'oh-my-opencode-slim-test-';
const leases = new Map<string, { dev: number; ino: number }>();

function scratchRoot(): string {
  return join(realpathSync(join(import.meta.dir, '..')), '.tmp');
}

function checkedRoot(root: string) {
  const entry = lstatSync(root);
  if (!entry.isDirectory() || realpathSync(root) !== root) {
    throw new Error(`Test scratch root is not a real directory: ${root}`);
  }
  return entry;
}

function validatePrefix(prefix: string): void {
  if (
    prefix.length === 0 ||
    prefix === '.' ||
    prefix === '..' ||
    prefix.includes('\0') ||
    /[<>:"/\\|?*]/.test(prefix)
  ) {
    throw new Error(
      `Temporary directory prefix must be one path component: ${prefix}`,
    );
  }
}

/** Existing synchronous fixture/preload leases must be paired with removal. */
export function createTmpDir(prefix = DEFAULT_PREFIX): string {
  validatePrefix(prefix);
  const root = scratchRoot();
  try {
    mkdirSync(root, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const { dev, ino } = checkedRoot(root);
  const directory = mkdtempSync(join(root, prefix));
  leases.set(directory, { dev, ino });
  return directory;
}

function checkLease(directory: string): boolean {
  const root = scratchRoot();
  if (dirname(directory) !== root) {
    throw new Error(
      `Temporary directory is outside test scratch root: ${directory}`,
    );
  }
  const lease = leases.get(directory);
  const { dev, ino } = checkedRoot(root);
  // Some existing caller teardowns retry cleanup after a fixture removes it.
  if (!lease && !lstatSync(directory, { throwIfNoEntry: false })) return false;
  if (!lease || lease.dev !== dev || lease.ino !== ino) {
    throw new Error(
      `Temporary directory is not an active test scratch lease: ${directory}`,
    );
  }
  return true;
}

export function removeTmpDir(directory: string): void {
  if (!checkLease(directory)) return;
  rmSync(directory, { recursive: true, force: true });
  leases.delete(directory);
}

function handleCleanupError(error: unknown, callbackFailed: boolean): void {
  if (!callbackFailed) throw error;
  console.error('Test scratch cleanup failed:', error);
}

export function withTmpDir<T>(
  callback: (directory: string) => Promise<T>,
): Promise<T>;
export function withTmpDir<T>(
  prefix: string,
  callback: (directory: string) => Promise<T>,
): Promise<T>;
export async function withTmpDir<T>(
  prefix: string | ((directory: string) => Promise<T>),
  callback?: (directory: string) => Promise<T>,
): Promise<T> {
  const run = typeof prefix === 'function' ? prefix : callback;
  if (!run) throw new Error('A scratch directory callback is required');
  const directory = createTmpDir(
    typeof prefix === 'string' ? prefix : DEFAULT_PREFIX,
  );
  let callbackFailed = false;
  try {
    return await run(directory);
  } catch (error) {
    callbackFailed = true;
    throw error;
  } finally {
    try {
      checkLease(directory);
      await rm(directory, { recursive: true, force: true });
      leases.delete(directory);
    } catch (error) {
      handleCleanupError(error, callbackFailed);
    }
  }
}

/** Compatibility for existing synchronous fixtures. */
export function withTmpDirSync<T>(callback: (directory: string) => T): T {
  const directory = createTmpDir();
  let callbackFailed = false;
  try {
    return callback(directory);
  } catch (error) {
    callbackFailed = true;
    throw error;
  } finally {
    try {
      removeTmpDir(directory);
    } catch (error) {
      handleCleanupError(error, callbackFailed);
    }
  }
}
