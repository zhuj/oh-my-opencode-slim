/**
 * Cold-gate coverage for the v2 setup master switches:
 *
 * - `interview.enabled: false` → no bridge instance (no `/interview` command
 *   marker registered, no per-event bridge work, no context-hook dispatch).
 * - Default native delegation uses the admission queue. Explicit native mode
 *   can use preset routing alone, and off preserves the native executor.
 * - `liveConfigRefresh: false` → no config-file watcher, while the one-shot
 *   startup profile seed and explicit `refreshProfiles` still function.
 * - `sidebar: false` → no server-side sidebar state write on finalization.
 *
 * Every switch defaults to true; the baseline behavior assertions live in
 * setup.e2e.test.ts / hot-refresh.test.ts. The harness here deliberately
 * reuses the real `loadPluginConfig` path (a written config file) so the
 * gates are proven end-to-end against the loader, not a stub.
 */
import { describe, expect, spyOn } from 'bun:test';
import fs from 'node:fs';
import { mkdir } from 'node:fs/promises';
import * as path from 'node:path';
import { Schema, type StandardSchemaV1 } from 'effect';
import * as agentFactory from '../agents';
import { DISABLED_HOOKS_VALUES } from '../config/schema';
import { MarketplaceStore } from '../marketplace/store';
import { scratchFixtureTest } from '../scratch-fixture-test';
import { rewriteDelegationSchema } from '../utils/delegation-description';
import { createTimerHarness, tick } from '../utils/test-timers';
import * as configWatch from './config-watch';
import {
  nativeAdmissionObservers,
  nativeAdmissionScope,
} from './native-admission-recovery';
import { sessionPresetRpc } from './preset-rpc';
import { createV2Setup } from './setup';
import type { V2Context, V2SessionContextEvent } from './types';

const nativeModelWording =
  'NEVER set this unless the user explicitly asks for a particular model or variant.';
const nativeSubagentInput = Schema.Struct({
  agent: Schema.String,
  description: Schema.String,
  prompt: Schema.String,
  model: Schema.optionalKey(Schema.String).annotate({
    description: nativeModelWording,
  }),
  sessionID: Schema.optionalKey(
    Schema.String.check(Schema.isStartingWith('ses')).pipe(
      Schema.brand('SessionID'),
      Schema.annotate({ identifier: 'Session.ID' }),
    ),
  ),
});
const nativeSubagentExecute = async () => ({});
const detachedNativeEvents = [
  'session.created',
  'session.deleted',
  'session.agent.selected',
  'session.moved',
  'skill.updated',
  'plugin.updated',
];
const admissionEventTypes = [
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.inbox.enqueued',
  'session.inbox.delivered',
  'session.inbox.cancelled',
  'session.model.selected',
];

/** Mock v2 context capturing the registrations the gates must suppress. */
function makeCtx(
  projectDir: string,
  storage: V2Context['storage'] = {
    get: async () => undefined,
    set: async () => {},
    remove: async () => {},
    scan: async () => ({ entries: [] }),
  },
) {
  const commandAdds: Array<{ name: string }> = [];
  const removedAgents: string[] = [];
  const beforeHooks: Array<(event: never) => Promise<void>> = [];
  // The host replays registered transforms over the same draft. Keep one
  // native tool here so later transforms observe and wrap earlier edits.
  const subagentTool: Record<string, unknown> = {
    description: `Native delegation. ${nativeModelWording}`,
    input: nativeSubagentInput,
    execute: nativeSubagentExecute,
  };
  const hooks: string[] = [];
  const skillCallbacks = new Set<(draft: unknown) => void>();
  const contextHooks: Array<(event: never) => Promise<void>> = [];
  const promptHooks: Array<(event: never) => Promise<void>> = [];
  const retryHooks: Array<(event: never) => Promise<void>> = [];
  const toolAdds: string[] = [];
  const eventTypes: string[][] = [];
  const storageCalls = { get: 0, set: 0, remove: 0, scan: 0 };
  const rpcHandlers: Array<Record<string, unknown>> = [];
  const rpcDefinitions: unknown[] = [];
  const countedStorage = storage
    ? {
        get: async (key: string) => {
          storageCalls.get += 1;
          return storage.get(key);
        },
        set: async (key: string, value: unknown) => {
          storageCalls.set += 1;
          await storage.set(key, value);
        },
        remove: async (key: string) => {
          storageCalls.remove += 1;
          await storage.remove(key);
        },
        scan: async (options: {
          prefix: string;
          after?: string;
          limit?: number;
        }) => {
          storageCalls.scan += 1;
          return storage.scan(options);
        },
      }
    : undefined;
  const reg = (label: string) => ({
    dispose: () => hooks.push(`dispose:${label}`),
  });
  const ctx = {
    app: { name: 'opencode', version: 'v2-feature-gates' },
    options: {},
    storage: countedStorage,
    location: {
      directory: projectDir,
      project: {
        id: 'proj_gates',
        directory: projectDir,
        canonical: projectDir,
      },
    },
    agent: {
      transform: async (cb: (draft: unknown) => void) => {
        cb({
          list: () => [],
          get: () => undefined,
          default: () => {},
          update: (_id: string, fn: (agent: unknown) => void) => {
            commandAdds.length;
            fn({});
          },
          remove: (id: string) => {
            removedAgents.push(id);
          },
        });
        return reg('agent.transform');
      },
      reload: async () => ({}),
      list: async () => [],
    },
    tool: {
      transform: async (cb: (draft: unknown) => void) => {
        cb({
          update: (id: string, update: (tool: unknown) => void) => {
            update(id === 'subagent' ? subagentTool : {});
          },
          get: (id: string) => (id === 'subagent' ? subagentTool : undefined),
          add: (definition: { name: string }) => toolAdds.push(definition.name),
        });
        return reg('tool.transform');
      },
      hook: async (name: string, cb?: (event: never) => Promise<void>) => {
        hooks.push(`tool:${name}`);
        if (name === 'execute.before' && typeof cb === 'function') {
          beforeHooks.push(cb);
        }
        return reg(`tool.hook:${name}`);
      },
    },
    command: {
      transform: async (cb: (draft: unknown) => void) => {
        cb({
          add: (definition: Record<string, unknown>) => {
            commandAdds.push({ name: definition.name as string });
          },
        });
        return reg('command.transform');
      },
      list: async () => [],
    },
    skill: {
      transform: async (cb: (draft: unknown) => void) => {
        skillCallbacks.add(cb);
        return {
          dispose: () => {
            skillCallbacks.delete(cb);
          },
        };
      },
      list: async () => [],
      reload: async () => {},
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        directory: projectDir,
        ...(sessionID === 'ses_gate_child'
          ? { agent: 'explorer', parentID: delegationEvent().sessionID }
          : { agent: 'orchestrator' }),
      }),
      hook: async (name: string, cb: (event: never) => Promise<void>) => {
        hooks.push(`session:${name}`);
        if (name === 'context') contextHooks.push(cb);
        if (name === 'prompt') promptHooks.push(cb);
        if (name === 'retry') retryHooks.push(cb);
        return reg(`session.hook:${name}`);
      },
    },
    mcp: {
      transform: async (cb: (draft: unknown) => void) => {
        cb({
          list: () => [],
          get: () => undefined,
          set: () => {},
          update: () => {},
          remove: () => {},
        });
        return reg('mcp.transform');
      },
      reload: async () => {},
    },
    event: {
      // Synchronously-exhausted stream: the pump registers but no events
      // are ever delivered, so per-event bridge work is observable only
      // through the registrations above.
      subscribe: (options: { types: string[] }) => {
        eventTypes.push(options.types);
        return {
          [Symbol.asyncIterator]: () => ({
            next: () => Promise.resolve({ value: undefined, done: true }),
            return: () => Promise.resolve({ value: undefined, done: true }),
          }),
        };
      },
    },
    generate: {
      text: async (input: { prompt: string }) => ({
        text: `generated:${input.prompt}`,
      }),
    },
    rpc: {
      register: async (
        definition: unknown,
        handlers: Record<string, unknown>,
      ) => {
        rpcDefinitions.push(definition);
        rpcHandlers.push(handlers);
        return reg('rpc.register');
      },
    },
  } as unknown as V2Context;

  return {
    ctx,
    commandAdds,
    removedAgents,
    beforeHooks,
    subagentTool,
    skillCallbacks,
    hooks,
    contextHooks,
    promptHooks,
    retryHooks,
    toolAdds,
    eventTypes,
    storageCalls,
    rpcHandlers,
    rpcDefinitions,
  };
}

const INTERVIEW_MARKER =
  '<omos-interview-command>do it</omos-interview-command>';

function subagentSchema(tool: Record<string, unknown>) {
  expect(Schema.isSchema(tool.input)).toBe(true);
  return tool.input as typeof nativeSubagentInput;
}

function expectQueueSchema(
  tool: Record<string, unknown>,
  enabled: boolean,
  presetOnly = false,
) {
  const nativeFields = Object.keys(nativeSubagentInput.fields);
  if (!enabled && !presetOnly) {
    expect(Object.keys(subagentSchema(tool).fields)).toEqual(nativeFields);
    return;
  }

  // The admission projection crosses the host's Standard Schema boundary,
  // whereas the pure native path keeps the original Effect schema.
  const standard = (
    tool.input as {
      '~standard': {
        jsonSchema: {
          input(): { properties: Record<string, unknown>; required: string[] };
        };
        validate(value: unknown): { value: unknown } | { issues: unknown[] };
      };
    }
  )['~standard'];
  const input = standard.jsonSchema.input();
  expect(Object.keys(input.properties)).toEqual([
    ...nativeFields,
    ...(enabled ? ['id', 'depends_on'] : []),
  ]);
  expect(input).toMatchObject({
    required: ['description', 'prompt'],
    anyOf: [{ required: ['agent'] }, { required: ['sessionID'] }],
  });
  expect(input.properties.sessionID).toMatchObject({ pattern: '^ses' });

  const args = {
    agent: 'explorer',
    description: 'Review',
    prompt: 'Review this',
    ...(enabled ? { id: 'review', depends_on: ['prepare'] } : {}),
  };
  expect(standard.validate(args)).toEqual({ value: args });
  expect(standard.validate({ ...args, sessionID: 'bad-id' })).toHaveProperty(
    'issues',
  );
  expect(standard.validate({ ...args, model: 42 })).toHaveProperty('issues');
  if (enabled)
    expect(standard.validate({ ...args, depends_on: [null] })).toHaveProperty(
      'issues',
    );
}

/** A v2 delegation the `execute.before` bridge must admit (or reject). */
function delegationEvent() {
  return {
    tool: 'subagent',
    sessionID: 'ses_gate_parent',
    agent: 'orchestrator',
    messageID: 'msg_gate',
    id: 'call_gate_delegate',
    input: { agent: 'explorer', description: 'probe', prompt: 'Work' },
  };
}

describe('v2 setup feature gates', () => {
  let originalEnv: typeof process.env;
  let fixtureRoot: string;
  let projectDir: string;

  const writeProjectConfig = async (content: Record<string, unknown>) => {
    await mkdir(path.join(projectDir, '.opencode'), { recursive: true });
    await Bun.write(
      path.join(projectDir, '.opencode', 'oh-my-opencode-slim.json'),
      JSON.stringify(content),
    );
  };

  const test = scratchFixtureTest(
    'v2-feature-gates-',
    async (root) => {
      originalEnv = { ...process.env };
      fixtureRoot = root;
      projectDir = path.join(fixtureRoot, 'project');
      await writeProjectConfig({ companion: { enabled: false } });
      process.env.OPENCODE_CONFIG_DIR = path.join(fixtureRoot, 'config');
      process.env.XDG_CONFIG_HOME = path.join(fixtureRoot, 'xdg-config');
      process.env.XDG_DATA_HOME = path.join(fixtureRoot, 'xdg-data');
      process.env.XDG_CACHE_HOME = path.join(fixtureRoot, 'xdg-cache');
      process.env.OPENCODE_LOG_DIR = path.join(fixtureRoot, 'logs');
      delete process.env.OH_MY_OPENCODE_SLIM_DISABLE;
    },
    () => {
      for (const key of Object.keys(process.env)) {
        if (!(key in originalEnv)) delete process.env[key];
      }
      Object.assign(process.env, originalEnv);
    },
  );

  test('accepts major-zero preview hosts but rejects unsupported releases', async () => {
    const { ctx } = makeCtx(projectDir);
    ctx.app.version = '0.0.0-beta-19507';
    const cleanup = await createV2Setup()(ctx);
    await cleanup();
    const { ctx: minimumHost } = makeCtx(projectDir);
    minimumHost.app.version = '2.6.0';
    const minimumCleanup = await createV2Setup()(minimumHost);
    await minimumCleanup();
    const { ctx: oldHost } = makeCtx(projectDir);
    oldHost.app.version = '2.5.9';
    await expect(createV2Setup()(oldHost)).rejects.toThrow(/unsupported/i);
  });

  test('interview disabled: no command marker, no context dispatch', async () => {
    await writeProjectConfig({
      companion: { enabled: false },
      interview: { enabled: false },
    });
    const { ctx, commandAdds, contextHooks } = makeCtx(projectDir);
    const cleanup = await createV2Setup()(ctx);
    try {
      expect(commandAdds.map((c) => c.name)).not.toContain('interview');
      expect(commandAdds.map((c) => c.name)).toContain('deepwork');

      // The context hook stays registered (system/messages transforms and
      // generic command markers are unrelated to the interview), but the
      // interview seam must be a no-op: a trailing marker passes through
      // untouched instead of being rewritten into interview state.
      expect(contextHooks).toHaveLength(1);
      const trailing = {
        id: 'ses_gate',
        role: 'user',
        content: [{ type: 'text', text: INTERVIEW_MARKER }],
      };
      await contextHooks[0]?.({
        sessionID: 'ses_gate',
        agent: 'oracle',
        model: {},
        system: [],
        tools: {},
        messages: [trailing],
      } as unknown as V2SessionContextEvent);
      expect(trailing.content).toEqual([
        { type: 'text', text: INTERVIEW_MARKER },
      ]);
    } finally {
      await cleanup();
    }
  }, 20_000);

  test('disabled preset removes the command and RPC without breaking delegation', async () => {
    await writeProjectConfig({
      companion: { enabled: false },
      backgroundJobs: { mode: 'native' },
      disabled_commands: ['preset'],
    });
    const { ctx, commandAdds, rpcDefinitions, beforeHooks } =
      makeCtx(projectDir);
    const cleanup = await createV2Setup()(ctx);
    try {
      expect(commandAdds.map((command) => command.name)).not.toContain(
        'preset',
      );
      expect(rpcDefinitions).not.toContain(sessionPresetRpc);
      const before = beforeHooks[0];
      if (!before) throw new Error('tool:execute.before not captured');
      await expect(before(delegationEvent() as never)).resolves.toBeUndefined();
    } finally {
      await cleanup();
    }
  }, 20_000);

  test('enabled preset keeps the command and RPC registration', async () => {
    await writeProjectConfig({
      companion: { enabled: false },
      backgroundJobs: { mode: 'native' },
    });
    const { ctx, commandAdds, rpcDefinitions } = makeCtx(projectDir);
    const cleanup = await createV2Setup()(ctx);
    try {
      expect(commandAdds.map((command) => command.name)).toContain('preset');
      expect(rpcDefinitions).toContain(sessionPresetRpc);
    } finally {
      await cleanup();
    }
  }, 20_000);

  test('native routing and rule processing retain before and after hooks with the loop guard off', async () => {
    await writeProjectConfig({
      companion: { enabled: false },
      backgroundJobs: { mode: 'native' },
      disabled_hooks: ['tool-loop-guard'],
    });
    const { ctx, hooks } = makeCtx(projectDir);
    const cleanup = await createV2Setup()(ctx);
    try {
      expect(hooks).toContain('tool:execute.before');
      expect(hooks).toContain('tool:execute.after');
    } finally {
      await cleanup();
    }
  }, 20_000);

  test('replaceBuiltinSubagents: false keeps the host roster', async () => {
    await writeProjectConfig({
      companion: { enabled: false },
      replaceBuiltinSubagents: false,
    });
    const { ctx, removedAgents } = makeCtx(projectDir);
    const cleanup = await createV2Setup()(ctx);
    try {
      expect(removedAgents).toEqual([]);
    } finally {
      await cleanup();
    }
  }, 20_000);

  test('retained native agents bypass preset work on launch and continuation', async () => {
    await writeProjectConfig({
      companion: { enabled: false },
      backgroundJobs: { mode: 'off' },
      sessionPresetRouting: true,
      replaceBuiltinSubagents: false,
      liveConfigRefresh: false,
      agents: {
        explorer: {
          model: ['test/slim', 'backup/slim'],
          temperature: 0.3,
          options: { reasoning: 'slim' },
        },
      },
    });
    const { ctx, beforeHooks, subagentTool, storageCalls } =
      makeCtx(projectDir);
    const get = spyOn(ctx.session, 'get');
    const cleanup = await createV2Setup()(ctx);
    try {
      const before = beforeHooks[0];
      const execute = subagentTool.execute as
        | ((input: unknown, context: unknown) => Promise<unknown>)
        | undefined;
      if (!before || !execute) throw new Error('native hooks not captured');
      get.mockClear();
      const initialStorage = { ...storageCalls };
      for (const agent of ['explore', 'general']) {
        for (const sessionID of [undefined, 'native-child']) {
          const input = {
            agent,
            description: 'native probe',
            prompt: 'Work',
            ...(sessionID ? { sessionID, model: 'manual/native#high' } : {}),
          };
          const event = {
            ...delegationEvent(),
            id: `${agent}-${sessionID ?? 'new'}`,
            input: { ...input },
          };
          await before(event as never);
          expect(event.input).toEqual(input);
          await execute(event.input, {
            sessionID: event.sessionID,
            id: event.id,
            signal: new AbortController().signal,
            progress: async () => {},
          });
        }
      }
      expect(get).not.toHaveBeenCalled();
      expect(storageCalls).toEqual(initialStorage);
      const slim = delegationEvent();
      await before(slim as never);
      expect(slim.input).toMatchObject({ model: 'test/slim' });
      expect(get).toHaveBeenCalled();
    } finally {
      await cleanup();
      get.mockRestore();
    }
  }, 20_000);

  test('replaceBuiltinSubagents defaults to hiding general and explore', async () => {
    await writeProjectConfig({ companion: { enabled: false } });
    const { ctx, removedAgents } = makeCtx(projectDir);
    const cleanup = await createV2Setup()(ctx);
    try {
      expect(removedAgents).toEqual(['general', 'explore']);
    } finally {
      await cleanup();
    }
  }, 20_000);

  test('sessionPresetRouting true re-enables routing while task controls stay off', async () => {
    await writeProjectConfig({
      companion: { enabled: false },
      backgroundJobs: { mode: 'off' },
      sessionPresetRouting: true,
    });
    const { ctx, commandAdds, rpcDefinitions, toolAdds } = makeCtx(projectDir);
    const cleanup = await createV2Setup()(ctx);
    try {
      expect(commandAdds.map((command) => command.name)).toContain('preset');
      expect(rpcDefinitions).toContain(sessionPresetRpc);
      expect(toolAdds.filter((name) => name.startsWith('task_'))).toEqual([]);
    } finally {
      await cleanup();
    }
  }, 20_000);

  test('sessionPresetRouting false leaves native delegation unwrapped and unbound', async () => {
    await writeProjectConfig({
      companion: { enabled: false },
      backgroundJobs: { mode: 'native' },
      sessionPresetRouting: false,
    });
    const { ctx, commandAdds, rpcDefinitions, subagentTool } =
      makeCtx(projectDir);
    const cleanup = await createV2Setup()(ctx);
    try {
      expect(commandAdds.map((command) => command.name)).not.toContain(
        'preset',
      );
      expect(rpcDefinitions).not.toContain(sessionPresetRpc);
      expect(subagentTool.execute).toBe(nativeSubagentExecute);
      expectQueueSchema(subagentTool, false);
    } finally {
      await cleanup();
    }
  }, 20_000);

  test('off with no preset, sidebar or retry consumer skips the profile seed', async () => {
    await writeProjectConfig({
      companion: { enabled: false },
      backgroundJobs: { mode: 'off' },
      tui: false,
      disabled_hooks: ['foreground-fallback'],
    });
    const inferenceViews = spyOn(agentFactory, 'createAgentInferenceViews');
    const { ctx, promptHooks } = makeCtx(projectDir);
    const cleanup = await createV2Setup()(ctx);
    try {
      const prompt = promptHooks[0];
      if (!prompt) throw new Error('session:prompt hook not captured');
      await prompt({
        sessionID: 'ses_no_profile_consumer',
        messageID: 'msg_no_profile_consumer',
        prompt: { text: 'hello' },
      } as never);
      expect(inferenceViews).not.toHaveBeenCalled();
    } finally {
      await cleanup();
      inferenceViews.mockRestore();
    }
  }, 20_000);

  test.each(['built-in', 'selected Marketplace'] as const)(
    'off with static fallback retries the %s chain',
    async (source) => {
      const marketplace = source === 'selected Marketplace';
      const agent = marketplace ? 'market-agent' : 'orchestrator';
      const models = ['test/primary', { id: 'test/backup', variant: 'high' }];
      if (marketplace) {
        new MarketplaceStore({ pluginVersion: '3.0.2' }).install({
          manifest: {
            schemaVersion: 2,
            id: 'team/market',
            version: '1.0.0',
            displayName: 'Marketplace fixture',
            description: 'Static fallback regression',
            agentName: 'market-agent',
            prompt: 'Marketplace prompt',
            skills: [],
            mcps: [],
            tools: ['read'],
            author: { name: 'Test author' },
            tags: [],
            license: 'MIT',
            compatibility: { plugin: '>=1.0.0' },
            model: {
              source: 'explicit',
              candidates: models,
            },
            routing: {
              description: 'Marketplace lane',
              when: 'Marketplace task',
              keywords: ['marketplace'],
            },
          },
        } as never);
      }
      await writeProjectConfig({
        companion: { enabled: false },
        backgroundJobs: { mode: 'off' },
        tui: false,
        liveConfigRefresh: false,
        fallback: { enabled: true, maxRetries: 0, retryDelayMs: 0 },
        agents: {
          [agent]: marketplace
            ? { model: 'test/primary', displayName: 'MarketVisible' }
            : { model: models },
        },
        ...(marketplace
          ? {
              preset: 'market',
              presets: {
                market: { marketplace: { agents: ['team/market'] } },
              },
            }
          : {}),
      });
      const { ctx, promptHooks, contextHooks, retryHooks } =
        makeCtx(projectDir);
      ctx.session.context = async () => [];
      if (marketplace) {
        ctx.agent.list = async () => [
          {
            id: agent,
            permissions: [{ action: 'read', resource: '*', effect: 'allow' }],
          },
        ];
        ctx.session.update = async () => ({});
        ctx.session.get = async () => ({
          id: 'ses_static_fallback',
          parentID: 'ses_parent',
          directory: projectDir,
          agent,
        });
      }
      const switches: Array<{ sessionID: string; model: unknown }> = [];
      ctx.session.switchModel = async (input) => {
        switches.push(input);
      };
      const inferenceViews = spyOn(agentFactory, 'createAgentInferenceViews');
      let cleanup: (() => Promise<void>) | undefined;
      try {
        cleanup = await createV2Setup()(ctx);
        const prompt = promptHooks[0];
        const retry = retryHooks[0];
        if (!prompt || !retry)
          throw new Error('prompt/retry hook not captured');
        await prompt({
          sessionID: 'ses_static_fallback',
          messageID: 'msg_static_fallback',
          prompt: { text: 'hello' },
        } as never);
        const request = {
          sessionID: 'ses_static_fallback',
          agent,
          model: { providerID: 'test', id: 'primary' },
        };
        await contextHooks[0]({
          ...request,
          messages: [],
          system: [],
          tools: {},
        } as never);
        const event = {
          ...request,
          error: {
            type: 'provider.rate-limit',
            status: 429,
            message: 'rate limit',
          },
          decision: { retry: false },
        };
        await retry(event as never);
        expect(switches).toEqual([
          {
            sessionID: 'ses_static_fallback',
            model: { providerID: 'test', id: 'backup', variant: 'high' },
          },
        ]);
        expect(event.decision).toEqual({ retry: true, delay: 0 });
        // Static retry consumes the registered chain, including its variant.
        if (!marketplace) expect(inferenceViews).toHaveBeenCalledTimes(0);
      } finally {
        inferenceViews.mockRestore();
        await cleanup?.();
      }
    },
    20_000,
  );

  test('a sidebar consumer keeps the profile seed', async () => {
    await writeProjectConfig({
      companion: { enabled: false },
      backgroundJobs: { mode: 'off' },
      disabled_hooks: ['foreground-fallback'],
    });
    const inferenceViews = spyOn(agentFactory, 'createAgentInferenceViews');
    const { ctx, promptHooks } = makeCtx(projectDir);
    const cleanup = await createV2Setup()(ctx);
    try {
      const prompt = promptHooks[0];
      if (!prompt) throw new Error('session:prompt hook not captured');
      await prompt({
        sessionID: 'ses_sidebar_profile_consumer',
        messageID: 'msg_sidebar_profile_consumer',
        prompt: { text: 'hello' },
      } as never);
      expect(inferenceViews).toHaveBeenCalled();
    } finally {
      await cleanup();
      inferenceViews.mockRestore();
    }
  }, 20_000);

  test('consumer-specific event filters exclude unused event families', async () => {
    await writeProjectConfig({
      companion: { enabled: false },
      backgroundJobs: { mode: 'off' },
      tui: false,
      disabled_hooks: [
        'foreground-fallback',
        'cache-monitor',
        'tool-loop-guard',
      ],
      interview: { enabled: false },
    });
    const { ctx, eventTypes } = makeCtx(projectDir);
    const cleanup = await createV2Setup()(ctx);
    try {
      expect(eventTypes[0]).toEqual(detachedNativeEvents);
    } finally {
      await cleanup();
    }
  }, 20_000);

  test.each([false, true])(
    'minimal setup with image relay %s keeps only consumed request hooks plus rules cleanup',
    async (auto) => {
      await writeProjectConfig({
        backgroundJobs: { mode: 'off' },
        tui: false,
        marketplace: { enabled: false },
        interview: { enabled: false },
        disabled_agents: [
          'orchestrator',
          'explorer',
          'oracle',
          'designer',
          'fixer',
        ],
        disabled_hooks: DISABLED_HOOKS_VALUES,
        disabled_commands: ['deepwork', 'reflect'],
        image_routing: auto ? 'auto' : 'direct',
      });
      const { ctx, hooks, skillCallbacks } = makeCtx(projectDir);
      const cleanup = await createV2Setup()(ctx);
      try {
        expect(hooks.filter((hook) => hook.startsWith('session:'))).toEqual(
          auto
            ? ['session:prompt', 'session:context', 'session:compaction']
            : ['session:prompt', 'session:compaction'],
        );
        expect(hooks).not.toContain('tool:execute.before');
        expect(hooks).toContain('tool:execute.after');
        expect(skillCallbacks.size).toBe(1);
      } finally {
        await cleanup();
      }
    },
    20_000,
  );

  test('Council recovers from a catalog failure without sending an unshaped request', async () => {
    await writeProjectConfig({
      backgroundJobs: { mode: 'off' },
      tui: false,
      marketplace: { enabled: false },
      interview: { enabled: false },
      disabled_agents: ['orchestrator', 'observer'],
      disabled_hooks: DISABLED_HOOKS_VALUES.filter(
        (name) => name !== 'council-inject',
      ),
      disabled_commands: ['deepwork', 'reflect'],
      council: { presets: { default: { alpha: { model: 'test/seat' } } } },
    });
    const { ctx, contextHooks } = makeCtx(projectDir);
    const list = spyOn(ctx.agent, 'list')
      .mockRejectedValueOnce(new Error('temporary host catalog failure'))
      .mockResolvedValue({ data: [{ id: 'build', mode: 'primary' }] });
    ctx.session.update = async () => ({});
    const inputs: string[] = [];
    const messageID = (index: number) => `msg_catalog_${index}`;
    ctx.session.context = async () =>
      inputs.map((text, index) => ({
        id: messageID(index),
        type: 'user',
        text,
      }));

    const request = () => ({
      sessionID: 'ses_catalog_recovery',
      agent: 'build',
      model: {},
      system: [],
      tools: {},
      messages: inputs.map((text, index) => ({
        id: messageID(index),
        role: 'user',
        content: [{ type: 'text', text }],
      })),
    });

    const cleanup = await createV2Setup()(ctx);
    try {
      const context = contextHooks[0];
      if (!context) throw new Error('session:context hook not captured');
      inputs.push('Review the design.');
      await context(request() as never);
      expect(list).not.toHaveBeenCalled();

      inputs.push('Get a second opinion.', 'Ask the council.');
      const failed = request();
      await expect(context(failed as never)).rejects.toThrow(
        'Council agent catalog unavailable',
      );
      expect(list).toHaveBeenCalledTimes(1);
      expect(failed.messages.every(({ content }) => content.length === 1)).toBe(
        true,
      );

      const recovered = request();
      await context(recovered as never);
      expect(list).toHaveBeenCalledTimes(2);
      expect(recovered.messages[1].content[1]?.text).toContain(
        '## Council Mode',
      );
      expect(recovered.messages[0].content).toEqual(failed.messages[0].content);
      expect(recovered.messages[2].content).toHaveLength(1);

      const replay = request();
      await context(replay as never);
      expect(replay).toEqual(recovered);
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      await cleanup();
      list.mockRestore();
    }
  }, 20_000);

  test('off mode leaves the native delegation executor unwrapped despite active rules', async () => {
    await writeProjectConfig({
      companion: { enabled: false },
      backgroundJobs: { mode: 'off' },
      disabled_hooks: ['tool-loop-guard'],
    });
    const { ctx, subagentTool } = makeCtx(projectDir);
    const cleanup = await createV2Setup()(ctx);
    try {
      expect(subagentTool.execute).toBe(nativeSubagentExecute);
      expectQueueSchema(subagentTool, false);
    } finally {
      await cleanup();
    }
  }, 20_000);
  for (const [label, backgroundJobs, queueEnabled] of [
    ['default', {}, true],
    ['explicit native', { mode: 'native' }, false],
    ['native with queue', { mode: 'native', queue: { enabled: true } }, true],
    [
      'off with queue requested',
      { mode: 'off', queue: { enabled: true } },
      false,
    ],
  ] as const) {
    test(`${label}: queue state is independent of preset routing and other event consumers`, async () => {
      await writeProjectConfig({
        companion: { enabled: false },
        backgroundJobs,
        sessionPresetRouting: false,
        tui: false,
        disabled_hooks: [
          'foreground-fallback',
          'cache-monitor',
          'tool-loop-guard',
        ],
        interview: { enabled: false },
      });
      const { ctx, commandAdds, eventTypes, rpcDefinitions, subagentTool } =
        makeCtx(projectDir);
      const cleanup = await createV2Setup()(ctx);
      try {
        expect(commandAdds.map((command) => command.name)).not.toContain(
          'preset',
        );
        expect(rpcDefinitions).not.toContain(sessionPresetRpc);
        expectQueueSchema(subagentTool, queueEnabled);
        if (queueEnabled)
          expect(subagentTool.execute).not.toBe(nativeSubagentExecute);
        else expect(subagentTool.execute).toBe(nativeSubagentExecute);
        expect(eventTypes[0]).toEqual(
          queueEnabled || label === 'explicit native'
            ? [
                ...detachedNativeEvents.slice(0, 4),
                ...admissionEventTypes,
                ...detachedNativeEvents.slice(4),
              ]
            : detachedNativeEvents,
        );
      } finally {
        await cleanup();
      }
    }, 20_000);
  }

  test('lifecycle disabled: no persistence and no structured-launch wrapper', async () => {
    await writeProjectConfig({
      companion: { enabled: false },
      backgroundJobs: { mode: 'off' },
    });
    const { ctx, subagentTool } = makeCtx(projectDir);
    const cleanup = await createV2Setup()(ctx);
    try {
      expect(subagentTool.execute).toBe(nativeSubagentExecute);
      expectQueueSchema(subagentTool, false);
      // No persisted board state was seeded for this project directory.
      const stateDir = path.join(
        fixtureRoot,
        'xdg-data',
        'opencode',
        'plugins',
        'oh-my-opencode-slim',
        'storage',
      );
      expect(fs.existsSync(stateDir)).toBe(false);
    } finally {
      await cleanup();
    }
  }, 20_000);

  for (const mode of ['native', 'off'] as const) {
    test(`backgroundJobs.mode "${mode}": no persistence and no structured-launch wrapper`, async () => {
      await writeProjectConfig({
        companion: { enabled: false },
        backgroundJobs: { mode },
      });
      const { ctx, subagentTool, storageCalls } = makeCtx(projectDir);
      const cleanup = await createV2Setup()(ctx);
      try {
        expect(storageCalls).toEqual({ get: 0, set: 0, remove: 0, scan: 0 });
        expectQueueSchema(subagentTool, false, mode === 'native');
        if (mode === 'native')
          expect(subagentTool.execute).not.toBe(nativeSubagentExecute);
        else expect(subagentTool.execute).toBe(nativeSubagentExecute);
        const stateDir = path.join(
          fixtureRoot,
          'xdg-data',
          'opencode',
          'plugins',
          'oh-my-opencode-slim',
          'storage',
        );
        expect(fs.existsSync(stateDir)).toBe(false);
      } finally {
        await cleanup();
      }
    }, 20_000);
  }

  for (const mode of [undefined, 'native', 'managed'] as const) {
    test(`startup does not inspect retained managed histories (${mode ?? 'default'})`, async () => {
      await writeProjectConfig({
        companion: { enabled: false },
        ...(mode ? { backgroundJobs: { mode } } : {}),
      });
      const configFile = path.join(
        projectDir,
        '.opencode',
        'oh-my-opencode-slim.json',
      );
      const before = fs.readFileSync(configFile, 'utf8');
      const retained = new Map(
        Array.from({ length: 500 }, (_, index) => {
          const taskID = `ses_retained_${String(index).padStart(3, '0')}`;
          return [
            `omo/bgj/child/${taskID}`,
            {
              taskID,
              parentSessionID: 'ses_retained_parent',
              agent: 'explorer',
              background: true,
              launchedAt: 1,
              deliveredAt: 2,
            },
          ] as const;
        }),
      );
      const { ctx, storageCalls } = makeCtx(projectDir, {
        get: async (key) => retained.get(key),
        set: async () => {
          throw new Error('Startup must not rewrite managed records');
        },
        remove: async () => {
          throw new Error('Startup must not remove managed records');
        },
        scan: async ({ prefix, after, limit = 100 }) => {
          const matches = [...retained.entries()].filter(
            ([key]) => key.startsWith(prefix) && (!after || key > after),
          );
          const page = matches.slice(0, limit);
          return {
            entries: page.map(([key, value]) => ({ key, value })),
            ...(matches.length > limit ? { next: page.at(-1)?.[0] } : {}),
          };
        },
      });
      const reads = { get: 0, list: 0, context: 0 };
      Object.assign(ctx.session, {
        get: async () => {
          reads.get += 1;
          throw new Error('Startup must not inspect retained sessions');
        },
        list: async () => {
          reads.list += 1;
          throw new Error('Startup must not list retained sessions');
        },
        context: async () => {
          reads.context += 1;
          throw new Error('Startup must not read retained histories');
        },
      });
      const cleanup = await createV2Setup()(ctx);
      try {
        expect(reads).toEqual({ get: 0, list: 0, context: 0 });
        expect(storageCalls).toEqual({ get: 0, set: 0, remove: 0, scan: 0 });
        expect(retained.size).toBe(500);
        expect(fs.readFileSync(configFile, 'utf8')).toBe(before);
      } finally {
        await cleanup();
      }
    }, 20_000);
  }

  // Regression: the bridge's fail-closed guard requires the session-preset
  // wrapper that consumes its admission. Gating that wrapper with the managed
  // lifecycle left the guard armed in `native`/`off`, so every `subagent` call
  // was rejected with 'Native subagent session preset wrapper unavailable'.
  for (const [label, backgroundJobs] of [
    ['mode "native"', { mode: 'native' }],
    ['mode "off"', { mode: 'off' }],
  ] as const) {
    test(`lifecycle off (${label}): delegation is not rejected by the preset guard`, async () => {
      await writeProjectConfig({
        companion: { enabled: false },
        backgroundJobs: backgroundJobs as Record<string, unknown>,
      });
      const { ctx, beforeHooks } = makeCtx(projectDir);
      const cleanup = await createV2Setup()(ctx);
      try {
        const hook = beforeHooks[0];
        if (!hook) throw new Error('tool:execute.before not captured');
        await expect(hook(delegationEvent() as never)).resolves.toBeUndefined();
      } finally {
        await cleanup();
      }
    }, 20_000);
  }

  // Regression: a continuation (`sessionID` without `agent`) must reach the
  // host. The preset wrapper consumes an admission for EVERY call, so the
  // bridge must capture one for resumes too, not only for `agent` launches.
  for (const [label, backgroundJobs, sessionPresetRouting] of [
    ['mode "native"', { mode: 'native', queue: { enabled: true } }, true],
    [
      'queue without presets',
      { mode: 'native', queue: { enabled: true } },
      false,
    ],
    ['I4: preset-only', { mode: 'native', queue: { enabled: false } }, true],
    ['mode "off"', { mode: 'off' }, false],
  ] as const) {
    test(`${label}: a resume without agent runs the wrapped executor`, async () => {
      await writeProjectConfig({
        companion: { enabled: false },
        sessionPresetRouting,
        backgroundJobs: backgroundJobs as Record<string, unknown>,
      });
      const { ctx, beforeHooks, subagentTool } = makeCtx(projectDir);
      const dispatched: unknown[] = [];
      const nativeExecute = async (input: unknown) => {
        dispatched.push(input);
        return {};
      };
      subagentTool.execute = nativeExecute;
      const cleanup = await createV2Setup()(ctx);
      try {
        const hook = beforeHooks[0];
        if (!hook) throw new Error('subagent wiring not captured');
        const event = {
          ...delegationEvent(),
          id: 'call_gate_resume',
          input: {
            sessionID: 'ses_gate_child',
            description: 'Continue the probe',
            prompt: 'Continue',
          },
        };
        const expected = { ...event.input, agent: 'explorer' };
        if (label === 'I4: preset-only') {
          const advertised = subagentTool.input as StandardSchemaV1 & {
            '~standard': { jsonSchema: { input(): unknown } };
          };
          const original = rewriteDelegationSchema(nativeSubagentInput);
          if (!Schema.isSchema(original))
            throw new Error('Missing native schema');
          const renderNative = (schema: typeof original) =>
            Schema.toJsonSchemaDocument(schema, {
              onExcessProperty: 'error',
              referencePolicy: () => undefined,
            }).schema;
          const render = Schema.isSchema(subagentTool.input)
            ? renderNative(subagentTool.input)
            : advertised['~standard'].jsonSchema.input();
          const baseline = renderNative(original);
          expect(render).toMatchObject({
            required: ['description', 'prompt'],
            anyOf: [{ required: ['agent'] }, { required: ['sessionID'] }],
          });
          expect(render).toMatchObject({
            properties: { sessionID: { pattern: '^ses' } },
          });
          expect(render).toMatchObject({ properties: baseline.properties });
          expect(
            Buffer.byteLength(JSON.stringify(render)) -
              Buffer.byteLength(JSON.stringify(baseline)),
          ).toBe(52);
          for (const key of ['id', 'depends_on', 'activate_admission_id']) {
            expect(render).not.toHaveProperty(['properties', key]);
          }
          const { sessionID, ...named } = expected;
          const validate = advertised['~standard'].validate;
          expect(await validate(named)).toEqual({ value: named });
          for (const invalid of [
            event.input,
            { ...named, sessionID: 'bad-id' },
            { ...named, prompt: 42 },
            { ...named, agent: undefined },
          ]) {
            expect(await validate(invalid)).toHaveProperty('issues');
          }
          await expect(
            hook({ ...event, sessionID: 'ses_non_owner' } as never),
          ).rejects.toThrow('Subagent resume identity changed');
        }
        await hook(event as never);
        const execute = subagentTool.execute as (
          input: unknown,
          context: unknown,
        ) => Promise<unknown>;
        let input: unknown;
        if (backgroundJobs.mode === 'off') {
          expect(execute).toBe(nativeExecute);
          expect(event.input).not.toHaveProperty('agent');
          const decode = Schema.decodeUnknownSync(nativeSubagentInput);
          expect(() => decode(event.input)).toThrow();
          input = decode(expected);
        } else {
          expect(execute).not.toBe(nativeExecute);
          const schema = subagentTool.input as StandardSchemaV1;
          if (!sessionPresetRouting) {
            expect(event.input).not.toHaveProperty('agent');
            const withoutProof = Object.fromEntries(
              Object.entries(event.input),
            );
            expect(
              await schema['~standard'].validate(withoutProof),
            ).toHaveProperty('issues');
          }
          const decoded = await schema['~standard'].validate(event.input);
          expect(decoded).toMatchObject({ value: expected });
          if (!('value' in decoded))
            throw new Error('Native validation failed');
          input = decoded.value;
        }
        await expect(
          execute(input, {
            sessionID: event.sessionID,
            id: event.id,
            signal: new AbortController().signal,
            progress: async () => {},
          }),
        ).resolves.toEqual({});
        expect(dispatched).toEqual([expected]);
      } finally {
        await cleanup();
      }
    }, 20_000);
  }

  test.each(['off', 'preset', 'queue'] as const)(
    'K4: native subagent description applies only to managed continuation (%s)',
    async (mode) => {
      const enabled = mode === 'queue';
      await writeProjectConfig({
        companion: { enabled: false },
        backgroundJobs: {
          mode: mode === 'off' ? 'off' : 'native',
          queue: { enabled },
        },
      });
      const { ctx, subagentTool } = makeCtx(projectDir);
      const pinned =
        'Subagents always run in the background: the call returns immediately with a sessionID, and you receive a `<background-result kind="subagent">` message each time the child goes idle, including after later work.';
      const followup =
        'Pass the returned sessionID to continue that specific child conversation. A follow-up to a running child joins its current run.';
      const nativeDescription = `${pinned}\n${followup}`;
      subagentTool.description = nativeDescription;
      const cleanup = await createV2Setup()(ctx);
      try {
        const baseline = enabled
          ? nativeDescription.replace(
              'the call returns immediately with a sessionID',
              'the call may wait for admission before returning a sessionID',
            )
          : nativeDescription;
        expect(subagentTool.description).toBe(
          mode === 'off'
            ? baseline
            : baseline.replace(
                'joins its current run',
                'may join its current run',
              ),
        );
        if (typeof subagentTool.description === 'string')
          expect(
            Buffer.byteLength(subagentTool.description) -
              Buffer.byteLength(baseline),
          ).toBe(mode === 'off' ? 0 : 3);
        expectQueueSchema(subagentTool, enabled, mode === 'preset');
      } finally {
        await cleanup();
      }
    },
  );

  test.each([
    ...(['native', 'off'] as const).flatMap((mode) =>
      (['exact', 'unrelated', 'abort', 'retire'] as const).map(
        (kind) => [mode, kind] as const,
      ),
    ),
    ['off', 'retired peer'],
  ] as const)(
    'U1: V1: preset-only %s final resume read with %s selection evidence',
    async (mode, kind) => {
      await writeProjectConfig({
        companion: { enabled: false },
        sessionPresetRouting: true,
        backgroundJobs: { mode, queue: { enabled: false } },
      });
      const { ctx, beforeHooks, subagentTool, toolAdds } = makeCtx(projectDir);
      const { ctx: peer } = makeCtx(projectDir);
      const location = { directory: projectDir, workspaceID: 'wrk_gate_peer' };
      Object.assign(peer.location, location);
      const received = Promise.withResolvers<void>();
      const next = Promise.withResolvers<Record<string, unknown> | undefined>();
      const stopPeer = Promise.withResolvers<void>();
      peer.event.subscribe = ({ types }) => {
        expect(types).toContain('session.agent.selected');
        // The fallback observer needs this even without a queue witness.
        expect(types).toContain('session.model.selected');
        return {
          async *[Symbol.asyncIterator]() {
            const event = await next.promise;
            if (!event) return;
            yield event;
            received.resolve();
            await stopPeer.promise;
          },
        };
      };
      const child = 'ses_gate_child';
      const dispatched: unknown[] = [];
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const abort = new AbortController();
      let agent = 'explorer';
      let remaining = -1;
      const get = ctx.session.get;
      ctx.session.get = async (input) => {
        if (input.sessionID !== child) return get?.(input);
        const snapshot = {
          id: child,
          directory: projectDir,
          agent,
          parentID: delegationEvent().sessionID,
        };
        // Once execute begins, the first read prepares the preset; the
        // second is its final authoritative dispatch read.
        if (--remaining === 0) {
          entered.resolve();
          await release.promise;
        }
        return snapshot;
      };
      subagentTool.execute = async (input: unknown) => {
        dispatched.push(input);
      };
      const dispose = await createV2Setup()(ctx);
      const disposePeer = await createV2Setup()(peer);
      try {
        const feeds = nativeAdmissionObservers(nativeAdmissionScope(location));
        expect(feeds?.size ?? 0).toBe(mode === 'native' ? 1 : 0);
        expect(toolAdds).not.toContain('task_wait');
        expectQueueSchema(subagentTool, false, true);
        const before = beforeHooks[0];
        if (!before) throw new Error('Missing before hook');
        const prepare = async (id: string, signal: AbortSignal) => {
          const event = {
            ...delegationEvent(),
            id,
            input: {
              sessionID: child,
              description: 'Resume',
              prompt: 'Continue',
            },
          };
          await before(event as never);
          const input = Schema.decodeUnknownSync(nativeSubagentInput)(
            event.input,
          );
          const execute = subagentTool.execute as (
            input: unknown,
            context: unknown,
          ) => Promise<unknown>;
          return () =>
            execute(input, {
              sessionID: event.sessionID,
              id,
              signal,
              progress: async () => {},
            });
        };
        const run = await prepare('call_u1_first', abort.signal);
        remaining = 2;
        const result = run().then(
          () => 'dispatched',
          (error: unknown) => String(error),
        );
        expect(
          await Promise.race([entered.promise.then(() => 'reading'), result]),
        ).toBe('reading');
        if (kind === 'abort') abort.abort();
        else if (kind === 'retire') await dispose();
        else {
          const retired = kind === 'retired peer' ? disposePeer() : undefined;
          const sessionID = kind === 'unrelated' ? 'ses_gate_other' : child;
          if (kind === 'exact') agent = 'fixer';
          next.resolve({
            type: 'session.agent.selected',
            location,
            created: 30,
            durable: { aggregateID: sessionID, seq: 30 },
            data: { sessionID, agent: 'fixer' },
          });
          if (retired) {
            stopPeer.resolve();
            await retired;
          } else await received.promise;
        }
        release.resolve();
        if (kind === 'unrelated' || kind === 'retired peer') {
          expect(await result).toBe('dispatched');
          expect(dispatched).toEqual([
            expect.objectContaining({ agent: 'explorer' }),
          ]);
        } else {
          expect(await result).toMatch(/identity changed|abort|retired/i);
          expect(dispatched).toEqual([]);
          if (kind !== 'retire') {
            const fresh = await prepare(
              'call_u1_fresh',
              new AbortController().signal,
            );
            await fresh();
            expect(dispatched).toEqual([expect.objectContaining({ agent })]);
          }
        }
      } finally {
        release.resolve();
        next.resolve(undefined);
        stopPeer.resolve();
        await disposePeer();
        expect(nativeAdmissionObservers(nativeAdmissionScope(location))).toBe(
          undefined,
        );
        await dispose();
      }
    },
  );

  test.each(['agent', 'parent'] as const)(
    'native repair: preset-only foreign continuation refuses changed %s without writing',
    async (field) => {
      await writeProjectConfig({
        companion: { enabled: false },
        backgroundJobs: { mode: 'native', queue: { enabled: false } },
      });
      const { ctx, beforeHooks, subagentTool, storageCalls } =
        makeCtx(projectDir);
      const parentID = delegationEvent().sessionID;
      let identity = { agent: 'foreign', parentID };
      const get = ctx.session.get;
      ctx.session.get = async (input) =>
        input.sessionID === 'ses_gate_child'
          ? { id: input.sessionID, directory: projectDir, ...identity }
          : get?.(input);
      const dispatched: unknown[] = [];
      subagentTool.execute = async (input: unknown) => dispatched.push(input);
      const cleanup = await createV2Setup()(ctx);
      try {
        const event = {
          ...delegationEvent(),
          input: {
            sessionID: 'ses_gate_child',
            description: 'Resume',
            prompt: 'Continue',
          },
        };
        const before = beforeHooks[0];
        if (!before) throw new Error('Missing before hook');
        await before(event as never);
        const input = Schema.decodeUnknownSync(nativeSubagentInput)(
          event.input,
        );
        expect(input.agent).toBe('foreign');
        identity =
          field === 'agent'
            ? { ...identity, agent: 'other' }
            : { ...identity, parentID: 'ses_other' };
        const execute = subagentTool.execute as (
          input: unknown,
          context: unknown,
        ) => Promise<unknown>;
        await expect(
          execute(input, {
            sessionID: parentID,
            id: event.id,
            signal: new AbortController().signal,
            progress: async () => {},
          }),
        ).rejects.toThrow('Subagent resume identity changed');
        expect(dispatched).toEqual([]);
        expect(storageCalls.set).toBe(0);
      } finally {
        await cleanup();
      }
    },
  );

  test('F7: implicit hydration times out before capture or native launch', async () => {
    await writeProjectConfig({
      companion: { enabled: false },
      backgroundJobs: { mode: 'native', queue: { enabled: false } },
    });
    const { ctx, beforeHooks, subagentTool } = makeCtx(projectDir);
    const timers = createTimerHarness();
    const blocked = Promise.withResolvers<never>();
    const entered = Promise.withResolvers<void>();
    const get = ctx.session.get;
    ctx.session.get = async (input, options) => {
      if (input.sessionID !== 'ses_gate_child') return get?.(input, options);
      entered.resolve();
      return blocked.promise;
    };
    let launches = 0;
    subagentTool.execute = async () => {
      launches++;
    };
    const cleanup = await createV2Setup(undefined, {
      resumeIdentityTimers: timers,
    })(ctx);
    try {
      const before = beforeHooks[0];
      if (!before) throw new Error('Missing tool before hook');
      const call = {
        ...delegationEvent(),
        id: 'call_timeout',
        input: {
          sessionID: 'ses_gate_child',
          description: 'Resume',
          prompt: 'Continue',
        },
      };
      const outcome = before(call as never).then(
        () => 'accepted',
        (error: unknown) => String(error),
      );
      await entered.promise;
      await timers.advance(5_000);
      expect(
        await Promise.race([outcome, tick().then(() => 'waiting')]),
      ).toMatch(/identity lookup timed out/i);
      expect(call.input).not.toHaveProperty('agent');
      const execute = subagentTool.execute as (
        input: unknown,
        context: unknown,
      ) => Promise<unknown>;
      await expect(
        execute(
          { ...call.input, agent: 'explorer' },
          {
            sessionID: call.sessionID,
            id: call.id,
            signal: new AbortController().signal,
            progress: async () => {},
          },
        ),
      ).rejects.toThrow(/capture missing/i);
      expect(launches).toBe(0);
      expect(timers.pending()).toBe(0);
    } finally {
      blocked.reject(new Error('Test cleanup'));
      await cleanup();
    }
  });

  test('native repair: completed and invalid implicit resumes do not exhaust captures without an after hook', async () => {
    await writeProjectConfig({
      companion: { enabled: false },
      backgroundJobs: { mode: 'native', queue: { enabled: false } },
    });
    const { ctx, beforeHooks, subagentTool } = makeCtx(projectDir);
    const hostHook = ctx.tool.hook;
    ctx.tool.hook = (name, callback) => {
      if (name === 'execute.after')
        return Promise.reject(new Error('Absent after hook'));
      return hostHook(name, callback);
    };
    const failed = Promise.withResolvers<Record<string, unknown>>();
    ctx.event.subscribe = ({ types } = {}) =>
      (async function* () {
        if (types?.includes('session.tool.failed')) yield await failed.promise;
      })();
    const get = ctx.session.get;
    const parentID = delegationEvent().sessionID;
    ctx.session.get = async (input) =>
      input.sessionID === 'ses_gate_child'
        ? {
            id: input.sessionID,
            directory: projectDir,
            agent: 'foreign',
            parentID,
          }
        : get?.(input);
    let dispatched = 0;
    subagentTool.execute = async () => {
      dispatched += 1;
    };
    const cleanup = await createV2Setup()(ctx);
    try {
      const before = beforeHooks[0];
      if (!before) throw new Error('Missing before hook');
      const decode = Schema.decodeUnknownSync(nativeSubagentInput);
      const execute = subagentTool.execute as (
        input: unknown,
        context: unknown,
      ) => Promise<unknown>;
      const eventFor = (n: number, valid: boolean) => ({
        ...delegationEvent(),
        id: `call_resume_${n}`,
        input: {
          sessionID: 'ses_gate_child',
          ...(valid
            ? { description: 'Resume', prompt: 'Continue' }
            : n % 2
              ? { prompt: 'Continue' }
              : { description: 'Resume' }),
        },
      });
      const submit = async (n: number, valid: boolean) => {
        const event = eventFor(n, valid);
        await before(event as never);
        if (!valid) {
          expect(() => decode(event.input)).toThrow();
          return;
        }
        await execute(decode(event.input), {
          sessionID: parentID,
          id: event.id,
          signal: new AbortController().signal,
          progress: async () => {},
        });
      };
      const rejected = eventFor(-1, true);
      await before(rejected as never);
      failed.resolve({
        type: 'session.tool.failed',
        durable: { aggregateID: parentID, seq: 1 },
        data: {
          sessionID: parentID,
          id: rejected.id,
          assistantMessageID: rejected.messageID,
        },
      });
      await tick();
      const callContext = (id: string) => ({
        sessionID: parentID,
        id,
        signal: new AbortController().signal,
        progress: async () => {},
      });
      await expect(
        execute(decode(rejected.input), callContext(rejected.id)),
      ).rejects.toThrow(/capture missing/i);
      const expired = eventFor(-2, true);
      await before(expired as never);
      for (let n = 0; n < 1300; n++) await submit(n, n % 5 === 0);
      await expect(
        execute(decode(expired.input), callContext(expired.id)),
      ).rejects.toThrow(/capture missing/i);
      await submit(1300, true);
      expect(dispatched).toBe(261);
    } finally {
      failed.resolve({});
      await cleanup();
    }
  });

  test('off constructs no preset RPC, server command, or storage access', async () => {
    await writeProjectConfig({
      companion: { enabled: false },
      backgroundJobs: { mode: 'off' },
    });
    const { ctx, rpcHandlers, commandAdds, storageCalls } = makeCtx(projectDir);
    const cleanup = await createV2Setup()(ctx);
    try {
      expect(rpcHandlers).toEqual([]);
      expect(commandAdds.map((entry) => entry.name)).not.toContain('preset');
      expect(storageCalls).toEqual({ get: 0, set: 0, remove: 0, scan: 0 });
    } finally {
      await cleanup();
    }
  }, 20_000);

  test('managed project layer migrates inert keys and overrides user off mode', async () => {
    const configDir = process.env.OPENCODE_CONFIG_DIR as string;
    await mkdir(configDir, { recursive: true });
    await Bun.write(
      path.join(configDir, 'oh-my-opencode-slim.json'),
      JSON.stringify({ backgroundJobs: { mode: 'off' } }),
    );
    await writeProjectConfig({
      companion: { enabled: false },
      backgroundJobs: {
        mode: 'managed',
        maxSessionsPerAgent: 2,
        stopConfirmationMs: 5000,
        wallClockTimeoutMs: 0,
        concurrency: {
          defaultConcurrency: 0,
          providerConcurrency: { openai: 0 },
        },
        sameProviderPolicy: { openai: 'foreground' },
        waitForUserGuard: true,
        childInputWake: true,
        childInputWakeKinds: { question: true },
        pruneEvictedSessions: false,
      },
    });
    const { ctx, commandAdds, subagentTool } = makeCtx(projectDir);
    const cleanup = await createV2Setup()(ctx);
    try {
      expect(commandAdds.map((entry) => entry.name)).toContain('preset');
      expectQueueSchema(subagentTool, true);
      expect(subagentTool.execute).not.toBe(nativeSubagentExecute);
    } finally {
      await cleanup();
    }
  });

  test('native delegation wording retains the host schema validators and executor in off mode', async () => {
    await writeProjectConfig({ backgroundJobs: { mode: 'off' } });
    const { ctx, subagentTool } = makeCtx(projectDir);
    const cleanup = await createV2Setup()(ctx);
    try {
      const schema = subagentSchema(subagentTool);
      const description = schema.fields.model.ast.annotations?.description;
      const guidance =
        'Set this when the user or delegation instructions select a model or variant;';
      expect(description).toBe(guidance);
      expect(subagentTool.description).toBe(`Native delegation. ${guidance}`);
      expect(subagentTool.execute).toBe(nativeSubagentExecute);
      const decode = Schema.decodeUnknownSync(schema);
      const args = {
        agent: 'explorer',
        description: 'Review',
        prompt: 'Review this',
      };
      expect(decode(args)).toEqual(args);
      expect(decode({ ...args, sessionID: 'ses_host_child' })).toEqual({
        ...args,
        sessionID: 'ses_host_child',
      });
      expect(() => decode({ ...args, sessionID: 'bad-id' })).toThrow();
      expect(() => decode({ ...args, model: 42 })).toThrow();
      expectQueueSchema(subagentTool, false);
    } finally {
      await cleanup();
    }
  }, 20_000);

  test('liveConfigRefresh disabled: no watcher, but seed and explicit preset refresh work', async () => {
    await writeProjectConfig({
      companion: { enabled: false },
      liveConfigRefresh: false,
      preset: 'cheap',
      presets: {
        cheap: { explorer: { model: 'openai/gpt-5-mini' } },
        strong: { explorer: { model: 'anthropic/claude-sonnet-4-5' } },
      },
    });
    const factory = configWatch.watchPluginConfigFiles;
    const watcherFactory = spyOn(
      configWatch,
      'watchPluginConfigFiles',
    ).mockImplementation(((options: configWatch.WatchPluginConfigOptions) => {
      return factory(options);
    }) as never);
    const { ctx, rpcHandlers } = makeCtx(projectDir);
    const cleanup = await createV2Setup()(ctx);
    try {
      expect(watcherFactory).not.toHaveBeenCalled();

      // The unconditional one-shot refresh seeds the selected profile even
      // with filesystem watching disabled.
      const { readTuiSnapshot } = await import('../tui-state');
      expect(readTuiSnapshot(projectDir).agentModels.explorer).toBe(
        'openai/gpt-5-mini',
      );

      // The explicit /preset application uses the RPC's named refresh path,
      // which must still resolve against the current config without a watcher.
      const handlers = rpcHandlers[0];
      expect(handlers).toBeDefined();
      const apply = handlers?.apply as (
        input: { sessionID: string; presetName: string },
        context: { signal: AbortSignal },
      ) => Promise<{ presetName: string }>;
      const applied = await apply(
        { sessionID: 'ses_preset_off', presetName: 'strong' },
        { signal: new AbortController().signal },
      );
      expect(applied.presetName).toBe('strong');
      await expect(
        apply(
          { sessionID: 'ses_preset_missing', presetName: 'missing' },
          { signal: new AbortController().signal },
        ),
      ).rejects.toThrow('Unknown preset: missing');
      expect(watcherFactory).not.toHaveBeenCalled();
    } finally {
      await cleanup();
      watcherFactory.mockRestore();
    }
  }, 20_000);

  test('sidebar disabled: finalization writes no display names', async () => {
    await writeProjectConfig({
      companion: { enabled: false },
      sidebar: false,
      agents: { explorer: { model: 'openai/gpt-5-mini' } },
    });
    const { ctx } = makeCtx(projectDir);
    const cleanup = await createV2Setup()(ctx);
    try {
      // Supply a live agent draft so finalization runs at all: with the
      // sidebar switch on (baseline) this writes display names for every
      // registered agent; off, no tui-state write happens.
      const { readTuiSnapshot } = await import('../tui-state');
      expect(readTuiSnapshot(projectDir).agentModels).toEqual({});
    } finally {
      await cleanup();
    }
  }, 20_000);
});
