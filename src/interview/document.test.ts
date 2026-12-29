import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { withTmpDir } from '../test-utils';
import {
  createInterviewDirectoryPath,
  createInterviewFilePath,
  markInterviewDocumentComplete,
  markInterviewDocumentIncomplete,
  normalizeOutputFolder,
  parseFrontmatter,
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

test('updates status at the whole-line delimiter without changing BOM, CRLF or body', async () => {
  await withTmpDir('interview-frontmatter-', async (directory) => {
    const markdownPath = path.join(directory, 'spec.md');
    const record = {
      id: 'interview',
      sessionID: 'owner',
      idea: 'Spec',
      markdownPath,
      createdAt: '2026-01-01T00:00:00Z',
      status: 'active' as const,
      baseMessageCount: 0,
    };
    const header =
      '\uFEFF---\r\nsessionID: owner\r\n---more\r\nideaHash: fixed\r\n';
    const body = '--- \t\r\n# Spec\r\nUnchanged.\r\n';
    await fs.writeFile(markdownPath, header + body);
    const complete = await markInterviewDocumentComplete(record);
    expect(complete).toBe(`${header}status: complete\r\n${body}`);
    expect(parseFrontmatter(complete)).toMatchObject({
      sessionID: 'owner',
      ideaHash: 'fixed',
      status: 'complete',
    });
    expect(await markInterviewDocumentIncomplete(record)).toBe(header + body);
  });
});
