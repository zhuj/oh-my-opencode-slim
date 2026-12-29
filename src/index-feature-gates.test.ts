import { describe, expect, mock, spyOn } from 'bun:test';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { withTuiAttachment } from './companion/attachment-test-helper';
import {
  CompanionManager,
  companionSessionIdForDirectory,
  stateFilePath,
} from './companion/manager';
import { isTaggedPart } from './hooks/cache-safe-injection';
import { COUNCIL_INJECT_METADATA_KEY } from './hooks/council-inject';
import * as foregroundFallbackFactories from './hooks/foreground-fallback';
import { OhMyOpenCodeLite as plugin } from './index';
import * as interviewFactories from './interview';
import { scratchFixtureTest } from './scratch-fixture-test';
import * as interviewSubmitStateFactories from './tools/interview-submit-state';
import * as nativeTaskControlFactories from './tools/native-task-control';
import * as taskReportFactories from './tools/task-report';
import { getTuiStatePath } from './tui-state';
import * as jsdom from './utils/jsdom';
import {
  createSessionCompactionBridge,
  createSessionContextHandler,
  type V2SessionContextHandlerDeps,
} from './v2/setup';
import type { V2SessionContextEvent } from './v2/types';

type PluginHooks = Awaited<ReturnType<typeof plugin>>;

const noop = async () => ({ data: [] });

function createClient(onSessionGet?: (sessionID: string) => void) {
  const session = new Proxy(
    {
      get: async ({ path: requestPath }: { path: { id: string } }) => {
        onSessionGet?.(requestPath.id);
        return { data: { id: requestPath.id } };
      },
      messages: noop,
      status: async () => ({ data: {} }),
    },
    { get: (target, key) => Reflect.get(target, key) ?? noop },
  );
  return new Proxy(
    { session, app: { log: noop } },
    {
      get: (target, key) =>
        Reflect.get(target, key) ?? new Proxy({}, { get: () => noop }),
    },
  );
}

describe('plugin feature gates through exported hooks', () => {
  let originalEnv: NodeJS.ProcessEnv;
  let projectDir: string;

  const test = scratchFixtureTest(
    'plugin-feature-gates-',
    async (root) => {
      originalEnv = { ...process.env };
      projectDir = root;
      process.env = {
        ...originalEnv,
        OPENCODE_CONFIG_DIR: projectDir,
        XDG_CONFIG_HOME: projectDir,
        XDG_DATA_HOME: path.join(projectDir, 'data'),
        XDG_CACHE_HOME: path.join(projectDir, 'cache'),
        OPENCODE_LOG_DIR: path.join(projectDir, 'logs'),
      };
      delete process.env.OH_MY_OPENCODE_SLIM_DISABLE;
    },
    () => {
      process.env = originalEnv;
    },
  );

  const configure = async (overrides: Record<string, unknown>) => {
    await Bun.write(
      path.join(projectDir, 'oh-my-opencode-slim.json'),
      JSON.stringify({
        companion: { enabled: false },
        disabled_tools: ['webfetch'],
        autoUpdate: false,
        ...overrides,
      }),
    );
  };

  const createHooks = (client = createClient()) =>
    plugin({
      client,
      directory: projectDir,
      worktree: projectDir,
      serverUrl: new URL('http://127.0.0.1:4096'),
      experimental_v2: { wait: async () => {} },
    } as never);

  test('leaves system prompt assembly to the native host', async () => {
    await configure({ marketplace: false });
    const hooks = await createHooks();
    try {
      expect(hooks['experimental.chat.system.transform']).toBeUndefined();
    } finally {
      await hooks.dispose?.();
    }
  });

  test.each([
    [[], true],
    [['council-inject'], false],
  ] as const)(
    'Council disabled_hooks %j leave verified seat assembly enabled',
    async (disabled, injectsProcedure) => {
      await configure({
        council: { presets: { default: { red: { model: 'test/seat' } } } },
        backgroundJobs: { mode: 'off' },
        disabled_hooks: ['phase-reminder', ...disabled],
        marketplace: { enabled: false },
      });
      const readSession = mock(async () => ({
        data: {
          id: 'ses_seat',
          parentID: 'ses_parent',
          agent: 'councillor-red',
          outcome: 'succeeded',
          time: { idle: 90 },
        },
      }));
      const readMessages = mock(async () => ({
        data: [
          {
            info: { id: 'user-50', role: 'user', time: { created: 50 } },
          },
          {
            info: {
              id: 'answer-60',
              role: 'assistant',
              time: { created: 60, completed: 61 },
            },
            parts: [{ type: 'text', text: 'Seat answer.\n  Indented detail.' }],
          },
        ],
      }));
      const client = createClient();
      Object.assign(client.session, {
        get: readSession,
        messages: readMessages,
      });
      const hooks = await createHooks(client);
      try {
        await hooks.config?.({});
        const messages = [
          {
            info: {
              role: 'user',
              agent: 'orchestrator',
              sessionID: 'ses_parent',
              id: 'msg_council',
            },
            parts: [{ type: 'text', text: 'run a council on this design' }],
          },
        ];
        await (
          hooks['experimental.chat.messages.transform'] as
            | ((
                input: never,
                output: never,
                hints: { isCouncilCaller: (agent: string) => boolean },
              ) => Promise<void>)
            | undefined
        )?.({} as never, { messages } as never, {
          isCouncilCaller: (agent) => agent === 'orchestrator',
        });
        expect(JSON.stringify(messages).includes('## Council Mode')).toBe(
          injectsProcedure,
        );
        const prompt = 'Review the design\nSeats: ses_seat';
        const prepared = (await hooks['v2.councilSeats']?.prepare(
          { agent: 'council', prompt },
          {
            sessionID: 'ses_parent',
            signal: new AbortController().signal,
          },
        )) as { prompt: string };
        expect(readSession).toHaveBeenCalledTimes(2);
        expect(readMessages).toHaveBeenCalledTimes(1);
        expect(prepared.prompt).toBe(
          'Review the design\n\n## Seat: councillor-red\nSeat answer.\n  Indented detail.',
        );
      } finally {
        await hooks.dispose?.();
      }
    },
  );

  test.each([
    [['judge', 'councillor-red'], ['councillor-red']],
    [['councillor-red'], []],
    [['judge'], []],
  ])(
    'Council keyword disclosure follows the projected scope %j',
    async (subagents, expectedSeats) => {
      await configure({
        agents: {
          orchestrator: { subagents },
          council: { displayName: 'judge' },
        },
        council: {
          presets: {
            default: {
              red: { model: 'test/red' },
              blue: { model: 'test/blue' },
            },
          },
        },
        backgroundJobs: { mode: 'off' },
        disabled_hooks: ['phase-reminder'],
      });
      const hooks = await createHooks();
      try {
        await hooks.config?.({});
        const messages = [
          {
            info: {
              role: 'user',
              agent: 'orchestrator',
              sessionID: 'ses_parent',
              id: 'msg_council',
            },
            parts: [{ type: 'text', text: 'run a council on this design' }],
          },
        ];
        const transform = hooks[
          'experimental.chat.messages.transform'
        ] as V2SessionContextHandlerDeps['messagesTransform'];
        await transform?.(
          {},
          { messages },
          {
            isCouncilCaller: (agent) => agent === 'orchestrator',
          },
        );
        const disclosure = JSON.stringify(messages).match(/councillor-[a-z]+/g);
        expect(disclosure ?? []).toEqual(expectedSeats);
      } finally {
        await hooks.dispose?.();
      }
    },
  );

  test('Council disclosure follows the finalized native orchestrator through attribution and compaction', async () => {
    await configure({
      agents: {
        orchestrator: { displayName: 'Lead' },
        council: { displayName: 'Judge' },
      },
      council: {
        presets: {
          default: {
            red: { model: 'test/red' },
            blue: { model: 'test/blue' },
          },
        },
      },
      backgroundJobs: { mode: 'off' },
      disabled_hooks: ['phase-reminder', 'deepwork-goal'],
      marketplace: false,
    });
    const hooks = await createHooks();
    try {
      const hostConfig = {
        agent: {
          orchestrator: { permission: { task: 'deny' } },
          Lead: {
            permission: {
              task: { '*': 'deny', Judge: 'allow', 'councillor-red': 'allow' },
            },
          },
          Planner: { mode: 'primary' },
        },
      };
      await hooks.config?.(hostConfig);
      expect(hostConfig).toHaveProperty('default_agent', 'Lead');
      const transform = hooks[
        'experimental.chat.messages.transform'
      ] as V2SessionContextHandlerDeps['messagesTransform'];
      if (!transform) throw new Error('Expected the shared message transform');
      const context = createSessionContextHandler({
        interviewHandleContext: async () => {},
        messagesTransform: transform,
        isCouncilCaller: async (_, agent) =>
          ['Planner', 'Lead'].includes(agent),
        sessionContext: async () => [
          { id: 'planner', type: 'user' },
          { type: 'agent-switched', previous: 'Planner', agent: 'Lead' },
          { id: 'ordinary', type: 'user' },
          { id: 'trigger', type: 'user' },
        ],
      });
      const user = (id: string, text: string, agent?: string) => ({
        id,
        role: 'user',
        ...(agent === undefined ? {} : { agent }),
        content: [{ type: 'text', text }],
      });
      const event: V2SessionContextEvent = {
        sessionID: 'ses_parent',
        agent: 'Lead',
        model: {},
        system: [{ type: 'text', text: 'Native instructions for @Lead.' }],
        messages: [
          user('planner', 'run a council'),
          user('ordinary', 'Keep @orchestrator literal.'),
          user('lookalike', 'run a council', 'lead'),
        ],
      };
      await context(event);
      expect(event.messages.map(({ agent }) => agent)).toEqual([
        'Planner',
        'Lead',
        'lead',
      ]);
      expect(event.messages.map(({ content }) => content.length)).toEqual([
        1, 1, 1,
      ]);

      event.messages.push(user('trigger', 'run a council with @Judge'));
      await context(event);
      const tagged = event.messages.flatMap(({ id, content }) =>
        content
          .filter((part) => isTaggedPart(part, COUNCIL_INJECT_METADATA_KEY))
          .map((part) => ({ id, part })),
      );
      expect(tagged.map(({ id }) => id)).toEqual(['trigger']);
      expect(tagged[0]?.part.text).toContain('councillor-red');
      expect(tagged[0]?.part.text).not.toContain('councillor-blue');
      expect(event.messages.at(-1)?.agent).toBe('Lead');
      expect(event.messages.map(({ content }) => content[0]?.text)).toEqual([
        'run a council',
        'Keep @orchestrator literal.',
        'run a council',
        'run a council with @Judge',
      ]);
      expect(event.system).toEqual([
        { type: 'text', text: 'Native instructions for @Lead.' },
      ]);

      const rendered = structuredClone(event.messages);
      await context(event);
      expect(event.messages).toEqual(rendered);

      const compacted = { ...event, tools: {} };
      await createSessionCompactionBridge()(compacted);
      expect(compacted.messages.map(({ content }) => content.length)).toEqual([
        1, 1, 1, 1,
      ]);
      event.messages = compacted.messages;
      await context(event);
      expect(event.messages).toEqual(rendered);

      const denied: V2SessionContextEvent = {
        ...event,
        agent: 'orchestrator',
        messages: [user('hidden', 'run a council', 'orchestrator')],
      };
      await context(denied);
      expect(denied.messages[0]?.content).toEqual([
        { type: 'text', text: 'run a council' },
      ]);
    } finally {
      await hooks.dispose?.();
    }
  });

  for (const [label, options, enabled] of [
    ['enabled', { disabled_tools: [] }, true],
    ['tool disabled', {}, false],
    ['unrelated tool disabled', { disabled_tools: ['ast_grep_search'] }, true],
    [
      'retired webfetch block ignored',
      { disabled_tools: [], webfetch: { enabled: false } },
      true,
    ],
  ] as const) {
    test(`webfetch ${label}: registration never loads JSDOM`, async () => {
      await configure({ backgroundJobs: { mode: 'off' }, ...options });
      const probe = spyOn(jsdom, 'loadJSDOM');
      let hooks: PluginHooks | undefined;
      try {
        hooks = await createHooks();
        expect(Boolean(hooks.tool?.webfetch)).toBe(enabled);
        expect(probe).not.toHaveBeenCalled();
      } finally {
        await hooks?.dispose?.();
        probe.mockRestore();
      }
    });
  }

  test(`disabling managed jobs preserves headers and real retry steering`, async () => {
    await configure({
      backgroundJobs: { mode: 'off' },
      fallback: { enabled: true, maxRetries: 0 },
      agents: {
        orchestrator: { model: ['openai/gpt-b', 'openai/gpt-c'] },
      },
    });
    const retrySpy = spyOn(
      foregroundFallbackFactories.ForegroundFallbackManager.prototype,
      'handleV2Retry',
    );
    let hooks: PluginHooks | undefined;
    try {
      hooks = await createHooks();
      for (const name of [
        'task_status',
        'task_reply',
        'task_cancel',
        'task_revive',
        'wait_for_user',
      ]) {
        expect(hooks.tool?.[name]).toBeUndefined();
      }
      expect(hooks['v2.backgroundGeneration']).toBeUndefined();
      expect(hooks['chat.headers']).toBeFunction();

      const switchModel = mock(async () => ({}));
      const retry = {
        sessionID: `ses_v2_retry`,
        agent: 'orchestrator',
        model: { providerID: 'openai', id: 'gpt-b' },
        error: { message: 'Rate limit exceeded' },
        decision: { retry: true, delay: 2_000 },
      };
      await hooks.fallbackService?.handleV2Retry(
        retry as never,
        switchModel as never,
      );
      expect(retrySpy).toHaveBeenCalledTimes(1);
      expect(switchModel).toHaveBeenCalledWith(retry.sessionID, {
        providerID: 'openai',
        id: 'gpt-c',
      });
      expect(retry.decision).toEqual({ retry: true, delay: 500 });
    } finally {
      await hooks?.dispose?.();
      retrySpy.mockRestore();
    }
  });

  test('v2 native disabled task_reply and task_report skip their own factories', async () => {
    await configure({
      backgroundJobs: { mode: 'native' },
      disabled_tools: ['task_reply', 'task_report', 'webfetch'],
      marketplace: { enabled: false },
      disabled_hooks: ['foreground-fallback'],
      disabled_commands: ['deepwork', 'reflect'],
    });
    const nativeControl = spyOn(
      nativeTaskControlFactories,
      'createNativeTaskControlTools',
    );
    const report = spyOn(taskReportFactories, 'createTaskReportTool');
    let hooks: PluginHooks | undefined;
    try {
      hooks = await createHooks();
      // The shared native factory remains necessary for status/cancel; the
      // disabled permission reply is filtered from its returned tools.
      expect(nativeControl).toHaveBeenCalledTimes(1);
      expect(report).not.toHaveBeenCalled();
      expect(hooks.tool?.task_cancel).toBeDefined();
      expect(hooks.tool?.task_status).toBeDefined();
      expect(hooks.tool?.task_reply).toBeUndefined();
      expect(hooks.tool?.task_report).toBeUndefined();
    } finally {
      await hooks?.dispose?.();
      nativeControl.mockRestore();
      report.mockRestore();
    }
  });

  test('v2 native injects no background default and ignores sameProviderPolicy', async () => {
    await configure({
      backgroundJobs: {
        mode: 'native',
        sameProviderPolicy: { 'lm-nexus': 'foreground' },
      },
    });
    let hooks: PluginHooks | undefined;
    try {
      hooks = await createHooks();
      await hooks['chat.message']?.(
        {
          sessionID: 'ses_policy',
          agent: 'orchestrator',
          model: { providerID: 'lm-nexus', modelID: 'parent-model' },
        } as never,
        {} as never,
      );
      const call = {
        tool: 'task',
        sessionID: 'ses_policy',
        callID: 'call_policy',
      };
      // Omitted background stays omitted: the host owns the default.
      const omitted: Record<string, unknown> = {
        subagent_type: 'oracle',
        description: 'policy',
        prompt: 'work',
      };
      await hooks['tool.execute.before']?.(
        call as never,
        { args: omitted } as never,
      );
      expect('background' in omitted).toBe(false);

      // Explicit values pass through untouched in both lanes.
      const explicitTrue: Record<string, unknown> = {
        subagent_type: 'oracle',
        description: 'policy',
        prompt: 'work',
        background: true,
      };
      await hooks['tool.execute.before']?.(
        { ...call, callID: 'call_true' } as never,
        { args: explicitTrue } as never,
      );
      expect(explicitTrue.background).toBe(true);

      const explicitFalse: Record<string, unknown> = {
        subagent_type: 'oracle',
        description: 'policy',
        prompt: 'work',
        background: false,
      };
      await hooks['tool.execute.before']?.(
        { ...call, callID: 'call_false' } as never,
        { args: explicitFalse } as never,
      );
      expect(explicitFalse.background).toBe(false);
    } finally {
      await hooks?.dispose?.();
    }
  });

  test(`native mode registers the host-supported task tools`, async () => {
    await configure({ backgroundJobs: { mode: 'native' } });
    let hooks: PluginHooks | undefined;
    try {
      hooks = await createHooks();
      expect(hooks.tool?.task_status).toBeDefined();
      expect(hooks.tool?.task_cancel).toBeDefined();
      expect(hooks.tool?.task_reply).toBeDefined();
      expect(hooks.tool?.task_report).toBeDefined();
      for (const name of ['task_revive', 'task_message', 'wait_for_user']) {
        expect(hooks.tool?.[name]).toBeUndefined();
      }
    } finally {
      await hooks?.dispose?.();
    }
  });

  test(`native mode returns no tool whose registered native controls are disabled`, async () => {
    await configure({
      backgroundJobs: { mode: 'native' },
      disabled_tools: [
        'task_cancel',
        'task_status',
        'webfetch',
        'task_reply',
        'task_report',
      ],
      marketplace: { enabled: false },
      disabled_hooks: ['foreground-fallback'],
      disabled_commands: ['deepwork', 'reflect'],
    });
    const nativeControlSpy = spyOn(
      nativeTaskControlFactories,
      'createNativeTaskControlTools',
    );
    const reportSpy = spyOn(taskReportFactories, 'createTaskReportTool');
    let hooks: PluginHooks | undefined;
    try {
      hooks = await createHooks();
      expect(nativeControlSpy).not.toHaveBeenCalled();
      expect(reportSpy).not.toHaveBeenCalled();
      for (const name of [
        'task_cancel',
        'task_status',
        'task_reply',
        'task_report',
      ]) {
        expect(hooks.tool?.[name]).toBeUndefined();
      }
    } finally {
      await hooks?.dispose?.();
      nativeControlSpy.mockRestore();
      reportSpy.mockRestore();
    }
  });

  test(`mode off registers no task control tool`, async () => {
    await configure({ backgroundJobs: { mode: 'off' } });
    let hooks: PluginHooks | undefined;
    try {
      hooks = await createHooks();
      for (const name of [
        'task_status',
        'task_cancel',
        'task_reply',
        'task_report',
        'task_revive',
        'task_message',
        'wait_for_user',
      ]) {
        expect(hooks.tool?.[name]).toBeUndefined();
      }
    } finally {
      await hooks?.dispose?.();
    }
  });

  test('foreground-fallback disabled hook does not dispatch retry steering', async () => {
    await configure({
      backgroundJobs: { mode: 'off' },
      disabled_hooks: ['foreground-fallback'],
      fallback: { enabled: true, maxRetries: 0 },
      agents: {
        orchestrator: { model: ['openai/gpt-b', 'openai/gpt-c'] },
      },
    });
    const retrySpy = spyOn(
      foregroundFallbackFactories.ForegroundFallbackManager.prototype,
      'handleV2Retry',
    );
    let hooks: PluginHooks | undefined;
    try {
      hooks = await createHooks();
      const switchModel = mock(async () => ({}));
      const retry = {
        sessionID: 'ses_disabled_retry',
        agent: 'orchestrator',
        model: { providerID: 'openai', id: 'gpt-b' },
        error: { message: 'Rate limit exceeded' },
        decision: { retry: true, delay: 2_000 },
      };
      // The host still dispatches the retry hook, but the disabled hook
      // means no manager is constructed: the interface outcome must be a
      // no-op switch and an untouched host decision.
      await hooks.fallbackService?.handleV2Retry(
        retry as never,
        switchModel as never,
      );
      expect(retrySpy).toHaveBeenCalledTimes(0);
      expect(switchModel).not.toHaveBeenCalled();
      expect(retry.decision).toEqual({ retry: true, delay: 2_000 });
    } finally {
      await hooks?.dispose?.();
      retrySpy.mockRestore();
    }
  });

  test('v2 fallback disabled at startup can still be enabled live', async () => {
    await configure({
      backgroundJobs: { mode: 'off' },
      fallback: { enabled: false, maxRetries: 0 },
      agents: {
        orchestrator: { model: ['openai/gpt-b', 'openai/gpt-c'] },
      },
    });
    let hooks: PluginHooks | undefined;
    try {
      hooks = await createHooks();
      const sessionID = 'ses_live_enabled_retry';
      // A live config refresh pins the refreshed bundle with fallback on.
      hooks.fallbackService?.pinSessionChains(
        sessionID,
        { orchestrator: ['openai/gpt-b', 'openai/gpt-c'] },
        true,
      );
      const switchModel = mock(async () => ({}));
      const retry = {
        sessionID,
        agent: 'orchestrator',
        model: { providerID: 'openai', id: 'gpt-b' },
        error: { message: 'Rate limit exceeded' },
        decision: { retry: true, delay: 2_000 },
      };
      await hooks.fallbackService?.handleV2Retry(
        retry as never,
        switchModel as never,
      );
      expect(switchModel).toHaveBeenCalledWith(sessionID, {
        providerID: 'openai',
        id: 'gpt-c',
      });
    } finally {
      await hooks?.dispose?.();
    }
  });

  test('v2 fallback remains retry-capable with watcher off for explicit preset bindings', async () => {
    await configure({
      backgroundJobs: { mode: 'off' },
      fallback: { enabled: false, maxRetries: 0 },
      liveConfigRefresh: false,
      agents: {
        orchestrator: { model: ['openai/gpt-b', 'openai/gpt-c'] },
      },
    });
    let hooks: PluginHooks | undefined;
    try {
      hooks = await createHooks();
      // An explicit /preset (or a persisted child binding) can turn fallback on
      // without the file watcher; the retry hook must stay registered.
      hooks.fallbackService?.pinSessionChains(
        'ses_explicit_fallback',
        { orchestrator: ['openai/gpt-b', 'openai/gpt-c'] },
        true,
      );
      const switchModel = mock(async () => ({}));
      const retry = {
        sessionID: 'ses_explicit_fallback',
        agent: 'orchestrator',
        model: { providerID: 'openai', id: 'gpt-b' },
        error: { message: 'Rate limit exceeded' },
        decision: { retry: true, delay: 2_000 },
      };
      await hooks.fallbackService?.handleV2Retry(
        retry as never,
        switchModel as never,
      );
      expect(switchModel).toHaveBeenCalledWith('ses_explicit_fallback', {
        providerID: 'openai',
        id: 'gpt-c',
      });
    } finally {
      await hooks?.dispose?.();
    }
  });

  test('disabled interview_submit_state skips its tool registration', async () => {
    // Feature stays enabled (interview on, command available); only the tool
    // is switched off, so this exercises the tool-level guard. Unrelated
    // subsystems stay cold for a startup-only assertion. The factory spy
    // pins the outcome to construction, not just registration.
    const submitStateSpy = spyOn(
      interviewSubmitStateFactories,
      'createInterviewSubmitStateTool',
    );
    await configure({
      backgroundJobs: { mode: 'off' },
      interview: { enabled: true },
      disabled_tools: ['interview_submit_state', 'webfetch'],
      marketplace: { enabled: false },
      disabled_hooks: ['foreground-fallback'],
      disabled_commands: ['deepwork', 'reflect'],
    });
    let hooks: PluginHooks | undefined;
    try {
      hooks = await createHooks();
      expect(submitStateSpy).not.toHaveBeenCalled();
      expect(hooks.tool?.interview_submit_state).toBeUndefined();
    } finally {
      await hooks?.dispose?.();
      submitStateSpy.mockRestore();
    }
  });

  test('v2 uses the bridge service without constructing a v1 interview owner', async () => {
    await configure({ backgroundJobs: { mode: 'off' } });
    const managerSpy = spyOn(interviewFactories, 'createInterviewManager');
    const submitState = mock(async () => ({ ok: true, message: 'accepted' }));
    const service = {
      getActiveInterviewId: () => 'interview_1',
      submitState,
    };
    let hooks: PluginHooks | undefined;
    try {
      hooks = await createHooks();
      expect(managerSpy).not.toHaveBeenCalled();
      expect(hooks.tool?.interview_submit_state).toBeDefined();
      hooks['v2.setInterviewService']?.(service as never);
      const result = await hooks.tool?.interview_submit_state.execute(
        { state: { summary: 'Specification', questions: [] } } as never,
        { sessionID: 'ses_interview', messageID: 'msg_1' } as never,
      );
      expect(result).toBe('accepted');
      expect(submitState).toHaveBeenCalledTimes(1);
    } finally {
      await hooks?.dispose?.();
      managerSpy.mockRestore();
    }
  });

  test('companion cold gate: disabled companion is not constructed', async () => {
    await configure({});
    const onLoadSpy = spyOn(CompanionManager.prototype, 'onLoad');
    let hooks: PluginHooks | undefined;
    try {
      hooks = await createHooks();
      // companion.enabled defaults to false in this suite's config: no
      // manager is constructed, so no onLoad (and its state-file cleanup
      // I/O) ever runs and no state file is created.
      expect(onLoadSpy).not.toHaveBeenCalled();
      expect(existsSync(stateFilePath())).toBe(false);
    } finally {
      await hooks?.dispose?.();
      onLoadSpy.mockRestore();
    }
  });

  test('companion cold gate: disabled companion still prunes its stale session', async () => {
    await configure({});
    const ownID = companionSessionIdForDirectory(projectDir);
    const file = stateFilePath();
    await Bun.write(
      file,
      JSON.stringify({
        version: 1,
        sessions: [
          { session_id: ownID, pid: process.pid },
          { session_id: 'other-session', pid: process.pid },
        ],
      }),
    );
    let hooks: PluginHooks | undefined;
    try {
      hooks = await createHooks();
      const state = JSON.parse(readFileSync(file, 'utf8')) as {
        sessions: Array<{ session_id: string }>;
      };
      expect(state.sessions.map((s) => s.session_id)).toEqual([
        'other-session',
      ]);
    } finally {
      await hooks?.dispose?.();
    }
  });

  test('companion cold gate: enabled companion loads and cleans up', async () => {
    await configure({
      companion: {
        enabled: true,
        // Missing binary: registration and state writes run, but the
        // updater and spawn path touch neither network nor a child.
        binaryPath: `${projectDir}/missing-companion-bin`,
      },
    });
    await withTuiAttachment(projectDir, async () => {
      const onLoadSpy = spyOn(CompanionManager.prototype, 'onLoad');
      let hooks: PluginHooks | undefined;
      try {
        hooks = await createHooks();
        expect(onLoadSpy).toHaveBeenCalledTimes(1);
        expect(existsSync(stateFilePath())).toBe(true);
      } finally {
        await hooks?.dispose?.();
        onLoadSpy.mockRestore();
      }
    });
  });

  test('rules result processing stays available with task controls and the loop guard off', async () => {
    await configure({
      backgroundJobs: { mode: 'off' },
      disabled_hooks: ['tool-loop-guard'],
    });
    const hooks = await createHooks();
    try {
      expect(hooks['tool.execute.after']).toBeFunction();
      expect(hooks.tool?.task_cancel).toBeUndefined();
      expect(hooks.tool?.task_report).toBeUndefined();
    } finally {
      await hooks.dispose?.();
    }
  });

  test.each(['current_datetime', 'get_session_id', 'resolve_model'])(
    'the %s utility has its own tool gate even with task controls off',
    async (disabled) => {
      await configure({
        backgroundJobs: { mode: 'off' },
        disabled_tools: ['webfetch', disabled],
      });
      const hooks = await createHooks();
      try {
        expect(hooks.tool?.[disabled]).toBeUndefined();
        for (const enabled of [
          'current_datetime',
          'get_session_id',
          'resolve_model',
        ]) {
          if (enabled !== disabled)
            expect(hooks.tool?.[enabled]?.execute).toBeFunction();
        }
      } finally {
        await hooks.dispose?.();
      }
    },
  );

  async function exerciseSidebar(hooks: PluginHooks, externalDir: string) {
    const call = { tool: 'task', sessionID: 'ses_p', callID: 'call_1' };
    await hooks['tool.execute.before']?.(
      call as never,
      {
        args: {
          subagent_type: 'explorer',
          background: true,
          description: 'sidebar launch',
        },
      } as never,
    );
    await hooks['tool.execute.after']?.(
      call as never,
      {
        output: 'task_id: ses_child\nstate: running',
      } as never,
    );
    await hooks.event?.({
      event: {
        type: 'session.created',
        properties: {
          info: { id: 'ses_child', parentID: 'ses_p', directory: externalDir },
        },
      },
    } as never);
    await hooks.event?.({
      event: {
        type: 'message.updated',
        properties: {
          info: {
            id: 'msg_child',
            sessionID: 'ses_child',
            agent: 'explorer',
            providerID: 'openai',
            modelID: 'gpt-b',
          },
        },
      },
    } as never);
    await hooks['chat.message']?.(
      {
        sessionID: 'ses_child',
        agent: 'explorer',
        model: { providerID: 'openai', modelID: 'gpt-c', variant: 'high' },
      } as never,
      {} as never,
    );
  }

  for (const _sidebar of [false, true]) {
  }

  test('tui false overrides sidebar true: no server state writes or parent hydration', async () => {
    const externalDir = path.join(projectDir, 'external');
    mkdirSync(externalDir);
    await configure({
      tui: false,
      sidebar: true,
      // Keep the managed lifecycle out of this observation: its terminal gate
      // legitimately reads the child through the same client API. With the
      // lifecycle off, any session.get here can only come from TUI hydration.
      backgroundJobs: { mode: 'off' },
    });
    const sessionReads: string[] = [];
    let hooks: PluginHooks | undefined;
    try {
      hooks = await createHooks(
        createClient((sessionID) => sessionReads.push(sessionID)),
      );
      await exerciseSidebar(hooks, externalDir);

      // Parent hydration only runs from an active TUI agent. The child has
      // an agent from exerciseSidebar, so a busy status would hydrate the
      // parent link if the sidebar gate were open.
      sessionReads.length = 0;
      await hooks.event?.({
        event: {
          type: 'session.status',
          properties: {
            sessionID: 'ses_child',
            status: { type: 'busy' },
          },
        },
      } as never);
      await Promise.resolve();
      expect(sessionReads).toEqual([]);

      // Startup/config refresh and explicit profile refresh write paths.
      await hooks.config?.({});
      await expect(
        hooks['v2.refreshProfiles']?.({ allowInvalidFallback: true }),
      ).resolves.toMatchObject({ ok: true });
    } finally {
      await hooks?.dispose?.();
    }

    for (const directory of [projectDir, externalDir]) {
      const statePath = getTuiStatePath(directory);
      expect(existsSync(statePath)).toBe(false);
      expect(existsSync(`${statePath}.lock`)).toBe(false);
    }
  });
});
