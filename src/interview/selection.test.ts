import { describe, expect, mock, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { withTmpDir } from '../test-utils';
import { createInterviewDirectoryPath, parseFrontmatter } from './document';
import { createInterviewService } from './service';
import { createMockContext } from './test-runtime';

const SESSION = 'session-selection';
const SPEC =
  '# Board\n\n## Current spec\n\nA board.\n\n## Q&A history\n\nNone.\n';

function createHarness(directory: string) {
  const ctx = createMockContext({ directory });
  const service = createInterviewService(ctx, undefined, {
    runtime: ctx.runtime,
    openBrowser: mock(() => {}),
  });
  service.setBaseUrlResolver(async () => 'http://localhost:9999');

  async function select(args: string) {
    const output: { parts: Array<{ type: string; text?: string }> } = {
      parts: [],
    };
    await service.handleCommandExecuteBefore(
      { command: 'interview', sessionID: SESSION, arguments: args },
      output,
    );
    return output.parts[0]?.text;
  }

  function activeId() {
    const id = service.getActiveInterviewId(SESSION);
    if (!id) throw new Error('Expected an active interview');
    return id;
  }

  return { service, runtime: ctx.runtime, select, activeId };
}

describe('interview selection', () => {
  test.each([
    [
      'README.md',
      '# README\n\nProject documentation.\n',
      'not an interview document',
    ],
    [
      'owned.md',
      `---\nsessionID: another-session\n---\n${SPEC}`,
      'already owned by another OpenCode session',
    ],
  ])(
    'preserves the current interview when %s is rejected',
    async (target, bytes, error) => {
      await withTmpDir(async (directory) => {
        const { service, select, activeId } = createHarness(directory);
        await select('First idea');
        const first = activeId();
        const question = {
          id: 'platform',
          question: 'Which platform?',
          options: [],
        };
        expect(
          await service.submitState(SESSION, {
            summary: 'Plan the first idea.',
            questions: [question],
          }),
        ).toMatchObject({ ok: true });
        const before = await service.getInterviewState(first);
        expect(before.questions).toEqual([question]);
        const targetPath = path.join(directory, target);
        await fs.writeFile(targetPath, bytes);

        expect(await select(target)).toContain(error);
        expect(await fs.readFile(targetPath, 'utf8')).toBe(bytes);
        expect(activeId()).toBe(first);
        expect(await select('')).toContain('reopened for the current session');
        expect(await service.getInterviewState(first)).toMatchObject({
          interview: { status: 'active' },
          questions: [question],
        });
        expect(await fs.readFile(before.interview.markdownPath, 'utf8')).toBe(
          before.document,
        );
      });
    },
  );

  test('preserves the current interview when a new file cannot be created', async () => {
    await withTmpDir(async (directory) => {
      const { service, runtime, select, activeId } = createHarness(directory);
      const firstPath = path.join(directory, 'first.md');
      await fs.writeFile(firstPath, SPEC);
      await select('first.md');
      const first = activeId();
      const before = await fs.readFile(firstPath, 'utf8');
      const outputDir = createInterviewDirectoryPath(directory, 'interview');
      await fs.mkdir(path.dirname(outputDir), { recursive: true });
      runtime.messages.mockImplementationOnce(async () => {
        // After candidate lookup, block creation with a file instead of chmod.
        await fs.writeFile(outputDir, 'not a directory');
        return [];
      });

      await expect(select('Second idea')).rejects.toMatchObject({
        code: 'EEXIST',
      });
      expect(await fs.readFile(outputDir, 'utf8')).toBe('not a directory');
      expect(activeId()).toBe(first);
      expect(await select('')).toContain('reopened for the current session');
      expect((await service.getInterviewState(first)).interview.status).toBe(
        'active',
      );
      expect(await fs.readFile(firstPath, 'utf8')).toBe(before);
    });
  });

  test('reopens the same document without replacing its interview', async () => {
    await withTmpDir(async (directory) => {
      const { service, select, activeId } = createHarness(directory);
      const firstPath = path.join(directory, 'first.md');
      await fs.writeFile(firstPath, SPEC);
      await select('first.md');
      const first = activeId();
      const before = await fs.readFile(firstPath, 'utf8');

      expect(await select('first.md')).toContain('Resume the interview');
      expect(activeId()).toBe(first);
      expect(service.listInterviews().map(({ id }) => id)).toEqual([first]);
      expect(await fs.readFile(firstPath, 'utf8')).toBe(before);
    });
  });

  test('replaces whichever interview is active when an overlapping target is ready', async () => {
    await withTmpDir(async (directory) => {
      const { service, runtime, select, activeId } = createHarness(directory);
      await select('First idea');
      const first = activeId();
      const before = await service.getInterviewState(first);
      const resumedPath = path.join(directory, 'board.md');
      await fs.writeFile(resumedPath, SPEC);
      const preparing = Promise.withResolvers<void>();
      const ready = Promise.withResolvers<void>();
      runtime.messages.mockImplementationOnce(async () => {
        preparing.resolve();
        await ready.promise;
        return [];
      });

      const resume = select('board.md');
      let during: string[];
      let second: string;
      try {
        await preparing.promise;
        during = service.listInterviews().map(({ id }) => id);
        await select('Second idea');
        second = activeId();
      } finally {
        ready.resolve();
        await resume;
      }

      expect(during).toEqual([first]);
      expect(second).not.toBe(first);
      expect(await resume).toContain('Resume the interview');
      const resumed = activeId();
      expect(resumed).not.toBe(second);
      expect(service.listInterviews().map(({ id }) => id)).toEqual([resumed]);
      expect((await service.getInterviewState(first)).mode).toBe('abandoned');
      expect((await service.getInterviewState(second)).mode).toBe('abandoned');
      expect(await fs.readFile(before.interview.markdownPath, 'utf8')).toBe(
        before.document,
      );
      expect(
        parseFrontmatter(await fs.readFile(resumedPath, 'utf8'))?.sessionID,
      ).toBe(SESSION);
    });
  });
});
