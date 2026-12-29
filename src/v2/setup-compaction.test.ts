/**
 * v2 compaction hook bridge (`ctx.session.hook("compaction")`).
 *
 * Coverage:
 * - phase reminders and deepwork goal pointers are stripped, but job
 *   boards and untagged content survive to bridge running-job state into
 *   the summary
 * - read-only guarantees: `system` is never modified and `result` is
 *   never set (host-owned; open host bug — the compaction system prompt
 *   may be absent, so the bridge must not add or rewrite one)
 * - registration contract: a host that rejects the hook
 *   name fails setup loudly — the error propagates instead of being
 *   swallowed with a fallback log (mirrors the model.request contract
 *   test in setup.e2e.test.ts)
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync as readDirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { createTaggedSyntheticPart } from '../hooks/cache-safe-injection';
import { GOAL_POINTER_METADATA_KEY } from '../hooks/deepwork-goal';
import { PHASE_REMINDER_METADATA_KEY } from '../hooks/phase-reminder';
import { BACKGROUND_JOB_BOARD_METADATA_KEY } from '../hooks/volatile-message';
import { withTmpDir } from '../test-utils';
import { flushLoggerForTesting } from '../utils/logger';
import { createSessionCompactionBridge, createV2Setup } from './setup';
import type { V2Context, V2SessionCompactionEvent } from './types';

function makeCompactionEvent(
  messages: Array<{ id?: string; role: string; content: unknown[] }>,
  overrides?: Partial<V2SessionCompactionEvent>,
): V2SessionCompactionEvent {
  return {
    sessionID: 'ses_compact',
    model: {},
    system: [{ type: 'text', text: 'HOST SYSTEM' }],
    tools: {},
    messages: messages as V2SessionCompactionEvent['messages'],
    ...overrides,
  };
}

describe('createSessionCompactionBridge', () => {
  test('awaits session-scoped rule cleanup during native compaction', async () => {
    const started = Promise.withResolvers<string>();
    const cleanup = Promise.withResolvers<void>();
    const event = makeCompactionEvent([]);
    const bridge = createSessionCompactionBridge(undefined, ({ sessionID }) => {
      started.resolve(sessionID);
      return cleanup.promise;
    });

    let compacted = false;
    const compaction = bridge(event).then(() => {
      compacted = true;
    });
    expect(await started.promise).toBe(event.sessionID);
    expect(compacted).toBe(false);
    cleanup.resolve();
    await compaction;
  });

  test('strips phase reminders but keeps job boards and untagged content', async () => {
    const userText = { type: 'text', text: 'real user text' };
    const commandPart = {
      type: 'text',
      text: 'DEEPWORK EXPANDED',
      synthetic: true,
    };
    const board = createTaggedSyntheticPart({
      text: 'BOARD',
      metadataKey: BACKGROUND_JOB_BOARD_METADATA_KEY,
    });
    const user = {
      id: 'msg_1',
      role: 'user',
      content: [
        userText,
        createTaggedSyntheticPart({
          text: 'PHASE REMINDER',
          metadataKey: PHASE_REMINDER_METADATA_KEY,
        }),
        createTaggedSyntheticPart({
          text: 'GOAL POINTER',
          metadataKey: GOAL_POINTER_METADATA_KEY,
        }),
        board,
        commandPart,
      ],
    };
    const assistantBoard = createTaggedSyntheticPart({
      text: 'BOARD 2',
      metadataKey: BACKGROUND_JOB_BOARD_METADATA_KEY,
    });
    const assistant = {
      id: 'msg_2',
      role: 'assistant',
      content: [{ type: 'text', text: 'assistant text' }, assistantBoard],
    };
    const event = makeCompactionEvent([user, assistant]);

    await createSessionCompactionBridge()(event);

    expect(event.messages).toHaveLength(2);
    // Message envelope identity and order are preserved.
    expect(event.messages[0]).toBe(user);
    expect(event.messages[1]).toBe(assistant);
    // Untagged parts survive with their original object identity
    // (user text AND the untagged synthetic command part).
    expect(user.content).toEqual([userText, board, commandPart]);
    expect(user.content[0]).toBe(userText);
    expect(user.content[1]).toBe(board);
    expect(user.content[2]).toBe(commandPart);
    expect(assistant.content).toEqual([
      { type: 'text', text: 'assistant text' },
      assistantBoard,
    ]);
    expect(assistant.content[1]).toBe(assistantBoard);
  });

  test('keeps a board-only trailing message but drops a reminder-only message', async () => {
    const real = {
      id: 'msg_1',
      role: 'user',
      content: [{ type: 'text', text: 'hi' }],
    };
    const volatile = {
      id: 'msg_2',
      role: 'user',
      content: [
        createTaggedSyntheticPart({
          text: 'volatile board',
          metadataKey: BACKGROUND_JOB_BOARD_METADATA_KEY,
        }),
      ],
    };
    const reminder = {
      id: 'msg_3',
      role: 'user',
      content: [
        createTaggedSyntheticPart({
          text: 'phase',
          metadataKey: PHASE_REMINDER_METADATA_KEY,
        }),
      ],
    };
    const event = makeCompactionEvent([real, volatile, reminder]);

    await createSessionCompactionBridge()(event);

    expect(event.messages).toHaveLength(2);
    expect(event.messages[0]).toBe(real);
    expect(event.messages[1]).toBe(volatile);
    expect(real.content).toEqual([{ type: 'text', text: 'hi' }]);
  });

  test('leaves system untouched and never sets result', async () => {
    const system: V2SessionCompactionEvent['system'] = [
      { type: 'text', text: 'HOST SYSTEM' },
    ];
    const message = {
      id: 'msg_1',
      role: 'user',
      content: [
        { type: 'text', text: 'user text' },
        createTaggedSyntheticPart({
          text: 'PHASE',
          metadataKey: PHASE_REMINDER_METADATA_KEY,
        }),
      ],
    };
    const event = makeCompactionEvent([message], { system });

    await createSessionCompactionBridge()(event);

    // Same reference AND same content — the bridge never rewrites the
    // compaction system prompt (host bug: it may be absent).
    expect(event.system).toBe(system);
    expect(event.system).toEqual([{ type: 'text', text: 'HOST SYSTEM' }]);
    expect(Object.hasOwn(event, 'result')).toBe(false);

    // A host-provided result is read-only for the plugin too.
    const presetResult = {
      summary: 'host result',
      native: { messages: [{ role: 'user', content: 'replacement window' }] },
      metadata: { keepID: 'msg_kept' },
    };
    const message2 = {
      id: 'msg_1',
      role: 'user',
      content: [{ type: 'text', text: 'user text' }],
    };
    const event2 = makeCompactionEvent([message2], { result: presetResult });

    await createSessionCompactionBridge()(event2);

    expect(event2.result).toBe(presetResult);
    expect(event2.result).toEqual({
      summary: 'host result',
      native: { messages: [{ role: 'user', content: 'replacement window' }] },
      metadata: { keepID: 'msg_kept' },
    });
  });

  test('plain messages without tags pass through unchanged', async () => {
    const user = {
      id: 'msg_1',
      role: 'user',
      content: [{ type: 'text', text: 'plain user text' }],
    };
    const marker = {
      id: 'msg_2',
      role: 'user',
      content: [
        {
          type: 'text',
          text: '<omos-cmd-command data-name="reflect">a b</omos-cmd-command>',
        },
      ],
    };
    const assistant = {
      id: 'msg_3',
      role: 'assistant',
      content: [{ type: 'text', text: 'assistant reply' }],
    };
    const event = makeCompactionEvent([user, marker, assistant]);

    await createSessionCompactionBridge()(event);

    expect(event.messages).toHaveLength(3);
    expect(event.messages[0]).toBe(user);
    expect(event.messages[1]).toBe(marker);
    expect(event.messages[2]).toBe(assistant);
    expect(user.content).toEqual([{ type: 'text', text: 'plain user text' }]);
    expect(marker.content).toEqual([
      {
        type: 'text',
        text: '<omos-cmd-command data-name="reflect">a b</omos-cmd-command>',
      },
    ]);
    expect(assistant.content).toEqual([
      { type: 'text', text: 'assistant reply' },
    ]);
  });

  test('malformed events resolve without throwing (fail-soft)', async () => {
    const bridge = createSessionCompactionBridge();
    await expect(
      bridge(undefined as unknown as V2SessionCompactionEvent),
    ).resolves.toBeUndefined();
    await expect(
      bridge({ sessionID: 's' } as unknown as V2SessionCompactionEvent),
    ).resolves.toBeUndefined();
    await expect(
      bridge({
        sessionID: 's',
        messages: 'nope',
      } as unknown as V2SessionCompactionEvent),
    ).resolves.toBeUndefined();
  });
});

/** Event stream that never yields (the pump parks until dispose). */
function neverIterable(): AsyncIterable<Record<string, unknown>> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () =>
        new Promise<IteratorResult<Record<string, unknown>>>(() => {}),
      return: () =>
        Promise.resolve({ value: undefined, done: true } as IteratorResult<
          Record<string, unknown>
        >),
    }),
  };
}

type CompactionCb = (event: V2SessionCompactionEvent) => Promise<void>;

async function withFixture<T>(
  callback: (fixture: {
    projectDir: string;
    readPluginLog: () => string;
  }) => Promise<T>,
): Promise<T> {
  const originalEnv = { ...process.env };

  return await withTmpDir('v2-compaction-mock-', async (tmp) => {
    const projectDir = path.join(tmp, 'project');
    const configDir = path.join(tmp, 'config');
    const logDir = path.join(tmp, 'logs');
    const readPluginLog = (): string => {
      const files = readDirSync(logDir).filter(
        (file) =>
          file.startsWith('oh-my-opencode-slim.') && file.endsWith('.log'),
      );
      return files
        .map((file) => readFileSync(path.join(logDir, file), 'utf8'))
        .join('');
    };

    await Bun.write(
      path.join(configDir, 'oh-my-opencode-slim.json'),
      // Exercise compaction with the upstream native lifecycle. This reduced
      // host has no tool domain for the optional admission queue.
      JSON.stringify({
        companion: { enabled: false },
        backgroundJobs: { mode: 'native' },
      }),
    );
    process.env.OPENCODE_CONFIG_DIR = configDir;
    process.env.XDG_CONFIG_HOME = path.join(tmp, 'xdg-config');
    process.env.XDG_DATA_HOME = path.join(tmp, 'xdg-data');
    process.env.XDG_CACHE_HOME = path.join(tmp, 'xdg-cache');
    process.env.OPENCODE_LOG_DIR = logDir;
    delete process.env.OH_MY_OPENCODE_SLIM_DISABLE;

    try {
      return await callback({ projectDir, readPluginLog });
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in originalEnv)) delete process.env[key];
      }
      Object.assign(process.env, originalEnv);
    }
  });
}

describe('createV2Setup compaction hook', () => {
  function makeCtx(
    projectDir: string,
    options?: { rejectCompaction?: boolean; switchModel?: boolean },
  ): {
    ctx: V2Context;
    hooks: string[];
    rejected: string[];
    getCompactionCb: () => CompactionCb | undefined;
    getContextCb: () => CompactionCb | undefined;
  } {
    const hooks: string[] = [];
    const rejected: string[] = [];
    let compactionCb: CompactionCb | undefined;
    let contextCb: CompactionCb | undefined;
    const ctx = {
      app: { name: 'opencode', version: 'v2-compaction-test' },
      rpc: { register: async () => ({ dispose() {} }) },
      options: {},
      location: {
        directory: projectDir,
        project: {
          id: 'proj_compact',
          directory: projectDir,
          canonical: projectDir,
        },
      },
      mcp: {
        transform: async (
          cb: (draft: {
            list: () => [];
            set: (...args: unknown[]) => void;
          }) => void,
        ) => {
          cb({ list: () => [], set: () => {} });
          return { dispose: () => {} };
        },
      },
      agent: {
        transform: async (cb: (draft: unknown) => void) => {
          cb({
            list: () => [],
            get: () => undefined,
            default: () => {},
            update: () => {},
            remove: () => {},
          });
          return { dispose: () => {} };
        },
        reload: async () => ({}),
        list: async () => [],
      },
      session: {
        hook: async (name: string, cb: (event: never) => Promise<void>) => {
          if (options?.rejectCompaction && name === 'compaction') {
            rejected.push(name);
            throw new Error(`unknown session hook: ${name}`);
          }
          hooks.push(name);
          if (name === 'compaction') {
            compactionCb = cb as unknown as CompactionCb;
          }
          if (name === 'context') {
            contextCb = cb as unknown as CompactionCb;
          }
          return { dispose: () => {} };
        },
        ...(options?.switchModel !== false
          ? { switchModel: async () => {} }
          : {}),
      },
      event: { subscribe: () => neverIterable() },
    } as unknown as V2Context;
    return {
      ctx,
      hooks,
      rejected,
      getCompactionCb: () => compactionCb,
      getContextCb: () => contextCb,
    };
  }

  test.each([true, false])(
    'registers the retry hook only with switchModel (%p)',
    async (switchModel) => {
      await withFixture(async ({ projectDir }) => {
        const { ctx, hooks } = makeCtx(projectDir, { switchModel });
        const cleanup = await createV2Setup()(ctx);
        try {
          expect(hooks.includes('retry')).toBe(switchModel);
        } finally {
          await cleanup();
        }
      });
    },
    20_000,
  );

  test('registers the compaction hook; the registered callback keeps the board', async () => {
    await withFixture(async ({ projectDir, readPluginLog }) => {
      const { ctx, hooks, getCompactionCb, getContextCb } = makeCtx(projectDir);
      const cleanup = await createV2Setup()(ctx);

      try {
        expect(hooks).toContain('context');
        expect(hooks).toContain('compaction');
        expect(getContextCb()).toBeFunction();
        const cb = getCompactionCb();
        expect(cb).toBeFunction();
        if (!cb) throw new Error('compaction hook not captured');

        const message = {
          id: 'msg_1',
          role: 'user',
          content: [
            { type: 'text', text: 'user text' },
            createTaggedSyntheticPart({
              text: 'BOARD',
              metadataKey: BACKGROUND_JOB_BOARD_METADATA_KEY,
            }),
          ],
        };
        const event = makeCompactionEvent([message]);
        await cb(event);
        expect(message.content).toEqual([
          { type: 'text', text: 'user text' },
          createTaggedSyntheticPart({
            text: 'BOARD',
            metadataKey: BACKGROUND_JOB_BOARD_METADATA_KEY,
          }),
        ]);

        await flushLoggerForTesting();
        expect(readPluginLog()).toContain(
          '[v2] compaction bridge registered (session.compaction)',
        );
      } finally {
        await cleanup();
      }
    });
  }, 20_000);

  test('host rejecting the compaction hook name fails setup loudly', async () => {
    await withFixture(async ({ projectDir, readPluginLog }) => {
      const { ctx, hooks, rejected, getContextCb } = makeCtx(projectDir, {
        rejectCompaction: true,
      });
      await expect(createV2Setup()(ctx)).rejects.toThrow(
        'unknown session hook: compaction',
      );

      // Registration failures are host-contract violations. Setup unwinds
      // earlier resources and does not log the unavailable/degrade path.
      expect(rejected).toEqual(['compaction']);
      expect(hooks).toContain('context');
      expect(getContextCb()).toBeFunction();
      await flushLoggerForTesting();
      const logText = readPluginLog();
      expect(logText).not.toContain('compaction sees tagged content');
      expect(logText).not.toContain(
        '[v2] compaction bridge registered (session.compaction)',
      );
    });
  }, 20_000);
});
