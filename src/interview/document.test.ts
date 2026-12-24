import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { withTmpDir } from '../test-utils';
import {
  createInterviewDirectoryPath,
  createInterviewFilePath,
  normalizeOutputFolder,
  withInterviewDocumentLock,
} from './document';

async function withTempDir<T>(
  operation: (directory: string) => Promise<T>,
): Promise<T> {
  return withTmpDir(operation);
}

describe('interview artifact paths', () => {
  test('prefixes a nested configured folder under project .local/.slim', () => {
    const projectDirectory = path.join('workspace', 'project');

    const artifactDirectory = createInterviewDirectoryPath(
      projectDirectory,
      'specs/interviews',
    );

    expect(artifactDirectory).toBe(
      path.join(projectDirectory, '.local', '.slim', 'specs', 'interviews'),
    );
  });

  test.each([
    '.local/specs/interviews',
    '.local/.slim/specs/interviews',
    './.local/./.slim/specs/interviews',
  ])('normalizes %s to the same Slim path', (configuredFolder) => {
    const normalized = normalizeOutputFolder(configuredFolder);

    expect(normalized).toBe(
      path.join('.local', '.slim', 'specs', 'interviews'),
    );
    expect(normalizeOutputFolder(normalized)).toBe(normalized);
  });

  test('keeps a new document lock under the interview artifact root', async () => {
    await withTempDir(async (projectDirectory) => {
      const markdownPath = createInterviewFilePath(
        projectDirectory,
        'interview',
        'Lock location',
        'fixed-id',
      );
      const lockPath = `${markdownPath}.lock`;

      const lockWasCreated = await withInterviewDocumentLock(
        markdownPath,
        async () => (await fs.stat(lockPath)).isFile(),
      );

      expect(path.dirname(markdownPath)).toBe(
        path.join(projectDirectory, '.local', '.slim', 'interview'),
      );
      expect(lockWasCreated).toBe(true);
    });
  });
});
