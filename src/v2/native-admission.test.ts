import { expect, mock, spyOn, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Schema, type StandardSchemaV1 } from 'effect';
import { withTmpDir } from '../test-utils';
import { executeTaskQueueList } from '../tools/task-queue-list';
import { executeTaskQueueManage } from '../tools/task-queue-manage';
import { createTaskWaitTool } from '../tools/task-wait';
import { createTimerHarness, tick } from '../utils/test-timers';
import { implicitResumeIdentity, resumeIdentityEvidence } from './delegation';
import { hasPendingSynthetic } from './internal-admissions';
import {
  acquireNativeAdmissionRuntime,
  extendNativeSubagentInput,
  extendNativeSubagentOutput,
} from './native-admission';
import type { NativeActivationOptions } from './native-admission-activation';
import { nativeActivationNotifier } from './native-admission-notice';
import {
  captureNativeAdmissionPrompt,
  type NativeAdmissionEventSource,
  type NativeAdmissionRecovery,
  observeTrackedAdmissionEvent,
  openNativeAdmissionObserver,
  registerNativeAdmissionRecovery,
} from './native-admission-recovery';
import type { V2Session } from './types';

const parent = 'ses_parent';

function event(type: string, sessionID: string, seq: number, data = {}) {
  return {
    type,
    durable: { aggregateID: sessionID, seq, version: 1 },
    data: { sessionID, ...data },
  };
}

function execution(
  directory: string,
  defaultConcurrency: number,
  options: {
    recover?: NativeAdmissionRecovery;
    session?: Pick<V2Session, 'list' | 'wait' | 'get'>;
    skipPromptCapture?: boolean;
    onCaptured?: () => void;
    activation?: NativeActivationOptions;
    requireObserverForWait?: boolean;
    denyPrompt?: string;
    trackPublication?: boolean;
    modelConcurrency?: Record<string, number>;
    scope?: NativeAdmissionEventSource;
  } = {},
) {
  const runtime = acquireNativeAdmissionRuntime(
    directory,
    { defaultConcurrency, modelConcurrency: options.modelConcurrency ?? {} },
    options,
  );
  const child = (id: number) => `ses_${directory}_${id}`;
  let next = 0;
  const checkpoints = new Map<string, PromiseWithResolvers<unknown>>();
  const started: Array<{ childID: string; inboxID: string; text: string }> = [];
  const native = mock(async (input: unknown, rawContext: unknown) => {
    const args = input as { prompt: string; sessionID?: string };
    if (args.prompt === options.denyPrompt) throw new Error('Subagent denied');
    const context = rawContext as {
      signal: AbortSignal;
      progress(update: object): Promise<void>;
    };
    const childID = args.sessionID ?? child(++next);
    const inboxID = `msg_${started.length + 1}`;
    await context.progress({ sessionID: childID, status: 'running' });
    const prompt = {
      text: args.sessionID ? args.prompt : `Native preamble\n${args.prompt}`,
    };
    if (!options.skipPromptCapture)
      runtime.capturePrompt({ sessionID: childID, messageID: inboxID, prompt });
    options.onCaptured?.();
    started.push({ childID, inboxID, text: prompt.text });
    await checkpoints.get(inboxID)?.promise;
    context.signal.throwIfAborted();
    return {
      output: {
        sessionID: childID,
        status: 'running',
        output: 'Native response',
      },
      content: 'Native response',
      metadata: { sessionID: childID },
    };
  });
  const admission = runtime.wrap(native, {
    session: options.session,
    activation: options.activation,
    requireObserverForWait: options.requireObserverForWait,
    scope: options.scope,
  });
  const wrapped = options.trackPublication
    ? runtime.wrapPresetPublication(admission)
    : admission;
  return {
    ...runtime,
    native,
    child,
    started,
    checkpoints,
    async activate(input: unknown, parentID = parent, agent = 'orchestrator') {
      return wrapped(runtime.prepareActivation(input, parentID, agent), {
        sessionID: parentID,
        agent,
        signal: new AbortController().signal,
        progress: async () => {},
      });
    },
    launch(
      args: object,
      options: {
        parentID?: string;
        signal?: AbortSignal;
        automation?: boolean;
      } = {},
    ) {
      return wrapped(
        {
          agent: 'fixer',
          description: 'Fix API',
          prompt: 'Fix the API',
          ...args,
        },
        {
          sessionID: options.parentID ?? parent,
          agent: 'orchestrator',
          automation: options.automation,
          signal: options.signal ?? new AbortController().signal,
          progress: async () => {},
        },
      );
    },
    emit(type: string, seq: number, childID = child(1), data = {}) {
      runtime.observeEvent(event(type, childID, seq, data));
    },
  };
}

function observeSteerableRound(
  host: ReturnType<typeof execution>,
  sessionID: string,
) {
  host.emit('session.inbox.enqueued', 2, sessionID, { inboxID: 'msg_1' });
  host.observeEvent({
    ...event('session.execution.started', sessionID, 5),
    created: 5,
  });
  host.emit('session.inbox.delivered', 6, sessionID, { inboxID: 'msg_1' });
}

test('separately bundled host decodes advertised queue arguments and retains its native validators', async () => {
  await withTmpDir(async (directory) => {
    const entry = join(directory, 'host.ts');
    await writeFile(
      entry,
      `export { Effect, Fiber, Schema } from ${JSON.stringify(require.resolve('effect'))};`,
    );
    const bundle = await Bun.build({
      entrypoints: [entry],
      outdir: join(directory, 'bundle'),
      target: 'node',
      packages: 'bundle',
    });
    expect(bundle.success).toBe(true);
    const {
      Effect: HostEffect,
      Fiber: HostFiber,
      Schema: HostSchema,
    } = (await import(
      pathToFileURL(join(directory, 'bundle', 'host.js')).href
    )) as typeof import('effect');
    expect(HostSchema.Struct).not.toBe(Schema.Struct);
    const native = HostSchema.Struct({
      agent: HostSchema.String,
      description: HostSchema.String,
      prompt: HostSchema.String,
      model: HostSchema.optionalKey(HostSchema.String),
      sessionID: HostSchema.optionalKey(
        HostSchema.String.check(HostSchema.isStartingWith('ses')).pipe(
          HostSchema.brand('Session.ID'),
        ),
      ),
    });
    const raw = {
      agent: 'fixer',
      description: 'Fix API',
      prompt: 'Work',
      id: 'fix-api',
      depends_on: ['inspect-api'],
      sessionID: 'ses_child',
    };
    expect(HostSchema.decodeUnknownSync(native)(raw)).not.toHaveProperty(
      'depends_on',
    );
    const extended = extendNativeSubagentInput(native) as StandardSchemaV1 & {
      '~standard': {
        jsonSchema: { input(options: { target: string }): unknown };
      };
    };
    expect(
      extended['~standard'].jsonSchema.input({ target: 'draft-2020-12' }),
    ).toMatchObject({
      required: ['agent', 'description', 'prompt'],
      properties: {
        sessionID: { pattern: '^ses' },
        id: { type: 'string' },
        depends_on: { type: 'array', maxItems: 256 },
      },
    });
    // OpenCode's Standard Schema path evaluates this validator rather than
    // passing its foreign AST into the host Effect parser.
    const validate = (value: unknown) =>
      HostEffect.runPromise(
        HostEffect.promise(async () => extended['~standard'].validate(value)),
      );
    expect(await validate(raw)).toEqual({ value: raw });
    expect(await validate({ ...raw, sessionID: 'invalid' })).toHaveProperty(
      'issues',
    );
    expect(
      await validate({ ...raw, depends_on: Array(257).fill('prerequisite') }),
    ).toHaveProperty('issues');

    const source = acquireNativeAdmissionRuntime('queue-als-source');
    const destination = acquireNativeAdmissionRuntime('queue-als-destination');
    const childID = 'ses_als_child';
    const prompt = { text: 'Work' };
    try {
      const native = source.wrap(async (input, rawContext) => {
        const context = rawContext as {
          progress(update: object): Promise<void>;
        };
        expect(input).toMatchObject({ prompt: 'Work' });
        return HostEffect.runPromise(
          HostEffect.gen(function* () {
            yield* HostEffect.promise(() =>
              context.progress({ sessionID: childID }),
            );
            yield* HostEffect.yieldNow;
            const prepare = yield* HostEffect.forkChild(
              HostEffect.promise(async () => {
                await Promise.resolve();
                destination.capturePrompt({
                  sessionID: childID,
                  messageID: 'msg_als',
                  prompt,
                });
              }),
            );
            yield* HostFiber.join(prepare);
            return {
              content: 'Native response',
              metadata: { sessionID: childID },
            };
          }),
        );
      });
      await native(
        { ...raw, depends_on: [], sessionID: undefined },
        { sessionID: parent, progress: async () => {} },
      );
      expect(prompt).toEqual({ text: 'Work' });
      destination.observeEvent(
        event('session.inbox.enqueued', childID, 1, { inboxID: 'msg_als' }),
      );
      destination.observeEvent(event('session.execution.started', childID, 2));
      destination.observeEvent(
        event('session.inbox.delivered', childID, 3, { inboxID: 'msg_als' }),
      );
      destination.observeEvent(
        event('session.execution.succeeded', childID, 4),
      );
      expect(source.scheduler.list(parent)).toMatchObject([
        { logicalID: 'fix-api', state: 'completed' },
      ]);
    } finally {
      await Promise.all([source.release(), destination.release()]);
    }
  });
});

test('blocked dependencies consume no native capacity and wait for the exact child outcome', async () => {
  const host = execution('queue-independent-lanes', 2);
  try {
    const first = await host.launch({ id: 'inspect' });
    expect(first).toMatchObject({
      output: { sessionID: host.child(1), output: 'Native response' },
      metadata: { id: 'inspect', admission_id: expect.any(String) },
    });
    expect(host.started[0]?.text).toBe('Native preamble\nFix the API');
    await expect(host.launch({ id: 'inspect' })).rejects.toThrow(
      'Duplicate logical task id',
    );
    await expect(
      host.launch(
        { id: 'foreign', depends_on: ['inspect'] },
        { parentID: 'ses_unrelated' },
      ),
    ).rejects.toThrow('Unknown or cross-parent');
    const dependent = host.launch({ id: 'implement', depends_on: ['inspect'] });
    await host.launch({ id: 'independent' });
    expect(host.native).toHaveBeenCalledTimes(2);
    expect(host.scheduler.snapshot()).toEqual({ active: 2, queued: 1 });
    host.emit('session.inbox.enqueued', 1, host.child(1), { inboxID: 'msg_1' });
    host.emit('session.execution.started', 2);
    host.emit('session.inbox.delivered', 3, host.child(1), {
      inboxID: 'msg_1',
    });
    host.emit('session.step.failed', 4);
    host.emit('session.execution.interrupted', 5, host.child(1), {
      reason: 'shutdown',
    });
    expect(host.scheduler.snapshot()).toEqual({ active: 2, queued: 1 });
    host.emit('session.execution.started', 6);
    host.emit('session.execution.failed', 4);
    host.emit('session.execution.succeeded', 7);
    await dependent;
    expect(host.native).toHaveBeenCalledTimes(3);
    expect(
      await host.scheduler.waitForTasks(parent, ['inspect']),
    ).toMatchObject([{ state: 'completed' }]);
  } finally {
    host.release();
  }
});

test('a native follow-up held in the inbox waits for its own busy period', async () => {
  const host = execution('queue-follow-up-fence', 3);
  try {
    await host.launch({ id: 'first' });
    host.emit('session.inbox.enqueued', 1, host.child(1), { inboxID: 'msg_1' });
    host.emit('session.execution.started', 2);
    host.emit('session.inbox.delivered', 3, host.child(1), {
      inboxID: 'msg_1',
    });
    await host.launch({ id: 'followup', sessionID: host.child(1) });
    expect(host.started[1]?.text).toBe('Fix the API');
    const dependent = host.launch({
      id: 'dependent',
      depends_on: ['followup'],
    });
    host.emit('session.inbox.enqueued', 4, host.child(1), { inboxID: 'msg_2' });
    host.emit('session.execution.succeeded', 5);
    expect(host.scheduler.list(parent)).toMatchObject([
      { logicalID: 'first', state: 'completed' },
      { logicalID: 'followup', state: 'running' },
    ]);
    host.emit('session.model.selected', 6, host.child(1), {
      model: { providerID: 'alternate', id: 'model' },
    });
    expect(host.scheduler.holdsReservation(host.child(1))).toBe(true);
    expect(host.scheduler.list(parent)[1]?.model).toBe('alternate/model');
    host.emit('session.execution.started', 7);
    host.emit('session.inbox.delivered', 8, host.child(1), {
      inboxID: 'msg_2',
    });
    host.emit('session.execution.succeeded', 9);
    await dependent;
    expect(
      await host.scheduler.waitForTasks(parent, ['followup']),
    ).toMatchObject([{ state: 'completed' }]);
  } finally {
    host.release();
  }
});

test.each([true, false])(
  'a matching recovery decision preserves the original admission only when accepted (%s)',
  async (confirmed) => {
    const recovery = Promise.withResolvers<string | undefined>();
    const recover = mock(() => recovery.promise);
    const host = execution(`queue-recovery-${confirmed}`, 1, { recover });
    try {
      await host.launch({ id: 'first' });
      host.emit('session.inbox.enqueued', 1, host.child(1), {
        inboxID: 'msg_1',
      });
      host.emit('session.execution.started', 2);
      host.emit('session.inbox.delivered', 3, host.child(1), {
        inboxID: 'msg_1',
      });
      const dependent = host.launch({ id: 'after', depends_on: ['first'] });
      void dependent.catch(() => undefined);
      host.observeEvent(
        event('session.execution.failed', host.child(1), 4, {
          error: { message: 'No route' },
        }),
      );
      expect(recover).toHaveBeenCalledWith(
        expect.any(Object),
        host.child(1),
        'No route',
      );
      expect(host.scheduler.list(parent)[0]?.state).toBe('running');
      host.emit('session.execution.started', 5);
      host.emit('session.execution.succeeded', 6);
      recovery.resolve(confirmed ? 'provider/fallback' : undefined);
      if (confirmed) await dependent;
      else await expect(dependent).rejects.toThrow('Task prerequisite failed');
      expect(host.scheduler.list(parent)[0]?.state).toBe(
        confirmed ? 'completed' : 'error',
      );
      expect(host.native).toHaveBeenCalledTimes(confirmed ? 2 : 1);
    } finally {
      host.release();
    }
  },
);

test('overlapping generations share reservations and limits without crossing directories', async () => {
  const first = execution('queue-shared-generations', 1);
  const second = acquireNativeAdmissionRuntime('queue-shared-generations', {
    defaultConcurrency: 1,
  });
  const separate = acquireNativeAdmissionRuntime('queue-other-directory', {
    defaultConcurrency: 1,
  });
  try {
    await first.launch({ id: 'native' });
    expect(second.scheduler).toBe(first.scheduler);
    expect(separate.scheduler).not.toBe(first.scheduler);
    expect(second.scheduler.snapshot().active).toBe(1);
    expect(separate.scheduler.snapshot().active).toBe(0);
    first.release();
    second.observeEvent(
      event('session.inbox.enqueued', first.child(1), 1, { inboxID: 'msg_1' }),
    );
    second.observeEvent(event('session.execution.started', first.child(1), 2));
    second.observeEvent(
      event('session.inbox.delivered', first.child(1), 3, { inboxID: 'msg_1' }),
    );
    second.observeEvent(
      event('session.execution.succeeded', first.child(1), 4),
    );
    expect(second.scheduler.snapshot().active).toBe(0);
  } finally {
    first.release();
    second.release();
    separate.release();
  }
});

test('parent abort after the prompt hook lets the accepted native Job commit', async () => {
  const reachedPrompt = Promise.withResolvers<void>();
  const original = new AbortController();
  const host = execution('queue-post-prompt-stop', 1, {
    onCaptured: () => reachedPrompt.resolve(),
  });
  const hostReceipt = Promise.withResolvers<unknown>();
  host.checkpoints.set('msg_1', hostReceipt);
  try {
    const launched = host.launch({ id: 'first' }, { signal: original.signal });
    await reachedPrompt.promise;
    original.abort();
    hostReceipt.resolve(undefined);
    expect(await launched).toMatchObject({
      metadata: { sessionID: host.child(1), id: 'first' },
    });
    expect(host.scheduler.snapshot().active).toBe(1);
    host.emit('session.inbox.enqueued', 1, host.child(1), { inboxID: 'msg_1' });
    host.emit('session.execution.started', 2);
    host.emit('session.inbox.delivered', 3, host.child(1), {
      inboxID: 'msg_1',
    });
    host.emit('session.execution.succeeded', 4);
    expect(host.scheduler.list(parent)[0]?.state).toBe('completed');
  } finally {
    await host.release();
  }
});

test('missing prompt evidence preserves the native result and does not release a live reservation', async () => {
  const host = execution('queue-unobserved', 1, { skipPromptCapture: true });
  try {
    const launched = await host.launch({ id: 'first' });
    expect(launched).toMatchObject({ output: { sessionID: host.child(1) } });
    expect(host.scheduler.list(parent)).toMatchObject([
      { state: 'running', observationError: expect.any(String) },
    ]);
    host.emit('session.execution.started', 1);
    expect(host.scheduler.snapshot().active).toBe(1);
    host.emit('session.deleted', 2);
    expect(host.scheduler.snapshot().active).toBe(0);
  } finally {
    await host.release();
  }
});

test('an authoritative idle read releases an unobserved prompt as an admission error', async () => {
  const idle = Promise.withResolvers<void>();
  const childID = 'ses_queue-unobserved-idle_1';
  const wait = mock(() => idle.promise);
  const get = mock(async () => ({
    id: childID,
    outcome: 'succeeded',
    time: { busy: 100, idle: 200 },
  }));
  const list = async () => ({ data: [], cursor: {} });
  const host = execution('queue-unobserved-idle', 1, {
    skipPromptCapture: true,
    session: { wait, get, list },
  });
  try {
    await host.launch({ id: 'first' });
    const dependent = host.launch({ id: 'after', depends_on: ['first'] });
    void dependent.catch(() => undefined);
    host.observeEvent({
      ...event('session.execution.succeeded', childID, 5),
      created: 200,
    });
    expect(wait).toHaveBeenCalledWith({ sessionID: childID });
    expect(host.scheduler.snapshot().active).toBe(1);
    idle.resolve();
    await expect(dependent).rejects.toThrow('Task prerequisite failed');
    expect(host.scheduler.list(parent)[0]?.state).toBe('error');
    expect(host.scheduler.snapshot().active).toBe(0);
    expect(get).toHaveBeenCalledTimes(1);
  } finally {
    await host.release();
  }
});

test('a native child can dispatch within its ancestor reservation under a sole-slot limit', async () => {
  const host = execution('queue-nested', 1);
  try {
    await host.launch({ id: 'root' });
    await expect(
      host.launch(
        { id: 'nested', model: 'other/model' },
        { parentID: host.child(1) },
      ),
    ).resolves.toMatchObject({
      metadata: { sessionID: host.child(2), id: 'nested' },
    });
    expect(host.scheduler.snapshot()).toEqual({ active: 1, queued: 0 });
  } finally {
    await host.release();
  }
});

test.each([false, true])(
  'F1: matched move transfers recovery to a queue-off destination (buffered %s)',
  async (buffered) => {
    const origin = mock(() => Promise.resolve(undefined));
    const destination = mock(() => Promise.resolve('destination/fallback'));
    const directory = `queue-move-origin-${buffered}`;
    const host = execution(directory, 1, { recover: origin });
    const detachDestination = registerNativeAdmissionRecovery(
      'queue-move-dest',
      destination,
    );
    try {
      await host.launch({ id: 'first' });
      const child = host.child(1);
      const from = { directory };
      const to = { directory: 'queue-move-dest' };
      const observe = (type: string, seq: number, data = {}) =>
        host.observeEvent(event(type, child, seq, data), from);
      observe('session.inbox.enqueued', 1, { inboxID: 'msg_1' });
      observe('session.execution.started', 2);
      observe('session.inbox.delivered', 3, { inboxID: 'msg_1' });
      const move = event('session.moved', child, 4, { location: to });
      const failure = event('session.execution.failed', child, 5, {
        error: { message: 'No route' },
      });
      if (!buffered) host.observeEvent(move, from);
      observeTrackedAdmissionEvent(move, to);
      expect(observeTrackedAdmissionEvent(failure, to)).toBe(true);
      if (buffered) {
        expect(destination).not.toHaveBeenCalled();
        host.observeEvent(move, from);
      }
      observeTrackedAdmissionEvent(
        event('session.execution.started', child, 6),
        to,
      );
      observeTrackedAdmissionEvent(
        event('session.execution.succeeded', child, 7),
        to,
      );
      expect(
        await host.scheduler.waitForTasks(parent, ['first']),
      ).toMatchObject([{ state: 'completed' }]);
      // A delayed subscriber may replay the same failure after the native
      // recovery has finished and the in-flight admission binding is gone.
      expect(observeTrackedAdmissionEvent(failure, to)).toBe(true);
      expect(host.observeEvent(failure, from)).toBe(true);
      expect(
        observeTrackedAdmissionEvent(
          event('session.execution.failed', host.child(1), 8, {
            error: { message: 'Another run failed' },
          }),
          to,
        ),
      ).toBe(false);
      expect(destination).toHaveBeenCalledTimes(1);
      expect(origin).not.toHaveBeenCalled();
    } finally {
      detachDestination();
      await host.release();
    }
  },
);

test('startup census reserves live native capacity without restoring invisible dependency aliases', async () => {
  const readStarted = Promise.withResolvers<void>();
  const readResult = Promise.withResolvers<unknown>();
  const list = mock(() => {
    readStarted.resolve();
    return readResult.promise;
  });
  const host = execution('queue-restart-census', 1, { session: { list } });
  const recovered = 'ses_recovered_now';
  const alreadyEnded = 'ses_recovered_stale';
  try {
    const pending = host.launch({ id: 'after' });
    await readStarted.promise;
    host.observeEvent({
      ...event('session.execution.succeeded', alreadyEnded, 5),
      created: 150,
    });
    readResult.resolve({
      data: [recovered, alreadyEnded].map((id) => ({
        id,
        parentID: parent,
        time: { busy: 100 },
        model: { providerID: 'test', id: 'model' },
      })),
      cursor: {},
    });
    await expect(host.launch({ depends_on: [recovered] })).rejects.toThrow(
      'Unknown or cross-parent',
    );
    expect(list).toHaveBeenCalledTimes(1);
    expect(host.scheduler.snapshot()).toEqual({ active: 1, queued: 1 });
    expect(host.scheduler.list(parent)).toMatchObject([
      { logicalID: 'after', state: 'queued' },
    ]);
    expect(host.native).not.toHaveBeenCalled();
    host.observeEvent({
      ...event('session.execution.succeeded', recovered, 8),
      created: 200,
    });
    await pending;
    expect(host.native).toHaveBeenCalledTimes(1);
  } finally {
    await host.release();
  }
});

test('an invalid startup census fails closed and a later admission can retry', async () => {
  const list = mock(async () => ({ data: [], cursor: {} }));
  list.mockImplementationOnce(async () => ({ data: [], cursor: { next: 42 } }));
  const host = execution('queue-restart-retry', 1, { session: { list } });
  try {
    await expect(host.launch({ id: 'first' })).rejects.toThrow(
      'invalid native child occupancy cursor',
    );
    expect(host.native).not.toHaveBeenCalled();
    expect(host.scheduler.list(parent)).toEqual([]);
    await host.launch({ id: 'first' });
    expect(list).toHaveBeenCalledTimes(2);
    expect(host.native).toHaveBeenCalledTimes(1);
  } finally {
    await host.release();
  }
});

test('Q4: ascending mutable census retains a busy row that moves forward and charges it once', async () => {
  const child = 'ses_census_moves';
  const rows = Array.from({ length: 101 }, (_, index) => ({
    id: index === 0 ? child : `ses_census_${index}`,
    parentID: parent,
    location: { directory: 'mutable-census' },
    time: {
      created: 1,
      updated: index + 1,
      ...(index === 0 ? { busy: 1 } : {}),
    },
    model: { providerID: 'test', id: 'old' },
  }));
  let anchor: number | undefined;
  let order: 'asc' | 'desc' = 'desc';
  const list = mock<NonNullable<V2Session['list']>>(async (args) => {
    if (!args.cursor) order = args.order ?? 'desc';
    const direction = order === 'asc' ? 1 : -1;
    const data = rows
      .filter(
        ({ time }) =>
          anchor === undefined || (time.updated - anchor) * direction > 0,
      )
      .sort((a, b) => (a.time.updated - b.time.updated) * direction)
      .slice(0, args.limit);
    anchor = data.at(-1)?.time.updated;
    const response = {
      data: structuredClone(data),
      cursor: data.length === 100 ? { next: 'anchor' } : {},
    };
    const changed = rows[0];
    if (!args.cursor && changed) {
      changed.time.updated = 500;
      changed.model.id = 'current';
    }
    return response;
  });
  const host = execution('mutable-census', 1, { session: { list } });
  const restore = spyOn(host.scheduler, 'restoreTask');
  try {
    const pending = host.launch({ id: 'after-census' });
    void pending.catch(() => undefined);
    expect(
      await Promise.race([
        pending.then(() => 'launched'),
        tick().then(() => 'blocked'),
      ]),
    ).toBe('blocked');
    expect(list).toHaveBeenCalledTimes(2);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenCalledWith(child, 'test/current', parent, {
      occupancyOnly: true,
    });
    expect(host.scheduler.snapshot()).toEqual({ active: 1, queued: 1 });
    host.observeEvent({
      ...event('session.execution.succeeded', child, 8),
      created: 501,
    });
    await pending;
  } finally {
    restore.mockRestore();
    await host.release();
  }
});

test('Q4: an ascending census with a sixth page fails without partial restoration', async () => {
  let page = 0;
  const list = mock(async () => ({
    data: Array.from({ length: 100 }, (_, index) => ({
      id: `ses_large_${page}_${index}`,
      parentID: parent,
      time: { busy: 1 },
    })),
    cursor: { next: String(++page) },
  }));
  const host = execution('large-census', 1, { session: { list } });
  try {
    await expect(host.launch({})).rejects.toThrow('within 500 native sessions');
    expect(list).toHaveBeenCalledTimes(5);
    expect(host.scheduler.snapshot()).toEqual({ active: 0, queued: 0 });
    expect(host.native).not.toHaveBeenCalled();
  } finally {
    await host.release();
  }
});

test.each(['newer', 'older', 'ambiguous', 'racing', 'restarted'] as const)(
  'R2: census reconciles %s model-selection evidence before restoring capacity',
  async (kind) => {
    const entered = Promise.withResolvers<void>();
    const page = Promise.withResolvers<void>();
    const child = `ses_r_model_${kind}`;
    const a = { providerID: 'test', id: 'a' };
    const b = { providerID: 'test', id: 'b' };
    const row = {
      id: child,
      parentID: parent,
      time: { busy: 10, updated: 20 },
      model: kind === 'older' ? b : a,
    };
    const readEntered = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    const get = mock(async () => {
      readEntered.resolve();
      if (kind === 'racing') await releaseRead.promise;
      if (kind === 'restarted')
        return {
          ...row,
          model: b,
          time: { busy: 24, idle: 22, updated: 24 },
          outcome: 'succeeded',
        };
      return kind === 'ambiguous' ? undefined : { ...row, model: b };
    });
    const list = mock(async () => {
      entered.resolve();
      await page.promise;
      return {
        data: [{ ...row, id: 'ses_r_unrelated', model: a }, row],
        cursor: {},
      };
    });
    const host = execution(`r-census-model-${kind}`, 0, {
      modelConcurrency: { 'test/b': 1 },
      session: { list, get },
    });
    const restore = spyOn(host.scheduler, 'restoreTask');
    try {
      const pending = host.launch({ model: 'test/b' });
      const result = pending.then(
        () => 'launched',
        (error: unknown) => String(error),
      );
      await entered.promise;
      host.observeEvent({
        ...event('session.model.selected', child, 8, {
          model: kind === 'older' ? a : b,
        }),
        created: kind === 'newer' ? 21 : kind === 'older' ? 19 : 20,
      });
      page.resolve();
      if (kind === 'racing') {
        const phase = await Promise.race([
          readEntered.promise.then(() => 'reading'),
          result,
        ]);
        expect(phase).toBe('reading');
        expect(restore).not.toHaveBeenCalled();
        host.observeEvent({
          ...event('session.model.selected', child, 9, {
            model: { providerID: 'test', id: 'c' },
          }),
          created: 21,
        });
        releaseRead.resolve();
      }
      if (kind === 'ambiguous' || kind === 'racing') {
        expect(await result).toMatch(/verify.*model/i);
        expect(restore).not.toHaveBeenCalled();
        expect(host.native).not.toHaveBeenCalled();
        return;
      }
      expect(await Promise.race([result, tick().then(() => 'blocked')])).toBe(
        'blocked',
      );
      expect(get).toHaveBeenCalledTimes(1);
      expect(restore.mock.calls.filter(([id]) => id === child)).toEqual([
        [child, 'test/b', parent, { occupancyOnly: true }],
      ]);
      await host.launch({ model: 'test/a' });
      expect(host.native).toHaveBeenCalledTimes(1);
      if (kind === 'restarted') {
        host.observeEvent({
          ...event('session.execution.succeeded', child, 9),
          created: 22,
        });
        expect(host.scheduler.holdsReservation(child)).toBe(true);
      }
      host.observeEvent({
        ...event('session.execution.succeeded', child, 10),
        created: 25,
      });
      await expect(pending).resolves.toBeDefined();
      expect(host.native).toHaveBeenCalledTimes(2);
    } finally {
      page.resolve();
      releaseRead.resolve();
      restore.mockRestore();
      await host.release();
    }
  },
);

test('R3: census evidence overflow cannot resurrect a stale terminal', async () => {
  const entered = Promise.withResolvers<void>();
  const page = Promise.withResolvers<void>();
  const child = 'ses_r_ended';
  const list = mock(async (): Promise<unknown> => ({ data: [], cursor: {} }));
  list.mockImplementationOnce(async () => {
    entered.resolve();
    await page.promise;
    return {
      data: [{ id: child, parentID: parent, time: { busy: 10 } }],
      cursor: {},
    };
  });
  const host = execution('r-census-overflow', 1, { session: { list } });
  try {
    const pending = host.launch({});
    const result = pending.then(
      () => 'launched',
      (error: unknown) => String(error),
    );
    await entered.promise;
    host.observeEvent({
      ...event('session.execution.succeeded', child, 2),
      created: 11,
    });
    for (let i = 0; i < 512; i++) {
      host.observeEvent({
        ...event('session.execution.started', `ses_r_noise_${i}`, 1),
        created: 12,
      });
    }
    page.resolve();
    expect(await Promise.race([result, tick().then(() => 'blocked')])).toMatch(
      /census.*evidence.*limit/i,
    );
    expect(host.scheduler.snapshot()).toEqual({ active: 0, queued: 0 });
    await expect(host.launch({})).resolves.toBeDefined();
    expect(list).toHaveBeenCalledTimes(2);
    expect(host.native).toHaveBeenCalledTimes(1);
  } finally {
    page.resolve();
    await host.release();
  }
});

test.each([
  'live',
  'missing',
  'idle',
  'terminal',
  'stale',
  'late',
  'closed',
  'restarted',
] as const)(
  'S1: an idle row on page one with a %s execution observation',
  async (scenario) => {
    const directory = `census-idle-${scenario}`;
    const source = { directory, workspaceID: 'wrk_active' };
    const child = `ses_s1_${scenario}`;
    const other = `ses_s1_model_conflict_${scenario}`;
    const lane = { providerID: 'test', id: 'limited' };
    const spare = { providerID: 'test', id: 'spare' };
    const prior = {
      id: child,
      parentID: parent,
      location: { directory },
      time: { created: 1, updated: 10, busy: 8, idle: 9 },
      outcome: 'succeeded',
      model: lane,
    };
    const pageEntered = Promise.withResolvers<void>();
    const releasePage = Promise.withResolvers<void>();
    const recheckEntered = Promise.withResolvers<void>();
    const releaseRecheck = Promise.withResolvers<void>();
    const fork = 'ses_s1_fork';
    const roots = Array.from({ length: 98 }, (_, index) => ({
      id: `ses_s1_root_${index}`,
      location: { directory },
      time: { created: 1, updated: 11 + index },
    }));
    let fresh = false;
    const list = mock<NonNullable<V2Session['list']>>(async ({ cursor }) => {
      if (fresh) return { data: [], cursor: {} };
      if (!cursor)
        return {
          data: [
            prior,
            ...roots,
            {
              ...prior,
              id: fork,
              fork: { sessionID: child },
              time: { ...prior.time, updated: 109 },
            },
          ],
          cursor: { next: 'after-109' },
        };
      pageEntered.resolve();
      await releasePage.promise;
      return {
        data: [
          {
            ...prior,
            id: other,
            model: spare,
            time: { created: 1, updated: 110, busy: 11 },
          },
        ],
        cursor: {},
      };
    });
    const get = mock<NonNullable<V2Session['get']>>(async ({ sessionID }) => {
      if (sessionID === other && scenario === 'late') {
        recheckEntered.resolve();
        await releaseRecheck.promise;
        return { ...prior, id: other, model: spare, time: { busy: 11 } };
      }
      if (scenario === 'missing') return undefined;
      if (scenario === 'restarted') {
        recheckEntered.resolve();
        await releaseRecheck.promise;
        return { ...prior, time: { ...prior.time, busy: 24, idle: 22 } };
      }
      return {
        ...prior,
        // Start moves time.busy without changing the pagination key.
        time: { ...prior.time, busy: 20, idle: scenario === 'idle' ? 21 : 9 },
      };
    });
    const host = execution(directory, 0, {
      session: { list, get },
      modelConcurrency: { 'test/limited': 1 },
      requireObserverForWait: true,
      scope: source,
    });
    const restore = spyOn(host.scheduler, 'restoreTask');
    const controller = new AbortController();
    const stopObserver = openNativeAdmissionObserver(source);
    const send = (type: string, sessionID: string, created: number) =>
      host.observeEvent(
        { ...event(type, sessionID, created), created, location: source },
        source,
      );
    const started = () => send('session.execution.started', child, 20);
    const ended = () => send('session.execution.succeeded', child, 22);
    let stopReplacement: (() => void) | undefined;
    try {
      const pending = host.launch(
        { model: 'test/limited', id: 'limited' },
        { signal: controller.signal },
      );
      const outcome = pending.then(
        () => 'launched',
        (error: unknown) => String(error),
      );
      await pageEntered.promise;
      if (scenario === 'late') {
        host.observeEvent(
          {
            ...event('session.model.selected', other, 12, { model: lane }),
            created: 12,
            location: source,
          },
          source,
        );
      } else if (scenario === 'stale') {
        send('session.execution.started', child, 7);
      } else started();
      send('session.execution.started', 'ses_s1_root_0', 20);
      send('session.execution.started', fork, 20);
      if (scenario === 'terminal') ended();
      if (scenario === 'closed') {
        stopObserver();
        stopReplacement = openNativeAdmissionObserver({ ...source });
      }
      releasePage.resolve();
      if (scenario === 'late' || scenario === 'restarted') {
        expect(
          await Promise.race([
            recheckEntered.promise.then(() => 'reading'),
            outcome,
          ]),
        ).toBe('reading');
        if (scenario === 'late') started();
        else ended();
        releaseRecheck.resolve();
      }
      const state = await Promise.race([outcome, tick().then(() => 'queued')]);
      if (scenario === 'missing' || scenario === 'late') {
        expect(state).toMatch(/verify.*census.*occupancy/i);
        expect(restore).not.toHaveBeenCalled();
        expect(host.native).not.toHaveBeenCalled();
        fresh = true;
        await expect(
          host.launch({ model: 'test/limited' }),
        ).resolves.toBeDefined();
        expect(list).toHaveBeenCalledTimes(3);
        return;
      }
      if (
        scenario === 'idle' ||
        scenario === 'terminal' ||
        scenario === 'stale'
      ) {
        expect(state).toBe('launched');
        expect(host.scheduler.holdsReservation(child)).toBe(false);
        expect(get).toHaveBeenCalledTimes(scenario === 'idle' ? 1 : 0);
        return;
      }
      const unavailable = scenario === 'closed' || scenario === 'restarted';
      expect(state).toMatch(unavailable ? /observer unavailable/i : /^queued$/);
      expect(restore.mock.calls.filter(([id]) => id === child)).toEqual([
        [child, 'test/limited', parent, { occupancyOnly: true }],
      ]);
      expect(get.mock.calls.map(([request]) => request.sessionID)).toEqual([
        child,
      ]);
      if (unavailable) {
        expect(host.scheduler.holdsReservation(child)).toBe(true);
        expect(host.native).not.toHaveBeenCalled();
        return;
      }
      expect(list.mock.calls.map(([request]) => request)).toEqual([
        { directory, order: 'asc', limit: 100 },
        { directory, order: 'asc', limit: 100, cursor: 'after-109' },
      ]);
      const waited = host.waitForTasks(parent, ['limited'], controller.signal);
      void waited.catch(() => undefined);
      await host.launch({ model: 'test/spare' });
      expect(await Promise.race([waited, tick().then(() => 'queued')])).toBe(
        'queued',
      );
      expect(host.native).toHaveBeenCalledTimes(1);
      ended();
      expect(await outcome).toBe('launched');
      expect(host.scheduler.holdsReservation(child)).toBe(false);
      const dispatched = host.child(2);
      host.observeEvent(
        event('session.execution.started', dispatched, 1),
        source,
      );
      host.observeEvent(
        event('session.inbox.delivered', dispatched, 2, { inboxID: 'msg_2' }),
        source,
      );
      host.observeEvent(
        event('session.execution.succeeded', dispatched, 3),
        source,
      );
      await expect(waited).resolves.toMatchObject([{ state: 'completed' }]);
      expect(host.native).toHaveBeenCalledTimes(2);
    } finally {
      releasePage.resolve();
      releaseRecheck.resolve();
      controller.abort();
      stopObserver();
      stopReplacement?.();
      restore.mockRestore();
      await host.release();
    }
  },
);

test.each([16, 17])(
  'S1: occupancy, model and move conflicts share one %i-candidate recheck probe',
  async (count) => {
    const entered = Promise.withResolvers<void>();
    const releasePage = Promise.withResolvers<void>();
    const a = { providerID: 'test', id: 'a' };
    const b = { providerID: 'test', id: 'b' };
    const data = Array.from({ length: count }, (_, index) => ({
      id: `ses_s1_bound_${count}_${index}`,
      parentID: parent,
      time: index < 8 ? {} : { busy: 1 },
      model: index === count - 1 ? b : a,
    }));
    const list = async () => {
      entered.resolve();
      await releasePage.promise;
      return { data, cursor: {} };
    };
    const get = mock<NonNullable<V2Session['get']>>(async ({ sessionID }) => ({
      id: sessionID,
      parentID: parent,
      time: { busy: 2 },
      model: b,
    }));
    const host = execution(`s1-budget-${count}`, 0, {
      session: { list, get },
      modelConcurrency: { 'test/b': 1 },
    });
    const restore = spyOn(host.scheduler, 'restoreTask');
    try {
      const result = host.launch({ model: 'test/b' }).then(
        () => 'launched',
        (error: unknown) => String(error),
      );
      await entered.promise;
      for (const [index, row] of data.entries()) {
        if (index < 8)
          host.observeEvent({
            ...event('session.execution.started', row.id, 2),
            created: 2,
          });
        // The first ID disagrees on both model and occupancy, but only needs
        // one read. The last ID needs a read only because it moved.
        if (index === count - 1) {
          host.observeEvent({
            ...event('session.moved', row.id, 3, {
              location: { directory: 'other-s1-directory' },
            }),
            location: { directory: `s1-budget-${count}` },
          });
        } else if (index === 0 || index >= 8) {
          host.emit('session.model.selected', 3, row.id, { model: b });
        }
      }
      releasePage.resolve();
      const state = await Promise.race([result, tick().then(() => 'queued')]);
      expect(host.native).not.toHaveBeenCalled();
      if (count === 16) {
        expect(state).toBe('queued');
        expect(get).toHaveBeenCalledTimes(16);
        expect(
          new Set(get.mock.calls.map(([request]) => request.sessionID)).size,
        ).toBe(16);
        expect(restore).toHaveBeenCalledTimes(16);
      } else {
        expect(state).toMatch(/recheck limit/i);
        expect(get).not.toHaveBeenCalled();
        expect(restore).not.toHaveBeenCalled();
      }
    } finally {
      releasePage.resolve();
      restore.mockRestore();
      await host.release();
    }
  },
);

test.each([
  'idle',
  'restarted',
  'missing',
  'ambiguous',
  'changing',
  'no-op',
  'return',
] as const)(
  'T3: census reconciles a directory move with %s evidence',
  async (kind) => {
    const origin = { directory: `t3-${kind}-a`, workspaceID: 'wrk_a' };
    const middle = { directory: `t3-${kind}-b`, workspaceID: 'wrk_b' };
    const dest = { directory: `t3-${kind}-c`, workspaceID: 'wrk_c' };
    const child = `ses_t3_${kind}`;
    const lane = { providerID: 'test', id: 'limited' };
    const row = {
      id: child,
      parentID: parent,
      location: { directory: origin.directory },
      time: { updated: 20, busy: 20 },
      model: lane,
    };
    const entered = Promise.withResolvers<void>();
    const page = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const resumeRead = Promise.withResolvers<void>();
    let fresh = false;
    const list = mock(async () => {
      entered.resolve();
      await page.promise;
      return {
        data: fresh
          ? []
          : [
              {
                ...row,
                id: 'ses_t3_other',
                model: { providerID: 'test', id: 'spare' },
              },
              row,
            ],
        cursor: {},
      };
    });
    const get = mock(async () => {
      reading.resolve();
      if (kind === 'changing') await resumeRead.promise;
      if (kind === 'missing') return undefined;
      return {
        ...row,
        location: {
          directory: kind === 'return' ? origin.directory : dest.directory,
        },
        time: {
          updated: 32,
          busy: kind === 'restarted' ? 35 : kind === 'ambiguous' ? 18 : 20,
          ...(kind === 'return'
            ? {}
            : { idle: kind === 'ambiguous' ? 19 : 30 }),
        },
        ...(kind === 'return' ? {} : { outcome: 'succeeded' }),
      };
    });
    const host = execution(origin.directory, 0, {
      session: { list, get },
      modelConcurrency: { 'test/limited': 1 },
      requireObserverForWait: true,
    });
    const close = [
      openNativeAdmissionObserver(middle),
      openNativeAdmissionObserver(dest),
    ];
    if (kind === 'no-op' || kind === 'return')
      close.push(openNativeAdmissionObserver(origin));
    const sendMove = (
      publisher: typeof origin,
      to: typeof origin,
      source: typeof origin,
      seq: number,
    ) =>
      observeTrackedAdmissionEvent(
        {
          ...event('session.moved', child, seq, { location: to }),
          created: seq,
          location: publisher,
        },
        source,
      );
    const terminal = (seq: number) =>
      observeTrackedAdmissionEvent(
        {
          ...event('session.execution.succeeded', child, seq),
          created: seq,
          location: dest,
        },
        dest,
      );
    const restore = spyOn(host.scheduler, 'restoreTask');
    try {
      const launch = () => host.launch({ model: 'test/limited' });
      const pending = launch().then(
        () => 'launched',
        (error: unknown) => String(error),
      );
      await entered.promise;
      if (kind === 'no-op' || kind === 'return') {
        observeTrackedAdmissionEvent(
          {
            ...event('session.execution.started', child, 20),
            created: 20,
            location: origin,
          },
          origin,
        );
      }
      if (kind === 'no-op') sendMove(origin, origin, origin, 22);
      else {
        // C sees B→C and the terminal before B drains its A→B backlog.
        // Each location still pulls its own FIFO in order; A has no feed.
        sendMove(middle, dest, dest, 24);
        if (kind !== 'return') terminal(30);
        sendMove(origin, middle, middle, 22);
        sendMove(middle, dest, middle, 24);
        if (kind === 'return') {
          sendMove(origin, middle, origin, 22);
          // The publisher is in A on this return; the envelope alone does
          // not identify where the move departed, or supply start proof.
          sendMove(origin, origin, dest, 32);
          sendMove(origin, origin, origin, 32);
        }
      }
      page.resolve();
      if (kind === 'changing') {
        expect(
          await Promise.race([reading.promise.then(() => 'reading'), pending]),
        ).toBe('reading');
        sendMove(middle, middle, dest, 32);
        resumeRead.resolve();
      }
      if (kind === 'no-op') {
        expect(await Promise.race([pending, tick().then(() => 'queued')])).toBe(
          'queued',
        );
        expect(get).not.toHaveBeenCalled();
        expect(host.native).not.toHaveBeenCalled();
        observeTrackedAdmissionEvent(
          {
            ...event('session.execution.succeeded', child, 30),
            created: 30,
            location: origin,
          },
          origin,
        );
        expect(await pending).toBe('launched');
        return;
      }
      const result = await pending;
      if (kind === 'missing' || kind === 'ambiguous' || kind === 'changing') {
        expect(result).toMatch(/verify.*census.*occupancy/i);
        expect(restore).not.toHaveBeenCalled();
        expect(host.native).not.toHaveBeenCalled();
        fresh = true;
        await expect(launch()).resolves.toBeDefined();
        expect(list).toHaveBeenCalledTimes(2);
      } else if (kind === 'idle') {
        expect(result).toBe('launched');
        expect(host.scheduler.holdsReservation(child)).toBe(false);
        expect(restore.mock.calls.map(([id]) => id)).toEqual(['ses_t3_other']);
      } else {
        expect(result).toMatch(/observer unavailable/i);
        expect(host.scheduler.holdsReservation(child)).toBe(true);
        expect(restore.mock.calls.filter(([id]) => id === child)).toHaveLength(
          1,
        );
        if (kind === 'restarted') {
          terminal(31);
          expect(host.scheduler.holdsReservation(child)).toBe(true);
          terminal(40);
          expect(host.scheduler.holdsReservation(child)).toBe(false);
          await expect(launch()).resolves.toBeDefined();
        }
      }
      expect(get).toHaveBeenCalledTimes(1);
    } finally {
      page.resolve();
      resumeRead.resolve();
      for (const stop of close) stop();
      restore.mockRestore();
      await host.release();
    }
  },
);

test.each([
  'original first',
  'peer first',
  'multiple no-ops',
  'different sequence',
  'real return',
  'original lost',
] as const)(
  'U2: census deduplicates scoped move evidence (%s)',
  async (kind) => {
    const directory = `u2-census-${kind}`;
    const original = { directory, workspaceID: 'wrk_home' };
    const peer = { ...original };
    const away = { directory: `${directory}-away`, workspaceID: 'wrk_away' };
    const child = `ses_u2_census_${kind.replaceAll(' ', '_')}`;
    const row = {
      id: child,
      parentID: parent,
      location: { directory },
      time: { updated: 20, busy: 20 },
      model: { providerID: 'test', id: 'cap' },
    };
    const entered = Promise.withResolvers<void>();
    const page = Promise.withResolvers<void>();
    const get = mock(async () => row);
    const host = execution(directory, 0, {
      modelConcurrency: { 'test/cap': 1 },
      requireObserverForWait: true,
      session: {
        get,
        list: async () => {
          entered.resolve();
          await page.promise;
          return { data: [row], cursor: {} };
        },
      },
    });
    const stopOriginal = openNativeAdmissionObserver(original);
    let stopPeer: (() => void) | undefined;
    const move = (seq: number, location = original) => ({
      ...event('session.moved', child, seq, { location }),
      location: original,
      created: seq,
    });
    try {
      const pending = host.launch({ model: 'test/cap' }).then(
        () => 'launched',
        (error: unknown) => String(error),
      );
      await entered.promise;
      observeTrackedAdmissionEvent(
        {
          ...event('session.execution.started', child, 20),
          created: 20,
          location: original,
        },
        original,
      );
      stopPeer = openNativeAdmissionObserver(peer);
      const same = move(24);
      if (kind === 'peer first' || kind === 'real return') {
        // In the return case the new peer subscribed after the departure was
        // published; only the original FIFO still has that event to pull.
        observeTrackedAdmissionEvent(same, peer);
      }
      if (kind === 'real return')
        observeTrackedAdmissionEvent(move(22, away), original);
      observeTrackedAdmissionEvent(same, original);
      if (kind === 'multiple no-ops')
        observeTrackedAdmissionEvent(move(25), original);
      if (kind !== 'peer first' && kind !== 'real return')
        observeTrackedAdmissionEvent(same, peer);
      if (kind === 'different sequence' || kind === 'multiple no-ops')
        observeTrackedAdmissionEvent(move(25), peer);
      if (kind === 'original lost') stopOriginal();
      page.resolve();
      const state = await Promise.race([pending, tick().then(() => 'queued')]);
      if (
        kind === 'real return' ||
        kind === 'different sequence' ||
        kind === 'original lost'
      ) {
        expect(state).toMatch(/observer unavailable/i);
        expect(get).toHaveBeenCalledTimes(kind === 'original lost' ? 0 : 1);
      } else {
        expect(state).toBe('queued');
        expect(get).not.toHaveBeenCalled();
      }
      expect(host.scheduler.holdsReservation(child)).toBe(true);
      expect(host.native).not.toHaveBeenCalled();
      observeTrackedAdmissionEvent(
        {
          ...event('session.execution.succeeded', child, 30),
          created: 30,
          location: peer,
        },
        peer,
      );
      expect(host.scheduler.holdsReservation(child)).toBe(false);
      if (state === 'queued') expect(await pending).toBe('launched');
      else expect(host.native).not.toHaveBeenCalled();
    } finally {
      page.resolve();
      stopOriginal();
      stopPeer?.();
      await host.release();
    }
  },
);

test.each([
  'original first',
  'peer first',
  'across restoration',
  'real return',
  'departure',
  'unknown workspace',
  'original lost',
  'later round',
] as const)(
  'V2: a blocked census contender follows its live start (%s)',
  async (kind) => {
    const directory = `v2-recovered-${kind}`;
    const original = { directory, workspaceID: 'wrk_home' };
    const away =
      kind === 'unknown workspace'
        ? { directory }
        : { directory, workspaceID: 'wrk_away' };
    const outside = kind === 'departure' || kind === 'unknown workspace';
    const peer = outside ? away : { ...original };
    const child = `ses_v2_recovered_${kind.replaceAll(' ', '_')}`;
    const row = {
      id: child,
      parentID: parent,
      location: { directory },
      time: { updated: 20, busy: 20 },
      model: { providerID: 'test', id: 'cap' },
    };
    const list = Promise.withResolvers<void>();
    const page = Promise.withResolvers<void>();
    const get = mock(async () => row);
    const host = execution(directory, 0, {
      modelConcurrency: { 'test/cap': 1 },
      requireObserverForWait: true,
      session: {
        get,
        list: async () => {
          list.resolve();
          await page.promise;
          return { data: [row], cursor: {} };
        },
      },
    });
    const stopOriginal = openNativeAdmissionObserver(original);
    const send = (
      source: NativeAdmissionEventSource,
      type: string,
      seq: number,
      data = {},
    ) =>
      observeTrackedAdmissionEvent(
        { ...event(type, child, seq, data), created: seq, location: source },
        source,
      );
    const moved = (
      source: NativeAdmissionEventSource,
      seq: number,
      location: NativeAdmissionEventSource = original,
    ) => send(source, 'session.moved', seq, { location });
    let stopPeer: (() => void) | undefined;
    try {
      const pending = host.launch({ model: 'test/cap' }).then(
        () => 'launched',
        (error: unknown) => String(error),
      );
      const inspect = () =>
        Promise.race([pending, tick().then(() => 'queued')]);
      await list.promise;
      send(original, 'session.execution.started', 20);
      if (kind === 'across restoration') {
        stopPeer = openNativeAdmissionObserver(peer);
        moved(original, 24);
      }
      page.resolve();
      expect(await inspect()).toBe('queued');
      expect(host.scheduler.holdsReservation(child)).toBe(true);
      expect(host.native).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
      stopPeer ??= openNativeAdmissionObserver(peer);
      if (kind === 'peer first' || kind === 'real return') {
        moved(peer, 24);
        expect(await inspect()).toBe('queued');
      }
      if (kind === 'real return' || outside) moved(original, 22, away);
      if (kind !== 'across restoration' && !outside) moved(original, 24);
      if (kind === 'original first') expect(await inspect()).toBe('queued');
      if (
        !outside &&
        kind !== 'peer first' &&
        kind !== 'real return' &&
        kind !== 'original lost'
      )
        moved(peer, 24);
      if (kind === 'original lost') stopOriginal();
      if (kind === 'later round') {
        send(peer, 'session.execution.started', 26);
        send(original, 'session.execution.succeeded', 25);
      }
      const gap =
        outside ||
        ['real return', 'original lost', 'later round'].includes(kind);
      if (gap) expect(await inspect()).toMatch(/observer unavailable/i);
      else expect(await inspect()).toBe('queued');
      expect(host.scheduler.holdsReservation(child)).toBe(true);
      expect(host.native).not.toHaveBeenCalled();
      send(gap ? peer : original, 'session.execution.succeeded', 30);
      if (!gap) expect(await pending).toBe('launched');
      expect(host.scheduler.holdsReservation(child)).toBe(false);
      expect(host.native).toHaveBeenCalledTimes(gap ? 0 : 1);
    } finally {
      page.resolve();
      stopOriginal();
      stopPeer?.();
      await host.release();
    }
  },
);

test.each([
  ...(['recheck', 'restored'] as const).flatMap((phase) =>
    (['no-op', 'return', 'lost'] as const).map(
      (kind) => [phase, kind] as const,
    ),
  ),
  ['recheck', 'different move'],
] as const)(
  'W1: a peer-first move crosses the census handoff (%s, %s)',
  async (phase, kind) => {
    const directory = `w1-${phase}-${kind}`;
    const original = { directory, workspaceID: 'wrk_home' };
    const peer = { ...original };
    const away = { directory, workspaceID: 'wrk_away' };
    const child = `ses_w1_${phase}_${kind.replaceAll(' ', '_')}`;
    const row = {
      id: child,
      parentID: parent,
      location: { directory },
      time: { updated: 20, busy: 20 },
      model: { providerID: 'test', id: 'cap' },
    };
    const listed = Promise.withResolvers<void>();
    const page = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const get = mock(async () => {
      reading.resolve();
      await reply.promise;
      return row;
    });
    const host = execution(directory, 0, {
      modelConcurrency: { 'test/cap': 1 },
      requireObserverForWait: true,
      session: {
        get,
        list: async () => {
          listed.resolve();
          await page.promise;
          return { data: [row], cursor: {} };
        },
      },
    });
    const stopOriginal = openNativeAdmissionObserver(original);
    let stopPeer: (() => void) | undefined;
    const receive = (
      source: typeof original,
      type: string,
      seq: number,
      data = {},
    ) =>
      observeTrackedAdmissionEvent(
        { ...event(type, child, seq, data), created: seq, location: original },
        source,
      );
    const arrival = (source: typeof original) =>
      receive(source, 'session.moved', 24, { location: original });
    try {
      const pending = host.launch({ model: 'test/cap' }).then(
        () => 'launched',
        (error: unknown) => String(error),
      );
      const inspect = () =>
        Promise.race([pending, tick().then(() => 'queued')]);
      await listed.promise;
      receive(original, 'session.execution.started', 20);
      // The late peer was not subscribed for the start or any departure.
      stopPeer = openNativeAdmissionObserver(peer);
      arrival(peer);
      page.resolve();
      expect(
        await Promise.race([reading.promise.then(() => 'reading'), pending]),
      ).toBe('reading');
      if (phase === 'restored') {
        reply.resolve();
        expect(await inspect()).toBe('queued');
        expect(host.scheduler.holdsReservation(child)).toBe(true);
        expect(host.native).not.toHaveBeenCalled();
      }
      if (kind === 'lost') stopOriginal();
      else {
        if (kind === 'return')
          receive(original, 'session.moved', 22, { location: away });
        arrival(original);
        if (kind === 'different move')
          receive(original, 'session.moved', 26, { location: away });
      }
      reply.resolve();
      const state = await inspect();
      expect(get).toHaveBeenCalledTimes(1);
      expect(host.native).not.toHaveBeenCalled();
      if (kind === 'different move') {
        expect(state).toMatch(/verify.*census.*occupancy/i);
        expect(host.scheduler.holdsReservation(child)).toBe(false);
        return;
      }
      if (kind === 'no-op') expect(state).toBe('queued');
      else expect(state).toMatch(/observer unavailable/i);
      expect(host.scheduler.holdsReservation(child)).toBe(true);
      receive(
        kind === 'no-op' ? original : peer,
        'session.execution.succeeded',
        30,
      );
      expect(host.scheduler.holdsReservation(child)).toBe(false);
      if (kind === 'no-op') expect(await pending).toBe('launched');
      expect(host.native).toHaveBeenCalledTimes(kind === 'no-op' ? 1 : 0);
    } finally {
      page.resolve();
      reply.resolve();
      stopOriginal();
      stopPeer?.();
      await host.release();
    }
  },
);

test.each([
  ...(['tracked', 'untracked', 'ambiguous'] as const).flatMap((kind) =>
    (['single', 'replay'] as const).map((feed) => [kind, feed] as const),
  ),
  ['tracked', 'lost'],
  ['tracked', 'departed'],
] as const)(
  'U3: V3: a failed period cannot settle a parked inbox or block its observer (%s, %s)',
  async (kind, feed) => {
    const directory = `u3-parked-${kind}-${feed}`;
    const original = { directory, workspaceID: 'wrk_u3' };
    const peer = { ...original };
    const sessionID = `ses_u3_${kind}_${feed}`;
    const host = execution(directory, 0, {
      modelConcurrency: { 'test/parked': 1, 'test/other': 1, 'test/next': 1 },
      requireObserverForWait: true,
      session: {
        list: async () => ({ data: [], cursor: {} }),
        get: async () => ({
          id: sessionID,
          parentID: parent,
          agent: 'fixer',
          location: original,
          outcome: 'succeeded',
          time: idleChildTime,
        }),
      },
    });
    const stopOriginal = openNativeAdmissionObserver(original);
    let stopPeer =
      feed === 'replay' ? openNativeAdmissionObserver(peer) : undefined;
    const send = (
      source: typeof original,
      type: string,
      seq: number,
      data = {},
    ) =>
      observeTrackedAdmissionEvent(
        {
          ...event(type, sessionID, seq, data),
          created: seq,
          location: source,
        },
        source,
      );
    try {
      await host.launch({ id: 'parked', sessionID, model: 'test/parked' });
      if (kind !== 'untracked')
        await host.launch({ id: 'delivered', sessionID, model: 'test/other' });
      const depend = (id: string) =>
        host
          .launch({ id: `after-${id}`, depends_on: [id], model: 'test/next' })
          .then(
            () => 'launched',
            (error: unknown) => String(error),
          );
      const { task_wait } = createTaskWaitTool({
        scheduler: { waitForTasks: host.waitForTasks },
        shouldManageSession: (id) => id === parent,
      });
      const wait = () =>
        task_wait
          .execute(
            { ids: ['parked'] },
            {
              sessionID: parent,
              messageID: 'message',
              agent: 'orchestrator',
              directory,
              worktree: directory,
              abort: new AbortController().signal,
              metadata: () => {},
              ask: async () => {},
            },
          )
          .catch((error) => String(error));
      const inspect = (...pending: Promise<unknown>[]) =>
        Promise.all(
          pending.map((result) =>
            Promise.race([result, tick().then(() => 'blocked')]),
          ),
        );
      const afterParked = depend('parked');
      const afterDelivered =
        kind === 'tracked' ? depend('delivered') : undefined;
      const otherInbox = kind === 'untracked' ? 'msg_external' : 'msg_2';
      send(original, 'session.inbox.enqueued', 12, { inboxID: 'msg_1' });
      const originalWait = wait();
      expect(await inspect(afterParked, originalWait)).toEqual([
        'blocked',
        'blocked',
      ]);
      const period = (source: typeof original) => {
        // An older queued host input can be delivered even if its enqueue
        // predates both subscribers. Only its delivery is visible here.
        if (kind !== 'untracked')
          send(source, 'session.inbox.enqueued', 13, { inboxID: otherInbox });
        // The host's queueInbox changes the first item's delivery at seq 14.
        // The native queue subscribes to enqueued/delivered, not this mutation.
        send(source, 'session.execution.started', 15);
        if (kind !== 'ambiguous')
          send(source, 'session.inbox.delivered', 16, { inboxID: otherInbox });
        send(source, 'session.execution.failed', 17, {
          error: { message: 'Period failed' },
        });
      };
      period(original);
      if (afterDelivered)
        expect(await afterDelivered).toMatch(/prerequisite failed/i);
      const state = (id: string) =>
        host.scheduler.list(parent).find((item) => item.logicalID === id)
          ?.state;
      if (kind === 'tracked') expect(state('delivered')).toBe('error');
      expect(state('parked')).toBe('running');
      const fresh = wait();
      expect(await inspect(afterParked, originalWait, fresh)).toEqual([
        'blocked',
        'blocked',
        'blocked',
      ]);
      if (feed === 'replay') {
        // Replay after the delivered binding has been removed. Its durable
        // delivery still disproves enqueue-only preparation attribution.
        send(peer, 'session.inbox.enqueued', 12, { inboxID: 'msg_1' });
        period(peer);
        expect(state('parked')).toBe('running');
        expect(await inspect(afterParked, originalWait, fresh)).toEqual([
          'blocked',
          'blocked',
          'blocked',
        ]);
      }
      if (feed === 'lost' || feed === 'departed') {
        if (feed === 'lost') {
          stopOriginal();
          stopPeer = openNativeAdmissionObserver(peer);
        } else {
          const away = { ...original, workspaceID: 'wrk_elsewhere' };
          stopPeer = openNativeAdmissionObserver(away);
          send(original, 'session.moved', 18, { location: away });
          send(away, 'session.moved', 18, { location: away });
        }
        const unavailable = expect.stringMatching(/observer unavailable/i);
        expect(await inspect(afterParked, originalWait, fresh, wait())).toEqual(
          [unavailable, unavailable, unavailable, unavailable],
        );
        expect(state('parked')).toBe('running');
        expect(host.scheduler.holdsReservation(sessionID)).toBe(true);
        expect(host.native).toHaveBeenCalledTimes(2);
        return;
      }
      expect(host.scheduler.holdsReservation(sessionID)).toBe(true);
      // Another queued input may arrive between periods without invalidating
      // the continuously observed parked item.
      send(original, 'session.inbox.enqueued', 18, {
        inboxID: 'msg_unrelated',
      });
      expect(await inspect(afterParked, originalWait, fresh)).toEqual([
        'blocked',
        'blocked',
        'blocked',
      ]);
      send(original, 'session.execution.started', 19);
      send(original, 'session.inbox.delivered', 20, {
        inboxID: 'msg_unrelated',
      });
      send(original, 'session.execution.succeeded', 21);
      expect(await inspect(afterParked, originalWait, fresh)).toEqual([
        'blocked',
        'blocked',
        'blocked',
      ]);
      send(original, 'session.execution.started', 22);
      send(original, 'session.inbox.delivered', 23, { inboxID: 'msg_1' });
      expect(await inspect(afterParked, originalWait, fresh)).toEqual([
        'blocked',
        'blocked',
        'blocked',
      ]);
      send(original, 'session.execution.succeeded', 24);
      expect(await afterParked).toBe('launched');
      expect(await originalWait).toContain(sessionID);
      expect(await fresh).toContain(sessionID);
      expect(host.native).toHaveBeenCalledTimes(kind === 'untracked' ? 2 : 3);
      if (kind === 'ambiguous') expect(state('delivered')).toBe('running');
      expect(state('parked')).toBe('completed');
    } finally {
      stopOriginal();
      stopPeer?.();
      await host.release();
    }
  },
);

// Each merge takes the next receipt from one of two ordered FIFOs.
function preparationReplayOrders(original: number, peer: number): string[] {
  if (original === 0 || peer === 0)
    return ['O'.repeat(original) + 'P'.repeat(peer)];
  return [
    ...preparationReplayOrders(original - 1, peer).map((tail) => `O${tail}`),
    ...preparationReplayOrders(original, peer - 1).map((tail) => `P${tail}`),
  ];
}

const replayOrders = preparationReplayOrders(3, 3);

test.each([
  ...(['tracked', 'untracked'] as const).flatMap((kind) =>
    replayOrders.map((order) => [kind, order] as const),
  ),
  ['partial feed only', 'OPOPP'],
  ['closed prior period', 'OPOPPO'],
  ['closes while lagging', 'PPPOOO'],
] as const)(
  'X1: Y1: a partial FIFO cannot erase a known competing enqueue (%s, %s)',
  async (kind, order) => {
    const directory = `x1-${kind}-${order}`;
    const sessionID = `ses_x1_${kind}_${order}`.replaceAll(' ', '_');
    const original = { directory, workspaceID: 'wrk_x1' };
    const peer = { ...original };
    const recovery = mock(() => Promise.resolve(undefined));
    const host = execution(directory, 0, {
      modelConcurrency: { 'test/a': 1, 'test/b': 1, 'test/next': 1 },
      requireObserverForWait: true,
      session: {
        list: async () => ({ data: [], cursor: {} }),
        get: async () => ({
          id: sessionID,
          parentID: parent,
          agent: 'fixer',
          location: original,
          outcome: 'succeeded',
          time: { ...idleChildTime, updated: 5, idle: 5 },
        }),
      },
    });
    const stopOriginal = openNativeAdmissionObserver(original);
    const stopRecovery = registerNativeAdmissionRecovery(original, recovery);
    let stopPeer: (() => void) | undefined;
    const send = (
      source: typeof original,
      type: string,
      seq: number,
      data = {},
    ) =>
      observeTrackedAdmissionEvent(
        {
          ...event(type, sessionID, seq, data),
          created: seq,
          location: source,
        },
        source,
      );
    const { task_wait } = createTaskWaitTool({
      scheduler: { waitForTasks: host.waitForTasks },
      shouldManageSession: (id) => id === parent,
    });
    const wait = () =>
      task_wait
        .execute(
          { ids: ['parked'] },
          {
            sessionID: parent,
            messageID: 'message',
            agent: 'orchestrator',
            directory,
            worktree: directory,
            abort: new AbortController().signal,
            metadata: () => {},
            ask: async () => {},
          },
        )
        .catch((error) => String(error));
    const inspect = (...results: Promise<unknown>[]) =>
      Promise.all(
        results.map((result) =>
          Promise.race([result, tick().then(() => 'pending')]),
        ),
      );
    const state = (id: string) =>
      host.scheduler.list(parent).find((record) => record.logicalID === id)
        ?.state;
    try {
      await host.launch({ id: 'parked', sessionID, model: 'test/a' });
      if (kind === 'tracked')
        await host.launch({ id: 'other', sessionID, model: 'test/b' });
      if (kind === 'closed prior period') {
        send(original, 'session.execution.started', 7);
        send(original, 'session.inbox.enqueued', 8, {
          inboxID: 'msg_external',
        });
        send(original, 'session.inbox.delivered', 9, {
          inboxID: 'msg_external',
        });
        send(original, 'session.execution.succeeded', 10);
      } else {
        send(
          original,
          'session.inbox.enqueued',
          kind === 'closes while lagging' ? 9 : 11,
          { inboxID: kind === 'tracked' ? 'msg_2' : 'msg_external' },
        );
      }
      stopPeer = openNativeAdmissionObserver(peer);
      const dependent = host
        .launch({
          id: 'after',
          depends_on: ['parked'],
          model: 'test/next',
        })
        .then(
          () => 'launched',
          (error: unknown) => String(error),
        );
      const waits = [wait()];
      const assertParked = async () => {
        const pending = [dependent, ...waits];
        expect(await inspect(...pending)).toEqual(pending.map(() => 'pending'));
        expect(state('parked')).toBe('running');
        expect(host.scheduler.holdsReservation(sessionID)).toBe(true);
        expect(host.scheduler.snapshot().active).toBe(
          kind === 'tracked' ? 2 : 1,
        );
        expect(recovery).not.toHaveBeenCalled();
        if (kind === 'tracked') expect(state('other')).toBe('running');
      };
      await assertParked();
      const receipts = [
        (source: typeof original) =>
          send(source, 'session.inbox.enqueued', 12, { inboxID: 'msg_1' }),
        (source: typeof original) =>
          send(source, 'session.execution.started', 15),
        (source: typeof original) =>
          send(source, 'session.execution.failed', 17, {
            error: { message: 'Preparation failed' },
          }),
      ] as const;
      const pulls = { O: 0, P: 0 };
      for (const next of order) {
        const feed = next === 'O' ? 'O' : 'P';
        const step = pulls[feed]++;
        const pull = receipts[step];
        if (!pull) throw new Error('Unexpected FIFO replay order');
        pull(feed === 'O' ? original : peer);
        if (kind === 'partial feed only' && feed === 'P' && step === 1)
          stopOriginal();
        if (step !== 2) continue;
        waits.push(wait());
        if (kind !== 'closed prior period') await assertParked();
        if (kind === 'closes while lagging') {
          // A later pull proves that the open counterevidence belonged to an
          // older period, before A. Re-evaluate the stored failure now.
          send(original, 'session.inbox.delivered', 10, {
            inboxID: 'msg_external',
          });
          await assertParked();
          send(original, 'session.execution.succeeded', 11);
        }
        if (kind === 'closed prior period' || kind === 'closes while lagging') {
          for (const result of [dependent, ...waits])
            expect(await result).toMatch(/prerequisite failed/i);
          expect(state('parked')).toBe('error');
          expect(recovery).toHaveBeenCalledTimes(1);
          return;
        }
      }
      const source = kind === 'partial feed only' ? peer : original;
      send(source, 'session.execution.started', 18);
      send(source, 'session.inbox.delivered', 19, { inboxID: 'msg_1' });
      await assertParked();
      send(source, 'session.execution.succeeded', 20);
      expect(await dependent).toBe('launched');
      for (const pending of waits) expect(await pending).toContain(sessionID);
      expect(state('parked')).toBe('completed');
      expect(host.native).toHaveBeenCalledTimes(kind === 'tracked' ? 3 : 2);
      expect(recovery).not.toHaveBeenCalled();
    } finally {
      stopOriginal();
      stopPeer?.();
      stopRecovery();
      await host.release();
    }
  },
);

test.each(['corroborated', 'return', 'lost', 'during recheck'] as const)(
  'X2: a later census move needs its own exact corroboration (%s)',
  async (kind) => {
    const directory = `x2-${kind}`;
    const child = `ses_x2_${kind.replaceAll(' ', '_')}`;
    const original = { directory, workspaceID: 'wrk_home' };
    let peer = { ...original };
    const away = { directory, workspaceID: 'wrk_away' };
    const row = {
      id: child,
      parentID: parent,
      location: { directory },
      time: { updated: 20, busy: 20 },
      model: { providerID: 'test', id: 'cap' },
    };
    const listed = Promise.withResolvers<void>();
    const page = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const get = mock(async () => {
      reading.resolve();
      await reply.promise;
      return row;
    });
    const host = execution(directory, 0, {
      modelConcurrency: { 'test/cap': 1 },
      requireObserverForWait: true,
      session: {
        get,
        list: async () => {
          listed.resolve();
          await page.promise;
          return { data: [row], cursor: {} };
        },
      },
    });
    const stopOriginal = openNativeAdmissionObserver(original);
    let stopPeer: (() => void) | undefined;
    const send = (
      source: typeof original,
      type: string,
      seq: number,
      data = {},
    ) =>
      observeTrackedAdmissionEvent(
        { ...event(type, child, seq, data), created: seq, location: source },
        source,
      );
    const move = (source: typeof original, seq: number, location = original) =>
      send(source, 'session.moved', seq, { location });
    const launch = (id: string) =>
      host.launch({ id, model: 'test/cap' }).then(
        () => 'launched',
        (error: unknown) => String(error),
      );
    const inspect = (pending: Promise<string>) =>
      Promise.race([pending, tick().then(() => 'queued')]);
    try {
      const initial = launch('initial');
      await listed.promise;
      send(original, 'session.execution.started', 20);
      stopPeer = openNativeAdmissionObserver(peer);
      move(original, 24);
      move(peer, 24);
      // Only the original FIFO has A→B in its backlog. A new peer
      // subscribed after publication can pull the return before it.
      const nextMove = kind === 'return' ? 26 : 25;
      if (kind === 'return') {
        stopPeer();
        peer = { ...original };
        stopPeer = openNativeAdmissionObserver(peer);
      }
      move(peer, nextMove);
      page.resolve();
      expect(
        await Promise.race([reading.promise.then(() => 'reading'), initial]),
      ).toBe('reading');
      if (kind === 'during recheck') move(original, nextMove);
      reply.resolve();
      if (kind === 'during recheck') {
        expect(await inspect(initial)).toBe('queued');
        expect(host.native).not.toHaveBeenCalled();
        send(original, 'session.execution.succeeded', 30);
        expect(await initial).toBe('launched');
        expect(host.native).toHaveBeenCalledTimes(1);
        return;
      }
      expect(await inspect(initial)).toMatch(/observer unavailable/i);
      expect(host.scheduler.holdsReservation(child)).toBe(true);
      expect(host.native).not.toHaveBeenCalled();
      // The live peer's copy still lacks a start. Observing a newer child
      // event is not the same as pulling that exact move on the start FIFO.
      send(peer, 'session.agent.selected', 28, { agent: 'fixer' });
      expect(await inspect(launch('unconfirmed'))).toMatch(
        /observer unavailable/i,
      );
      if (kind === 'lost') stopOriginal();
      else {
        if (kind === 'return') move(original, 25, away);
        move(original, nextMove);
      }
      const fresh = launch('fresh');
      if (kind === 'corroborated') {
        expect(await inspect(fresh)).toBe('queued');
        move(original, 29);
        move(peer, 29);
        expect(await inspect(fresh)).toBe('queued');
      } else expect(await inspect(fresh)).toMatch(/observer unavailable/i);
      expect(host.scheduler.holdsReservation(child)).toBe(true);
      expect(host.native).not.toHaveBeenCalled();
      send(
        kind === 'corroborated' ? original : peer,
        'session.execution.succeeded',
        30,
      );
      expect(host.scheduler.holdsReservation(child)).toBe(false);
      if (kind === 'corroborated') expect(await fresh).toBe('launched');
      expect(host.native).toHaveBeenCalledTimes(
        kind === 'corroborated' ? 1 : 0,
      );
      expect(await initial).toMatch(/observer unavailable/i);
      expect(get).toHaveBeenCalledTimes(1);
    } finally {
      page.resolve();
      reply.resolve();
      stopOriginal();
      stopPeer?.();
      await host.release();
    }
  },
);

test('T1: aborting one final read leaves the simultaneous resume protected', async () => {
  const directory = 't1-concurrent-reads';
  const source = { directory, workspaceID: 'wrk_t1_peer' };
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const releaseSecond = Promise.withResolvers<void>();
  const firstSignal = new AbortController();
  let model = { providerID: 'test', id: 'a' };
  let reads = 0;
  const host = execution(directory, 0, {
    modelConcurrency: { 'test/a': 2, 'test/b': 2 },
    session: {
      list: async () => ({ data: [], cursor: {} }),
      get: async ({ sessionID }) => {
        const info = {
          id: sessionID,
          parentID: parent,
          agent: 'fixer',
          model,
          time: { created: 1, updated: 4, busy: 2, idle: 4 },
          outcome: 'succeeded',
        };
        if (++reads === 2) {
          first.resolve();
          await releaseFirst.promise;
        } else if (reads === 4) {
          second.resolve();
          await releaseSecond.promise;
        }
        return info;
      },
    },
  });
  const stop = openNativeAdmissionObserver(source);
  try {
    await host.launch({ id: 'first', model: 'test/a' });
    const sessionID = host.child(1);
    completeFirst(host);
    expect(host.scheduler.holdsReservation(sessionID)).toBe(false);
    const resume = (id: string, signal?: AbortSignal) =>
      host.launch({ id, sessionID }, { signal }).then(
        () => 'launched',
        (error: unknown) => String(error),
      );
    const a = resume('resumed-a', firstSignal.signal);
    expect(await Promise.race([first.promise.then(() => 'reading'), a])).toBe(
      'reading',
    );
    const b = resume('resumed-b');
    expect(await Promise.race([second.promise.then(() => 'reading'), b])).toBe(
      'reading',
    );
    firstSignal.abort();
    releaseFirst.resolve();
    expect(await a).toMatch(/aborted/i);
    model = { providerID: 'test', id: 'b' };
    observeTrackedAdmissionEvent(
      {
        ...event('session.model.selected', sessionID, 8, { model }),
        location: source,
      },
      source,
    );
    releaseSecond.resolve();
    expect(await b).toMatch(/selection changed/i);
    expect(host.scheduler.snapshot()).toEqual({ active: 0, queued: 0 });
    expect(await resume('fresh')).toBe('launched');
    expect(host.scheduler.list(parent).at(-1)?.model).toBe('test/b');
    expect(host.native).toHaveBeenCalledTimes(2);
  } finally {
    releaseFirst.resolve();
    releaseSecond.resolve();
    firstSignal.abort();
    stop();
    await host.release();
  }
});

function completeFirst(host: ReturnType<typeof execution>, failed = false) {
  host.emit('session.inbox.enqueued', 1, host.child(1), { inboxID: 'msg_1' });
  host.emit('session.execution.started', 2);
  host.emit('session.inbox.delivered', 3, host.child(1), { inboxID: 'msg_1' });
  host.emit(
    failed ? 'session.execution.failed' : 'session.execution.succeeded',
    4,
  );
}

async function queuedID(call: Promise<unknown>) {
  const receipt = await Promise.race([
    call,
    tick().then(() => 'tool still open'),
  ]);
  expect(receipt).toMatchObject({
    metadata: { status: 'queued', admission_id: expect.any(String) },
  });
  return (receipt as { metadata: { admission_id: string } }).metadata
    .admission_id;
}

test('two-phase receipt waits for capacity and a prerequisite, then claims once with a fresh native call', async () => {
  const notify = mock<NativeActivationOptions['notify']>(
    async () => 'accepted',
  );
  const host = execution('queue-fresh-claim', 1, { activation: { notify } });
  try {
    await host.launch({ id: 'first' });
    const original = new AbortController();
    const id = await queuedID(
      host.launch(
        {
          id: 'next',
          depends_on: ['first'],
          model: 'provider/model#variant',
          prompt: 'Original task',
        },
        { signal: original.signal },
      ),
    );
    original.abort();
    expect(notify).not.toHaveBeenCalled();
    expect(host.native).toHaveBeenCalledTimes(1);
    completeFirst(host);
    await tick();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(host.native).toHaveBeenCalledTimes(1);
    const ready = notify.mock.calls[0]?.[0];
    if (ready?.state !== 'ready') throw new Error('Missing ready notice');
    const claim = { activate_admission_id: ready.activationID };
    expect(ready).toMatchObject({ parentID: parent, admissionID: id });
    expect(ready.activationID).toStartWith(`${id}.`);
    const replacement = acquireNativeAdmissionRuntime('queue-fresh-claim', {
      defaultConcurrency: 1,
    });
    try {
      expect(() =>
        replacement.prepareActivation(claim, parent, 'orchestrator'),
      ).toThrow(/not ready/i);
    } finally {
      await replacement.release();
    }
    await expect(host.activate({ activate_admission_id: id })).rejects.toThrow(
      /not ready/i,
    );
    await expect(host.activate(claim, 'ses_stranger')).rejects.toThrow(
      /not ready/i,
    );
    await expect(host.activate(claim, parent, 'other')).rejects.toThrow(
      /not ready/i,
    );
    await expect(host.activate({ ...claim, agent: 'other' })).rejects.toThrow(
      /only/i,
    );
    const launched = host.activate(claim);
    expect(host.scheduler.get(id)?.state).toBe('starting');
    expect(() => host.scheduler.manageAdmission(id, parent, 'cancel')).toThrow(
      /from starting to cancelled/i,
    );
    expect(host.scheduler.clearQueued(parent)).toEqual([]);
    await expect(host.activate(claim)).rejects.toThrow(/not ready/i);
    expect(await launched).toMatchObject({
      output: { sessionID: host.child(2), status: 'running' },
      metadata: { id: 'next', admission_id: id },
    });
    expect(host.native).toHaveBeenCalledTimes(2);
    expect(host.native.mock.calls[1]?.[0]).toMatchObject({
      agent: 'fixer',
      model: 'provider/model#variant',
      prompt: 'Original task',
    });
  } finally {
    await host.release();
  }
});

test.each([
  'prerequisite',
  'cancel',
  'expiry',
  'delivery',
  'dispose',
  'interrupted',
  'denied',
] as const)(
  'two-phase %s leaves no claim, start, or capacity reservation',
  async (fault) => {
    const timers = createTimerHarness();
    const notify = mock<NativeActivationOptions['notify']>(async (notice) => {
      if (fault === 'delivery' && notice.state === 'ready')
        throw new Error('offline');
      if (fault === 'interrupted' && notice.state === 'ready')
        return 'interrupted';
      return 'accepted';
    });
    const host = execution(`queue-activation-${fault}`, 1, {
      activation: { notify, timers },
      denyPrompt: fault === 'denied' ? 'Second task' : undefined,
    });
    try {
      await host.launch({ id: 'first' });
      const id = await queuedID(
        host.launch({
          id: 'next',
          depends_on: ['first'],
          prompt: 'Second task',
        }),
      );
      if (fault === 'cancel') host.scheduler.cancel(id);
      completeFirst(host, fault === 'prerequisite');
      await tick();
      if (fault === 'expiry') await timers.advance(60_000);
      if (fault === 'dispose') await host.release();
      await tick();
      const ready = notify.mock.calls[0]?.[0];
      const token = ready?.state === 'ready' ? ready.activationID : id;
      if (fault === 'denied') {
        await expect(
          host.activate({ activate_admission_id: token }),
        ).rejects.toThrow('Subagent denied');
      }
      await expect(
        host.activate({ activate_admission_id: token }),
      ).rejects.toThrow(/not ready/i);
      expect(host.native).toHaveBeenCalledTimes(fault === 'denied' ? 2 : 1);
      expect(host.started).toHaveLength(1);
      expect(host.scheduler.snapshot()).toEqual({ active: 0, queued: 0 });
      expect(timers.pending()).toBe(0);
      if (fault === 'prerequisite' || fault === 'cancel') {
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify.mock.calls[0]?.[0].state).toBe(
          fault === 'cancel' ? 'cancelled' : 'error',
        );
      }
    } finally {
      await host.release();
    }
  },
);

test('two-phase schemas advertise a token-only claim and retain native validation', async () => {
  const nativeInput = Schema.Struct({
    agent: Schema.String,
    description: Schema.String,
    prompt: Schema.String,
  });
  const input = extendNativeSubagentInput(
    nativeInput,
    true,
  ) as StandardSchemaV1 & {
    '~standard': {
      jsonSchema: { input(options: { target: string }): unknown };
    };
  };
  expect(
    input['~standard'].jsonSchema.input({ target: 'draft-2020-12' }),
  ).toMatchObject({
    type: 'object',
    required: [],
    properties: { activate_admission_id: { type: 'string' } },
  });
  const tokenOnly = { activate_admission_id: 'admission-2.nonce' };
  expect(await input['~standard'].validate(tokenOnly)).toEqual({
    value: tokenOnly,
  });
  expect(await input['~standard'].validate({ agent: 'fixer' })).toHaveProperty(
    'issues',
  );
  const nativeOutput = Schema.Struct({
    sessionID: Schema.String,
    status: Schema.Literal('running'),
    output: Schema.String,
  });
  const output = extendNativeSubagentOutput(nativeOutput) as StandardSchemaV1;
  const running = {
    sessionID: 'ses_child',
    status: 'running',
    output: 'Native result',
  };
  const queued = { id: 'work', admission_id: 'admission-2', status: 'queued' };
  expect(await output['~standard'].validate(running)).toEqual({
    value: running,
  });
  expect(await output['~standard'].validate(queued)).toEqual({ value: queued });
  expect(
    await output['~standard'].validate({ status: 'running' }),
  ).toHaveProperty('issues');
});

test('two-phase ready notice uses native synthetic delivery but never wakes an interrupted parent', async () => {
  const outcome = 'interrupted';
  let time = { busy: 1, idle: 2 };
  const get = mock(async () => ({ id: parent, outcome, time }));
  type Synthetic = NonNullable<V2Session['synthetic']>;
  const synthetic = mock<Synthetic>(async (input) => ({
    sessionID: input.sessionID,
    id: 'msg_queue_activation',
    type: 'synthetic',
    delivery: input.delivery,
    payload: input,
  }));
  const notify = nativeActivationNotifier({ get, guardedSynthetic: synthetic });
  const signal = new AbortController().signal;
  const base = { parentID: parent, admissionID: 'admission-1' };
  const ready = {
    ...base,
    state: 'ready',
    activationID: 'admission-1.nonce',
  } as const;
  expect(await notify(ready, signal)).toBe('interrupted');
  expect(synthetic).not.toHaveBeenCalled();
  await notify({ ...base, state: 'cancelled' }, signal);
  expect(synthetic.mock.calls[0]?.[0]).toMatchObject({
    sessionID: parent,
    resume: false,
  });
  time = { busy: 3, idle: 2 };
  expect(await notify(ready, signal)).toBe('accepted');
  expect(synthetic.mock.calls[1]?.[0]).toMatchObject({
    sessionID: parent,
    resume: true,
    text: expect.stringContaining(
      JSON.stringify({ activate_admission_id: ready.activationID }),
    ),
  });
});

const accepted = () =>
  mock<NativeActivationOptions['notify']>(async () => 'accepted');

test('native repair: hung ready notice releases attribution and its ticket at the deadline', async () => {
  const timers = createTimerHarness();
  const send = Promise.withResolvers<unknown>();
  const synthetic = mock<NonNullable<V2Session['synthetic']>>(
    () => send.promise,
  );
  const notify = nativeActivationNotifier({
    get: async () => ({ id: parent }),
    guardedSynthetic: synthetic,
  });
  const host = execution('native-repair-hung-ready', 1, {
    activation: { notify, timers },
  });
  try {
    await host.launch({ id: 'first' });
    const queued = await queuedID(host.launch({ id: 'hung' }));
    completeFirst(host);
    await tick();
    expect(hasPendingSynthetic(parent)).toBe(true);
    await timers.advance(5_000);
    expect(hasPendingSynthetic(parent)).toBe(false);
    expect(host.scheduler.get(queued)?.state).toBe('error');
    expect(host.scheduler.snapshot()).toEqual({ active: 0, queued: 0 });
    expect(synthetic).toHaveBeenCalledTimes(1);
    send.reject(new Error('Late notice failure'));
    await tick();
    expect(synthetic).toHaveBeenCalledTimes(1);
  } finally {
    send.resolve(undefined);
    await host.release();
  }
});

test('R6: hung terminal notices reserve a slot for peer ready after deadlines', async () => {
  const timers = createTimerHarness();
  const send = Promise.withResolvers<'accepted'>();
  const notify = mock<NativeActivationOptions['notify']>((notice) =>
    notice.state === 'ready' ? Promise.resolve('accepted') : send.promise,
  );
  const host = execution('native-repair-hung-terminal', 1, {
    activation: { notify, timers },
  });
  try {
    for (const parentID of [parent, 'ses_saturation_peer']) {
      host.scheduler.pauseAdmissions(parentID);
      for (let i = 0; i < 16; i++) {
        const id = await queuedID(
          host.launch({ id: `cancel_${i}` }, { parentID }),
        );
        host.scheduler.cancel(id);
        await timers.advance(5_000);
      }
    }
    expect(notify).toHaveBeenCalledTimes(15);
    expect(
      notify.mock.calls.every(
        ([notice, signal]) => notice.state === 'cancelled' && signal.aborted,
      ),
    ).toBe(true);
    expect(host.scheduler.snapshot()).toEqual({ active: 0, queued: 0 });
    const peer = 'ses_ready_with_hung_terminals';
    host.scheduler.pauseAdmissions(peer);
    await queuedID(host.launch({ id: 'peer-ready' }, { parentID: peer }));
    host.scheduler.resumeAdmissions(peer);
    await tick();
    const ready = notify.mock.calls.at(-1)?.[0];
    if (ready?.state !== 'ready') throw new Error('Peer ready was starved');
    await expect(
      host.activate({ activate_admission_id: ready.activationID }, peer),
    ).resolves.toMatchObject({ output: { status: 'running' } });
    send.resolve('accepted');
    await tick();
    const id = await queuedID(host.launch({ id: 'again' }));
    host.scheduler.cancel(id);
    expect(notify).toHaveBeenCalledTimes(17);
  } finally {
    send.resolve('accepted');
    await host.release();
  }
});

test('R6: hung ready notices are capped per parent and process through settlement', async () => {
  const timers = createTimerHarness();
  const hung = Promise.withResolvers<'accepted'>();
  const notify = mock<NativeActivationOptions['notify']>((notice) =>
    notice.parentID === 'ses_available'
      ? Promise.resolve('accepted')
      : hung.promise,
  );
  const host = execution('hung-ready-quotas', 0, {
    activation: { notify, timers },
  });
  const submit = async (parentID: string, n: number) => {
    host.scheduler.pauseAdmissions(parentID);
    for (let i = 0; i < n; i++) {
      await queuedID(host.launch({ id: `job-${i}` }, { parentID }));
    }
    host.scheduler.resumeAdmissions(parentID);
    await tick();
  };
  try {
    await submit(parent, 16);
    await timers.advance(5_000);
    expect(notify).toHaveBeenCalledTimes(8);
    await submit('ses_available', 1);
    const ready = notify.mock.calls.at(-1)?.[0];
    if (ready?.state !== 'ready') throw new Error('Peer ready was starved');
    await host.activate(
      { activate_admission_id: ready.activationID },
      ready.parentID,
    );
    await submit('ses_hung_peer', 8);
    await timers.advance(5_000);
    expect(notify).toHaveBeenCalledTimes(17);
    await submit('ses_saturated', 1);
    expect(notify).toHaveBeenCalledTimes(17);
    hung.resolve('accepted');
    await tick();
    expect(host.scheduler.snapshot()).toEqual({ active: 1, queued: 0 });
  } finally {
    hung.resolve('accepted');
    await host.release();
  }
});

test('native repair: one paused parent cannot exhaust pending activation capacity', async () => {
  const timers = createTimerHarness();
  const notify = accepted();
  const host = execution('native-repair-parent-quota', 1, {
    activation: { notify, timers },
  });
  try {
    host.scheduler.pauseAdmissions(parent);
    const receipts = [];
    for (let i = 0; i < 16; i++)
      receipts.push(await queuedID(host.launch({ id: `queued_${i}` })));
    await expect(host.launch({ id: 'excess' })).rejects.toThrow(
      /too many pending subagent activations/i,
    );
    host.scheduler.pauseAdmissions('ses_other');
    expect(
      await queuedID(
        host.launch({ id: 'independent' }, { parentID: 'ses_other' }),
      ),
    ).toBeString();
    const first = receipts[0];
    if (!first) throw new Error('Missing queue receipt');
    host.scheduler.cancel(first);
    expect(await queuedID(host.launch({ id: 'after_cancel' }))).toBeString();
    await timers.advance(15 * 60_000);
    expect(await queuedID(host.launch({ id: 'after_expiry' }))).toBeString();
  } finally {
    await host.release();
  }
});

test.each(['claim', 'notice failure'] as const)(
  'native repair: %s frees a parent activation allowance',
  async (scenario) => {
    const timers = createTimerHarness();
    const refused = Promise.withResolvers<'accepted'>();
    const notify = mock<NativeActivationOptions['notify']>(async (notice) =>
      scenario === 'notice failure' && notice.state === 'ready'
        ? refused.promise
        : 'accepted',
    );
    const host = execution(`native-repair-quota-${scenario}`, 1, {
      activation: { notify, timers },
    });
    try {
      host.scheduler.pauseAdmissions(parent);
      for (let i = 0; i < 16; i++)
        await queuedID(host.launch({ id: `slot_${i}` }));
      host.scheduler.resumeAdmissions(parent);
      await tick();
      host.scheduler.pauseAdmissions(parent);
      await expect(host.launch({ id: 'full' })).rejects.toThrow(
        /too many pending subagent activations/i,
      );
      const ready = notify.mock.calls[0]?.[0];
      if (ready?.state !== 'ready') throw new Error('Missing ready notice');
      if (scenario === 'claim') {
        await expect(
          host.activate({ activate_admission_id: ready.activationID }),
        ).resolves.toMatchObject({ output: { status: 'running' } });
      } else {
        refused.reject(new Error('Notice delivery refused'));
        await tick();
        expect(host.scheduler.get(ready.admissionID)?.state).toBe('error');
      }
      expect(await queuedID(host.launch({ id: 'recovered' }))).toBeString();
    } finally {
      refused.resolve('accepted');
      await host.release();
    }
  },
);

test('native repair: parent quotas still share the directory maximum', async () => {
  const host = execution('native-repair-directory-quota', 1, {
    activation: { notify: accepted(), timers: createTimerHarness() },
  });
  try {
    let first: string | undefined;
    for (let parentIndex = 0; parentIndex < 8; parentIndex++) {
      const parentID = `ses_parent_${parentIndex}`;
      host.scheduler.pauseAdmissions(parentID);
      for (let i = 0; i < 16; i++) {
        const id = await queuedID(
          host.launch({ id: `slot_${i}` }, { parentID }),
        );
        first ??= id;
      }
    }
    const parentID = 'ses_extra_parent';
    host.scheduler.pauseAdmissions(parentID);
    await expect(host.launch({ id: 'full' }, { parentID })).rejects.toThrow(
      /too many pending subagent activations/i,
    );
    if (!first) throw new Error('Missing first admission');
    host.scheduler.cancel(first);
    expect(
      await queuedID(host.launch({ id: 'recovered' }, { parentID })),
    ).toBeString();
  } finally {
    await host.release();
  }
});

test.each(['cancel', 'clear', 'race cancel', 'race clear'] as const)(
  'activation repair queue %s revokes only unclaimed readiness',
  async (scenario) => {
    const notify = accepted();
    const host = execution(`queue-ready-${scenario}`, 1, {
      activation: { notify },
    });
    try {
      await host.launch({ id: 'first' });
      const id = await queuedID(
        host.launch({ id: 'next', depends_on: ['first'] }),
      );
      await queuedID(host.launch({ id: 'later', depends_on: ['next'] }));
      const action = scenario.endsWith('clear') ? 'clear' : 'cancel';
      // Releasing the first reservation can make this task ready inside clear.
      const independent =
        action === 'clear'
          ? await queuedID(host.launch({ id: 'independent' }))
          : undefined;
      completeFirst(host);
      const queue = {
        scheduler: host.scheduler,
        shouldManageSession: () => true,
      };
      const caller = { sessionID: parent, agent: 'orchestrator' };
      const request = { action, admission_id: id } as const;
      const racing = scenario.startsWith('race');
      if (!racing) {
        await tick();
        const page = await executeTaskQueueList(
          queue,
          { admission_id: id },
          caller,
        );
        expect(JSON.parse(page).admissions).toMatchObject([
          { lifecycle_state: 'starting', activation_pending: true },
        ]);
        const ready = notify.mock.calls[0]?.[0];
        if (ready?.state !== 'ready') throw new Error('No activation notice');
        expect(page).not.toContain(ready.activationID);
        await expect(
          executeTaskQueueManage(
            queue,
            { action: 'cancel', admission_id: id },
            {
              sessionID: 'ses_foreign',
            },
          ),
        ).rejects.toThrow(/unowned/i);
      }
      expect(host.scheduler.get(id)?.state).toBe('starting');
      const managed = executeTaskQueueManage(queue, request, caller);
      void managed.catch(() => undefined);
      expect(host.scheduler.get(id)?.state).toBe('cancelled');
      const result: unknown = JSON.parse(await managed);
      if (independent) {
        expect(result).toMatchObject({
          affected_admission_ids: expect.arrayContaining([id, independent]),
        });
        expect(host.scheduler.get(independent)?.state).toBe('cancelled');
      }
      await tick();
      const ready = notify.mock.calls.find(
        ([notice]) => notice.state === 'ready',
      )?.[0];
      if (racing) expect(ready).toBeUndefined();
      if (ready?.state === 'ready') {
        await expect(
          host.activate({ activate_admission_id: ready.activationID }),
        ).rejects.toThrow(/not ready/i);
      }
      expect(
        notify.mock.calls.filter(
          ([notice]) =>
            notice.admissionID === id && notice.state === 'cancelled',
        ),
      ).toHaveLength(1);
      await expect(
        host.scheduler.waitForTasks(parent, ['later']),
      ).rejects.toThrow();
      expect(host.scheduler.snapshot()).toEqual({ active: 0, queued: 0 });
      const page = await executeTaskQueueList(
        queue,
        { admission_id: id },
        caller,
      );
      expect(page).not.toContain('activation_pending');
      expect(host.native).toHaveBeenCalledTimes(1);
    } finally {
      await host.release();
    }
  },
);

test.each(['interrupt', 'tool refusal'] as const)(
  'activation repair parent %s revokes an advertised token',
  async (scenario) => {
    const notify = accepted();
    const host = execution(`queue-parent-${scenario}`, 1, {
      activation: { notify },
    });
    try {
      await host.launch({ id: 'first' });
      const id = await queuedID(host.launch({ id: 'next' }));
      completeFirst(host);
      await tick();
      const ready = notify.mock.calls[0]?.[0];
      if (ready?.state !== 'ready') throw new Error('No activation notice');
      const claim = { activate_admission_id: ready.activationID };
      if (scenario === 'interrupt') {
        host.emit('session.execution.interrupted', 20, parent, {
          reason: 'user',
        });
      } else {
        host.prepareActivation(claim, parent, 'orchestrator', {
          id: 'call_claim',
          messageID: 'msg_claim',
        });
        host.emit('session.tool.failed', 20, parent, {
          id: 'call_claim',
          assistantMessageID: 'msg_other',
        });
        expect(host.scheduler.snapshot().active).toBe(1);
        host.emit('session.tool.failed', 21, parent, {
          id: 'call_claim',
          assistantMessageID: 'msg_claim',
        });
      }
      expect(host.scheduler.get(id)?.state).toBe(
        scenario === 'interrupt' ? 'cancelled' : 'error',
      );
      expect(host.scheduler.snapshot().active).toBe(0);
      await expect(host.activate(claim)).rejects.toThrow(/not ready/i);
      expect(host.native).toHaveBeenCalledTimes(1);
    } finally {
      await host.release();
    }
  },
);

test('activation repair lease invalidation leaves another lease eligible', async () => {
  const firstNotify = accepted();
  const secondNotify = accepted();
  const first = execution('queue-lease-invalidation', 1, {
    activation: { notify: firstNotify },
  });
  const second = execution('queue-lease-invalidation', 1, {
    activation: { notify: secondNotify },
  });
  try {
    await first.launch({ id: 'first' });
    const revoked = await queuedID(first.launch({ id: 'revoked' }));
    const retained = await queuedID(second.launch({ id: 'retained' }));
    completeFirst(first);
    await tick();
    const old = firstNotify.mock.calls[0]?.[0];
    if (old?.state !== 'ready') throw new Error('Missing first ready notice');
    first.invalidate();
    expect(first.scheduler.get(revoked)?.state).toBe('cancelled');
    expect(second.scheduler.get(retained)?.state).toBe('starting');
    await expect(
      first.activate({ activate_admission_id: old.activationID }),
    ).rejects.toThrow(/not ready/i);
    await tick();
    const ready = secondNotify.mock.calls[0]?.[0];
    if (ready?.state !== 'ready')
      throw new Error('Missing second ready notice');
    expect(ready.admissionID).toBe(retained);
    expect(second.native).not.toHaveBeenCalled();
  } finally {
    await first.release();
    await second.release();
  }
});

test('admission re-review resume proof does not hold a promoted ticket', async () => {
  const requested = Promise.withResolvers<void>();
  const identity = Promise.withResolvers<unknown>();
  const notify = accepted();
  const host = execution('queue-promotion-during-resume-proof', 1, {
    activation: { notify },
    session: {
      list: async () => ({ data: [], cursor: {} }),
      get: async () => {
        requested.resolve();
        return identity.promise;
      },
    },
  });
  const sessionID = 'ses_idle_child';
  try {
    await host.launch({ id: 'first' });
    const resumed = host.launch({ id: 'resume', sessionID });
    void resumed.catch(() => undefined);
    await requested.promise;
    completeFirst(host);

    expect(
      await Promise.race([resumed, tick().then(() => 'still blocked')]),
    ).toMatchObject({ output: { sessionID, status: 'running' } });
    expect(notify).not.toHaveBeenCalled();
  } finally {
    identity.resolve({ id: sessionID, parentID: parent, agent: 'fixer' });
    await host.release();
  }
});

test.each(['session.deleted', 'session.execution.interrupted'] as const)(
  'admission final review %s retires mixed admissions before promotion',
  async (type) => {
    const notify = accepted();
    const host = execution(`queue-parent-batch-${type}`, 1, {
      activation: { notify },
    });
    try {
      await host.launch({ id: 'first' });
      const ready = await queuedID(host.launch({ id: 'deferred' }));
      const sync = host.launch({ id: 'sync' }, { automation: true });
      const outcome = sync.then(
        () => 'started',
        () => 'cancelled',
      );
      const foreign = host.launch(
        { id: 'other' },
        { parentID: 'ses_other', automation: true },
      );
      void foreign.catch(() => undefined);
      completeFirst(host);
      await tick();
      expect(host.scheduler.isActivationPending(ready)).toBe(true);
      const notice = notify.mock.calls[0]?.[0];
      if (notice?.state !== 'ready') throw new Error('Missing ready notice');

      host.emit(type, 20, parent, { reason: 'user' });
      expect(await outcome).toBe('cancelled');
      expect(await foreign).toMatchObject({ output: { status: 'running' } });
      await expect(
        host.activate({ activate_admission_id: notice.activationID }),
      ).rejects.toThrow(/not ready/i);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(host.native).toHaveBeenCalledTimes(2);
    } finally {
      await host.release();
    }
  },
);

test.each([
  'missing read',
  'failed read',
  'different agent',
  'foreign owner',
  'foreign caller',
  'agent selected by host',
] as const)(
  'admission final review active steering with %s',
  async (scenario) => {
    const reduced =
      scenario === 'missing read' ||
      scenario === 'foreign caller' ||
      scenario === 'agent selected by host';
    const session = {
      list: async () => ({ data: [], cursor: {} }),
      ...(reduced
        ? {}
        : {
            get: async ({ sessionID }: { sessionID: string }) => {
              if (scenario === 'failed read')
                throw new Error('Session read rejected');
              return {
                id: sessionID,
                parentID: scenario === 'foreign owner' ? 'ses_other' : parent,
                agent: scenario === 'different agent' ? 'other' : 'fixer',
              };
            },
          }),
    };
    const host = execution(`queue-steer-identity-${scenario}`, 1, { session });
    try {
      await host.launch({ id: 'first' });
      const sessionID = host.child(1);
      if (scenario === 'agent selected by host')
        host.emit('session.agent.selected', 1, sessionID, { agent: 'other' });
      const followup = host.launch(
        { agent: 'fixer', sessionID, prompt: 'Steer' },
        { parentID: scenario === 'foreign caller' ? 'ses_other' : parent },
      );
      void followup.catch(() => undefined);
      const result = await Promise.race([
        followup,
        tick().then(() => 'blocked'),
      ]);
      expect(result).toBe('blocked');
      expect(host.native).toHaveBeenCalledTimes(1);
    } finally {
      await host.release();
    }
  },
);

test('native repair: selected agent wins over an overlapping identity read', async () => {
  const read = Promise.withResolvers<{
    id: string;
    parentID: string;
    agent: string;
    location: { directory: string };
    time: { busy: number };
  }>();
  const reading = Promise.withResolvers<void>();
  let reads = 0;
  const get = mock(async ({ sessionID }: { sessionID: string }) => {
    if (++reads > 1)
      return {
        id: sessionID,
        parentID: parent,
        agent: 'other',
        location: { directory: 'native-repair-delayed-identity' },
        time: { busy: 5 },
      };
    reading.resolve();
    return read.promise;
  });
  const host = execution('native-repair-delayed-identity', 1, {
    session: { list: async () => ({ data: [], cursor: {} }), get },
  });
  try {
    await host.launch({ id: 'first' });
    const sessionID = host.child(1);
    observeSteerableRound(host, sessionID);
    const stale = host.launch({ sessionID, prompt: 'Stale steering' });
    void stale.catch(() => undefined);
    await reading.promise;
    host.emit('session.agent.selected', 1, sessionID, { agent: 'other' });
    read.resolve({
      id: sessionID,
      parentID: parent,
      agent: 'fixer',
      location: { directory: 'native-repair-delayed-identity' },
      time: { busy: 5 },
    });
    expect(await Promise.race([stale, tick().then(() => 'blocked')])).toBe(
      'blocked',
    );
    const current = host.launch({ sessionID, agent: 'other', prompt: 'Steer' });
    expect(
      await Promise.race([current, tick().then(() => 'blocked')]),
    ).toMatchObject({
      output: { sessionID, status: 'running' },
    });
    expect(host.native).toHaveBeenCalledTimes(2);
  } finally {
    await host.release();
  }
});

test('native repair: a captured preset proof cannot override a newer selected agent', async () => {
  const host = execution('native-repair-cached-identity', 1);
  try {
    await host.launch({ id: 'first' });
    const sessionID = host.child(1);
    const identity = { parentID: parent, agent: 'fixer' };
    host.emit('session.agent.selected', 1, sessionID, { agent: 'other' });
    const steer = host.wrap(host.native);
    const stale = steer(
      { agent: 'fixer', sessionID, description: 'Resume', prompt: 'Stale' },
      {
        sessionID: parent,
        [resumeIdentityEvidence]: { sessionID, identity },
        progress: async () => {},
      },
    );
    void stale.catch(() => undefined);
    expect(await Promise.race([stale, tick().then(() => 'blocked')])).toBe(
      'blocked',
    );
    expect(host.native).toHaveBeenCalledTimes(1);
  } finally {
    await host.release();
  }
});

test('native repair: first queue retains a preceding execution watermark', async () => {
  const host = execution('native-repair-first-watermark', 1);
  const peer = acquireNativeAdmissionRuntime('native-repair-first-watermark', {
    defaultConcurrency: 1,
  });
  try {
    await host.launch({ id: 'occupy' }, { parentID: 'ses_other' });
    host.emit('session.execution.started', 20, parent);
    const pending = host.launch({ id: 'first-owned' });
    const outcome = pending.then(
      () => 'started',
      () => 'cancelled',
    );
    await tick();
    for (let i = 0; i < 513; i++)
      host.emit('session.execution.started', 1, `ses_unrelated_${i}`);
    peer.observeEvent(event('session.execution.interrupted', parent, 19));
    expect(host.scheduler.list(parent)[0]?.state).toBe('queued');
    peer.observeEvent(event('session.execution.interrupted', parent, 21));
    expect(await outcome).toBe('cancelled');
    expect(host.native).toHaveBeenCalledTimes(1);
  } finally {
    await peer.release();
    await host.release();
  }
});

test.each(['session.deleted', 'session.execution.interrupted'] as const)(
  'native repair: %s fences a promoted synchronous call before dispatch',
  async (type) => {
    const host = execution(`native-repair-promoted-${type}`, 1);
    try {
      await host.launch({ id: 'occupy' }, { parentID: 'ses_occupy' });
      const stopped = host.launch({ id: 'stopped' });
      const stoppedResult = stopped.then(
        () => 'started',
        () => 'cancelled',
      );
      const unaffected = host.launch(
        { id: 'other' },
        { parentID: 'ses_other' },
      );
      void unaffected.catch(() => undefined);
      await tick();
      completeFirst(host);
      expect(host.scheduler.list(parent)[0]?.state).toBe('starting');
      host.emit(type, 20, parent);
      expect(await stoppedResult).toBe('cancelled');
      expect(await unaffected).toMatchObject({ output: { status: 'running' } });
      expect(host.started.map(({ text }) => text)).toHaveLength(2);
      expect(host.scheduler.list(parent)[0]?.state).toBe('cancelled');
      expect(host.scheduler.list('ses_other')[0]?.state).toBe('running');
    } finally {
      await host.release();
    }
  },
);

test('admission final review observer controls preserve a healthy peer lease', async () => {
  const directory = 'queue-observer-peer';
  const host = execution(directory, 1, { requireObserverForWait: true });
  const peer = acquireNativeAdmissionRuntime(directory, {
    defaultConcurrency: 1,
  });
  try {
    host.observeStream();
    peer.observeStream();
    await host.launch({ id: 'first' });
    const waiting = host.launch({ id: 'second' });
    void waiting.catch(() => undefined);
    host.invalidate();
    expect(await Promise.race([waiting, tick().then(() => 'blocked')])).toBe(
      'blocked',
    );
    const childID = host.child(1);
    peer.observeEvent(
      event('session.inbox.enqueued', childID, 1, { inboxID: 'msg_1' }),
    );
    peer.observeEvent(event('session.execution.started', childID, 2));
    peer.observeEvent(
      event('session.inbox.delivered', childID, 3, { inboxID: 'msg_1' }),
    );
    peer.observeEvent(event('session.execution.succeeded', childID, 4));
    expect(await waiting).toMatchObject({
      output: { sessionID: host.child(2) },
    });
  } finally {
    await host.release();
    await peer.release();
  }
});

test('admission final review observer controls preserve waits that can progress without native events', async () => {
  const host = execution('queue-observer-independent-slot', 2, {
    requireObserverForWait: true,
  });
  try {
    await host.launch({ id: 'first' });
    const independent = host.scheduler.acquire({
      parentSessionID: 'ses_other',
    });
    await independent.ready;
    const waiting = host.launch({ id: 'second' });
    void waiting.catch(() => undefined);
    expect(await Promise.race([waiting, tick().then(() => 'blocked')])).toBe(
      'blocked',
    );
    independent.release();
    expect(await waiting).toMatchObject({
      output: { sessionID: host.child(2) },
    });
    expect(host.scheduler.snapshot().active).toBe(2);
  } finally {
    await host.release();
  }
});

test('admission final review observer controls reject a bound prerequisite despite spare capacity', async () => {
  const host = execution('queue-observer-bound-prerequisite', 2, {
    requireObserverForWait: true,
  });
  try {
    await host.launch({ id: 'first' });
    const dependent = host.launch({ id: 'second', depends_on: ['first'] }).then(
      () => 'started',
      (error: unknown) => String(error),
    );
    expect(
      await Promise.race([dependent, tick().then(() => 'blocked')]),
    ).toMatch(/native event observer unavailable/i);
    expect(host.scheduler.snapshot().active).toBe(1);
    expect(host.native).toHaveBeenCalledTimes(1);
  } finally {
    await host.release();
  }
});

test.each([false, true])(
  'native repair delta: grandchild rechecks dispatch backing (peer takes slot: %s)',
  async (peerTakesSlot) => {
    const host = execution(`dispatch-backing-${peerTakesSlot}`, 1);
    const acquire = host.scheduler.acquire.bind(host.scheduler);
    let peer: ReturnType<typeof acquire> | undefined;
    const acquisition = spyOn(host.scheduler, 'acquire').mockImplementation(
      (request) => {
        const ticket = acquire(request);
        if (request.id === 'grandchild') {
          queueMicrotask(() => {
            completeFirst(host);
            if (peerTakesSlot) peer = acquire({ parentSessionID: 'ses_peer' });
          });
        }
        return ticket;
      },
    );
    try {
      await host.launch({ id: 'ancestor' });
      await host.launch({ id: 'middle' }, { parentID: host.child(1) });
      const grandchild = host.launch(
        { id: 'grandchild' },
        { parentID: host.child(2) },
      );
      if (peerTakesSlot) {
        await expect(grandchild).rejects.toThrow(
          /admission no longer available/,
        );
        await peer?.ready;
        expect(host.native).toHaveBeenCalledTimes(2);
      } else {
        await expect(grandchild).resolves.toMatchObject({
          output: { status: 'running' },
        });
        const other = acquire({ parentSessionID: 'ses_other' });
        expect(other.snapshot().state).toBe('queued');
        other.settle('cancelled');
        expect(host.native).toHaveBeenCalledTimes(3);
      }
      expect(host.scheduler.list(host.child(1))[0]?.state).toBe('running');
    } finally {
      peer?.release();
      acquisition.mockRestore();
      await host.release();
    }
  },
);

test('native repair delta: claimed activation rechecks backing before native dispatch', async () => {
  const notify = accepted();
  const host = execution('claimed-dispatch-backing', 1, {
    activation: { notify },
  });
  try {
    await host.launch({ id: 'ancestor' });
    await host.launch({ id: 'middle' }, { parentID: host.child(1) });
    const parentID = host.child(2);
    host.scheduler.pauseAdmissions(parentID);
    const receipt = await queuedID(
      host.launch({ id: 'grandchild', model: 'store/model' }, { parentID }),
    );
    host.scheduler.resumeAdmissions(parentID);
    await tick();
    const ready = notify.mock.calls[0]?.[0];
    if (ready?.state !== 'ready') throw new Error('Missing ready notice');
    const claimed = host.activate(
      { activate_admission_id: ready.activationID },
      parentID,
    );
    void claimed.catch(() => undefined);
    expect(host.scheduler.isActivationPending(receipt)).toBe(false);
    expect(host.scheduler.get(receipt)?.state).toBe('starting');
    completeFirst(host);
    const peer = host.scheduler.acquire({ parentSessionID: 'ses_peer' });
    try {
      await peer.ready;
      await expect(claimed).rejects.toThrow(
        'Subagent admission no longer available',
      );
      expect(host.scheduler.get(receipt)?.state).toBe('cancelled');
      expect(host.native).toHaveBeenCalledTimes(2);
    } finally {
      peer.release();
    }
  } finally {
    await host.release();
  }
});

test('native repair delta: delayed terminal cannot settle an already delivered follow-up', async () => {
  const host = execution('crossed-stale-terminal', 2);
  try {
    await host.launch({ id: 'first' });
    const childID = host.child(1);
    host.emit('session.inbox.enqueued', 1, childID, { inboxID: 'msg_1' });
    host.emit('session.execution.started', 2, childID);
    host.emit('session.inbox.delivered', 3, childID, { inboxID: 'msg_1' });
    await host.launch({ id: 'followup', sessionID: childID });
    host.emit('session.inbox.enqueued', 4, childID, { inboxID: 'msg_2' });
    host.emit('session.inbox.delivered', 7, childID, { inboxID: 'msg_2' });
    host.emit('session.execution.succeeded', 5, childID);
    expect(host.scheduler.list(parent)).toMatchObject([
      { logicalID: 'first', state: 'completed' },
      { logicalID: 'followup', state: 'running' },
    ]);
    host.emit('session.execution.started', 6, childID);
    host.emit('session.execution.succeeded', 8, childID);
    expect(host.scheduler.list(parent)[1]?.state).toBe('completed');
  } finally {
    await host.release();
  }
});

test('native repair delta: fresh projected identity wins before its selection event', async () => {
  const host = execution('fresh-projected-identity', 1, {
    session: {
      list: async () => ({ data: [], cursor: {} }),
      get: async ({ sessionID }) => ({
        id: sessionID,
        agent: 'other',
        parentID: parent,
        location: { directory: 'fresh-projected-identity' },
        time: { busy: 5 },
      }),
    },
  });
  try {
    await host.launch({ id: 'first' });
    const sessionID = host.child(1);
    host.emit('session.agent.selected', 1, sessionID, { agent: 'fixer' });
    observeSteerableRound(host, sessionID);
    const stale = host.launch({ sessionID, agent: 'fixer' });
    void stale.catch(() => undefined);
    expect(await Promise.race([stale, tick().then(() => 'blocked')])).toBe(
      'blocked',
    );
    expect(await host.launch({ sessionID, agent: 'other' })).toMatchObject({
      output: { sessionID, status: 'running' },
    });
    expect(host.native).toHaveBeenCalledTimes(2);
  } finally {
    await host.release();
  }
});

test('native repair delta: delayed agent selection crosses a higher-sequence non-agent event', async () => {
  const read = Promise.withResolvers<Record<string, unknown>>();
  const entered = Promise.withResolvers<void>();
  const host = execution('crossed-agent-selection', 1, {
    session: {
      list: async () => ({ data: [], cursor: {} }),
      get: () => {
        entered.resolve();
        return read.promise;
      },
    },
  });
  try {
    await host.launch({ id: 'first' });
    const sessionID = host.child(1);
    observeSteerableRound(host, sessionID);
    const current = host.launch({ sessionID, agent: 'other' });
    void current.catch(() => undefined);
    await entered.promise;
    host.emit('session.agent.selected', 4, sessionID, { agent: 'other' });
    host.emit('session.agent.selected', 3, sessionID, { agent: 'fixer' });
    read.resolve({
      id: sessionID,
      parentID: parent,
      agent: 'other',
      location: { directory: 'crossed-agent-selection' },
      time: { busy: 5 },
    });
    expect(
      await Promise.race([current, tick().then(() => 'blocked')]),
    ).toMatchObject({
      output: { sessionID, status: 'running' },
    });
    expect(host.native).toHaveBeenCalledTimes(2);
  } finally {
    read.resolve({});
    await host.release();
  }
});

test('native repair delta: late correlated delivery settles a previously observed terminal once', async () => {
  const directory = 'crossed-inbox-terminal';
  const host = execution(directory, 1);
  const peer = acquireNativeAdmissionRuntime(directory, {
    defaultConcurrency: 1,
  });
  try {
    await host.launch({ id: 'first' });
    const childID = host.child(1);
    const dependent = host.launch({ id: 'second', depends_on: ['first'] });
    void dependent.catch(() => undefined);
    host.emit('session.inbox.enqueued', 1, childID, { inboxID: 'msg_1' });
    host.emit('session.execution.started', 2, childID);
    host.emit('session.execution.succeeded', 5, childID);
    peer.observeEvent(
      event('session.inbox.delivered', childID, 3, { inboxID: 'msg_other' }),
    );
    expect(host.scheduler.list(parent)[0]?.state).toBe('running');
    peer.observeEvent(
      event('session.inbox.delivered', childID, 4, { inboxID: 'msg_1' }),
    );
    peer.observeEvent(event('session.execution.succeeded', childID, 5));
    expect(host.scheduler.list(parent)[0]?.state).toBe('completed');
    expect(await dependent).toMatchObject({ output: { status: 'running' } });
    expect(host.native).toHaveBeenCalledTimes(2);
  } finally {
    await peer.release();
    await host.release();
  }
});

test.each(['handoff', 'succeeded', 'failed'] as const)(
  'native repair delta: previous Stop cannot retire a newer queue after %s',
  async (phase) => {
    const directory = `queue-watermark-${phase}`;
    const host = execution(directory, 1);
    const peer = acquireNativeAdmissionRuntime(directory, {
      defaultConcurrency: 1,
    });
    try {
      await host.launch({ id: 'occupy' }, { parentID: 'ses_occupy' });
      if (phase === 'handoff') {
        host.emit('session.execution.started', 20, parent);
        const first = host.launch({ id: 'first' });
        void first.catch(() => undefined);
        await tick();
        for (let i = 0; i < 513; i++)
          host.emit('session.execution.started', 1, `ses_noise_${i}`);
        completeFirst(host);
        await first;
      } else {
        host.emit(`session.execution.${phase}`, 20, parent);
      }
      const second = host.launch({ id: 'second' });
      const outcome = second.then(
        () => 'launched',
        () => 'cancelled',
      );
      await tick();
      peer.observeEvent(event('session.execution.interrupted', parent, 19));
      expect(
        host.scheduler.list(parent).find((x) => x.logicalID === 'second')
          ?.state,
      ).toBe('queued');
      peer.observeEvent(event('session.execution.interrupted', parent, 21));
      expect(await outcome).toBe('cancelled');
      if (phase === 'handoff')
        expect(host.scheduler.list(parent)[0]?.state).toBe('running');
    } finally {
      await peer.release();
      await host.release();
    }
  },
);

test('native repair delta: a single parent cannot starve an independent ready notice', async () => {
  const timers = createTimerHarness();
  const hung = Promise.withResolvers<'accepted'>();
  const notify = mock<NativeActivationOptions['notify']>(async (notice) =>
    notice.parentID === parent ? hung.promise : 'accepted',
  );
  const host = execution('notice-fairness', 1, {
    activation: { notify, timers },
  });
  try {
    host.scheduler.pauseAdmissions(parent);
    for (let i = 0; i < 16; i++) {
      const receipt = await queuedID(host.launch({ id: `cancelled_${i}` }));
      host.scheduler.cancel(receipt);
      await timers.advance(5_000);
    }
    const parentID = 'ses_other';
    host.scheduler.pauseAdmissions(parentID);
    await queuedID(host.launch({ id: 'ready' }, { parentID }));
    host.scheduler.resumeAdmissions(parentID);
    await tick();
    const ready = notify.mock.calls.find(
      ([notice]) => notice.parentID === parentID,
    )?.[0];
    expect(ready?.state).toBe('ready');
    if (ready?.state !== 'ready') throw new Error('Missing peer notification');
    expect(
      notify.mock.calls.filter(([notice]) => notice.parentID === parent),
    ).toHaveLength(8);
    expect(
      await host.activate(
        { activate_admission_id: ready.activationID },
        parentID,
      ),
    ).toMatchObject({ output: { status: 'running' } });
  } finally {
    hung.resolve('accepted');
    await host.release();
  }
});

test('native repair delta: a cold watermark checks current host evidence before retiring', async () => {
  const directory = 'queue-watermark-host-proof';
  let latest = { busy: 20, idle: 18 };
  const host = execution(directory, 1, {
    session: {
      list: async () => ({ data: [], cursor: {} }),
      get: async ({ sessionID }) => ({
        id: sessionID,
        outcome: 'interrupted',
        time: latest,
      }),
    },
  });
  const peer = acquireNativeAdmissionRuntime(directory, {
    defaultConcurrency: 1,
  });
  try {
    host.scheduler.pauseAdmissions(parent);
    const waiting = host.launch({ id: 'owned' });
    const outcome = waiting.then(
      () => 'launched',
      () => 'cancelled',
    );
    await tick();
    peer.observeEvent({
      ...event('session.execution.interrupted', parent, 19),
      created: 19,
    });
    await tick();
    expect(host.scheduler.list(parent)[0]?.state).toBe('queued');
    latest = { busy: 20, idle: 21 };
    peer.observeEvent({
      ...event('session.execution.interrupted', parent, 21),
      created: 21,
    });
    expect(await outcome).toBe('cancelled');
  } finally {
    await peer.release();
    await host.release();
  }
});

test.each([
  ['36758', false],
  ['56783', false],
  ['67835', false],
  ['67835', true],
] as const)(
  'R1: exact deliveries use their own terminal (%s, first fails: %s)',
  async (schedule, firstFails) => {
    const host = execution(`terminal-windows-${schedule}-${firstFails}`, 2);
    try {
      await host.launch({ id: 'first' });
      const child = host.child(1);
      host.emit('session.inbox.enqueued', 1, child, { inboxID: 'msg_1' });
      host.emit('session.execution.started', 2, child);
      await host.launch({ id: 'followup', sessionID: child });
      host.emit('session.inbox.enqueued', 4, child, { inboxID: 'msg_2' });
      const dependent = host.launch({ id: 'dependent', depends_on: ['first'] });
      void dependent.catch(() => undefined);
      const replay: Record<string, () => void> = {
        3: () =>
          host.emit('session.inbox.delivered', 3, child, { inboxID: 'msg_1' }),
        5: () =>
          host.emit(
            firstFails
              ? 'session.execution.failed'
              : 'session.execution.succeeded',
            5,
            child,
          ),
        6: () => host.emit('session.execution.started', 6, child),
        7: () =>
          host.emit('session.inbox.delivered', 7, child, { inboxID: 'msg_2' }),
        8: () =>
          host.emit(
            firstFails
              ? 'session.execution.succeeded'
              : 'session.execution.failed',
            8,
            child,
          ),
      };
      for (const seq of schedule) {
        replay[seq]?.();
        replay[seq]?.();
      }
      expect(host.scheduler.list(parent).slice(0, 2)).toMatchObject([
        { logicalID: 'first', state: firstFails ? 'error' : 'completed' },
        { logicalID: 'followup', state: firstFails ? 'completed' : 'error' },
      ]);
      if (firstFails)
        await expect(dependent).rejects.toThrow('Task prerequisite failed');
      else
        await expect(dependent).resolves.toMatchObject({
          output: { status: 'running' },
        });
      expect(host.native).toHaveBeenCalledTimes(firstFails ? 2 : 3);
      expect(host.scheduler.snapshot()).toEqual({
        active: firstFails ? 0 : 1,
        queued: 0,
      });
    } finally {
      await host.release();
    }
  },
);

test.each([
  'deleted',
  'interrupted',
  'pending current Stop',
  'pending stale Stop',
] as const)(
  'R5: a claimed ready token remains fenced through %s',
  async (scenario) => {
    const notify = accepted();
    const read = Promise.withResolvers<Record<string, unknown>>();
    const host = execution(`claim-stop-${scenario}`, 1, {
      activation: { notify },
      session: {
        list: async () => ({ data: [], cursor: {} }),
        get: () => read.promise,
      },
    });
    try {
      host.scheduler.pauseAdmissions(parent);
      const receipt = await queuedID(
        host.launch({ id: 'ready', model: 'test/model' }),
      );
      host.scheduler.resumeAdmissions(parent);
      await tick();
      const ready = notify.mock.calls[0]?.[0];
      if (ready?.state !== 'ready') throw new Error('Missing ready notice');
      const pending = scenario.startsWith('pending');
      if (pending)
        host.observeEvent({
          ...event('session.execution.interrupted', parent, 19),
          created: 19,
        });
      const run = host.activate({ activate_admission_id: ready.activationID });
      await Promise.resolve();
      await Promise.resolve();
      const outcome = run.then(
        () => 'launched',
        () => 'cancelled',
      );
      expect(host.scheduler.isActivationPending(receipt)).toBe(false);
      if (pending) {
        expect(
          await Promise.race([outcome, tick().then(() => 'waiting')]),
        ).toBe('waiting');
        read.resolve({
          id: parent,
          outcome: 'interrupted',
          time:
            scenario === 'pending stale Stop'
              ? { busy: 20, idle: 18 }
              : { busy: 17, idle: 19 },
        });
      } else {
        host.emit(
          scenario === 'deleted'
            ? 'session.deleted'
            : 'session.execution.interrupted',
          20,
          parent,
        );
      }
      const allowed = scenario === 'pending stale Stop';
      expect(await outcome).toBe(allowed ? 'launched' : 'cancelled');
      expect(host.native).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(host.scheduler.get(receipt)?.state).toBe(
        allowed ? 'running' : 'cancelled',
      );
    } finally {
      read.resolve({});
      await host.release();
    }
  },
);

test('R4: warm watermark awaits projected Stop evidence through promotion', async () => {
  const read = Promise.withResolvers<Record<string, unknown>>();
  const host = execution('warm-stop-proof', 1, {
    session: {
      list: async () => ({ data: [], cursor: {} }),
      get: () => read.promise,
    },
  });
  try {
    await host.launch({ id: 'occupy' }, { parentID: 'ses_occupy' });
    host.emit('session.execution.started', 10, parent);
    const waiting = host.launch({ id: 'new-work' });
    const outcome = waiting.then(
      () => 'launched',
      () => 'cancelled',
    );
    await tick();
    host.observeEvent({
      ...event('session.execution.interrupted', parent, 19),
      created: 19,
    });
    completeFirst(host);
    expect(await Promise.race([outcome, tick().then(() => 'waiting')])).toBe(
      'waiting',
    );
    expect(host.native).toHaveBeenCalledTimes(1);
    read.resolve({ id: parent, time: { busy: 20, idle: 19 } });
    expect(await outcome).toBe('launched');
    expect(host.native).toHaveBeenCalledTimes(2);
  } finally {
    read.resolve({});
    await host.release();
  }
});

test.each([false, true])(
  'R3: a delayed selection cannot override a conflicting projection (%s implicit)',
  async (implicit) => {
    const entered = Promise.withResolvers<void>();
    const read = Promise.withResolvers<Record<string, unknown>>();
    let reads = 0;
    const host = execution(
      `projected-selection-race-${implicit}`,
      implicit ? 2 : 1,
      {
        session: {
          list: async () => ({ data: [], cursor: {} }),
          get: async ({ sessionID }) => {
            if (!implicit || ++reads === 2) {
              entered.resolve();
              return read.promise;
            }
            return { id: sessionID, agent: 'fixer', parentID: parent };
          },
        },
      },
    );
    const abort = new AbortController();
    try {
      await host.launch({ id: 'first' });
      const sessionID = host.child(1);
      const attempt = host.launch(
        {
          sessionID,
          ...(implicit
            ? {
                id: 'resume',
                [implicitResumeIdentity]: {
                  sessionID,
                  identity: { agent: 'fixer', parentID: parent },
                },
              }
            : {}),
        },
        { signal: abort.signal },
      );
      const outcome = attempt.then(
        () => 'launched',
        (error: unknown) => String(error),
      );
      await entered.promise;
      host.emit('session.agent.selected', 5, sessionID, { agent: 'fixer' });
      read.resolve({ id: sessionID, agent: 'projected', parentID: parent });
      if (implicit) {
        expect(await outcome).toMatch(/identity changed/i);
      } else {
        expect(
          await Promise.race([outcome, tick().then(() => 'blocked')]),
        ).toBe('blocked');
        expect(host.scheduler.snapshot()).toEqual({ active: 1, queued: 1 });
      }
      abort.abort();
      await outcome;
      expect(host.native).toHaveBeenCalledTimes(1);
      expect(host.scheduler.snapshot()).toEqual({ active: 1, queued: 0 });
    } finally {
      abort.abort();
      read.resolve({});
      await host.release();
    }
  },
);

test('R1: evicted delivery proof cannot settle under later terminals or idle', async () => {
  const host = execution('expired-window-proof', 2);
  try {
    await host.launch({ id: 'old' });
    const child = host.child(1);
    host.emit('session.inbox.enqueued', 1, child, { inboxID: 'msg_1' });
    host.emit('session.execution.started', 2, child);
    host.emit('session.execution.succeeded', 4, child);
    for (let seq = 5; seq < 45; seq += 2) {
      host.emit('session.execution.started', seq, child);
      host.emit('session.execution.succeeded', seq + 1, child);
    }
    await host.launch({ id: 'current', sessionID: child });
    host.emit('session.inbox.enqueued', 45, child, { inboxID: 'msg_2' });
    host.emit('session.execution.started', 46, child);
    host.emit('session.inbox.delivered', 47, child, { inboxID: 'msg_2' });
    host.emit('session.inbox.delivered', 3, child, { inboxID: 'msg_1' });
    host.emit('session.execution.failed', 48, child);
    expect(host.scheduler.list(parent).map(({ state }) => state)).toEqual([
      'running',
      'error',
    ]);
    host.emit('session.deleted', 49, child);
    expect(host.scheduler.list(parent).map(({ state }) => state)).toEqual([
      'cancelled',
      'error',
    ]);
    expect(host.scheduler.snapshot()).toEqual({ active: 0, queued: 0 });
  } finally {
    await host.release();
  }
});

test('R4: newer projected activity does not keep submissions from the stopped round', async () => {
  const read = Promise.withResolvers<Record<string, unknown>>();
  const get = mock(() => read.promise);
  const host = execution('old-queue-at-warm-stop', 1, {
    session: { list: async () => ({ data: [], cursor: {} }), get },
  });
  try {
    host.emit('session.execution.started', 10, parent);
    host.scheduler.pauseAdmissions(parent);
    const waiting = host.launch({ id: 'old-work' });
    const outcome = waiting.then(
      () => 'launched',
      () => 'cancelled',
    );
    await tick();
    const stopAt = host.scheduler.list(parent)[0]?.createdAt;
    if (stopAt === undefined) throw new Error('Missing old work');
    const stop = {
      ...event('session.execution.interrupted', parent, 19),
      created: stopAt,
    };
    host.observeEvent(stop);
    host.observeEvent(stop);
    host.scheduler.resumeAdmissions(parent);
    expect(await Promise.race([outcome, tick().then(() => 'waiting')])).toBe(
      'waiting',
    );
    read.resolve({ id: parent, time: { busy: stopAt + 1, idle: stopAt } });
    expect(await outcome).toBe('cancelled');
    expect(host.native).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(1);
  } finally {
    read.resolve({});
    await host.release();
  }
});

test('R1: two prompts delivered in one host round share its terminal', async () => {
  const host = execution('same-window-batch', 2);
  try {
    await host.launch({ id: 'first' });
    const child = host.child(1);
    await host.launch({
      id: 'followup',
      sessionID: child,
      prompt: 'Follow up',
    });
    host.emit('session.inbox.enqueued', 1, child, { inboxID: 'msg_1' });
    host.emit('session.inbox.enqueued', 2, child, { inboxID: 'msg_2' });
    host.emit('session.execution.started', 3, child);
    host.emit('session.inbox.delivered', 4, child, { inboxID: 'msg_1' });
    host.emit('session.execution.succeeded', 6, child);
    host.emit('session.inbox.delivered', 5, child, { inboxID: 'msg_2' });
    expect(host.started[1]?.text).toBe('Follow up');
    expect(host.scheduler.list(parent).map(({ state }) => state)).toEqual([
      'completed',
      'completed',
    ]);
    expect(host.scheduler.snapshot()).toEqual({ active: 0, queued: 0 });
  } finally {
    await host.release();
  }
});

test.each([false, true])(
  'F1: a peer terminal cannot jump a FIFO boundary (%s first fails)',
  async (firstFails) => {
    const recover = mock(() => Promise.resolve(undefined));
    const host = execution(`fifo-proof-${firstFails}`, 2, { recover });
    const owner = { directory: `fifo-proof-${firstFails}` };
    const peer = { directory: owner.directory };
    try {
      await host.launch({ id: 'first' });
      const child = host.child(1);
      const emit = (type: string, seq: number, data = {}) =>
        host.observeEvent(event(type, child, seq, data), owner);
      emit('session.inbox.enqueued', 1, { inboxID: 'msg_1' });
      emit('session.execution.started', 2);
      emit('session.inbox.delivered', 3, { inboxID: 'msg_1' });
      await host.launch({ id: 'second', sessionID: child });
      const dependent = host.launch({ id: 'dependent', depends_on: ['first'] });
      void dependent.catch(() => undefined);
      const later = event(
        firstFails ? 'session.execution.succeeded' : 'session.execution.failed',
        child,
        8,
        { error: { message: 'later failure' } },
      );
      const delivery = event('session.inbox.delivered', child, 7, {
        inboxID: 'msg_2',
      });
      if (firstFails) {
        host.observeEvent(delivery, peer);
        host.observeEvent(later, peer);
      } else {
        observeTrackedAdmissionEvent(delivery, peer);
        observeTrackedAdmissionEvent(later, peer);
      }
      expect(host.scheduler.list(parent)[0]?.state).toBe('running');
      expect(host.native).toHaveBeenCalledTimes(2);
      expect(recover).not.toHaveBeenCalled();
      emit('session.inbox.enqueued', 4, { inboxID: 'msg_2' });
      emit(
        firstFails ? 'session.execution.failed' : 'session.execution.succeeded',
        5,
      );
      emit('session.execution.started', 6);
      emit('session.inbox.delivered', 7, { inboxID: 'msg_2' });
      host.observeEvent(later, owner);
      if (firstFails)
        await expect(dependent).rejects.toThrow('Task prerequisite failed');
      else
        await expect(dependent).resolves.toMatchObject({
          output: { status: 'running' },
        });
      await tick();
      expect(
        host.scheduler
          .list(parent)
          .slice(0, 2)
          .map(({ state }) => state),
      ).toEqual(firstFails ? ['error', 'completed'] : ['completed', 'error']);
      expect(host.native).toHaveBeenCalledTimes(firstFails ? 2 : 3);
      expect(recover).toHaveBeenCalledTimes(firstFails ? 0 : 1);
    } finally {
      await host.release();
    }
  },
);

test.each(['agent', 'owner', 'unchanged', 'reentrant'] as const)(
  'F4: claimed deferred resume rereads %s after Stop proof',
  async (changed) => {
    const notify = accepted();
    const stop = Promise.withResolvers<Record<string, unknown>>();
    const enteredFinalRead = Promise.withResolvers<void>();
    const obsoleteRead = Promise.withResolvers<Record<string, unknown>>();
    let holdFinalRead = false;
    let parentReads = 0;
    let identity = { agent: 'fixer', parentID: parent };
    const host = execution(`deferred-identity-${changed}`, 1, {
      activation: { notify },
      trackPublication: true,
      session: {
        list: async () => ({ data: [], cursor: {} }),
        get: async ({ sessionID }) => {
          if (sessionID === parent)
            return ++parentReads === 1
              ? stop.promise
              : { id: parent, time: { busy: 22, idle: 21 } };
          if (holdFinalRead) {
            holdFinalRead = false;
            enteredFinalRead.resolve();
            return obsoleteRead.promise;
          }
          return { id: sessionID, ...identity };
        },
      },
    });
    try {
      const sessionID = 'ses_existing';
      host.scheduler.pauseAdmissions(parent);
      const ticket = await queuedID(
        host.launch({
          sessionID,
          id: 'resume',
          model: 'test/model',
          [implicitResumeIdentity]: { sessionID, identity },
        }),
      );
      host.scheduler.resumeAdmissions(parent);
      await tick();
      const ready = notify.mock.calls[0]?.[0];
      if (ready?.state !== 'ready') throw new Error('Missing ready token');
      host.observeEvent({
        ...event('session.execution.interrupted', parent, 19),
        created: 19,
      });
      const call = host.activate({ activate_admission_id: ready.activationID });
      const outcome = call.then(
        () => 'launched',
        (error: unknown) => String(error),
      );
      expect(await Promise.race([outcome, tick().then(() => 'waiting')])).toBe(
        'waiting',
      );
      expect(host.scheduler.isActivationPending(ticket)).toBe(false);
      expect(host.drainClaimedPublications()).toBeInstanceOf(Promise);
      if (changed === 'agent') identity = { ...identity, agent: 'other' };
      if (changed === 'owner')
        identity = { ...identity, parentID: 'ses_other' };
      holdFinalRead = changed === 'reentrant';
      stop.resolve({ id: parent, time: { busy: 20, idle: 18 } });
      if (changed === 'reentrant') {
        expect(
          await Promise.race([
            enteredFinalRead.promise.then(() => 'reading'),
            tick().then(() => 'missing read'),
          ]),
        ).toBe('reading');
        host.observeEvent({
          ...event('session.execution.interrupted', parent, 21),
          created: 21,
        });
        identity = { ...identity, parentID: 'ses_other' };
        obsoleteRead.resolve({
          id: sessionID,
          agent: 'fixer',
          parentID: parent,
        });
      }
      if (changed === 'unchanged') {
        expect(await outcome).toBe('launched');
        expect(host.native).toHaveBeenCalledTimes(1);
      } else {
        expect(await outcome).toMatch(/identity changed/i);
        expect(host.native).not.toHaveBeenCalled();
        expect(host.scheduler.snapshot()).toEqual({ active: 0, queued: 0 });
      }
      expect(host.drainClaimedPublications()).toBeUndefined();
    } finally {
      stop.resolve({});
      obsoleteRead.resolve({});
      await host.release();
    }
  },
);

test('F5: late Stop cancels old guarded tickets but not the successor round', async () => {
  const notify = accepted();
  const host = execution('late-stop-mixed', 1, { activation: { notify } });
  try {
    host.scheduler.pauseAdmissions(parent);
    host.emit('session.execution.started', 10, parent);
    const older = await queuedID(host.launch({ id: 'old' }));
    const created = host.scheduler.get(older)?.createdAt;
    if (created === undefined) throw new Error('Missing old admission');
    host.emit('session.execution.started', 20, parent);
    const newer = await queuedID(host.launch({ id: 'new' }));
    host.observeEvent({
      ...event('session.execution.interrupted', parent, 19),
      created,
    });
    expect(host.scheduler.get(older)?.state).toBe('cancelled');
    expect(host.scheduler.get(newer)?.state).toBe('queued');
    host.scheduler.resumeAdmissions(parent);
    await tick();
    const ready = notify.mock.calls[0]?.[0];
    if (ready?.state !== 'ready') throw new Error('Missing successor token');
    expect(ready.admissionID).toBe(newer);
    await host.activate({ activate_admission_id: ready.activationID });
    expect(host.native).toHaveBeenCalledTimes(1);
  } finally {
    await host.release();
  }
});

test.each(['buffered', 'withheld'] as const)(
  'F3: queue-only steering cannot switch agents during a %s selection outage',
  async (scenario) => {
    let unavailable = false;
    const host = execution(`steering-outage-${scenario}`, 1, {
      session: {
        list: async () => ({ data: [], cursor: {} }),
        get: async ({ sessionID }) => {
          if (unavailable) throw new Error('Read unavailable');
          return {
            id: sessionID,
            parentID: parent,
            agent: 'other',
            location: { directory: `steering-outage-${scenario}` },
            time: { busy: 5 },
          };
        },
      },
    });
    const abort = new AbortController();
    try {
      await host.launch({ id: 'first' });
      const sessionID = host.child(1);
      observeSteerableRound(host, sessionID);
      if (scenario === 'buffered') {
        await expect(
          host.launch({ sessionID, agent: 'other' }),
        ).resolves.toBeDefined();
        host.emit('session.agent.selected', 1, sessionID, { agent: 'fixer' });
      }
      const calls = host.native.mock.calls.length;
      unavailable = true;
      const attempt = host.launch(
        { sessionID, agent: 'fixer' },
        { signal: abort.signal },
      );
      const outcome = attempt.then(
        () => 'launched',
        () => 'cancelled',
      );
      expect(await Promise.race([outcome, tick().then(() => 'queued')])).toBe(
        'queued',
      );
      expect(host.native).toHaveBeenCalledTimes(calls);
      abort.abort();
      expect(await outcome).toBe('cancelled');
      expect(host.scheduler.snapshot()).toEqual({ active: 1, queued: 0 });
    } finally {
      abort.abort();
      await host.release();
    }
  },
);

test('F6: a healthy FIFO observer can complete task_wait after its peer closes', async () => {
  const directory = 'wait-observer-takeover';
  const host = execution(directory, 1);
  const peer = acquireNativeAdmissionRuntime(directory, {
    defaultConcurrency: 1,
  });
  const ownerSource = { directory };
  const peerSource = { directory };
  try {
    host.observeStream(ownerSource);
    peer.observeStream(peerSource);
    await host.launch({ id: 'first' });
    const child = host.child(1);
    for (const item of [
      event('session.inbox.enqueued', child, 1, { inboxID: 'msg_1' }),
      event('session.execution.started', child, 2),
      event('session.inbox.delivered', child, 3, { inboxID: 'msg_1' }),
    ]) {
      host.observeEvent(item, ownerSource);
    }
    const wait = host.waitForTasks(parent, ['first']);
    void wait.catch(() => undefined);
    host.invalidate();
    expect(await Promise.race([wait, tick().then(() => 'waiting')])).toBe(
      'waiting',
    );
    peer.observeEvent(
      event('session.inbox.enqueued', child, 1, { inboxID: 'msg_1' }),
      peerSource,
    );
    peer.observeEvent(event('session.execution.started', child, 2), peerSource);
    peer.observeEvent(
      event('session.inbox.delivered', child, 3, { inboxID: 'msg_1' }),
      peerSource,
    );
    peer.observeEvent(
      event('session.execution.succeeded', child, 4),
      peerSource,
    );
    await expect(wait).resolves.toMatchObject([{ state: 'completed' }]);
    peer.invalidate();
    await expect(host.waitForTasks(parent, ['first'])).resolves.toMatchObject([
      { state: 'completed' },
    ]);
  } finally {
    await peer.release();
    await host.release();
  }
});

test.each(['fresh', 'already busy', 'preparation failed'] as const)(
  'G1: FIFO proof is binding-specific (%s)',
  async (scenario) => {
    const directory = `binding-proof-${scenario}`;
    const recover = mock(() => Promise.resolve(undefined));
    const host = execution(directory, 2, { recover });
    const origin = { directory };
    const late = { directory };
    try {
      await host.launch({ id: 'first' });
      const child = host.child(1);
      const send = (
        source: typeof origin,
        type: string,
        seq: number,
        data = {},
      ) => host.observeEvent(event(type, child, seq, data), source);
      send(origin, 'session.inbox.enqueued', 1, { inboxID: 'msg_1' });
      if (scenario === 'preparation failed') {
        send(origin, 'session.execution.started', 2);
        const failure = { error: { message: 'Preparation failed' } };
        send(origin, 'session.execution.failed', 3, failure);
        send(late, 'session.execution.failed', 3, failure);
        await tick();
        expect(host.scheduler.list(parent)[0]?.state).toBe('error');
        expect(recover).toHaveBeenCalledTimes(1);
        return;
      }
      if (scenario === 'fresh') {
        send(late, 'session.execution.started', 6);
        send(late, 'session.execution.failed', 8, {
          error: { message: 'unrelated' },
        });
        await tick();
        expect(host.scheduler.list(parent)[0]?.state).toBe('running');
        expect(recover).not.toHaveBeenCalled();
        send(origin, 'session.execution.started', 2);
        send(origin, 'session.inbox.delivered', 3, { inboxID: 'msg_1' });
        send(origin, 'session.execution.succeeded', 5);
      } else {
        send(late, 'session.inbox.delivered', 3, { inboxID: 'msg_1' });
        send(late, 'session.execution.succeeded', 5);
      }
      expect(host.scheduler.list(parent)[0]?.state).toBe('completed');
      expect(recover).not.toHaveBeenCalled();
    } finally {
      await host.release();
    }
  },
);

test('G2: an exact move chain works when the destination reaches the terminal first', async () => {
  const host = execution('chain-origin', 1);
  const from = { directory: 'chain-origin', workspaceID: 'wrk_1' };
  const middle = { directory: 'chain-middle', workspaceID: 'wrk_1' };
  const to = { directory: 'chain-dest', workspaceID: 'wrk_2' };
  try {
    await host.launch({ id: 'first' });
    const child = host.child(1);
    const dependent = host.launch({ id: 'next', depends_on: ['first'] });
    void dependent.catch(() => undefined);
    const emit = (source: typeof from, type: string, seq: number, data = {}) =>
      observeTrackedAdmissionEvent(event(type, child, seq, data), source);
    emit(from, 'session.execution.started', 1);
    emit(from, 'session.inbox.delivered', 2, { inboxID: 'msg_1' });
    emit(to, 'session.moved', 4, { location: to });
    emit(to, 'session.execution.succeeded', 5);
    expect(host.scheduler.list(parent)[0]?.state).toBe('running');
    emit(middle, 'session.moved', 3, { location: middle });
    emit(middle, 'session.moved', 4, { location: to });
    emit(from, 'session.moved', 3, { location: middle });
    expect(host.scheduler.list(parent)[0]?.state).toBe('completed');
    await expect(dependent).resolves.toMatchObject({
      output: { status: 'running' },
    });
    expect(host.native).toHaveBeenCalledTimes(2);
  } finally {
    await host.release();
  }
});

test('G3: delayed model projection updates the actual tier despite newer inbox events', async () => {
  const host = execution('delayed-model-proof', 1);
  const from = { directory: 'delayed-model-proof' };
  const to = { directory: 'model-destination' };
  host.scheduler.updateConfig({
    defaultConcurrency: 0,
    providerConcurrency: {},
    modelConcurrency: { 'p/new': 1 },
  });
  try {
    await host.launch({ id: 'first', model: 'p/old' });
    const child = host.child(1);
    observeTrackedAdmissionEvent(
      event('session.moved', child, 4, { location: to }),
      to,
    );
    observeTrackedAdmissionEvent(
      event('session.inbox.delivered', child, 5, { inboxID: 'msg_1' }),
      to,
    );
    host.observeEvent(
      event('session.model.selected', child, 3, {
        model: { providerID: 'p', id: 'new' },
      }),
      from,
    );
    const next = host.launch({ id: 'next', model: 'p/new' });
    void next.catch(() => undefined);
    expect(await Promise.race([next, tick().then(() => 'blocked')])).toBe(
      'blocked',
    );
    expect(host.scheduler.list(parent)[0]?.model).toBe('p/new');
    observeTrackedAdmissionEvent(
      event('session.model.selected', child, 6, {
        model: { providerID: 'p', id: 'current' },
      }),
      to,
    );
    host.observeEvent(
      event('session.model.selected', child, 3, {
        model: { providerID: 'p', id: 'new' },
      }),
      from,
    );
    expect(host.scheduler.list(parent)[0]?.model).toBe('p/current');
    await next;
  } finally {
    await host.release();
  }
});

test.each(['overlap', 'replacement', 'moved'] as const)(
  'G4: a stream without the binding proof cannot keep waits pinned (%s)',
  async (scenario) => {
    const directory = `observer-gap-${scenario}`;
    const host = execution(directory, 1, { requireObserverForWait: true });
    const peer = acquireNativeAdmissionRuntime(directory, {
      defaultConcurrency: 1,
    });
    const origin = { directory };
    const to = {
      directory: scenario === 'moved' ? 'closed-destination' : directory,
    };
    try {
      host.observeStream(origin);
      if (scenario === 'moved') peer.observeStream(to);
      await host.launch({ id: 'first' });
      const child = host.child(1);
      host.observeEvent(
        event('session.inbox.enqueued', child, 1, { inboxID: 'msg_1' }),
        origin,
      );
      host.observeEvent(event('session.execution.started', child, 2), origin);
      host.observeEvent(
        event('session.inbox.delivered', child, 3, { inboxID: 'msg_1' }),
        origin,
      );
      const waiting = host.waitForTasks(parent, ['first']).then(
        () => 'done',
        (err) => String(err),
      );
      if (scenario === 'moved') {
        const move = event('session.moved', child, 4, { location: to });
        host.observeEvent(move, origin);
        peer.observeEvent(move, to);
        peer.invalidate();
      } else {
        if (scenario === 'overlap') peer.observeStream(to);
        host.invalidate();
        if (scenario === 'replacement') peer.observeStream(to);
        peer.observeEvent(event('session.execution.succeeded', child, 4), to);
      }
      const inspect = (result: Promise<string>) =>
        Promise.race([result, tick().then(() => 'waiting')]);
      expect(await inspect(waiting)).toMatch(
        /native event observer unavailable/i,
      );
      const fresh = host.waitForTasks(parent, ['first']).then(
        () => 'done',
        (err) => String(err),
      );
      expect(await inspect(fresh)).toMatch(
        /native event observer unavailable/i,
      );
      const next = peer.wrap(host.native, { requireObserverForWait: true })(
        { agent: 'fixer', id: 'after', depends_on: ['first'] },
        { sessionID: parent, progress: async () => {} },
      );
      expect(
        await inspect(
          next.then(
            () => 'launched',
            (err) => String(err),
          ),
        ),
      ).toMatch(/native event observer unavailable/i);
      expect(host.scheduler.list(parent)[0]?.state).toBe('running');
      expect(host.scheduler.snapshot().active).toBe(1);
    } finally {
      await peer.release();
      await host.release();
    }
  },
);

test.each(['origin drains', 'early peer drains', 'departure lost'] as const)(
  'G4: a destination terminal waits for a provable departure (%s)',
  async (mode) => {
    const directory = `lagging-departure-${mode}`;
    const host = execution(directory, 1, { requireObserverForWait: true });
    const peer = acquireNativeAdmissionRuntime('lagging-arrival');
    const early = acquireNativeAdmissionRuntime(directory);
    const from = { directory };
    const backup = { directory };
    const to = { directory: 'lagging-arrival' };
    try {
      host.observeStream(from);
      if (mode === 'early peer drains') early.observeStream(backup);
      peer.observeStream(to);
      await host.launch({ id: 'first' });
      const child = host.child(1);
      const delivery = event('session.inbox.delivered', child, 2, {
        inboxID: 'msg_1',
      });
      host.observeEvent(delivery, from);
      const wait = host.waitForTasks(parent, ['first']);
      void wait.catch(() => undefined);
      const move = event('session.moved', child, 3, { location: to });
      if (mode === 'early peer drains') host.invalidate();
      peer.observeEvent(move, to);
      peer.observeEvent(event('session.execution.succeeded', child, 4), to);
      expect(await Promise.race([wait, tick().then(() => 'waiting')])).toBe(
        'waiting',
      );
      if (mode === 'departure lost') {
        host.invalidate();
        await expect(wait).rejects.toThrow(/observer unavailable/i);
        expect(host.scheduler.list(parent)[0]?.state).toBe('running');
      } else {
        if (mode === 'early peer drains') {
          early.observeEvent(delivery, backup);
          early.observeEvent(move, backup);
        } else host.observeEvent(move, from);
        await expect(wait).resolves.toMatchObject([{ state: 'completed' }]);
      }
    } finally {
      await early.release();
      await peer.release();
      await host.release();
    }
  },
);

test('G4: a healthy occupant can free a saturated lane without the moved child', async () => {
  const directory = 'mixed-native-coverage';
  const host = execution(directory, 2, { requireObserverForWait: true });
  const from = { directory };
  try {
    host.observeStream(from);
    await host.launch({ id: 'unavailable' });
    await host.launch({ id: 'healthy' });
    const gone = host.child(1);
    const healthy = host.child(2);
    host.observeEvent(
      event('session.moved', gone, 4, {
        location: { directory, workspaceID: 'different-workspace' },
      }),
      from,
    );
    const next = host.launch({ id: 'next' });
    void next.catch(() => undefined);
    expect(await Promise.race([next, tick().then(() => 'waiting')])).toBe(
      'waiting',
    );
    host.observeEvent(
      event('session.inbox.delivered', healthy, 3, { inboxID: 'msg_2' }),
      from,
    );
    host.observeEvent(event('session.execution.succeeded', healthy, 4), from);
    await expect(next).resolves.toMatchObject({
      output: { sessionID: host.child(3) },
    });
    await expect(host.waitForTasks(parent, ['unavailable'])).rejects.toThrow(
      /observer unavailable/i,
    );
    expect(host.scheduler.list(parent).map(({ state }) => state)).toEqual([
      'running',
      'completed',
      'running',
    ]);
  } finally {
    await host.release();
  }
});

test('G1: only the first start after exact enqueue can prove a fresh preparation failure', async () => {
  const directory = 'one-shot-preparation-proof';
  const recover = mock(() => Promise.resolve(undefined));
  const host = execution(directory, 1, { recover });
  const source = { directory };
  try {
    await host.launch({ id: 'first' });
    const child = host.child(1);
    const send = (type: string, seq: number, data = {}) =>
      host.observeEvent(event(type, child, seq, data), source);
    send('session.inbox.enqueued', 1, { inboxID: 'msg_1' });
    send('session.execution.started', 2);
    send('session.execution.succeeded', 3);
    send('session.execution.started', 4);
    send('session.execution.failed', 5, {
      error: { message: 'Later round failed' },
    });
    expect(host.scheduler.list(parent)[0]?.state).toBe('running');
    expect(recover).not.toHaveBeenCalled();
  } finally {
    await host.release();
  }
});

const idleChildTime = { created: 1, updated: 11, busy: 2, idle: 11 };

test.each(['current busy', 'another busy', 'overtaken sample'] as const)(
  'H1: a retained reservation must match the projected busy period (%s)',
  async (scenario) => {
    const directory = `steer-round-${scenario}`;
    const source = { directory };
    const host = execution(directory, 1, {
      session: {
        list: async () => ({ data: [], cursor: {} }),
        get: async ({ sessionID }) => ({
          id: sessionID,
          parentID: parent,
          agent: 'fixer',
          location: source,
          outcome: 'interrupted',
          time: {
            ...idleChildTime,
            busy: scenario === 'another busy' ? 21 : 20,
          },
        }),
      },
    });
    try {
      await host.launch({ id: 'first' });
      const child = host.child(1);
      const send = (type: string, seq: number, created: number, data = {}) =>
        host.observeEvent(
          { ...event(type, child, seq, data), created },
          source,
        );
      send('session.execution.interrupted', 1, 11);
      send('session.inbox.enqueued', 2, 19, { inboxID: 'msg_1' });
      send('session.execution.started', 3, 20);
      send('session.inbox.delivered', 4, 20, { inboxID: 'msg_1' });
      if (scenario === 'overtaken sample') {
        host.observeEvent(
          { ...event('session.execution.succeeded', child, 5), created: 21 },
          { ...source },
        );
      }
      // At cap one, ordinary admission must wait behind the running child.
      const resume = host.launch({ sessionID: child });
      void resume.catch(() => undefined);
      const result = await Promise.race([resume, tick().then(() => 'waiting')]);
      if (scenario === 'current busy') {
        expect(result).toMatchObject({ output: { status: 'running' } });
        expect(host.scheduler.list(parent)).toMatchObject([
          { logicalID: 'first', state: 'running', assignedSessionID: child },
          { state: 'running', assignedSessionID: child },
        ]);
        expect(host.native).toHaveBeenCalledTimes(2);
        expect(host.scheduler.snapshot().queued).toBe(0);
      } else {
        expect(result).toBe('waiting');
        expect(host.native).toHaveBeenCalledTimes(1);
        expect(host.scheduler.snapshot().queued).toBe(1);
      }
      expect(host.scheduler.snapshot().active).toBe(1);
    } finally {
      await host.release();
    }
  },
);

test.each([
  'named buffered',
  'implicit buffered',
  'named lost',
  'implicit lost',
] as const)(
  'H1: an idle retained reservation cannot launch an uncharged %s resume',
  async (scenario) => {
    const directory = `retained-${scenario}`;
    const from = { directory };
    const host = execution(directory, 1, {
      requireObserverForWait: true,
      session: {
        list: async () => ({ data: [], cursor: {} }),
        get: async ({ sessionID }) => ({
          id: sessionID,
          parentID: parent,
          agent: 'fixer',
          location: from,
          outcome: 'succeeded',
          time: idleChildTime,
        }),
      },
    });
    try {
      host.observeStream(from);
      await host.launch({ id: 'first' });
      const sessionID = host.child(1);
      const send = (type: string, seq: number, data = {}) =>
        host.observeEvent(
          { ...event(type, sessionID, seq, data), created: seq },
          from,
        );
      send('session.inbox.enqueued', 1, { inboxID: 'msg_1' });
      send('session.execution.started', 2);
      send('session.inbox.delivered', 3, { inboxID: 'msg_1' });
      if (scenario.endsWith('lost')) host.invalidate();
      host.scheduler.pauseAdmissions(parent);
      const resume = host.launch({
        sessionID,
        ...(scenario.startsWith('implicit')
          ? {
              [implicitResumeIdentity]: {
                sessionID,
                identity: { parentID: parent, agent: 'fixer' },
              },
            }
          : {}),
      });
      const outcome = resume.then(
        () => 'launched',
        (err) => String(err),
      );
      const inspect = () =>
        Promise.race([outcome, tick().then(() => 'waiting')]);
      if (scenario.endsWith('lost')) {
        expect(await inspect()).toMatch(/observer unavailable/i);
        expect(host.scheduler.snapshot().active).toBe(1);
      } else {
        expect(await inspect()).toBe('waiting');
        send('session.execution.succeeded', 11);
        expect(await inspect()).toBe('waiting');
        host.scheduler.resumeAdmissions(parent);
        await expect(resume).resolves.toMatchObject({
          metadata: { admission_id: expect.any(String) },
        });
        expect(host.scheduler.snapshot().active).toBe(1);
      }
      expect(host.native).toHaveBeenCalledTimes(
        scenario.endsWith('lost') ? 1 : 2,
      );
    } finally {
      await host.release();
    }
  },
);

test('H1: the post-census steering retry cannot bypass a now idle reservation', async () => {
  const sessionID = 'ses_h1_census';
  const host = execution('h1-census', 1, {
    session: {
      list: async () => ({
        data: [{ id: sessionID, parentID: parent, time: { busy: 2 } }],
        cursor: {},
      }),
      get: async () => ({
        id: sessionID,
        parentID: parent,
        agent: 'fixer',
        outcome: 'succeeded',
        time: idleChildTime,
      }),
    },
  });
  try {
    const resume = host.launch({ sessionID });
    void resume.catch(() => undefined);
    expect(await Promise.race([resume, tick().then(() => 'waiting')])).toBe(
      'waiting',
    );
    expect(host.native).not.toHaveBeenCalled();
    expect(host.scheduler.snapshot()).toEqual({ active: 1, queued: 1 });
  } finally {
    await host.release();
  }
});

test.each([
  'arrival drains',
  'arrival closes',
  'departure drains',
  'departure closes',
  'replacement',
] as const)(
  'H2: blocked waits preserve only a live, unpassed move witness (%s)',
  async (scenario) => {
    const directory = `handoff-${scenario}`;
    const from = { directory };
    const to = { directory, workspaceID: 'workspace-destination' };
    const host = execution(directory, 1, { requireObserverForWait: true });
    const peer = acquireNativeAdmissionRuntime(directory);
    const replacement = acquireNativeAdmissionRuntime(directory);
    try {
      host.observeStream(from);
      peer.observeStream(to);
      await host.launch({ id: 'first' });
      const child = host.child(1);
      const sendDelivery = () =>
        host.observeEvent(
          event('session.inbox.delivered', child, 2, { inboxID: 'msg_1' }),
          from,
        );
      const move = event('session.moved', child, 3, { location: to });
      const success = event('session.execution.succeeded', child, 4);
      const wait = host.waitForTasks(parent, ['first']);
      const next = host.launch({ id: 'next', depends_on: ['first'] });
      const outcomes = [wait, next].map((pending) =>
        pending.then(
          () => 'done',
          (err) => String(err),
        ),
      );
      const inspect = () =>
        Promise.all(
          outcomes.map((pending) =>
            Promise.race([pending, tick().then(() => 'waiting')]),
          ),
        );
      expect(await inspect()).toEqual(['waiting', 'waiting']);
      const arrivalFirst = scenario.startsWith('arrival');
      if (arrivalFirst) {
        peer.observeEvent(move, to);
        peer.observeEvent(success, to);
      } else {
        sendDelivery();
        host.observeEvent(move, from);
      }
      expect(await inspect()).toEqual(['waiting', 'waiting']);
      if (scenario.endsWith('drains')) {
        if (arrivalFirst) {
          sendDelivery();
          host.observeEvent(move, from);
        } else {
          peer.observeEvent(move, to);
          peer.observeEvent(success, to);
        }
        await expect(wait).resolves.toMatchObject([{ state: 'completed' }]);
        await expect(next).resolves.toMatchObject({
          output: { status: 'running' },
        });
        expect(host.native).toHaveBeenCalledTimes(2);
      } else {
        if (scenario === 'replacement') replacement.observeStream({ ...to });
        if (arrivalFirst) host.invalidate();
        else peer.invalidate();
        expect(await inspect()).toEqual([
          expect.stringMatching(/observer unavailable/i),
          expect.stringMatching(/observer unavailable/i),
        ]);
        expect(host.scheduler.list(parent)[0]?.state).toBe('running');
        expect(host.scheduler.snapshot().active).toBe(1);
        expect(host.native).toHaveBeenCalledTimes(1);
      }
    } finally {
      await replacement.release();
      await peer.release();
      await host.release();
    }
  },
);

test.each(['idle', 'busy', 'busy lost', 'unknown'] as const)(
  'I1: attribute preparation failure only to the proven idle resume (%s)',
  async (state) => {
    const directory = `prep-resume-${state}`;
    const source = { directory };
    const sessionID = `ses_previous_${state}`;
    const recovery = mock(() => Promise.resolve(undefined));
    const host = execution(directory, 1, {
      recover: recovery,
      requireObserverForWait: true,
      session: {
        list: async () => ({ data: [], cursor: {} }),
        get: async () => ({
          id: sessionID,
          parentID: parent,
          agent: 'fixer',
          location: source,
          ...(state === 'idle'
            ? { outcome: 'interrupted', time: idleChildTime }
            : {}),
          ...(state.startsWith('busy')
            ? { outcome: 'interrupted', time: { ...idleChildTime, busy: 12 } }
            : {}),
        }),
      },
    });
    try {
      host.observeStream(source);
      await host.launch({ id: 'resume', sessionID });
      const send = (type: string, seq: number, data = {}) =>
        host.observeEvent(
          { ...event(type, sessionID, seq, data), created: seq },
          source,
        );
      const wait = host.waitForTasks(parent, ['resume']);
      const next = host.launch({ id: 'after', depends_on: ['resume'] });
      const outcome = (pending: Promise<unknown>) =>
        pending.then(
          (value) => value,
          (err) => String(err),
        );
      const waited = outcome(wait);
      const launched = outcome(next);
      if (state.startsWith('busy')) send('session.execution.started', 12);
      send('session.inbox.enqueued', 13, { inboxID: 'msg_1' });
      if (!state.startsWith('busy')) send('session.execution.started', 14);
      send('session.execution.failed', 15, {
        error: { message: 'Preparation failed' },
      });
      const inspect = (pending: Promise<unknown>) =>
        Promise.race([pending, tick().then(() => 'waiting')]);
      if (state === 'idle') {
        expect(await inspect(waited)).toMatch(/prerequisite failed/i);
        expect(host.scheduler.list(parent)[0]?.state).toBe('error');
        expect(await inspect(launched)).toMatch(/prerequisite failed/i);
        expect(recovery).toHaveBeenCalledTimes(1);
      } else if (state.startsWith('busy')) {
        const fresh = host.waitForTasks(parent, ['resume']);
        const freshOutcome = outcome(fresh);
        expect(await inspect(waited)).toBe('waiting');
        expect(await inspect(freshOutcome)).toBe('waiting');
        expect(await inspect(launched)).toBe('waiting');
        expect(host.scheduler.snapshot().active).toBe(1);
        expect(host.native).toHaveBeenCalledTimes(1);
        expect(recovery).not.toHaveBeenCalled();
        if (state === 'busy lost') {
          host.invalidate();
          expect(await inspect(waited)).toMatch(/observer unavailable/i);
          expect(await inspect(freshOutcome)).toMatch(/observer unavailable/i);
          expect(await inspect(launched)).toMatch(/observer unavailable/i);
          expect(host.scheduler.snapshot().active).toBe(1);
          return;
        }
        send('session.execution.started', 16);
        expect(await inspect(waited)).toBe('waiting');
        send('session.inbox.delivered', 17, { inboxID: 'msg_1' });
        send('session.execution.succeeded', 18);
        await expect(wait).resolves.toMatchObject([{ state: 'completed' }]);
        await expect(fresh).resolves.toMatchObject([{ state: 'completed' }]);
        await expect(next).resolves.toMatchObject({
          output: { status: 'running' },
        });
        expect(recovery).not.toHaveBeenCalled();
      } else {
        expect(await inspect(waited)).toMatch(/observer unavailable/i);
        expect(await inspect(launched)).toMatch(/observer unavailable/i);
        expect(host.scheduler.snapshot().active).toBe(1);
        expect(recovery).not.toHaveBeenCalled();
        send('session.execution.started', 16);
        send('session.inbox.delivered', 17, { inboxID: 'msg_1' });
        send('session.execution.succeeded', 18);
        await expect(
          host.waitForTasks(parent, ['resume']),
        ).resolves.toMatchObject([{ state: 'completed' }]);
      }
    } finally {
      await host.release();
    }
  },
);

function watchDependent(host: ReturnType<typeof execution>) {
  const observe = (pending: Promise<unknown>) => {
    const outcome = pending.catch((err) => String(err));
    return () => Promise.race([outcome, tick().then(() => 'waiting')]);
  };
  const wait = () => host.waitForTasks(parent, ['first']);
  const original = wait();
  const dependent = host.launch({ id: 'next', depends_on: ['first'] });
  const originalState = observe(original);
  const dependentState = observe(dependent);
  return {
    wait: () => observe(wait())(),
    inspect: () => Promise.all([originalState(), dependentState()]),
    async completed() {
      await expect(original).resolves.toMatchObject([{ state: 'completed' }]);
      await expect(dependent).resolves.toMatchObject({
        output: { status: 'running' },
      });
    },
  };
}

test.each(['drains', 'passes delivery', 'closes'] as const)(
  'I1: a later peer needs its own continuous enqueue evidence (%s)',
  async (scenario) => {
    const directory = `late-enqueue-${scenario}`;
    const from = { directory };
    const to = { directory };
    const host = execution(directory, 1, { requireObserverForWait: true });
    const peer = acquireNativeAdmissionRuntime(directory);
    try {
      host.observeStream(from);
      await host.launch({ id: 'first' });
      const child = host.child(1);
      const pending = watchDependent(host);
      peer.observeStream(to);
      const enqueue = event('session.inbox.enqueued', child, 1, {
        inboxID: 'msg_1',
      });
      const start = event('session.execution.started', child, 2);
      const delivery = event('session.inbox.delivered', child, 3, {
        inboxID: 'msg_1',
      });
      const success = event('session.execution.succeeded', child, 4);
      host.observeEvent(enqueue, from);
      peer.observeEvent(enqueue, to);
      expect(await pending.inspect()).toEqual(['waiting', 'waiting']);
      if (scenario === 'passes delivery') {
        host.observeEvent(start, from);
        host.observeEvent(delivery, from);
        peer.observeEvent(start, to);
        peer.observeEvent(success, to);
      }
      host.invalidate();
      if (scenario === 'closes') peer.invalidate();
      if (scenario !== 'drains') {
        expect(await pending.inspect()).toEqual([
          expect.stringMatching(/observer unavailable/i),
          expect.stringMatching(/observer unavailable/i),
        ]);
        expect(await pending.wait()).toMatch(/observer unavailable/i);
        expect(host.scheduler.snapshot().active).toBe(1);
        expect(host.native).toHaveBeenCalledTimes(1);
        return;
      }
      expect(await pending.inspect()).toEqual(['waiting', 'waiting']);
      expect(await pending.wait()).toBe('waiting');
      peer.observeEvent(start, to);
      expect(await pending.inspect()).toEqual(['waiting', 'waiting']);
      peer.observeEvent(delivery, to);
      peer.observeEvent(success, to);
      await pending.completed();
    } finally {
      await peer.release();
      await host.release();
    }
  },
);

test('I2: an exact-scope move preserves the continuous delivery and terminal', async () => {
  const directory = 'move-same-scope';
  const scope = { directory };
  const host = execution(directory, 1, { requireObserverForWait: true });
  try {
    host.observeStream(scope);
    await host.launch({ id: 'first' });
    const child = host.child(1);
    const pending = watchDependent(host);
    host.observeEvent(event('session.execution.started', child, 2), scope);
    host.observeEvent(
      event('session.inbox.delivered', child, 3, { inboxID: 'msg_1' }),
      scope,
    );
    host.observeEvent(
      event('session.moved', child, 4, { location: { ...scope } }),
      scope,
    );
    expect(await pending.inspect()).toEqual(['waiting', 'waiting']);
    expect(await pending.wait()).toBe('waiting');
    host.observeEvent(event('session.execution.succeeded', child, 5), scope);
    expect(host.scheduler.list(parent)[0]?.state).toBe('completed');
    await pending.completed();
  } finally {
    await host.release();
  }
});

test.each(['departure first', 'arrival first'] as const)(
  'I2: a second move can drain a bounded provisional chain (%s)',
  async (order) => {
    for (const lost of [false, true]) {
      const directory = `move-chain-${order}-${lost}`;
      const a = { directory };
      const b = { directory, workspaceID: 'middle' };
      const c = { directory, workspaceID: 'destination' };
      const host = execution(directory, 1, { requireObserverForWait: true });
      const middle = acquireNativeAdmissionRuntime(directory);
      const dest = acquireNativeAdmissionRuntime(directory);
      try {
        host.observeStream(a);
        middle.observeStream(b);
        dest.observeStream(c);
        await host.launch({ id: 'first' });
        const child = host.child(1);
        const ab = event('session.moved', child, 3, { location: b });
        const bc = event('session.moved', child, 4, { location: c });
        const success = event('session.execution.succeeded', child, 5);
        host.observeEvent(
          event('session.inbox.delivered', child, 2, { inboxID: 'msg_1' }),
          a,
        );
        const pending = watchDependent(host);
        if (order === 'arrival first') {
          dest.observeEvent(bc, c);
          dest.observeEvent(success, c);
        }
        middle.observeEvent(ab, b);
        middle.observeEvent(bc, b);
        expect(await pending.inspect()).toEqual(['waiting', 'waiting']);
        expect(await pending.wait()).toBe('waiting');
        expect(host.scheduler.snapshot().active).toBe(1);
        expect(host.native).toHaveBeenCalledTimes(1);
        if (lost) {
          host.invalidate();
          expect(await pending.inspect()).toEqual([
            expect.stringMatching(/observer unavailable/i),
            expect.stringMatching(/observer unavailable/i),
          ]);
          expect(await pending.wait()).toMatch(/observer unavailable/i);
          expect(host.scheduler.snapshot().active).toBe(1);
          expect(host.native).toHaveBeenCalledTimes(1);
        } else {
          host.observeEvent(ab, a);
          if (order === 'departure first') {
            dest.observeEvent(bc, c);
            dest.observeEvent(success, c);
          }
          await pending.completed();
        }
      } finally {
        await dest.release();
        await middle.release();
        await host.release();
      }
    }
  },
);

test.each([
  'named rollover',
  'implicit rollover',
  'same run',
  'refused',
  'aborted',
  'wrong child',
  'handoff error',
] as const)(
  'I5: one charged slot covers native permission and independent prompt outcomes (%s)',
  async (scenario) => {
    const directory = `hold-steering-${scenario}`;
    const source = { directory };
    const approval = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const signal = new AbortController();
    let busy = 3;
    let agent = 'fixer';
    const session = {
      list: async () => ({ data: [], cursor: {} }),
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        parentID: parent,
        agent,
        location: source,
        time: { busy },
      }),
    };
    const host = execution(directory, 1, { session });
    try {
      host.observeStream(source);
      await host.launch({ id: 'first' });
      const child = host.child(1);
      const send = (type: string, seq: number, data = {}) =>
        host.observeEvent(
          { ...event(type, child, seq, data), created: seq },
          source,
        );
      send('session.inbox.enqueued', 2, { inboxID: 'msg_1' });
      send('session.execution.started', 3);
      send('session.inbox.delivered', 4, { inboxID: 'msg_1' });
      const native = mock(async (input: unknown, rawContext: unknown) => {
        expect(input).toMatchObject({ sessionID: child, agent: 'fixer' });
        entered.resolve();
        await approval.promise;
        if (scenario === 'refused') throw new Error('Native permission denied');
        const context = rawContext as {
          signal: AbortSignal;
          progress(update: object): Promise<void>;
        };
        context.signal.throwIfAborted();
        if (agent !== 'fixer') {
          // The pinned host evaluates permission before reading/switching.
          agent = 'fixer';
          send('session.agent.selected', 7, { agent });
        }
        await context.progress({
          sessionID: scenario === 'wrong child' ? 'ses_wrong' : child,
        });
        host.capturePrompt({ sessionID: child, messageID: 'msg_held' });
        if (scenario === 'handoff error')
          throw new Error('Native job publication failed');
        send('session.inbox.enqueued', 8, { inboxID: 'msg_held' });
        if (scenario !== 'same run') {
          busy = 9;
          send('session.execution.started', 9);
        }
        send('session.inbox.delivered', 10, { inboxID: 'msg_held' });
        return { output: { sessionID: child, status: 'running' } };
      });
      const followup = host.wrap(native, { session, scope: source })(
        {
          agent: 'fixer',
          description: 'Continue',
          prompt: 'Follow up',
          sessionID: child,
        },
        {
          sessionID: parent,
          signal: signal.signal,
          progress: async () => {},
          ...(scenario === 'implicit rollover'
            ? {
                [implicitResumeIdentity]: {
                  sessionID: child,
                  identity: { parentID: parent, agent },
                },
              }
            : {}),
        },
      );
      void followup.catch(() => undefined);
      await entered.promise;
      if (scenario === 'implicit rollover') {
        agent = 'other';
        send('session.agent.selected', 5, { agent });
      }
      if (scenario !== 'same run') {
        send(
          scenario === 'implicit rollover'
            ? 'session.execution.interrupted'
            : 'session.execution.succeeded',
          6,
        );
        expect(host.scheduler.list(parent)[0]?.state).toBe(
          scenario === 'implicit rollover' ? 'cancelled' : 'completed',
        );
      }
      const next = host.launch({ id: 'next' });
      void next.catch(() => undefined);
      const inspect = () => Promise.race([next, tick().then(() => 'waiting')]);
      try {
        expect(await inspect()).toBe('waiting');
        expect(host.scheduler.snapshot()).toMatchObject({
          active: 1,
          queued: 1,
        });
      } finally {
        if (scenario === 'aborted') signal.abort(new Error('Caller aborted'));
        approval.resolve();
      }
      if (
        scenario === 'refused' ||
        scenario === 'aborted' ||
        scenario === 'wrong child'
      ) {
        await expect(followup).rejects.toThrow(
          scenario === 'refused'
            ? /permission denied/i
            : scenario === 'aborted'
              ? /caller aborted/i
              : /session ID|child/i,
        );
        await expect(next).resolves.toMatchObject({
          output: { sessionID: host.child(2) },
        });
        return;
      }
      let heldID: string;
      if (scenario === 'handoff error') {
        await expect(followup).rejects.toThrow('Native job publication failed');
        expect(await inspect()).toBe('waiting');
        const held = host.scheduler.list(parent)[1];
        if (!held) throw new Error('Missing held admission');
        heldID = held.id;
        send('session.inbox.enqueued', 8, { inboxID: 'msg_held' });
        send('session.execution.started', 9);
        send('session.inbox.delivered', 10, { inboxID: 'msg_held' });
      } else {
        const held = (await followup) as { metadata: { admission_id: string } };
        heldID = held.metadata.admission_id;
      }
      expect(host.scheduler.get(heldID)).toMatchObject({
        state: 'running',
        assignedSessionID: child,
      });
      expect(await inspect()).toBe('waiting');
      send('session.execution.succeeded', 11);
      await expect(host.waitForTasks(parent, [heldID])).resolves.toMatchObject([
        { state: 'completed' },
      ]);
      await expect(next).resolves.toMatchObject({
        output: { sessionID: host.child(2) },
      });
      expect(host.scheduler.list(parent)[0]?.state).toBe(
        scenario === 'implicit rollover' ? 'cancelled' : 'completed',
      );
      expect(agent).toBe('fixer');
    } finally {
      approval.resolve();
      await host.release();
    }
  },
);

test('I5: an unsupported hold falls back to ordinary admission', async () => {
  const directory = 'hold-unavailable';
  const host = execution(directory, 1, {
    session: {
      list: async () => ({ data: [], cursor: {} }),
      get: async ({ sessionID }) => ({
        id: sessionID,
        parentID: parent,
        agent: 'fixer',
        location: { directory },
        time: { busy: 5 },
      }),
    },
  });
  const hold = spyOn(host.scheduler, 'tryHoldReservation').mockReturnValue(
    undefined,
  );
  try {
    await host.launch({ id: 'first' });
    const child = host.child(1);
    observeSteerableRound(host, child);
    const followup = host.launch({ sessionID: child });
    void followup.catch(() => undefined);
    expect(await Promise.race([followup, tick().then(() => 'waiting')])).toBe(
      'waiting',
    );
    expect(hold).toHaveBeenCalledWith(
      host.scheduler.list(parent)[0]?.id,
      child,
    );
    host.emit('session.execution.succeeded', 7, child);
    await expect(followup).resolves.toMatchObject({
      output: { sessionID: child },
      metadata: { admission_id: expect.any(String) },
    });
  } finally {
    hold.mockRestore();
    await host.release();
  }
});

test.each(['missing', 'captured'] as const)(
  'J1: held prompt coverage follows handoff (%s)',
  async (capture) => {
    const directory = `held-prompt-${capture}`;
    const source = { directory };
    const entered = Promise.withResolvers<void>();
    const returnFromHost = Promise.withResolvers<void>();
    const waitForIdle = mock(async () => {});
    const session = {
      list: async () => ({ data: [], cursor: {} }),
      wait: waitForIdle,
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        parentID: parent,
        agent: 'fixer',
        location: source,
        time: { busy: 2 },
      }),
    };
    const host = execution(directory, 1, {
      session,
      requireObserverForWait: true,
    });
    const { task_wait } = createTaskWaitTool({
      scheduler: { waitForTasks: host.waitForTasks },
      shouldManageSession: (id) => id === parent,
    });
    const wait = (id: string) =>
      task_wait.execute(
        { ids: [id] },
        {
          sessionID: parent,
          messageID: 'message',
          agent: 'orchestrator',
          directory,
          worktree: directory,
          abort: new AbortController().signal,
          metadata: () => {},
          ask: async () => {},
        },
      );
    const monitor = (pending: Promise<unknown>) => {
      const outcome = pending.catch((err) => String(err));
      return () => Promise.race([outcome, tick().then(() => 'waiting')]);
    };
    try {
      host.observeStream(source);
      await host.launch({ id: 'first' });
      const child = host.child(1);
      const send = (type: string, seq: number, data = {}) =>
        host.observeEvent(
          { ...event(type, child, seq, data), created: seq },
          source,
        );
      send('session.inbox.enqueued', 1, { inboxID: 'msg_1' });
      send('session.execution.started', 2);
      send('session.inbox.delivered', 3, { inboxID: 'msg_1' });
      const followup = host.wrap(
        async (_args, rawContext) => {
          const context = rawContext as {
            progress(update: object): Promise<void>;
          };
          await context.progress({ sessionID: child });
          entered.resolve();
          await returnFromHost.promise;
          if (capture === 'captured')
            host.capturePrompt({ sessionID: child, messageID: 'msg_held' });
          return { output: { status: 'running', sessionID: child } };
        },
        { session },
      )(
        {
          agent: 'fixer',
          sessionID: child,
          description: 'Continue',
          prompt: 'Follow up',
        },
        { sessionID: parent, progress: async () => {} },
      );
      void followup.catch(entered.reject);
      await entered.promise;
      const held = host.scheduler.list(parent)[1];
      if (!held) throw new Error('Missing held admission');
      const original = wait(held.id);
      const dependent = host.launch({ id: 'dependent', depends_on: [held.id] });
      const capacity = host.launch({ id: 'capacity' });
      const watches = [original, dependent, capacity].map(monitor);
      const inspect = () => Promise.all(watches.map((watch) => watch()));
      expect(await inspect()).toEqual(['waiting', 'waiting', 'waiting']);
      returnFromHost.resolve();
      await expect(followup).resolves.toMatchObject({
        output: { status: 'running', sessionID: child },
        metadata: { admission_id: held.id },
      });
      const fresh = wait(held.id);
      const freshState = monitor(fresh);
      if (capture === 'missing') {
        expect(await inspect()).toEqual([
          expect.stringMatching(/observer unavailable/i),
          expect.stringMatching(/observer unavailable/i),
          expect.stringMatching(/observer unavailable/i),
        ]);
        expect(await freshState()).toMatch(/observer unavailable/i);
        expect(host.scheduler.get(held.id)?.observationError).toEqual(
          expect.any(String),
        );
      } else {
        expect(await inspect()).toEqual(['waiting', 'waiting', 'waiting']);
        expect(await freshState()).toBe('waiting');
      }
      send('session.execution.succeeded', 4);
      await expect(wait('first')).resolves.toEqual(
        expect.stringContaining(child),
      );
      expect(host.scheduler.snapshot().active).toBe(1);
      send('session.inbox.enqueued', 5, { inboxID: 'msg_held' });
      send('session.execution.started', 6);
      send('session.inbox.delivered', 7, { inboxID: 'msg_held' });
      send('session.execution.succeeded', 8);
      if (capture === 'missing') {
        expect(await monitor(wait(held.id))()).toMatch(/observer unavailable/i);
        expect(host.scheduler.get(held.id)?.state).toBe('running');
        expect(host.scheduler.snapshot().active).toBe(1);
        expect(host.native).toHaveBeenCalledTimes(1);
      } else {
        await expect(original).resolves.toEqual(expect.stringContaining(child));
        await expect(fresh).resolves.toEqual(expect.stringContaining(child));
        // Which of the two waiting admissions takes the slot is not the contract.
        expect(host.scheduler.get(held.id)?.state).toBe('completed');
        expect(host.native).toHaveBeenCalledTimes(2);
      }
      expect(waitForIdle).not.toHaveBeenCalled();
    } finally {
      returnFromHost.resolve();
      await host.release();
    }
  },
);

async function withMoveWitnesses(
  name: string,
  scenario: (fixture: {
    pending: ReturnType<typeof watchDependent>;
    pulls: ReadonlyArray<ReadonlyArray<() => void>>;
    loseMiddle(): void;
    passFirstEdge(): void;
    replaceMiddle(): void;
    host: ReturnType<typeof execution>;
  }) => Promise<void>,
) {
  const directory = `move-witness-${name}`;
  const a = { directory };
  const b = { directory, workspaceID: 'middle' };
  const c = { directory, workspaceID: 'destination' };
  const host = execution(directory, 1, { requireObserverForWait: true });
  const middle = acquireNativeAdmissionRuntime(directory);
  const destination = acquireNativeAdmissionRuntime(directory);
  const replacement = acquireNativeAdmissionRuntime(directory);
  try {
    host.observeStream(a);
    middle.observeStream(b);
    destination.observeStream(c);
    await host.launch({ id: 'first' });
    const child = host.child(1);
    const ab = event('session.moved', child, 3, { location: b });
    const bc = event('session.moved', child, 4, { location: c });
    const pulls = [
      [
        () =>
          host.observeEvent(
            event('session.inbox.delivered', child, 2, { inboxID: 'msg_1' }),
            a,
          ),
        () => host.observeEvent(ab, a),
      ],
      [() => middle.observeEvent(ab, b), () => middle.observeEvent(bc, b)],
      [
        () => destination.observeEvent(bc, c),
        () =>
          destination.observeEvent(
            event('session.execution.succeeded', child, 5),
            c,
          ),
      ],
    ];
    await scenario({
      pending: watchDependent(host),
      pulls,
      loseMiddle: () => middle.invalidate(),
      passFirstEdge: () => middle.observeEvent(bc, b),
      replaceMiddle: () => replacement.observeStream({ ...b }),
      host,
    });
  } finally {
    await replacement.release();
    await destination.release();
    await middle.release();
    await host.release();
  }
}

function* movePullOrders(prefix = '', remaining = 'AABBCC'): Generator<string> {
  if (!remaining) yield prefix;
  for (const feed of new Set(remaining))
    yield* movePullOrders(prefix + feed, remaining.replace(feed, ''));
}

test('J2: waits survive all FIFO pull orders of the two-move chain', async () => {
  for (const order of movePullOrders()) {
    await withMoveWitnesses(order, async ({ pending, pulls, host }) => {
      const offsets = [0, 0, 0];
      for (const [index, feed] of [...order].entries()) {
        const source = 'ABC'.indexOf(feed);
        const pull = pulls[source]?.[offsets[source] ?? 0];
        if (!pull) throw new Error(`Invalid pull order: ${order}`);
        offsets[source] = (offsets[source] ?? 0) + 1;
        pull();
        if (index + 1 < order.length) {
          const at = order.slice(0, index + 1);
          expect({ at, waits: await pending.inspect() }).toEqual({
            at,
            waits: ['waiting', 'waiting'],
          });
          expect(await pending.wait()).toBe('waiting');
          expect(host.scheduler.snapshot().active).toBe(1);
          expect(host.native).toHaveBeenCalledTimes(1);
        }
      }
      expect(host.scheduler.list(parent)[0]?.state).toBe('completed');
      await pending.completed();
      expect(host.native).toHaveBeenCalledTimes(2);
    });
  }
});

test.each([
  'closes',
  'passes arrival',
  'closes after arrival',
  'late after departure',
  'late after arrival',
] as const)(
  'J2: the intermediate feed cannot supply a missing edge (%s)',
  async (mode) => {
    await withMoveWitnesses(
      mode,
      async ({
        pending,
        pulls,
        loseMiddle,
        passFirstEdge,
        replaceMiddle,
        host,
      }) => {
        if (mode === 'late after arrival') {
          pulls[1]?.[0]?.();
          replaceMiddle();
        }
        for (const pull of pulls[0] ?? []) pull();
        if (mode === 'late after departure') replaceMiddle();
        for (const pull of pulls[2] ?? []) pull();
        expect(await pending.inspect()).toEqual(['waiting', 'waiting']);
        if (mode === 'closes after arrival') {
          pulls[1]?.[0]?.();
          expect(await pending.inspect()).toEqual(['waiting', 'waiting']);
        }
        if (mode === 'passes arrival') passFirstEdge();
        else loseMiddle();
        expect(await pending.inspect()).toEqual([
          expect.stringMatching(/observer unavailable/i),
          expect.stringMatching(/observer unavailable/i),
        ]);
        expect(await pending.wait()).toMatch(/observer unavailable/i);
        expect(host.scheduler.list(parent)[0]?.state).toBe('running');
        expect(host.scheduler.snapshot().active).toBe(1);
        expect(host.native).toHaveBeenCalledTimes(1);
      },
    );
  },
);

test.each([
  'direct overlap',
  'direct non-overlap',
  'intermediate overlap',
  'intermediate non-overlap',
  'direct late first feed',
  'intermediate late first feed',
  'direct healthy delayed feed',
  'intermediate healthy delayed feed',
] as const)('K1: silent unconfirmed move coverage (%s)', async (mode) => {
  const directory = `unconfirmed-${mode}`;
  const a = { directory };
  const b = { directory, workspaceID: 'middle' };
  const c = { directory, workspaceID: 'destination' };
  const host = execution(directory, 1, { requireObserverForWait: true });
  const middle = acquireNativeAdmissionRuntime(`${directory}/middle`);
  const dest = acquireNativeAdmissionRuntime(`${directory}/dest`);
  const nextFeed = acquireNativeAdmissionRuntime(`${directory}/replacement`);
  const replacement = { ...b };
  const intermediate = mode.startsWith('intermediate');
  const healthy = mode.endsWith('healthy delayed feed');
  try {
    host.observeStream(a);
    if (!mode.endsWith('late first feed')) middle.observeStream(b);
    if (intermediate) dest.observeStream(c);
    await host.launch({ id: 'first' });
    const child = host.child(1);
    const ab = event('session.moved', child, 3, { location: b });
    const bc = event('session.moved', child, 4, { location: c });
    const terminal = event('session.execution.succeeded', child, 5);
    const pending = watchDependent(host);
    const capacity = host.launch({ id: 'capacity' });
    const capacityOutcome = capacity.catch((error) => String(error));
    expect(await pending.inspect()).toEqual(['waiting', 'waiting']);
    expect(
      await Promise.race([capacityOutcome, tick().then(() => 'waiting')]),
    ).toBe('waiting');
    if (healthy) nextFeed.observeStream(replacement);
    // Publication stays separate from pulling: only observers registered at
    // publication get a delivery. The plugin has no access to this buffer.
    const publishedToReplacement = healthy
      ? [ab, intermediate ? bc : terminal]
      : [];
    if (mode.endsWith('non-overlap')) middle.invalidate();
    if (!healthy) nextFeed.observeStream(replacement);
    host.observeEvent(
      event('session.inbox.delivered', child, 2, { inboxID: 'msg_1' }),
      a,
    );
    host.observeEvent(ab, a);
    if (intermediate) {
      dest.observeEvent(bc, c);
      dest.observeEvent(terminal, c);
    }
    if (mode.endsWith(' overlap') || healthy) {
      expect(await pending.inspect()).toEqual(['waiting', 'waiting']);
      middle.invalidate();
    }
    expect(await pending.inspect()).toEqual([
      expect.stringMatching(/observer unavailable/i),
      expect.stringMatching(/observer unavailable/i),
    ]);
    expect(await pending.wait()).toMatch(/observer unavailable/i);
    expect(
      await Promise.race([capacityOutcome, tick().then(() => 'waiting')]),
    ).toMatch(/observer unavailable/i);
    expect(host.scheduler.list(parent)[0]?.state).toBe('running');
    expect(host.scheduler.snapshot().active).toBe(1);
    expect(host.native).toHaveBeenCalledTimes(1);
    for (const receipt of publishedToReplacement)
      nextFeed.observeEvent(receipt, replacement);
    if (healthy) {
      await expect(host.waitForTasks(parent, ['first'])).resolves.toMatchObject(
        [{ state: 'completed' }],
      );
      expect(host.native).toHaveBeenCalledTimes(1);
      await expect(
        host.launch({ id: 'retry', depends_on: ['first'] }),
      ).resolves.toMatchObject({ output: { status: 'running' } });
      expect(host.native).toHaveBeenCalledTimes(2);
    } else expect(host.scheduler.snapshot().active).toBe(1);
  } finally {
    await nextFeed.release();
    await dest.release();
    await middle.release();
    await host.release();
  }
});

test.each([
  'return',
  'onward',
  'return without proof',
  'onward without proof',
] as const)(
  'K2: execution proof crosses a source interval boundary (%s)',
  async (mode) => {
    const directory = `source-interval-${mode}`;
    const a = { directory };
    const b = { directory, workspaceID: 'middle' };
    const c = mode.startsWith('return')
      ? a
      : { directory, workspaceID: 'destination' };
    const host = execution(directory, 1, { requireObserverForWait: true });
    const middle = acquireNativeAdmissionRuntime(directory);
    const dest = acquireNativeAdmissionRuntime(directory);
    try {
      host.observeStream(a);
      middle.observeStream(b);
      if (c !== a) dest.observeStream(c);
      await host.launch({ id: 'first' });
      const child = host.child(1);
      const send = (type: string, seq: number, data = {}) =>
        host.observeEvent(event(type, child, seq, data), a);
      send('session.inbox.enqueued', 1, { inboxID: 'msg_1' });
      send('session.execution.started', 2);
      send('session.inbox.delivered', 3, { inboxID: 'msg_1' });
      const pending = watchDependent(host);
      const ab = event('session.moved', child, 4, { location: b });
      const onward = event('session.moved', child, 5, { location: c });
      host.observeEvent(ab, a);
      middle.observeEvent(ab, b);
      expect(await pending.inspect()).toEqual(['waiting', 'waiting']);
      const receiver = c === a ? host : dest;
      receiver.observeEvent(onward, c);
      receiver.observeEvent(event('session.execution.succeeded', child, 6), c);
      expect(await pending.inspect()).toEqual(['waiting', 'waiting']);
      if (mode.endsWith('without proof')) {
        middle.invalidate();
        expect(await pending.inspect()).toEqual([
          expect.stringMatching(/observer unavailable/i),
          expect.stringMatching(/observer unavailable/i),
        ]);
        expect(host.scheduler.snapshot().active).toBe(1);
        expect(host.native).toHaveBeenCalledTimes(1);
      } else {
        middle.observeEvent(onward, b);
        expect(host.scheduler.list(parent)[0]?.state).toBe('completed');
        await pending.completed();
        expect(host.native).toHaveBeenCalledTimes(2);
      }
    } finally {
      await dest.release();
      await middle.release();
      await host.release();
    }
  },
);

const preEnqueueModes = [
  'before capture',
  'after capture',
  'departure',
  'return gap',
  'silent replacement',
  'observer loss',
] as const;

test.each(preEnqueueModes)('L1: pre-enqueue continuity (%s)', async (mode) => {
  const directory = `pre-enqueue-${mode}`;
  const source = { directory };
  const host = execution(directory, 1, { requireObserverForWait: true });
  const replacement = acquireNativeAdmissionRuntime(`${directory}/replacement`);
  const child = host.child(1);
  const progressed = Promise.withResolvers<void>();
  const allowCapture = Promise.withResolvers<void>();
  const captured = Promise.withResolvers<void>();
  const allowReturn = Promise.withResolvers<void>();
  host.observeStream(source);
  const admission = host.wrap(
    async (_args, rawContext) => {
      const context = rawContext as { progress(update: object): Promise<void> };
      await context.progress({ sessionID: child });
      progressed.resolve();
      await allowCapture.promise;
      captureNativeAdmissionPrompt(
        { sessionID: child, messageID: 'msg_first' },
        source,
      );
      captured.resolve();
      await allowReturn.promise;
      return { output: { status: 'running', sessionID: child } };
    },
    { scope: source },
  );
  const first = admission(
    { id: 'first', agent: 'fixer', description: 'Prepare', prompt: 'Prepare' },
    { sessionID: parent, progress: async () => {} },
  );
  void first.catch(progressed.reject);
  try {
    await progressed.promise;
    const pending = watchDependent(host);
    const expectPending = async () => {
      expect(await pending.inspect()).toEqual(['waiting', 'waiting']);
      expect(await pending.wait()).toBe('waiting');
      expect(host.scheduler.snapshot().active).toBe(1);
      expect(host.native).not.toHaveBeenCalled();
    };
    const expectUnavailable = async () => {
      expect(await pending.inspect()).toEqual([
        expect.stringMatching(/observer unavailable/i),
        expect.stringMatching(/observer unavailable/i),
      ]);
      expect(await pending.wait()).toMatch(/observer unavailable/i);
      expect(host.scheduler.list(parent)[0]?.state).toBe('running');
      expect(host.scheduler.snapshot().active).toBe(1);
      expect(host.native).not.toHaveBeenCalled();
    };
    const emit = (type: string, seq: number, data = {}) =>
      host.observeEvent(event(type, child, seq, data), source);
    await expectPending();
    if (mode !== 'before capture') {
      allowCapture.resolve();
      await captured.promise;
      await expectPending();
    }
    if (mode === 'departure' || mode === 'return gap') {
      emit('session.moved', 1, {
        location: { directory, workspaceID: 'other' },
      });
      await expectUnavailable();
      if (mode === 'return gap') {
        emit('session.moved', 2, { location: source });
        await expectUnavailable();
        emit('session.moved', 3, { location: source });
        await expectUnavailable();
      }
      return;
    }
    emit('session.moved', 1, { location: source });
    await expectPending();
    if (mode === 'silent replacement' || mode === 'observer loss') {
      if (mode === 'silent replacement') {
        replacement.observeStream({ ...source });
        await expectPending();
      }
      host.invalidate();
      await expectUnavailable();
      return;
    }
    allowCapture.resolve();
    await captured.promise;
    await expectPending();
    emit('session.inbox.enqueued', 2, { inboxID: 'msg_first' });
    await expectPending();
    allowReturn.resolve();
    await expect(first).resolves.toMatchObject({
      output: { status: 'running', sessionID: child },
    });
    await expectPending();
    emit('session.execution.started', 3);
    await expectPending();
    emit('session.inbox.delivered', 4, { inboxID: 'msg_first' });
    await expectPending();
    emit('session.execution.succeeded', 5);
    await pending.completed();
    expect(host.native).toHaveBeenCalledTimes(1);
    emit('session.execution.succeeded', 5);
    expect(host.native).toHaveBeenCalledTimes(1);
  } finally {
    allowCapture.resolve();
    allowReturn.resolve();
    await first.catch(() => undefined);
    await replacement.release();
    await host.release();
  }
});

test('N1: ordinary job publication failure retains its captured child', async () => {
  const directory = 'ordinary-publication-error';
  const source = { directory };
  const entered = Promise.withResolvers<void>();
  const host = execution(directory, 1, {
    requireObserverForWait: true,
    onCaptured: () => entered.resolve(),
  });
  const publish = Promise.withResolvers<void>();
  host.checkpoints.set('msg_1', publish);
  host.observeStream(source);
  const first = host.launch({ id: 'first' });
  void first.catch(() => undefined);
  try {
    await entered.promise;
    const child = host.child(1);
    const send = (type: string, seq: number, data = {}) =>
      host.observeEvent(event(type, child, seq, data), source);
    const pending = watchDependent(host);
    const competitor = host.launch({ id: 'competitor' });
    void competitor.catch(() => undefined);
    const stillCharged = async () => {
      expect(await pending.inspect()).toEqual(['waiting', 'waiting']);
      expect(await pending.wait()).toBe('waiting');
      expect(
        await Promise.race([competitor, tick().then(() => 'waiting')]),
      ).toBe('waiting');
      expect(host.scheduler.snapshot().active).toBe(1);
      expect(host.native).toHaveBeenCalledTimes(1);
    };
    await stillCharged();
    // The host commits enqueue before publishing the Job. The subscriber has
    // not pulled the inbox receipt when publication rejects the tool call.
    const queued = event('session.inbox.enqueued', child, 3, {
      inboxID: 'msg_1',
    });
    publish.reject(new Error('Native job publication failed'));
    await expect(first).rejects.toThrow('Native job publication failed');
    await stillCharged();
    send('session.inbox.delivered', 1, { inboxID: 'msg_previous' });
    send('session.execution.succeeded', 2);
    await stillCharged();
    host.observeEvent(queued, source);
    await stillCharged();
    send('session.execution.started', 4);
    send('session.inbox.delivered', 5, { inboxID: 'msg_1' });
    await stillCharged();
    send('session.execution.succeeded', 6);
    await pending.completed();
    expect(host.native).toHaveBeenCalledTimes(2);
    host.observeEvent(
      event('session.inbox.cancelled', host.child(2), 1, {
        inboxID: 'msg_2',
      }),
      source,
    );
    await expect(competitor).resolves.toMatchObject({
      output: { sessionID: host.child(3) },
    });
  } finally {
    publish.resolve();
    await host.release();
  }
});

test.each(['peer closes', 'original lost', 'hidden return gap'] as const)(
  'N2: an enrolled FIFO can drain a pre-enqueue move (%s)',
  async (scenario) => {
    const directory = `same-scope-peer-${scenario}`;
    const source = { directory };
    const peerSource = { ...source };
    const host = execution(directory, 1, { requireObserverForWait: true });
    const peer = acquireNativeAdmissionRuntime(`${directory}/peer`);
    try {
      host.observeStream(source);
      await host.launch({ id: 'first' });
      const child = host.child(1);
      const pending = watchDependent(host);
      const waiting = async () => {
        expect(await pending.inspect()).toEqual(['waiting', 'waiting']);
        expect(await pending.wait()).toBe('waiting');
        expect(host.native).toHaveBeenCalledTimes(1);
        expect(host.scheduler.snapshot().active).toBe(1);
      };
      const unavailable = async () => {
        const result = expect.stringMatching(/observer unavailable/i);
        expect(await pending.inspect()).toEqual([result, result]);
        expect(await pending.wait()).toMatch(/observer unavailable/i);
        expect(host.native).toHaveBeenCalledTimes(1);
        expect(host.scheduler.snapshot().active).toBe(1);
      };
      const gap = scenario === 'hidden return gap';
      const depart = event('session.moved', child, 1, {
        location: { ...source, workspaceID: 'elsewhere' },
      });
      const move = event('session.moved', child, gap ? 2 : 1, {
        location: source,
      });
      await waiting();
      peer.observeStream(peerSource);
      peer.observeEvent(move, peerSource);
      await waiting();
      if (scenario === 'original lost') {
        host.invalidate();
        await unavailable();
        return;
      }
      peer.invalidate();
      await waiting();
      if (gap) {
        host.observeEvent(depart, source);
        await unavailable();
        host.observeEvent(move, source);
        await unavailable();
        return;
      }
      host.observeEvent(move, source);
      await waiting();
      for (const item of [
        event('session.inbox.enqueued', child, 2, { inboxID: 'msg_1' }),
        event('session.execution.started', child, 3),
        event('session.inbox.delivered', child, 4, { inboxID: 'msg_1' }),
      ]) {
        host.observeEvent(item, source);
        await waiting();
      }
      host.observeEvent(event('session.execution.succeeded', child, 5), source);
      await pending.completed();
      expect(host.native).toHaveBeenCalledTimes(2);
    } finally {
      await peer.release();
      await host.release();
    }
  },
);
