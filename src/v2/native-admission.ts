import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  createQueueMirrorPublisher,
  type QueueMirrorPublisher,
} from '../queue-mirror-publisher';
import { waitForAdmission } from '../utils/background-task-admission-wait';
import {
  BackgroundTaskConcurrency,
  type BackgroundTaskConcurrencyConfig,
  type BackgroundTaskConcurrencyController,
  type BackgroundTaskConcurrencyTicket,
} from '../utils/background-task-concurrency';
import { taskDependencyFieldsSchema } from '../utils/background-task-dependencies';
import type { BackgroundTaskTerminalState } from '../utils/background-task-state';
import { normalizeScopeDirectory } from '../utils/event-directory-scope';
import { getGlobalStore } from '../utils/global-store';
import { isRecord } from '../utils/guards';
import { SESSION_ID_PATTERN, withTimeout } from '../utils/session';
import {
  hostRoundStateOf,
  hostRunningSince,
  isHostTimestamp,
} from '../utils/session-runtime-status';
import {
  implicitResumeIdentity,
  nativeSchemaProjection,
  projectImplicitResumeSchema,
  type ResumeIdentityEvidence,
  resumeIdentityEvidence,
} from './delegation';
import { readNativeModel } from './model-selection';
import {
  activationField,
  createNativeActivation,
  type NativeActivationCall,
  type NativeActivationOptions,
} from './native-admission-activation';
import {
  captureNativeAdmissionPrompt,
  markAdmissionFailureHandled,
  type NativeAdmissionEventSource,
  type NativeAdmissionRecovery,
  nativeAdmissionChildrenKey,
  nativeAdmissionObserverEpoch,
  nativeAdmissionObservers,
  nativeAdmissionRecoveryFor,
  nativeAdmissionScope,
  observeNativeAdmissionEvidence,
  openNativeAdmissionObserver,
  registerNativeAdmissionCensus,
  registerNativeAdmissionRecovery,
  wasAdmissionFailureHandled,
  watchNativeAdmissionObservers,
  watchNativeResumeSelection,
  withNativeAdmissionPrompt,
} from './native-admission-recovery';
import { isContentFilterStep } from './terminal-fallback';
import type { V2Session } from './types';

export { nativeActivationNotifier } from './native-admission-notice';

const unlimited: BackgroundTaskConcurrencyConfig = {
  defaultConcurrency: 0,
  providerConcurrency: {},
  modelConcurrency: {},
};

type Execute = (input: unknown, context: unknown) => Promise<unknown>;
type WrapOptions = {
  session?: Pick<V2Session, 'list' | 'wait' | 'get'>;
  scope?: NativeAdmissionEventSource;
  activation?: NativeActivationOptions;
  requireObserverForWait?: boolean;
  shouldManageSession?: (parentID: string) => boolean;
  resolveModel?: (
    input: Record<string, unknown>,
    parentSessionID: string,
  ) => string | undefined | Promise<string | undefined>;
  resolveResumeModel?: (
    agent: string,
    session: Record<string, unknown>,
  ) => Promise<{ agent: string; model: string } | undefined>;
};

type AdmissionLease = {
  readonly signal: AbortSignal;
  readonly activations: AbortSignal;
  readonly unlaunched: Set<BackgroundTaskConcurrencyTicket>;
  readonly publications: Set<Promise<void>>;
};

type NativeToolContext = {
  sessionID: string;
  agent?: string;
  id?: string;
  messageID?: string;
  automation?: unknown;
  slimAutoSelectedModel?: boolean;
  signal?: AbortSignal;
  [resumeIdentityEvidence]?: ResumeIdentityEvidence;
  [implicitResumeIdentity]?: ResumeIdentityEvidence;
  progress(update: Record<string, unknown>): Promise<void>;
};
type NativeInput = Record<string, unknown> & {
  [implicitResumeIdentity]?: ResumeIdentityEvidence;
};

type Binding = {
  ticket: Pick<BackgroundTaskConcurrencyTicket, 'settle'> & { id?: string };
  readonly parentID: string;
  scheduler: BackgroundTaskConcurrency;
  observerEpoch?: number;
  // Admission-local scope and the last move that corroborates it.
  anchorScope?: string;
  anchorSeq?: number;
  pendingSameScopeMove?: number;
  promptScopeCaptured?: true;
  observationChanged?: () => void;
  removeLocalBinding: () => void;
  stopForwardingAbort: () => void;
  acceptingPrompt: boolean;
  held?: boolean;
  newChild: boolean;
  confirmModelHandoff?: BackgroundTaskConcurrencyTicket['confirmModelHandoff'];
  busyResumeAt?: number;
  idleResumeAt?: number;
  recoveredBusyAt?: number;
  recoveredStartSeq?: number;
  recoveredClosedThrough?: number;
  session?: WrapOptions['session'];
  accepted?: boolean;
  unidentifiedTerminal?: { seq: number; created?: number };
  reconcilingIdle?: boolean;
  childID?: string;
  inboxID?: string;
  enqueueSeq?: number;
  deliveredSeq?: number;
  finished?: boolean;
  settlement?: Promise<void>;
  verdictSeq?: number;
};

type ChildBindings = {
  calls: Set<Binding>;
  agentSelection?: { readonly seq: number; readonly agent: string };
  modelSelection?: CensusEvidence['model'];
  latestStart?: number;
  moveSeq?: number;
  location?: NativeAdmissionEventSource;
  spans: ObservationSpan[];
  cursors: WeakMap<NativeAdmissionEventSource, number>;
  evictedThrough?: number;
  observe: (
    event: Record<string, unknown>,
    source?: NativeAdmissionEventSource,
  ) => boolean;
};

type TerminalReceipt = {
  seq: number;
  state: BackgroundTaskTerminalState | 'shutdown';
  created?: number;
  failure?: { event: Record<string, unknown>; message: string; scope?: string };
  attemptedRecovery?: boolean;
  recovery?: Promise<string | undefined>;
};

type ObservationSpan = {
  source?: NativeAdmissionEventSource;
  since: number;
  kind: 'initial' | 'start' | 'move';
  startedAt?: number;
  awaitingMove?: number;
  exit?: { seq: number; scope: string };
  inbox: Map<Binding, { enqueued?: number; delivered?: number }>;
  // Negative evidence survives the removal of a settled binding and also
  // covers host prompts that were never managed by this scheduler.
  firstDelivery?: number;
  firstEnqueues?: { id: string; seq: number }[];
  stepRefusal?: { id: string; message: string; seq: number };
  terminal?: TerminalReceipt;
};

type CensusEvidence = {
  start?: {
    seq: number;
    created: number;
    sources: Set<NativeAdmissionEventSource>;
    noOpThrough?: { seq: number; scope: string };
  };
  closedThrough?: number;
  terminal?: { seq: number; created: number };
  model?: { seq: number; id?: string };
  move?: { seq: number; scope: string };
  deleted?: true;
};
const MAX_OBSERVATION_SPANS = 16;
const bindings = getGlobalStore(
  nativeAdmissionChildrenKey,
  () => new Map<string, ChildBindings>(),
);

// The outer preset wrapper can still publish after the native executor returns.
// Only an inner, successfully claimed activation grants this dispatch a hold.
const presetPublication = new AsyncLocalStorage<{
  lease: AdmissionLease;
  done?: PromiseWithResolvers<void>;
}>();

const activationToken = z.string().min(1).max(128);
const queuedOutput = z.object({
  status: z.literal('queued'),
  id: z.string(),
  admission_id: z.string(),
});

export function extendNativeSubagentOutput(output: unknown): unknown {
  const { source, decode } = nativeSchemaProjection(output);
  const json = { anyOf: [source, z.toJSONSchema(queuedOutput)] };
  return {
    '~standard': {
      version: 1,
      vendor: 'oh-my-opencode-slim',
      validate(value: unknown) {
        const queued = queuedOutput.safeParse(value);
        if (queued.success) return { value: queued.data };
        try {
          return { value: decode(value) };
        } catch {
          return { issues: [{ message: 'Invalid OpenCode subagent output' }] };
        }
      },
      jsonSchema: { input: () => json, output: () => json },
    },
  };
}

export function extendNativeSubagentInput(
  input: unknown,
  activation = false,
  implicitResume = false,
): unknown {
  const { source, decode } = nativeSchemaProjection(input);
  if (!isRecord(source.properties)) {
    throw new Error(
      'OpenCode subagent input does not expose its object schema',
    );
  }
  const json = {
    ...(implicitResume && !activation
      ? projectImplicitResumeSchema(source)
      : source),
    ...(activation ? { required: [] } : {}),
    properties: {
      ...source.properties,
      ...z.toJSONSchema(taskDependencyFieldsSchema).properties,
      ...(activation
        ? {
            [activationField]: {
              type: 'string',
              description:
                'If still authorized, pass only the exact token from a ready notice.',
            },
          }
        : {}),
    },
  };
  return {
    '~standard': {
      version: 1,
      vendor: 'oh-my-opencode-slim',
      validate(value: unknown) {
        const queue = taskDependencyFieldsSchema.safeParse(value);
        if (!queue.success) return { issues: queue.error.issues };
        if (!isRecord(value))
          return { issues: [{ message: 'Expected subagent arguments' }] };
        if (!activation && Object.hasOwn(value, activationField))
          return {
            issues: [{ message: 'Queued subagent activation is unavailable' }],
          };
        const {
          id: _id,
          depends_on: _dependsOn,
          [implicitResumeIdentity]: proof,
          ...args
        } = value as NativeInput;
        if (proof) args.agent = proof.identity?.agent;
        const token = activation ? args[activationField] : undefined;
        if (token !== undefined) {
          if (
            !activationToken.safeParse(token).success ||
            Object.keys(queue.data).length
          )
            return {
              issues: [{ message: 'Invalid queued subagent activation' }],
            };
          if (Object.keys(args).length === 1) return { value: args };
          delete args[activationField];
        }
        try {
          const decoded = decode(args);
          if (isRecord(decoded))
            return {
              value: {
                ...decoded,
                ...queue.data,
                ...(proof ? { [implicitResumeIdentity]: proof } : {}),
                ...(token === undefined ? {} : { [activationField]: token }),
              },
            };
          return {
            issues: [{ message: 'Expected native subagent arguments' }],
          };
        } catch (error) {
          return {
            issues: [
              {
                message: error instanceof Error ? error.message : String(error),
              },
            ],
          };
        }
      },
      jsonSchema: { input: () => json, output: () => json },
    },
  };
}

const terminalStates = {
  'session.execution.succeeded': 'completed',
  'session.execution.failed': 'error',
  'session.execution.interrupted': 'cancelled',
} as const;

function appendAdmissionIdentity(
  result: unknown,
  ticket: BackgroundTaskConcurrencyTicket,
): unknown {
  if (!isRecord(result)) return result;
  const { id, logicalID } = ticket.snapshot();
  const suffix = `\nid: ${logicalID}\nadmission_id: ${id}`;
  const content = result.content;
  return {
    ...result,
    content:
      typeof content === 'string'
        ? content + suffix
        : [
            ...(Array.isArray(content) ? content : []),
            { type: 'text', text: suffix },
          ],
    metadata: {
      ...(result.metadata as object),
      id: logicalID,
      admission_id: id,
    },
  };
}

function createRuntime(
  directory: string,
  config: BackgroundTaskConcurrencyConfig,
) {
  let mirror: QueueMirrorPublisher | undefined;
  let observationCheckScheduled = false;
  const waitingForNative = new Set<() => void>();
  const scheduler = new BackgroundTaskConcurrency(config, {
    onQueueChange: () => {
      scheduleObservationCheck();
      mirror?.notify();
    },
  });
  const localBindings = new Set<Binding>();
  const activation = createNativeActivation();
  type ParentQueue = {
    tickets: Map<BackgroundTaskConcurrencyTicket, number>;
    seq: number;
    session?: WrapOptions['session'];
    stop?: { seq: number; created: number };
    stopCheck?: Promise<void>;
    lastStopSeq?: number;
  };
  const unlaunchedByParent = new Map<string, ParentQueue>();
  const parentExecutionSeq = new Map<string, number>();
  const runtimeID = randomUUID();
  let configAtAcquisition = config;
  let owners = 0;
  let mirrorOwners = 0;
  let teardown: ReturnType<typeof setTimeout> | undefined;
  let startupCensus: Promise<void> | undefined;

  function scheduleObservationCheck() {
    if (observationCheckScheduled || !waitingForNative.size) return;
    observationCheckScheduled = true;
    queueMicrotask(() => {
      observationCheckScheduled = false;
      for (const check of waitingForNative) check();
    });
  }

  let stopWatchingObservers: (() => void) | undefined;
  function watchWait(check: () => void) {
    waitingForNative.add(check);
    stopWatchingObservers ??= watchNativeAdmissionObservers(
      scheduleObservationCheck,
    );
    scheduleObservationCheck();
    return () => {
      waitingForNative.delete(check);
      if (waitingForNative.size) return;
      stopWatchingObservers?.();
      stopWatchingObservers = undefined;
    };
  }

  // A move's pull time says nothing about a newer observer's backlog.
  function wasObservingPrompt(binding: Binding, observerEpoch: number) {
    return observerEpoch <= (binding.observerEpoch ?? -1);
  }

  function movedScopeAfterAnchor(child: ChildBindings, binding: Binding) {
    return (child.moveSeq ?? -1) > (binding.anchorSeq ?? -1) && child.location
      ? nativeAdmissionScope(child.location)
      : undefined;
  }

  // Advance observation eligibility only, never proof of a prompt outcome.
  function advancePreEnqueueAnchor(
    binding: Binding,
    scope: string,
    seq: number,
  ) {
    if (
      binding.anchorScope === scope &&
      binding.enqueueSeq === undefined &&
      binding.deliveredSeq === undefined &&
      seq > (binding.anchorSeq ?? -1)
    ) {
      binding.anchorSeq = seq;
      binding.pendingSameScopeMove = undefined;
    }
  }

  // An arrival may be buffered while a live earlier feed is still draining
  // the departure. This is provisional coverage, never terminal proof.
  function departureCoverage(child: ChildBindings, binding: Binding) {
    const checked = new Map<ObservationSpan, boolean>();
    function canDrain(arrival: ObservationSpan): boolean {
      const known = checked.get(arrival);
      if (known !== undefined) return known;
      const result = canDrainEarlier(arrival);
      checked.set(arrival, result);
      return result;
    }

    function canDrainEarlier(arrival: ObservationSpan): boolean {
      if (!arrival.source || arrival.kind !== 'move') return false;
      const scope = nativeAdmissionScope(arrival.source);
      // An early origin may not have pulled a single child receipt yet.
      const origins = nativeAdmissionObservers(binding.anchorScope);
      const before = Math.min(
        arrival.since,
        binding.deliveredSeq ?? arrival.since,
      );
      if (origins) {
        for (const [source, epoch] of origins) {
          if (
            wasObservingPrompt(binding, epoch) &&
            (child.cursors.get(source) ?? -1) < before &&
            !child.spans.some((span) => span.source === source && span.exit)
          )
            return true;
        }
      }
      return child.spans.some((prior) => {
        if (
          !prior.source ||
          prior.since >= arrival.since ||
          prior.source === arrival.source ||
          (prior.terminal &&
            prior.terminal.state !== 'shutdown' &&
            prior.terminal.recovery === undefined)
        )
          return false;
        const exit = prior.exit;
        if (exit && (exit.seq !== arrival.since || exit.scope !== scope)) {
          if (exit.seq >= arrival.since || exit.scope === scope) return false;
          // A saw A→B and C saw a later move. B can still supply both missing
          // receipts if it was an early witness and has not passed A→B.
          const intermediate = nativeAdmissionObservers(exit.scope);
          if (!intermediate) return false;
          for (const [source, epoch] of intermediate) {
            if (
              wasObservingPrompt(binding, epoch) &&
              (child.cursors.get(source) ?? -1) < exit.seq
            )
              return (
                provesBinding(child, prior, binding, exit.seq, 'failure') ||
                canDrain(prior)
              );
          }
          return false;
        }
        const observers = nativeAdmissionObservers(
          nativeAdmissionScope(prior.source),
        );
        const delivered = prior.inbox.get(binding)?.delivered;
        if (delivered !== undefined && delivered < arrival.since && observers) {
          // An early peer may still drain the exact delivery and departure.
          for (const [source, epoch] of observers) {
            if (
              wasObservingPrompt(binding, epoch) &&
              (child.cursors.get(source) ?? -1) < delivered
            )
              return true;
          }
        }
        if (exit) return canDrain(prior);
        if (
          !observers?.has(prior.source) ||
          (child.cursors.get(prior.source) ?? -1) >= arrival.since
        )
          return false;
        return (
          provesBinding(child, prior, binding, arrival.since, 'failure') ||
          canDrain(prior)
        );
      });
    }
    return canDrain;
  }

  // Exact enqueue keeps this feed eligible, not entitled to a verdict. A
  // busy run that parked the prompt can end before its pending wake runs.
  function enqueueCoverage(
    child: ChildBindings,
    span: ObservationSpan,
    binding: Binding,
  ): 'enqueued' | 'parked' | undefined {
    const enqueued = span.inbox.get(binding)?.enqueued;
    const terminal = span.terminal;
    if (enqueued !== undefined) {
      if (!terminal) return 'enqueued';
      if (
        terminal.seq > enqueued &&
        (span.kind === 'start' ||
          (span.kind === 'initial' &&
            binding.busyResumeAt !== undefined &&
            terminal.created !== undefined &&
            terminal.created >= binding.busyResumeAt))
      )
        return 'parked';
      return;
    }
    if (span.kind === 'move') return;
    const prior = spanAt(child, span.source, span.since);
    if (!prior) return;
    const coverage = enqueueCoverage(child, prior, binding);
    if (coverage !== 'enqueued' || !terminal) return coverage;
    // A start with another input's activity can end without delivering
    // this prompt. Carry only the wait witness into subsequent periods.
    if (
      span.kind === 'start' &&
      hasCompetingPreparationInput(child, span, prior, binding, terminal.seq)
    )
      return 'parked';
  }
  function unavailableBinding(admissionID: string, childID: string): boolean {
    const child = bindings.get(childID);
    const owned =
      child &&
      [...child.calls].filter((candidate) => candidate.scheduler === scheduler);
    const binding =
      owned?.find((candidate) => candidate.ticket.id === admissionID) ??
      owned?.find((candidate) => candidate.recoveredBusyAt !== undefined);
    if (!child || !binding || binding.settlement) return false;
    if (binding.recoveredBusyAt !== undefined) {
      const busyAt = binding.recoveredBusyAt;
      // Census rows prove occupancy, not the workspace, and a later live
      // subscriber does not cover a start it never observed.
      return !child.spans.some(
        (span) =>
          span.source &&
          span.kind === 'start' &&
          span.since === child.latestStart &&
          (binding.recoveredStartSeq === undefined ||
            span.since === binding.recoveredStartSeq) &&
          // This exact start's FIFO can still drain a same-scope move. Its
          // own exit or an independently proven departure closes coverage.
          (span.since > (child.moveSeq ?? -1) ||
            (child.location &&
              nativeAdmissionScope(span.source) ===
                nativeAdmissionScope(child.location))) &&
          span.since > (binding.recoveredClosedThrough ?? -1) &&
          span.awaitingMove === undefined &&
          !span.exit &&
          !span.terminal &&
          span.startedAt !== undefined &&
          span.startedAt >= busyAt &&
          nativeAdmissionObservers(nativeAdmissionScope(span.source))?.has(
            span.source,
          ),
      );
    }
    if (binding.held && binding.inboxID === undefined)
      return !binding.acceptingPrompt;
    const destination = movedScopeAfterAnchor(child, binding);
    const scope =
      binding.anchorScope === undefined
        ? undefined
        : (destination ?? binding.anchorScope);
    // Progress can bind a resume before the child-local prompt proves scope.
    if (scope === undefined && !binding.newChild && binding.acceptingPrompt)
      return false;
    const sources = nativeAdmissionObservers(scope);
    const canDrainDeparture = departureCoverage(child, binding);
    for (const span of child.spans) {
      if (
        span.source &&
        nativeAdmissionScope(span.source) === scope &&
        !span.exit &&
        (span.terminal || sources?.has(span.source)) &&
        canDrainDeparture(span)
      )
        return false;
    }
    if (!sources?.size) return true;
    const delivered = binding.deliveredSeq;
    const enqueued = binding.enqueueSeq;
    let cutoff = delivered;
    if (delivered === undefined && enqueued !== undefined) {
      for (const { terminal } of child.spans) {
        if (
          terminal &&
          terminal.state !== 'shutdown' &&
          terminal.seq > enqueued
        )
          cutoff = Math.max(cutoff ?? -1, terminal.seq);
      }
    }
    for (const [source, epoch] of sources) {
      const span = child.spans.findLast(
        (candidate) => candidate.source === source,
      );
      if (
        span &&
        !span.exit &&
        !span.terminal &&
        provesBinding(child, span, binding, Infinity, 'failure')
      )
        return false;
      const cursor = child.cursors.get(source) ?? -1;
      if (
        span &&
        !span.exit &&
        (delivered === undefined || cursor < delivered) &&
        enqueueCoverage(child, span, binding)
      )
        return false;
      // An established FIFO may still be draining this move. No scope
      // match alone can prove that a later subscriber received it.
      const move = child.moveSeq;
      if (
        move !== undefined &&
        cursor < move &&
        wasObservingPrompt(binding, epoch) &&
        (binding.pendingSameScopeMove === move ||
          child.spans.some(
            (prior) =>
              prior.exit?.seq === move &&
              prior.exit.scope === scope &&
              !prior.terminal &&
              (provesBinding(child, prior, binding, move, 'failure') ||
                canDrainDeparture(prior)),
          ))
      )
        return false;
      if (cutoff !== undefined && cursor >= cutoff) continue;
      // Early enrollment is enough in the prompt's own scope. After a
      // move, only the earlier checks or the source's own receipt can qualify.
      if (
        (!destination && wasObservingPrompt(binding, epoch)) ||
        (span?.kind === 'move' &&
          !span.exit &&
          delivered !== undefined &&
          delivered > span.since)
      )
        return false;
    }
    return true;
  }

  async function waitForObservedAdmission(
    ticket: BackgroundTaskConcurrencyTicket,
    signal?: AbortSignal,
  ) {
    const { state } = ticket.snapshot();
    if (state !== 'queued' && state !== 'postponed')
      return waitForAdmission(ticket.ready, signal);
    const unavailable = Promise.withResolvers<never>();
    const check = () => {
      if (scheduler.waitsOnBoundTask(ticket.id, unavailableBinding)) {
        unavailable.reject(
          new Error(
            'Native event observer unavailable: required receipts unconfirmed; admission is blocked by a tracked child',
          ),
        );
      }
    };
    const stopWatching = watchWait(check);
    try {
      await Promise.race([
        waitForAdmission(ticket.ready, signal),
        unavailable.promise,
      ]);
    } finally {
      stopWatching();
    }
  }

  const waitForTasks: BackgroundTaskConcurrencyController['waitForTasks'] =
    async (parentID, ids, signal) => {
      const unavailable = new AbortController();
      const waitSignal = signal
        ? AbortSignal.any([signal, unavailable.signal])
        : unavailable.signal;
      const result = scheduler.waitForTasks(parentID, ids, waitSignal);
      const requested = new Set(ids);
      const check = () => {
        if (waitSignal.aborted) return;
        const blocked = scheduler
          .list(parentID)
          .some(
            (record) =>
              (requested.has(record.logicalID) || requested.has(record.id)) &&
              ((record.state === 'running' &&
                record.assignedSessionID !== undefined &&
                unavailableBinding(record.id, record.assignedSessionID)) ||
                scheduler.waitsOnBoundTask(record.id, unavailableBinding)),
          );
        if (blocked) unavailable.abort();
      };
      const stopWatching = watchWait(check);
      try {
        return await result;
      } catch (error) {
        if (
          unavailable.signal.aborted &&
          !signal?.aborted &&
          error instanceof Error &&
          error.message === 'Task wait aborted'
        )
          throw new Error(
            'Native event observer unavailable: required receipts unconfirmed; task wait is blocked by a tracked child',
          );
        throw error;
      } finally {
        stopWatching();
      }
    };

  function registerChild(
    binding: Binding,
    childID: string,
    location?: NativeAdmissionEventSource,
  ): ChildBindings {
    const child: ChildBindings = bindings.get(childID) ?? {
      calls: new Set<Binding>(),
      location,
      spans: [],
      cursors: new WeakMap(),
      observe: observeEvent,
    };
    child.location ??= location;
    const anchor = location ?? (binding.held ? child.location : undefined);
    binding.anchorScope = anchor && nativeAdmissionScope(anchor);
    binding.anchorSeq = child.moveSeq;
    binding.childID = childID;
    binding.observerEpoch = nativeAdmissionObserverEpoch();
    binding.observationChanged = scheduleObservationCheck;
    child.calls.add(binding);
    localBindings.add(binding);
    bindings.set(childID, child);
    return child;
  }

  function seedRecovered(
    session: WrapOptions['session'],
    signal: AbortSignal,
  ): Promise<void> | undefined {
    if (startupCensus || !session) return startupCensus;
    const config = scheduler.configSnapshot();
    if (
      ![
        config.defaultConcurrency,
        ...Object.values(config.providerConcurrency),
        ...Object.values(config.modelConcurrency),
      ].some((limit) => limit > 0)
    )
      return;
    const list = session.list;
    if (!list)
      throw new Error(
        'OpenCode session.list is required to verify configured admission limits',
      );
    signal.throwIfAborted();
    const evidence = new Map<string, CensusEvidence>();
    const candidates = new Map<string, Record<string, unknown>>();
    const origin = normalizeScopeDirectory(directory);
    let overflow = false;
    const disconnect = registerNativeAdmissionCensus(
      (event, observedDirectory, source) => {
        const { data, durable, type, created } = event;
        if (
          overflow ||
          !isRecord(data) ||
          typeof data.sessionID !== 'string' ||
          !SESSION_ID_PATTERN.test(data.sessionID) ||
          !isRecord(durable) ||
          durable.aggregateID !== data.sessionID ||
          typeof durable.seq !== 'number' ||
          !Number.isSafeInteger(durable.seq) ||
          typeof type !== 'string' ||
          !(
            type === 'session.deleted' ||
            type === 'session.moved' ||
            type === 'session.execution.started' ||
            type === 'session.model.selected' ||
            Object.hasOwn(terminalStates, type)
          )
        )
          return;
        const id = data.sessionID;
        const existing = evidence.get(id);
        // Follow the exact child across a move, not all destination activity.
        const departure = type === 'session.moved' && sessionLocation(event);
        const destination = type === 'session.moved' && sessionLocation(data);
        const moveScope = destination
          ? nativeAdmissionScope(destination)
          : undefined;
        if (type === 'session.moved' && !moveScope) return;
        if (
          observedDirectory !== origin &&
          !existing &&
          !candidates.has(id) &&
          (!departure ||
            normalizeScopeDirectory(departure.directory) !== origin)
        )
          return;
        if (!existing && evidence.size >= 512) {
          // A dropped terminal could resurrect a stale busy row.
          overflow = true;
          disconnect();
          return;
        }
        const receipt = existing ?? {};
        const { seq } = durable;
        if (type === 'session.model.selected') {
          if (seq > (receipt.model?.seq ?? -1))
            receipt.model = { seq, id: readNativeModel(data.model, true)?.id };
        } else if (type === 'session.execution.started') {
          if (isHostTimestamp(created) && seq >= (receipt.start?.seq ?? -1)) {
            if (seq !== receipt.start?.seq)
              receipt.start = { seq, created, sources: new Set() };
            if (
              source &&
              receipt.start &&
              receipt.start.sources.size < MAX_OBSERVATION_SPANS
            )
              receipt.start.sources.add(source);
          }
        } else if (moveScope) {
          const start = receipt.start;
          const sourceScope = source && nativeAdmissionScope(source);
          if (sourceScope && sourceScope !== moveScope) {
            // The host routes a real move to both locations. An origin
            // receipt is definitive; an arrival on its own is not.
            receipt.closedThrough = Math.max(receipt.closedThrough ?? -1, seq);
          } else if (start && seq > start.seq) {
            const noOp = start.noOpThrough;
            if (noOp?.scope === moveScope && seq <= noOp.seq) return;
            if (
              source &&
              sourceScope === moveScope &&
              start.sources.has(source) &&
              start.seq > (receipt.closedThrough ?? -1)
            ) {
              // A continuous FIFO can corroborate this exact move without
              // changing the receipt identity sampled by a census recheck.
              start.noOpThrough = { seq, scope: moveScope };
            }
          }
          if (seq > (receipt.move?.seq ?? -1))
            receipt.move = { seq, scope: moveScope };
        } else {
          receipt.closedThrough = Math.max(receipt.closedThrough ?? -1, seq);
          if (type === 'session.deleted') receipt.deleted = true;
          if (
            Object.hasOwn(terminalStates, type) &&
            data.reason !== 'shutdown' &&
            isHostTimestamp(created) &&
            seq > (receipt.terminal?.seq ?? -1)
          )
            receipt.terminal = { seq, created };
        }
        evidence.set(id, receipt);
      },
    );
    signal.addEventListener('abort', disconnect, { once: true });
    const checkCensus = () => {
      signal.throwIfAborted();
      if (overflow)
        throw new Error('Native admission census evidence limit reached');
    };
    startupCensus = (async () => {
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < 5; page += 1) {
        const result = await withTimeout(
          list.call(session, {
            directory,
            // A row whose update time advances must not move behind the cursor.
            order: 'asc',
            limit: 100,
            ...(cursor ? { cursor } : {}),
          }),
          1_000,
          'Native child occupancy lookup timed out',
        );
        checkCensus();
        if (scheduler.isDisposed()) return;
        if (
          !isRecord(result) ||
          !Array.isArray(result.data) ||
          result.data.length > 100 ||
          !isRecord(result.cursor)
        ) {
          throw new Error(
            'OpenCode returned an invalid native child occupancy page',
          );
        }
        for (const item of result.data) {
          if (
            isRecord(item) &&
            typeof item.id === 'string' &&
            SESSION_ID_PATTERN.test(item.id)
          )
            candidates.set(item.id, item);
        }
        const next = result.cursor.next;
        if (
          next !== undefined &&
          (typeof next !== 'string' || !next || seen.has(next))
        ) {
          throw new Error(
            'OpenCode returned an invalid native child occupancy cursor',
          );
        }
        if (next === undefined || result.data.length < 100) break;
        if (page === 4)
          throw new Error(
            'Could not verify configured admission limits within 500 native sessions',
          );
        seen.add(next);
        cursor = next;
      }
      const liveCandidate = (
        childID: string,
        item: Record<string, unknown>,
      ) => {
        const { parentID } = item;
        const busyAt = hostRunningSince(item);
        const observed = evidence.get(childID);
        const start = observed?.start;
        if (
          item.fork !== undefined ||
          typeof parentID !== 'string' ||
          !SESSION_ID_PATTERN.test(parentID) ||
          bindings.has(childID) ||
          observed?.deleted
        )
          return;
        const round = hostRoundStateOf(item);
        // A durable start can change time.busy without moving the list cursor.
        const newerStart =
          start &&
          start.created > (busyAt ?? -1) &&
          (round.kind !== 'terminal' || start.created >= round.idleAt) &&
          start.seq > (observed?.terminal?.seq ?? -1)
            ? start
            : undefined;
        const latestMove = observed?.move;
        const confirmed = start?.noOpThrough;
        const unconfirmedMove =
          latestMove &&
          confirmed?.seq === latestMove.seq &&
          confirmed.scope === latestMove.scope
            ? undefined
            : latestMove;
        return {
          childID,
          parentID,
          busyAt,
          observed,
          start,
          unconfirmedMove,
          closedThrough: observed?.closedThrough ?? -1,
          newerStart,
          model: readNativeModel(item.model, true)?.id,
        };
      };
      type Occupant = NonNullable<ReturnType<typeof liveCandidate>>;
      const rechecks = new Map<
        string,
        Pick<CensusEvidence, 'model' | 'move'>
      >();
      const closedByEvent = (record: Occupant, busyAt = record.busyAt) => {
        const terminal = record.observed?.terminal;
        return (
          terminal &&
          terminal.seq >
            Math.max(
              record.start?.seq ?? -1,
              record.unconfirmedMove?.seq ?? -1,
            ) &&
          terminal.created >= (busyAt ?? -1)
        );
      };
      const modelConflict = (record: Occupant) => {
        const selected = record.observed?.model;
        return selected && (!selected.id || selected.id !== record.model);
      };
      const missingDestination = (record: Occupant) => {
        const { unconfirmedMove: move, start, closedThrough } = record;
        // An unconfirmed move can invalidate the list's occupancy even if
        // the original start's FIFO is still live and can drain its copy.
        return (
          move &&
          (!start ||
            start.seq <= Math.max(closedThrough, move.seq) ||
            ![...start.sources].some(
              (source) =>
                nativeAdmissionScope(source) === move.scope &&
                nativeAdmissionObservers(move.scope)?.has(source),
            ))
        );
      };
      for (const [childID, item] of candidates) {
        const record = liveCandidate(childID, item);
        if (!record || closedByEvent(record)) continue;
        if (
          record.newerStart ||
          (record.busyAt !== undefined &&
            (modelConflict(record) || missingDestination(record)))
        )
          rechecks.set(childID, {
            model: record.observed?.model,
            move: record.observed?.move,
          });
      }
      // The list has no durable sequence. Resolve observed lane and busy
      // contradictions in one bounded batch, not separate scans or retries.
      if (rechecks.size > 16)
        throw new Error(
          'Cannot verify native census occupancy within the recheck limit',
        );
      const verified = new Map(
        await Promise.all(
          [...rechecks.keys()].map(
            async (id) =>
              [id, await readResumeIdentity(session, id, signal)] as const,
          ),
        ),
      );
      checkCensus();
      if (scheduler.isDisposed()) return;
      const restore: Array<Occupant & { busyAt: number }> = [];
      for (const [childID, item] of candidates) {
        const record = liveCandidate(childID, item);
        if (!record) continue;
        const lookup = verified.get(childID);
        const info =
          lookup?.parentID === record.parentID && lookup.fork === undefined
            ? lookup
            : undefined;
        const verifiedBusy = hostRunningSince(info);
        let { model, busyAt } = record;
        if (verifiedBusy !== undefined)
          busyAt = Math.max(busyAt ?? -1, verifiedBusy);
        if (closedByEvent(record, busyAt)) continue;
        if (busyAt === undefined && !record.newerStart) continue;
        const needsOccupancy = record.newerStart || missingDestination(record);
        const check = rechecks.get(childID);
        if (check) {
          if (record.observed?.move !== check.move)
            throw new Error(
              'Cannot verify native census occupancy after a move',
            );
          if (!info)
            throw new Error(
              needsOccupancy
                ? 'Cannot verify native census occupancy'
                : 'Cannot verify native census model',
            );
          const current = hostRoundStateOf(info);
          const start = record.start?.created ?? -1;
          if (
            verifiedBusy === undefined &&
            current.kind === 'terminal' &&
            current.idleAt >= (busyAt ?? -1) &&
            current.idleAt > start
          )
            continue;
          if (
            needsOccupancy &&
            (verifiedBusy ?? -1) < Math.max(record.busyAt ?? 0, start)
          )
            throw new Error('Cannot verify native census occupancy');
          model = readNativeModel(info.model, true)?.id;
          const selected = record.observed?.model;
          if (!model || (selected !== check.model && selected?.id !== model))
            throw new Error('Cannot verify native census model');
        } else if (needsOccupancy) {
          throw new Error('Cannot verify native census occupancy');
        } else if (modelConflict(record)) {
          throw new Error('Cannot verify native census model');
        }
        if (busyAt !== undefined) restore.push({ ...record, busyAt, model });
      }
      // Publish only after every candidate is checked, with no intervening await.
      for (const {
        childID,
        parentID,
        busyAt,
        observed,
        start,
        model,
        unconfirmedMove: move,
        closedThrough,
      } of restore) {
        const ticket = scheduler.restoreTask(childID, model, parentID, {
          occupancyOnly: true,
        });
        if (!ticket) continue;
        const binding: Binding = {
          ticket,
          parentID,
          scheduler,
          newChild: false,
          acceptingPrompt: false,
          stopForwardingAbort: () => {},
          removeLocalBinding: () => localBindings.delete(binding),
          recoveredBusyAt: busyAt,
          recoveredClosedThrough: closedThrough,
          recoveredStartSeq:
            start && start.created >= busyAt && start.seq > closedThrough
              ? start.seq
              : undefined,
        };
        const child = registerChild(binding, childID);
        if (observed?.model) child.modelSelection = { seq: observed.model.seq };
        if (start && start.created >= busyAt) {
          child.latestStart = start.seq;
          if (start.seq > closedThrough) {
            for (const source of start.sources) {
              const scope = nativeAdmissionScope(source);
              if (
                (move && scope !== move.scope) ||
                !nativeAdmissionObservers(scope)?.has(source)
              )
                continue;
              const span = addSpan(child, source, start.seq, 'start');
              if (span) {
                span.startedAt = start.created;
                // Retain the original FIFO, but a confirmed prefix cannot
                // cover a different pending move until this FIFO pulls it.
                if (move && start.noOpThrough && start.seq < move.seq)
                  span.awaitingMove = move.seq;
              }
              child.cursors.set(source, start.seq);
              if (move) {
                child.moveSeq = move.seq;
                child.location = source;
              }
            }
          }
        }
      }
    })()
      .finally(() => {
        disconnect();
        signal.removeEventListener('abort', disconnect);
      })
      .catch((error: unknown) => {
        startupCensus = undefined;
        throw error;
      });
    return startupCensus;
  }

  function remove(binding: Binding) {
    binding.removeLocalBinding();
    if (!binding.childID) return;
    const child = bindings.get(binding.childID);
    if (!child) return;
    child.calls.delete(binding);
    for (const span of child.spans) span.inbox.delete(binding);
    if (!child.calls.size) bindings.delete(binding.childID);
  }

  function finish(binding: Binding, state: BackgroundTaskTerminalState) {
    if (binding.finished) return;
    binding.finished = true;
    remove(binding);
    binding.ticket.settle(state);
  }

  function reconcileUnidentifiedPrompt(binding: Binding): void {
    const { childID, unidentifiedTerminal: observed, session } = binding;
    if (
      !binding.accepted ||
      binding.inboxID !== undefined ||
      binding.reconcilingIdle ||
      !childID ||
      !observed ||
      !session?.wait ||
      !session.get
    )
      return;
    const { wait, get } = session;
    binding.reconcilingIdle = true;
    void (async () => {
      await withTimeout(
        wait.call(session, { sessionID: childID }),
        1_000,
        'Native child idle wait timed out',
      );
      const latest = await withTimeout(
        get.call(session, { sessionID: childID }),
        1_000,
        'Native child state read timed out',
      );
      const newerStart = bindings.get(childID)?.latestStart;
      if (
        !isRecord(latest) ||
        latest.id !== childID ||
        (newerStart !== undefined && newerStart > observed.seq) ||
        hostRunningSince(latest) !== undefined
      )
        return;
      const round = hostRoundStateOf(latest);
      if (
        round.kind === 'terminal' &&
        (observed.created === undefined || round.idleAt >= observed.created)
      ) {
        // Release a verified idle reservation without claiming this prompt ran.
        finish(binding, 'error');
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        binding.reconcilingIdle = false;
        if (binding.unidentifiedTerminal !== observed && !binding.finished)
          reconcileUnidentifiedPrompt(binding);
      });
  }

  function settleAfterRecovery(
    binding: Binding,
    state: BackgroundTaskTerminalState,
    recovery: Promise<string | undefined> | undefined,
  ): void {
    if (!recovery && !binding.settlement) {
      finish(binding, state);
      return;
    }
    // A second subscriber can observe the next period while the first is
    // checking recovery. Process candidate verdicts in durable arrival order.
    const settlement = (binding.settlement ?? Promise.resolve()).then(
      async () => {
        if (binding.finished) return;
        const model = await recovery?.catch(() => undefined);
        if (!model) finish(binding, state);
      },
    );
    binding.settlement = settlement;
    void settlement.then(() => {
      if (binding.settlement === settlement) binding.settlement = undefined;
      binding.observationChanged?.();
    });
  }

  function spanBefore(
    child: ChildBindings,
    source: NativeAdmissionEventSource | undefined,
    seq: number,
  ) {
    return child.spans.findLast(
      (span) => span.source === source && span.since < seq,
    );
  }

  function spanAt(
    child: ChildBindings,
    source: NativeAdmissionEventSource | undefined,
    seq: number,
  ) {
    const latest = spanBefore(child, source, seq);
    return latest && (!latest.exit || seq < latest.exit.seq)
      ? latest
      : undefined;
  }

  function addSpan(
    child: ChildBindings,
    source: NativeAdmissionEventSource | undefined,
    since: number,
    kind: ObservationSpan['kind'],
  ) {
    if (since <= (child.evictedThrough ?? -2)) return;
    const existing = child.spans.find(
      (span) =>
        span.source === source && span.since === since && span.kind === kind,
    );
    if (existing) return existing;
    const previous = spanAt(child, source, since);
    const span: ObservationSpan = { source, since, kind, inbox: new Map() };
    // A delayed boundary can only partition receipts from its own source.
    if (previous && kind === 'start') {
      if (previous.firstEnqueues) {
        span.firstEnqueues = previous.firstEnqueues.filter(
          (entry) => entry.seq > since,
        );
        previous.firstEnqueues = previous.firstEnqueues.filter(
          (entry) => entry.seq < since,
        );
      }
      if (
        previous.firstDelivery !== undefined &&
        previous.firstDelivery > since
      ) {
        span.firstDelivery = previous.firstDelivery;
        previous.firstDelivery = undefined;
      }
      for (const [binding, receipt] of previous.inbox) {
        const { delivered, enqueued } = receipt;
        if (delivered !== undefined && delivered > since) {
          span.inbox.set(binding, { delivered });
          span.firstDelivery = Math.min(
            span.firstDelivery ?? Infinity,
            delivered,
          );
          receipt.delivered = undefined;
        }
        if (enqueued !== undefined && enqueued > since) {
          const current = span.inbox.get(binding) ?? {};
          current.enqueued = enqueued;
          span.inbox.set(binding, current);
          receipt.enqueued = undefined;
        }
      }
      if (previous.terminal && previous.terminal.seq > since) {
        span.terminal = previous.terminal;
        previous.terminal = undefined;
      }
    }
    child.spans.push(span);
    child.spans.sort((a, b) => a.since - b.since);
    if (child.spans.length > MAX_OBSERVATION_SPANS) {
      const expired = child.spans.shift();
      if (expired) child.evictedThrough = expired.since;
    }
    return child.spans.includes(span) ? span : undefined;
  }

  function hasCompetingEnqueue(
    span: ObservationSpan,
    binding: Binding,
    before: number,
  ) {
    return span.firstEnqueues?.some(
      ({ id, seq }) => id !== binding.inboxID && seq < before,
    );
  }

  function hasCompetingPreparationInput(
    child: ChildBindings,
    span: ObservationSpan,
    prior: ObservationSpan,
    binding: Binding,
    before: number,
  ): boolean {
    const hasInput = (observed: ObservationSpan) =>
      (observed.firstDelivery ?? Infinity) < before ||
      hasCompetingEnqueue(observed, binding, before);
    if (hasInput(span) || hasCompetingEnqueue(prior, binding, span.since))
      return true;
    if (!span.source) return false;
    const scope = nativeAdmissionScope(span.source);
    const enqueue = prior.inbox.get(binding)?.enqueued;
    const competingBeforeStart = (observed: ObservationSpan | undefined) =>
      observed &&
      observed.kind !== 'start' &&
      !observed.terminal &&
      hasCompetingEnqueue(observed, binding, span.since);
    // A sibling FIFO may veto sole preparation, never supply the positive
    // receipt. Join by the exact start, or by the enqueue boundary while
    // the sibling's competing input is still in an open span.
    return child.spans.some((peer) => {
      if (
        !peer.source ||
        peer.source === span.source ||
        nativeAdmissionScope(peer.source) !== scope
      )
        return false;
      if (peer.kind === 'start' && peer.since === span.since)
        return (
          (!peer.exit || peer.exit.seq >= before) &&
          (!peer.terminal || peer.terminal.seq >= before) &&
          (hasInput(peer) ||
            competingBeforeStart(spanAt(child, peer.source, span.since)))
        );
      const cursor = child.cursors.get(peer.source) ?? -1;
      return (
        enqueue !== undefined &&
        cursor < span.since &&
        (cursor < enqueue || peer.inbox.get(binding)?.enqueued === enqueue) &&
        competingBeforeStart(peer) &&
        spanAt(child, peer.source, span.since) === peer
      );
    });
  }

  // An inbox observation belongs only to this subscriber's uninterrupted
  // span, or to spans joined by the *same* host move. A start breaks the
  // chain unless the previous round explicitly preserved its prompt.
  function provesBinding(
    child: ChildBindings,
    span: ObservationSpan,
    binding: Binding,
    before: number,
    proof: 'delivered' | 'enqueued' | 'failure',
    allowPreparation = true,
  ): boolean {
    const receipt = span.inbox.get(binding);
    const noCompetingInput =
      allowPreparation &&
      !hasCompetingEnqueue(span, binding, before) &&
      (span.firstDelivery ?? Infinity) >= before;
    if (proof === 'enqueued' && (span.kind === 'start' || !noCompetingInput))
      return false;
    const seq = proof === 'enqueued' ? receipt?.enqueued : receipt?.delivered;
    if (seq !== undefined && seq < before) return true;
    if (span.kind === 'move' && span.source) {
      const scope = nativeAdmissionScope(span.source);
      return child.spans.some(
        (prior) =>
          prior.exit?.seq === span.since &&
          prior.exit.scope === scope &&
          (!prior.terminal ||
            prior.terminal.seq >= span.since ||
            prior.terminal.state === 'shutdown' ||
            prior.terminal.recovery !== undefined) &&
          provesBinding(
            child,
            prior,
            binding,
            span.since,
            proof,
            noCompetingInput,
          ),
      );
    }
    if (span.kind !== 'start') return false;
    const prior = spanAt(child, span.source, span.since);
    if (!prior) return false;
    const terminal = prior.terminal;
    if (
      terminal &&
      terminal.seq < span.since &&
      (terminal.state === 'shutdown' || terminal.recovery)
    )
      return provesBinding(
        child,
        prior,
        binding,
        terminal.seq,
        terminal.recovery ? 'failure' : 'delivered',
      );
    return (
      proof === 'failure' &&
      noCompetingInput &&
      (binding.newChild ||
        (binding.idleResumeAt !== undefined &&
          span.startedAt !== undefined &&
          span.startedAt >= binding.idleResumeAt)) &&
      !terminal &&
      provesBinding(child, prior, binding, span.since, 'enqueued') &&
      !hasCompetingPreparationInput(child, span, prior, binding, before)
    );
  }

  function reconcileReceipts(child: ChildBindings, sessionID: string) {
    const spans = child.spans.filter((span) => span.terminal !== undefined);
    spans.sort((a, b) => (a.terminal?.seq ?? 0) - (b.terminal?.seq ?? 0));
    for (const span of spans) {
      const terminal = span.terminal;
      if (!terminal || terminal.state === 'shutdown') continue;
      const latest = (child.latestStart ?? -1) < terminal.seq;
      const exact = [...child.calls].filter(
        (binding) =>
          terminal.seq > (binding.verdictSeq ?? -1) &&
          provesBinding(
            child,
            span,
            binding,
            terminal.seq,
            terminal.state === 'completed' ? 'delivered' : 'failure',
          ),
      );
      const laterDelivery = [...child.calls].some(
        (binding) => (binding.deliveredSeq ?? -1) > terminal.seq,
      );
      if (
        exact.length &&
        latest &&
        !laterDelivery &&
        terminal.failure &&
        !terminal.attemptedRecovery
      ) {
        const { event, message, scope } = terminal.failure;
        const step = span.stepRefusal;
        const error = isRecord(event.data) && event.data.error;
        const stepRefusalID =
          step &&
          step.seq < terminal.seq &&
          step.message === message &&
          isRecord(error) &&
          error.type === 'provider.content-filter'
            ? step.id
            : undefined;
        // A step outcome belongs to the subscriber that actually saw it.
        const recover = nativeAdmissionRecoveryFor(
          scope,
          stepRefusalID ? span.source : undefined,
        );
        if (recover && !wasAdmissionFailureHandled(sessionID, terminal.seq)) {
          // Exact delivery proves the verdict, but do not retry a failure from
          // a start-less peer while an earlier delivery is unaccounted for.
          if (
            span.kind === 'initial' &&
            [...child.calls].some((binding) => {
              const delivered = binding.deliveredSeq;
              return (
                delivered !== undefined &&
                binding.verdictSeq === undefined &&
                exact.some(
                  (candidate) => delivered < (candidate.deliveredSeq ?? -1),
                ) &&
                !spans.some(
                  (candidate) =>
                    candidate.terminal === terminal &&
                    provesBinding(
                      child,
                      candidate,
                      binding,
                      terminal.seq,
                      'failure',
                    ),
                )
              );
            })
          )
            continue;
          terminal.recovery = stepRefusalID
            ? recover(event, sessionID, message, { stepID: stepRefusalID })
            : recover(event, sessionID, message);
          if (terminal.recovery)
            markAdmissionFailureHandled(sessionID, terminal.seq);
        }
        terminal.attemptedRecovery = true;
      }
      for (const binding of exact) {
        binding.verdictSeq = terminal.seq;
        settleAfterRecovery(binding, terminal.state, terminal.recovery);
      }
      if (!latest) continue;
      for (const binding of child.calls) {
        if (
          binding.inboxID === undefined &&
          binding.recoveredBusyAt === undefined &&
          terminal.seq > (binding.unidentifiedTerminal?.seq ?? -1)
        ) {
          binding.unidentifiedTerminal = {
            seq: terminal.seq,
            created: terminal.created,
          };
          reconcileUnidentifiedPrompt(binding);
        }
      }
    }
  }

  function capturePrompt(
    binding: Binding,
    event: unknown,
    source?: NativeAdmissionEventSource,
  ): void {
    if (
      !binding.acceptingPrompt ||
      binding.finished ||
      binding.inboxID !== undefined ||
      !isRecord(event) ||
      typeof event.messageID !== 'string' ||
      binding.childID !== event.sessionID
    )
      return;
    binding.inboxID = event.messageID;
    const child = binding.childID ? bindings.get(binding.childID) : undefined;
    if (source && child) {
      // The hook proves this prompt's scope, not another admission's. A move
      // into this scope corroborates it; a newer move away still wins.
      if (child.moveSeq === undefined) child.location = source;
      const scope = nativeAdmissionScope(source);
      binding.anchorScope = scope;
      binding.promptScopeCaptured = true;
      if (child.location && nativeAdmissionScope(child.location) === scope)
        advancePreEnqueueAnchor(binding, scope, child.moveSeq ?? -1);
      binding.observerEpoch = nativeAdmissionObserverEpoch();
      binding.observationChanged?.();
    }
    // The native executor admits the prompt and then registers its Job. Do
    // not interrupt between those operations from a parent tool-stop.
    binding.stopForwardingAbort();
  }

  function rememberParentExecution(parentID: string, seq: number) {
    if (seq < (parentExecutionSeq.get(parentID) ?? 0)) return;
    parentExecutionSeq.delete(parentID);
    parentExecutionSeq.set(parentID, seq);
    if (parentExecutionSeq.size > 512) {
      const oldest = parentExecutionSeq.keys().next().value;
      if (oldest !== undefined) parentExecutionSeq.delete(oldest);
    }
  }

  function trackUnlaunched(
    parentID: string,
    ticket: BackgroundTaskConcurrencyTicket,
    session: WrapOptions['session'],
  ) {
    const pending = unlaunchedByParent.get(parentID) ?? {
      tickets: new Map<BackgroundTaskConcurrencyTicket, number>(),
      seq: parentExecutionSeq.get(parentID) ?? -1,
      session,
    };
    if (!pending.session?.get) pending.session = session;
    if (!pending.tickets.has(ticket)) pending.tickets.set(ticket, pending.seq);
    unlaunchedByParent.set(parentID, pending);
    const forget = () => {
      pending.tickets.delete(ticket);
      if (
        pending.tickets.size === 0 &&
        unlaunchedByParent.get(parentID) === pending
      ) {
        unlaunchedByParent.delete(parentID);
        rememberParentExecution(parentID, pending.seq);
      }
    };
    return { pending, forget };
  }

  function retireParentQueue(
    parentID: string,
    deleted = false,
    through?: { seq: number; created: number },
  ): void {
    // Suppress notices and do not let releasing a ticket promote another
    // submission from the interrupted round mid-cancellation.
    scheduler.withoutPromotion(() => {
      const pending = unlaunchedByParent.get(parentID);
      const interrupted = (ticket: BackgroundTaskConcurrencyTicket) =>
        through === undefined ||
        ((pending?.tickets.get(ticket) ?? -1) <= through.seq &&
          ticket.snapshot().createdAt <= through.created);
      activation.cancelParent(parentID, interrupted);
      if (through === undefined) unlaunchedByParent.delete(parentID);
      for (const ticket of pending?.tickets.keys() ?? []) {
        if (interrupted(ticket)) ticket.settle('cancelled');
      }
      if (through === undefined) scheduler.clearQueued(parentID);
      if (deleted) scheduler.resumeAdmissions(parentID);
    });
  }

  async function checkParentStop(parentID: string, pending: ParentQueue) {
    let latest: unknown;
    try {
      latest = await withTimeout(
        Promise.resolve().then(() =>
          pending.session?.get?.({ sessionID: parentID }),
        ),
        1_000,
        'Native parent stop evidence lookup timed out',
      );
    } catch {
      // Only positive host evidence can spare work submitted after a Stop.
    }
    const stop = pending.stop;
    pending.stopCheck = undefined;
    if (!stop || unlaunchedByParent.get(parentID) !== pending) return;
    const info =
      isRecord(latest) && isRecord(latest.data) ? latest.data : latest;
    const round = hostRoundStateOf(isRecord(info) ? info : undefined);
    const superseded =
      pending.seq > stop.seq ||
      (isRecord(info) &&
        info.id === parentID &&
        ((hostRunningSince(info) ?? -1) > stop.created ||
          (round.kind === 'terminal' && round.idleAt > stop.created)));
    retireParentQueue(parentID, false, superseded ? stop : undefined);
  }

  function confirmModelHandoff(child: ChildBindings, binding: Binding) {
    const selection = child.modelSelection;
    // The host applies the override before progress and before prompting.
    // Only a selection after the exact inbox handoff can supersede the pin.
    // Durable order, not subscriber arrival order, decides across peer FIFOs.
    if (
      !binding.confirmModelHandoff ||
      !selection?.id ||
      selection.seq <=
        Math.min(
          binding.enqueueSeq ?? Infinity,
          binding.deliveredSeq ?? Infinity,
        )
    )
      return;
    binding.confirmModelHandoff(selection.id);
    binding.confirmModelHandoff = undefined;
  }

  function observeEvent(
    event: Record<string, unknown>,
    source?: NativeAdmissionEventSource,
  ): boolean {
    const { data, durable, type } = event;
    if (
      !isRecord(data) ||
      typeof data.sessionID !== 'string' ||
      typeof type !== 'string'
    )
      return false;
    const sessionID = data.sessionID;
    const child = bindings.get(sessionID);
    // The aggregate sequence identifies this child's run events across feeds.
    const seq =
      isRecord(durable) &&
      durable.aggregateID === sessionID &&
      typeof durable.seq === 'number' &&
      Number.isSafeInteger(durable.seq)
        ? durable.seq
        : undefined;
    if (type === 'session.deleted') {
      parentExecutionSeq.delete(sessionID);
      if (scheduler.hasParentSessionID(sessionID))
        retireParentQueue(sessionID, true);
      if (child)
        for (const binding of child.calls) {
          if (binding.recoveredBusyAt === undefined || seq !== undefined)
            finish(binding, 'cancelled');
        }
      return false;
    }
    if (seq === undefined) return false;
    if (
      Object.hasOwn(terminalStates, type) ||
      type === 'session.execution.started'
    ) {
      const pending = unlaunchedByParent.get(sessionID);
      const previous = pending?.seq ?? parentExecutionSeq.get(sessionID) ?? -1;
      if (seq > previous) {
        rememberParentExecution(sessionID, seq);
        if (pending) pending.seq = seq;
      }
      if (
        type === 'session.execution.interrupted' &&
        data.reason !== 'shutdown' &&
        scheduler.hasParentSessionID(sessionID) &&
        seq > (pending?.lastStopSeq ?? -1)
      ) {
        const stop =
          typeof event.created === 'number' &&
          Number.isSafeInteger(event.created) &&
          event.created >= 0
            ? { seq, created: event.created }
            : undefined;
        if (pending && stop) {
          pending.lastStopSeq = seq;
          if (seq < previous) retireParentQueue(sessionID, false, stop);
          else if (pending.session?.get) {
            pending.stop = stop;
            pending.stopCheck ??= checkParentStop(sessionID, pending);
          } else retireParentQueue(sessionID);
        } else if (seq > previous) retireParentQueue(sessionID);
      }
    }
    if (
      type === 'session.tool.failed' &&
      typeof data.id === 'string' &&
      typeof data.assistantMessageID === 'string'
    ) {
      activation.refuse(sessionID, {
        id: data.id,
        messageID: data.assistantMessageID,
      });
    }
    const isFailure = type === 'session.execution.failed';
    if (!child) return isFailure && wasAdmissionFailureHandled(sessionID, seq);
    if (source)
      child.cursors.set(source, Math.max(child.cursors.get(source) ?? -1, seq));
    for (const binding of child.calls) binding.observationChanged?.();
    if (type === 'session.agent.selected' && typeof data.agent === 'string') {
      if (seq > (child.agentSelection?.seq ?? -1)) {
        child.agentSelection = { seq, agent: data.agent };
      }
      return false;
    }
    if (type === 'session.model.selected') {
      if (
        seq <= (child.modelSelection?.seq ?? -1) ||
        !isRecord(data.model) ||
        typeof data.model.providerID !== 'string' ||
        typeof data.model.id !== 'string'
      )
        return false;
      const model = `${data.model.providerID}/${data.model.id}`;
      child.modelSelection = { seq, id: model };
      for (const owner of new Set(
        [...child.calls].map((binding) => binding.scheduler),
      )) {
        owner.migrateTask(sessionID, model);
      }
      for (const binding of child.calls) confirmModelHandoff(child, binding);
      return false;
    }
    if (type === 'session.moved') {
      const location = sessionLocation(data);
      if (!location) return false;
      const next = nativeAdmissionScope(location);
      const sourceScope = source && nativeAdmissionScope(source);
      const lastMove = child.moveSeq ?? -1;
      const epoch =
        source && sourceScope === next
          ? nativeAdmissionObservers(next)?.get(source)
          : undefined;
      const sameScope =
        child.location && nativeAdmissionScope(child.location) === next;
      for (const binding of child.calls) {
        if (
          binding.recoveredBusyAt !== undefined &&
          sourceScope &&
          sourceScope !== next
        ) {
          binding.recoveredClosedThrough = Math.max(
            binding.recoveredClosedThrough ?? -1,
            seq,
          );
        }
        const anchor = binding.anchorSeq ?? -1;
        if (seq <= anchor || binding.anchorScope === undefined) continue;
        if (next !== binding.anchorScope) {
          // The established FIFO can still see an actual departure before a
          // return that a late subscriber has already pulled.
          binding.pendingSameScopeMove = undefined;
          continue;
        }
        if (
          epoch === undefined ||
          binding.enqueueSeq !== undefined ||
          binding.deliveredSeq !== undefined ||
          seq < lastMove
        )
          continue;
        const pending = binding.pendingSameScopeMove === lastMove;
        if (
          !pending &&
          (lastMove > anchor || (!sameScope && !binding.promptScopeCaptured))
        )
          continue;
        if (wasObservingPrompt(binding, epoch)) {
          advancePreEnqueueAnchor(binding, next, seq);
        } else if (sameScope && seq > lastMove) {
          // Only an enrolled witness can corroborate its own FIFO. Until
          // then, allow those witnesses to pull this exact boundary.
          binding.pendingSameScopeMove = seq;
        }
      }
      if (seq > lastMove) {
        child.moveSeq = seq;
        child.location = location;
      }
      if (source && sourceScope === next) {
        // Preserve an open interval; only an arrival needs a new span.
        const span = spanAt(child, source, seq);
        if (!span) addSpan(child, source, seq, 'move');
        else if (epoch !== undefined && span.awaitingMove === seq)
          span.awaitingMove = undefined;
      } else if (source) {
        // Keep the departure fence even if preparation had not published
        // any inbox receipts when the child left this subscriber's scope.
        const previous = spanBefore(child, source, seq);
        const prior =
          !previous || (previous.exit && previous.exit.seq < seq)
            ? addSpan(child, source, seq - 1, 'initial')
            : previous;
        if (prior) prior.exit = { seq, scope: next };
      }
      reconcileReceipts(child, sessionID);
      return false;
    }
    if (type === 'session.execution.started') {
      child.latestStart = Math.max(child.latestStart ?? -1, seq);
      const span = addSpan(child, source, seq, 'start');
      if (span && isHostTimestamp(event.created))
        span.startedAt ??= event.created;
      reconcileReceipts(child, sessionID);
      return false;
    }
    if (
      type === 'session.inbox.enqueued' ||
      type === 'session.inbox.delivered' ||
      type === 'session.inbox.cancelled'
    ) {
      const inboxID = data.inboxID;
      if (typeof inboxID !== 'string') return false;
      const boundary = spanBefore(child, source, seq);
      const departed = boundary?.exit && seq >= boundary.exit.seq;
      const prior = departed ? undefined : boundary;
      const span =
        type === 'session.inbox.cancelled' ||
        (departed && type === 'session.inbox.enqueued')
          ? undefined
          : !prior || (prior.terminal && prior.terminal.seq < seq)
            ? addSpan(child, source, seq - 1, 'initial')
            : prior;
      if (span && type === 'session.inbox.delivered') {
        span.firstDelivery = Math.min(span.firstDelivery ?? Infinity, seq);
      } else if (span) {
        span.firstEnqueues ??= [];
        const enqueues = span.firstEnqueues;
        // Two distinct inboxes are enough to disprove sole preparation.
        if (!enqueues.some((entry) => entry.id === inboxID)) {
          enqueues.push({ id: inboxID, seq });
          enqueues.sort((a, b) => a.seq - b.seq);
          if (enqueues.length > 2) enqueues.pop();
        }
      }
      for (const binding of child.calls) {
        if (binding.inboxID !== inboxID) continue;
        if (type === 'session.inbox.cancelled') {
          if (binding.deliveredSeq === undefined) finish(binding, 'cancelled');
          continue;
        }
        child.location ??= source;
        const scope = source && nativeAdmissionScope(source);
        const destination = movedScopeAfterAnchor(child, binding);
        const afterMove = seq > (child.moveSeq ?? -1);
        if (
          type === 'session.inbox.enqueued' &&
          (departed ||
            (afterMove && destination && scope && scope !== destination))
        ) {
          // A stale prompt acquisition can still commit an exact enqueue.
          // Record admission, but not local execution proof across this gap.
          binding.enqueueSeq ??= seq;
          confirmModelHandoff(child, binding);
          continue;
        }
        if (scope && afterMove) {
          const current = destination ?? binding.anchorScope;
          if (current === undefined || current === scope) {
            binding.anchorScope = scope;
            binding.anchorSeq = child.moveSeq;
            binding.pendingSameScopeMove = undefined;
          }
        }
        if (!span) continue;
        const receipt = span.inbox.get(binding) ?? {};
        if (type === 'session.inbox.enqueued') {
          receipt.enqueued ??= seq;
          binding.enqueueSeq ??= seq;
        } else {
          receipt.delivered ??= seq;
          binding.deliveredSeq ??= seq;
        }
        span.inbox.set(binding, receipt);
        confirmModelHandoff(child, binding);
      }
      reconcileReceipts(child, sessionID);
      return false;
    }
    if (type === 'session.step.started' || type === 'session.step.failed') {
      const span = spanAt(child, source, seq);
      if (span)
        span.stepRefusal =
          type === 'session.step.failed' &&
          isContentFilterStep(data) &&
          typeof data.assistantMessageID === 'string' &&
          isRecord(data.error) &&
          typeof data.error.message === 'string'
            ? { id: data.assistantMessageID, message: data.error.message, seq }
            : undefined;
      return false;
    }
    if (!Object.hasOwn(terminalStates, type)) return false;
    const state =
      type === 'session.execution.interrupted' && data.reason === 'shutdown'
        ? 'shutdown'
        : terminalStates[type as keyof typeof terminalStates];
    // A recovered record needs no inbox match. Evaluate each exact terminal
    // against the census cutoff, independently of older span receipts.
    if (
      state !== 'shutdown' &&
      seq > (child.latestStart ?? -1) &&
      isHostTimestamp(event.created)
    ) {
      for (const binding of child.calls) {
        if (
          binding.recoveredBusyAt !== undefined &&
          event.created >= binding.recoveredBusyAt
        )
          finish(binding, state);
      }
      if (!child.calls.size) return isFailure;
    }
    const span =
      spanAt(child, source, seq) ?? addSpan(child, source, seq - 1, 'initial');
    if (!span || span.terminal) return isFailure;
    const terminalLocation = source ?? child.location;
    span.terminal = child.spans.find(
      (candidate) => candidate.terminal?.seq === seq,
    )?.terminal ?? {
      seq,
      state,
      created: typeof event.created === 'number' ? event.created : undefined,
      failure:
        isFailure &&
        isRecord(data.error) &&
        typeof data.error.message === 'string'
          ? {
              event,
              message: data.error.message,
              scope: terminalLocation && nativeAdmissionScope(terminalLocation),
            }
          : undefined,
    };
    reconcileReceipts(child, sessionID);
    return isFailure;
  }

  async function readResumeIdentity(
    session: WrapOptions['session'],
    sessionID: string,
    signal: AbortSignal,
  ): Promise<Record<string, unknown> | null | undefined> {
    if (!session?.get || signal.aborted) return;
    try {
      const result = await withTimeout(
        session.get({ sessionID }, { signal }),
        5_000,
        'Native resume identity lookup timed out',
      );
      const info =
        isRecord(result) && isRecord(result.data) ? result.data : result;
      // Only an unavailable read may fall back to tracked launch identity.
      return isRecord(info) && info.id === sessionID ? info : null;
    } catch (error) {
      if (isRecord(error) && error._tag === 'SessionNotFoundError') return null;
      // Native still validates synchronous calls when the read fails.
    }
  }

  function sessionLocation(
    info: Record<string, unknown> | null | undefined,
  ): NativeAdmissionEventSource | undefined {
    const location = info?.location;
    if (
      !isRecord(location) ||
      typeof location.directory !== 'string' ||
      !location.directory ||
      (location.workspaceID !== undefined &&
        typeof location.workspaceID !== 'string')
    )
      return;
    return { directory: location.directory, workspaceID: location.workspaceID };
  }

  function idleResumeSince(info: Record<string, unknown>) {
    const time = info.time;
    if (
      !isRecord(time) ||
      !isHostTimestamp(time.created) ||
      !isHostTimestamp(time.updated) ||
      (time.busy !== undefined && !isHostTimestamp(time.busy)) ||
      hostRunningSince(info) !== undefined
    )
      return;
    const round = hostRoundStateOf(info);
    if (round.kind === 'terminal') return round.idleAt;
    if (round.kind === 'pending' && time.busy === undefined)
      return time.created;
  }

  function tryHoldRunningRound(
    child: ChildBindings,
    sessionID: string,
    info: Record<string, unknown>,
    targetModel: string | undefined,
    forwardedModel: string | undefined,
  ) {
    const busy = hostRunningSince(info);
    if (busy === undefined) return;
    const location = sessionLocation(info);
    if (
      !location ||
      !child.location ||
      normalizeScopeDirectory(location.directory) !==
        normalizeScopeDirectory(child.location.directory) ||
      (location.workspaceID !== undefined &&
        location.workspaceID !== child.location.workspaceID)
    )
      return;
    const start = child.latestStart;
    // The host projects execution.started.created into time.busy. A sample
    // that matches another round (or was overtaken by a terminal) cannot steer.
    if (
      child.spans.some(
        ({ terminal }) =>
          terminal &&
          (start !== undefined
            ? terminal.seq > start
            : terminal.created === undefined || terminal.created >= busy),
      )
    )
      return;
    const witnesses = child.spans.filter(
      (span) =>
        span.kind === 'start' &&
        span.since === start &&
        span.startedAt === busy,
    );
    if (!witnesses.length) return;
    for (const binding of child.calls) {
      const admissionID = binding.ticket.id;
      if (
        binding.scheduler !== scheduler ||
        binding.parentID !== info.parentID ||
        binding.recoveredBusyAt !== undefined ||
        binding.settlement ||
        admissionID === undefined ||
        !witnesses.some((span) =>
          provesBinding(child, span, binding, Infinity, 'failure'),
        )
      )
        continue;
      const ticket =
        forwardedModel !== undefined
          ? binding.scheduler.tryHoldReservation(
              admissionID,
              sessionID,
              forwardedModel,
              { pinTargetModel: true },
            )
          : targetModel === undefined
            ? binding.scheduler.tryHoldReservation(admissionID, sessionID)
            : binding.scheduler.tryHoldReservation(
                admissionID,
                sessionID,
                targetModel,
              );
      if (ticket) return { ticket, busy };
    }
  }

  function wrap(
    execute: Execute,
    lease: AdmissionLease,
    options: WrapOptions = {},
  ): Execute {
    const { signal: leaseSignal, activations, unlaunched } = lease;
    const deferred = options.activation;
    const canDefer = () =>
      !activations.aborted && deferred?.isAvailable?.() !== false;
    return async (input, rawContext) => {
      const {
        [resumeIdentityEvidence]: evidence,
        [implicitResumeIdentity]: routedProof,
        ...context
      } = rawContext as NativeToolContext;
      const waitSignal = context.signal
        ? AbortSignal.any([context.signal, leaseSignal])
        : leaseSignal;
      waitSignal.throwIfAborted();
      if (!isRecord(input)) return execute(input, context);
      const {
        id,
        depends_on,
        [activationField]: token,
        [implicitResumeIdentity]: decodedProof,
        ...native
      } = input as NativeInput;
      const implicitResume = routedProof ?? decodedProof;
      if (options.shouldManageSession?.(context.sessionID) === false) {
        if (token !== undefined)
          throw new Error('Queued subagent activation is not ready');
        return execute(input, context);
      }
      const { depends_on: dependsOn } = taskDependencyFieldsSchema.parse({
        id,
        depends_on,
      });
      const resumeID =
        typeof native.sessionID === 'string' ? native.sessionID : undefined;
      const plainFollowup =
        token === undefined && id === undefined && dependsOn === undefined;
      // Presets wrap admission, so this is the override the host will receive.
      const forwardedModel =
        typeof native.model === 'string' && native.model !== ''
          ? native.model
          : undefined;
      const modelLanesConfigured = () => {
        const { modelConcurrency, providerConcurrency } =
          scheduler.configSnapshot();
        return (
          Object.keys(modelConcurrency).length > 0 ||
          Object.keys(providerConcurrency).length > 0
        );
      };
      const needsRetainedModel = () =>
        forwardedModel === undefined && modelLanesConfigured();
      const readSample = async (sessionID: string, fresh = false) => {
        const tracked = bindings.get(sessionID);
        const selection = tracked?.agentSelection;
        const modelSeq = tracked?.modelSelection?.seq;
        const cached =
          evidence?.sessionID === sessionID ? evidence.identity : null;
        // A cached wrong owner cannot justify an uncharged continuation.
        if (!fresh && evidence && cached?.parentID !== context.sessionID)
          return { selection, modelSeq, info: null, cached: true as const };
        if (fresh || !evidence || options.session?.get) {
          const info = await readResumeIdentity(
            options.session,
            sessionID,
            waitSignal,
          );
          if (info !== undefined || fresh || !evidence)
            return { selection, modelSeq, info, cached: false as const };
        }
        return { selection, modelSeq, info: cached, cached: true as const };
      };
      type Sample = Awaited<ReturnType<typeof readSample>>;
      const sampledAgent = (sessionID: string, sample: Sample) => {
        const selection = bindings.get(sessionID)?.agentSelection;
        const agent = sample.info?.agent;
        // Projection precedes publication, but an event that arrives during
        // a read can be either newer than its snapshot or buffered and older.
        if (
          selection &&
          (sample.cached || selection !== sample.selection) &&
          selection.agent !== agent
        )
          return;
        if (typeof agent === 'string' && agent.trim() !== '') return agent;
      };
      const retainedModel = (sessionID: string, sample: Sample) => {
        if (
          sample.cached ||
          sample.info?.parentID !== context.sessionID ||
          typeof native.agent !== 'string' ||
          sampledAgent(sessionID, sample) !== native.agent ||
          bindings.get(sessionID)?.modelSelection?.seq !== sample.modelSeq
        )
          return;
        return readNativeModel(sample.info.model, true)?.id;
      };
      const assertImplicitIdentity = (sessionID: string, sample: Sample) => {
        if (
          implicitResume?.sessionID !== sessionID ||
          implicitResume.identity?.parentID !== context.sessionID ||
          implicitResume.identity.agent !== native.agent ||
          sample.info?.parentID !== context.sessionID ||
          sampledAgent(sessionID, sample) !== native.agent
        )
          throw new Error('Subagent resume identity changed');
      };
      let implicitSample: Sample | undefined;
      if (implicitResume) {
        if (!resumeID) throw new Error('Subagent resume identity changed');
        implicitSample = await readSample(resumeID);
        assertImplicitIdentity(resumeID, implicitSample);
      }
      const resumeAgentFrom = (sessionID: string, sample: Sample) => {
        const agent = sampledAgent(sessionID, sample);
        if (
          !waitSignal.aborted &&
          sample.info?.parentID === context.sessionID &&
          (native.agent === undefined || native.agent === agent)
        )
          return agent;
      };
      let advisoryResumeReadPending = false;
      const readResumeAgent = async (sessionID: string) => {
        advisoryResumeReadPending = true;
        try {
          return resumeAgentFrom(sessionID, await readSample(sessionID));
        } finally {
          advisoryResumeReadPending = false;
        }
      };
      const ownedTrackedChild = (sessionID: string) => {
        const child = bindings.get(sessionID);
        if (
          child &&
          [...child.calls].some(
            (binding) => binding.parentID === context.sessionID,
          )
        )
          return child;
      };
      const steeringChild = async (sessionID: string, initial?: Sample) => {
        const tracked = ownedTrackedChild(sessionID);
        if (!tracked) return {};
        if (
          evidence &&
          (evidence.sessionID !== sessionID ||
            evidence.identity?.parentID !== context.sessionID)
        )
          return {};
        if (typeof native.agent !== 'string') return {};
        if (
          !tracked.agentSelection &&
          evidence &&
          evidence.identity?.agent !== native.agent
        )
          return {};
        const sample = initial ?? (await readSample(sessionID, true));
        if (
          sample.info !== undefined &&
          sample.info?.parentID !== context.sessionID
        )
          return {};
        return { tracked, sample };
      };
      const tryHoldSteering = (
        sessionID: string,
        { tracked, sample }: Awaited<ReturnType<typeof steeringChild>>,
      ) => {
        waitSignal.throwIfAborted();
        if (
          !tracked ||
          tracked !== ownedTrackedChild(sessionID) ||
          !sample ||
          sample.cached ||
          sample.info?.parentID !== context.sessionID ||
          sampledAgent(sessionID, sample) !== native.agent ||
          unlaunchedByParent.get(context.sessionID)?.stopCheck
        )
          return;
        if (implicitResume) assertImplicitIdentity(sessionID, sample);
        const target = forwardedModel ?? retainedModel(sessionID, sample);
        if (target === undefined && modelLanesConfigured()) return;
        return tryHoldRunningRound(
          tracked,
          sessionID,
          sample.info,
          target,
          forwardedModel,
        );
      };
      const previouslyTracked =
        resumeID && plainFollowup ? ownedTrackedChild(resumeID) : undefined;
      // No await after a hold succeeds until native dispatch. The proof is
      // dispatch-time only; OpenCode still owns permission and prompt routing.
      let hold =
        plainFollowup && resumeID
          ? tryHoldSteering(
              resumeID,
              await steeringChild(resumeID, implicitSample),
            )
          : undefined;
      if (!hold) {
        const census = seedRecovered(options.session, lease.signal);
        if (census) {
          await waitForAdmission(census, waitSignal);
          if (
            plainFollowup &&
            resumeID &&
            ownedTrackedChild(resumeID) !== previouslyTracked
          )
            hold = tryHoldSteering(resumeID, await steeringChild(resumeID));
        }
      }
      const ordinaryResumeModel = async (sessionID: string, sample: Sample) => {
        const before = sampledAgent(sessionID, sample);
        const requested = native.agent;
        if (
          !before ||
          typeof requested !== 'string' ||
          sample.cached ||
          sample.info?.parentID !== context.sessionID
        )
          return;
        const target =
          before === requested
            ? { agent: requested, model: retainedModel(sessionID, sample) }
            : implicitResume
              ? undefined
              : await options.resolveResumeModel?.(requested, sample.info);
        if (
          !target?.model ||
          sampledAgent(sessionID, sample) !== before ||
          bindings.get(sessionID)?.modelSelection?.seq !== sample.modelSeq
        )
          return;
        return { before, agent: target.agent, model: target.model };
      };
      let selectedResume: Awaited<ReturnType<typeof ordinaryResumeModel>>;
      let selectedModel: string | undefined;
      if (!hold) {
        selectedModel = forwardedModel;
        if (resumeID && needsRetainedModel()) {
          const sample = await readSample(resumeID, true);
          if (implicitResume) assertImplicitIdentity(resumeID, sample);
          selectedResume = await ordinaryResumeModel(resumeID, sample);
          selectedModel = selectedResume?.model;
          if (selectedModel === undefined)
            throw new Error(
              'Cannot verify the retained subagent model for admission',
            );
        } else if (selectedModel === undefined) {
          selectedModel = await options.resolveModel?.(
            native,
            context.sessionID,
          );
        }
      }
      const resumeSample =
        token !== undefined && resumeID
          ? await readSample(resumeID)
          : undefined;
      const resumeAgent =
        resumeID && resumeSample
          ? resumeAgentFrom(resumeID, resumeSample)
          : undefined;
      if (!hold) waitSignal.throwIfAborted();
      const ticket =
        hold?.ticket ??
        (token === undefined
          ? scheduler.acquire({
              id: typeof id === 'string' ? id : undefined,
              dependsOn,
              model: selectedModel?.split('#', 1)[0],
              parentSessionID: context.sessionID,
              previousSessionID: resumeID,
              retainRecord: true,
              shareCapacity: scheduler.holdsReservation(context.sessionID),
            })
          : activation.claim({
              token,
              parentID: context.sessionID,
              parentAgent: context.agent,
              leaseSignal: activations,
              call:
                context.id && context.messageID
                  ? { id: context.id, messageID: context.messageID }
                  : undefined,
              model: selectedModel,
              resumeAgent,
              input: native,
            }));
      if (token !== undefined) {
        const publication = presetPublication.getStore();
        if (publication?.lease === lease && !publication.done) {
          publication.done = Promise.withResolvers<void>();
          lease.publications.add(publication.done.promise);
        }
      }
      const admissionSignal = token === undefined ? waitSignal : context.signal;
      if (token === undefined) unlaunched.add(ticket);
      const parentTicket = trackUnlaunched(
        context.sessionID,
        ticket,
        options.session,
      );
      const forgetUnlaunched = () => {
        unlaunched.delete(ticket);
        parentTicket.forget();
      };
      let handedOff = false;
      const launch = new AbortController();
      const forwardAbort = () => launch.abort(context.signal?.reason);
      const binding: Binding = {
        ticket,
        parentID: context.sessionID,
        scheduler,
        session: options.session,
        removeLocalBinding: () => localBindings.delete(binding),
        newChild: !resumeID,
        busyResumeAt: hold?.busy,
        acceptingPrompt: true,
        held: hold !== undefined,
        confirmModelHandoff:
          hold && forwardedModel !== undefined
            ? ticket.confirmModelHandoff
            : undefined,
        stopForwardingAbort: () =>
          context.signal?.removeEventListener('abort', forwardAbort),
      };
      try {
        if (
          !hold &&
          token === undefined &&
          deferred &&
          canDefer() &&
          !context.automation
        ) {
          const initial = ticket.snapshot();
          const agent =
            resumeID &&
            (initial.state === 'queued' || initial.state === 'postponed')
              ? await Promise.race([
                  readResumeAgent(resumeID),
                  // Once promoted or retired, this is no longer a deferred call.
                  ticket.ready.then(
                    () => undefined,
                    () => undefined,
                  ),
                ])
              : typeof native.agent === 'string'
                ? native.agent
                : undefined;
          const { state, logicalID } = ticket.snapshot();
          if (
            (state === 'queued' || state === 'postponed') &&
            !waitSignal.aborted &&
            canDefer() &&
            (!resumeID || agent !== undefined) &&
            deferred.shouldDefer?.(agent) !== false &&
            activation.defer(
              {
                ticket,
                parentID: context.sessionID,
                parentAgent: context.agent,
                model: selectedModel,
                modelWasImplicit: context.slimAutoSelectedModel,
                resumeAgent: resumeID ? agent : undefined,
                leaseSignal: activations,
                input: native,
                onClose: parentTicket.forget,
              },
              deferred,
            )
          ) {
            handedOff = true;
            unlaunched.delete(ticket);
            const output = {
              status: 'queued',
              id: logicalID,
              admission_id: ticket.id,
            };
            return {
              output,
              content: `Queued ${ticket.id} (${logicalID}); no child started. Acknowledge it and end your response. Do not wait, poll, or resubmit. Activate only if still authorized, using the exact token from a ready notice.`,
              metadata: output,
            };
          }
        }
        if (!hold) {
          if (token === undefined && options.requireObserverForWait)
            await waitForObservedAdmission(ticket, admissionSignal);
          else await waitForAdmission(ticket.ready, admissionSignal);
        }
        let resumeLocation: NativeAdmissionEventSource | undefined;
        // No additional await between the final completed Stop check, the
        // synchronous claim, and entering the host executor.
        for (;;) {
          const stop = parentTicket.pending.stopCheck;
          if (stop) {
            if (hold) throw new Error('Subagent admission no longer available');
            await waitForAdmission(stop, admissionSignal);
            continue;
          }
          // A promoted named call need not wait for the guarded seam's
          // outstanding advisory lookup. Its prompt can still prove location.
          if (
            !hold &&
            resumeID &&
            (implicitResume ||
              token !== undefined ||
              selectedResume !== undefined ||
              needsRetainedModel() ||
              (options.session?.get && !advisoryResumeReadPending))
          ) {
            const stopBeforeRead = parentTicket.pending.stop;
            const tracked = bindings.get(resumeID);
            const selection = watchNativeResumeSelection(
              resumeID,
              {
                agent: tracked?.agentSelection?.seq,
                model: tracked?.modelSelection?.seq,
              },
              waitSignal,
            );
            try {
              const current = await readSample(resumeID, true);
              if (
                parentTicket.pending.stopCheck ||
                parentTicket.pending.stop !== stopBeforeRead
              )
                continue;
              if (implicitResume) assertImplicitIdentity(resumeID, current);
              if (selectedResume || needsRetainedModel()) {
                const target = await ordinaryResumeModel(resumeID, current);
                if (
                  parentTicket.pending.stopCheck ||
                  parentTicket.pending.stop !== stopBeforeRead
                )
                  continue;
                if (implicitResume) assertImplicitIdentity(resumeID, current);
                if (
                  !target ||
                  sampledAgent(resumeID, current) !== target.before ||
                  bindings.get(resumeID)?.modelSelection?.seq !==
                    current.modelSeq ||
                  target.before !== selectedResume?.before ||
                  target.agent !== selectedResume.agent ||
                  target.model !== selectedResume.model
                )
                  throw new Error(
                    'The retained subagent model changed before admission',
                  );
              }
              if (
                token !== undefined &&
                resumeAgentFrom(resumeID, current) !== resumeAgent
              )
                throw new Error(
                  'Queued subagent identity changed before activation',
                );
              if (
                !current.cached &&
                current.info?.parentID === context.sessionID
              ) {
                resumeLocation = sessionLocation(current.info);
                if (resumeLocation) {
                  binding.idleResumeAt = idleResumeSince(current.info);
                  binding.busyResumeAt = hostRunningSince(current.info);
                }
              }
              if (
                selection.changed(
                  selectedResume !== undefined || needsRetainedModel(),
                )
              )
                throw new Error('Subagent selection changed before admission');
            } finally {
              selection.close();
            }
          }
          break;
        }
        admissionSignal?.throwIfAborted();
        if (!ticket.claimDispatch())
          throw new Error('Subagent admission no longer available');
        forgetUnlaunched();
        context.signal?.addEventListener('abort', forwardAbort, { once: true });
        const scope = resumeID
          ? resumeLocation?.workspaceID !== undefined
            ? resumeLocation
            : undefined
          : (options.scope ?? { directory });
        const result = await withNativeAdmissionPrompt(
          (event, source) => capturePrompt(binding, event, source),
          () =>
            execute(native, {
              ...context,
              signal: launch.signal,
              async progress(update: Record<string, unknown>) {
                if (
                  hold &&
                  typeof update.sessionID === 'string' &&
                  update.sessionID !== resumeID
                )
                  throw new Error(
                    'Held subagent reported a different child session ID',
                  );
                if (typeof update.sessionID === 'string' && !binding.childID) {
                  ticket.bind(update.sessionID, { share: true });
                  registerChild(
                    binding,
                    update.sessionID,
                    !resumeID || update.sessionID === resumeID
                      ? scope
                      : undefined,
                  );
                  scheduleObservationCheck();
                }
                await context.progress(update);
              },
            }),
        );
        if (!binding.childID) {
          finish(binding, 'error');
          return result;
        }
        if (!binding.inboxID && !binding.finished) {
          ticket.noteObservationError(
            'OpenCode accepted the child, but its exact prompt was not observed',
          );
          // A pre-approval busy round may already have ended. Without the
          // held prompt's inbox ID, its terminal cannot release this hold.
          if (!hold) {
            binding.accepted = true;
            reconcileUnidentifiedPrompt(binding);
          }
        }
        return appendAdmissionIdentity(result, ticket);
      } catch (error) {
        // After prompt capture, rejection may follow a committed enqueue.
        // Keep the binding until the exact native lifecycle resolves it.
        if (
          binding.inboxID === undefined &&
          binding.enqueueSeq === undefined &&
          binding.deliveredSeq === undefined
        )
          finish(
            binding,
            launch.signal.aborted ||
              (binding.childID === undefined && admissionSignal?.aborted)
              ? 'cancelled'
              : 'error',
          );
        throw error;
      } finally {
        binding.acceptingPrompt = false;
        binding.observationChanged?.();
        binding.stopForwardingAbort();
        if (!handedOff) {
          forgetUnlaunched();
          ticket.releaseIfUnbound();
        }
      }
    };
  }

  function enableMirror() {
    mirror ??= createQueueMirrorPublisher({
      projectDirectory: directory,
      publisherID: `process-${process.pid}`,
      runtimeID,
      source: scheduler,
    });
    mirror.notify();
    mirrorOwners += 1;
  }

  return {
    scheduler,
    observeEvent,
    acquire(
      nextConfig: BackgroundTaskConcurrencyConfig,
      showMirror: boolean,
      recover?: NativeAdmissionRecovery,
    ) {
      if (teardown !== undefined) {
        clearTimeout(teardown);
        teardown = undefined;
      }
      owners += 1;
      if (showMirror) enableMirror();
      const controller = new AbortController();
      const activations = new AbortController();
      const lease: AdmissionLease = {
        signal: controller.signal,
        activations: activations.signal,
        unlaunched: new Set(),
        publications: new Set(),
      };
      const unregisterRecovery = recover
        ? registerNativeAdmissionRecovery(directory, recover)
        : undefined;
      // Preserve runtime limit changes across an unchanged plugin reload.
      if (JSON.stringify(nextConfig) !== JSON.stringify(configAtAcquisition)) {
        configAtAcquisition = nextConfig;
        scheduler.updateConfig(nextConfig);
      }
      let released = false;
      let stopObserving: (() => void) | undefined;
      const invalidate = () => {
        activations.abort();
        stopObserving?.();
        stopObserving = undefined;
      };
      // The pending fence is lease-local. Native's own signal takes over once
      // a ticket is claimed or the ordinary executor is about to start.
      const retire = () => {
        if (controller.signal.aborted) return;
        scheduler.withoutPromotion(() => {
          controller.abort();
          for (const ticket of lease.unlaunched) ticket.settle('cancelled');
          lease.unlaunched.clear();
          invalidate();
        });
      };
      return {
        scheduler,
        ownsSession: (id: string) =>
          scheduler.hasParentSessionID(id) ||
          [...(bindings.get(id)?.calls ?? [])].some(
            (binding) => binding.scheduler === scheduler,
          ),
        capturePrompt: captureNativeAdmissionPrompt,
        prepareActivation: (
          input: unknown,
          parentID: string,
          parentAgent?: string,
          call?: NativeActivationCall,
        ) =>
          activation.prepare(
            input,
            {
              parentID,
              parentAgent,
              leaseSignal: activations.signal,
            },
            call,
          ),
        refuseActivation: (
          call: NativeActivationCall & { sessionID: string; agent: string },
        ) =>
          activation.refuse(call.sessionID, call, {
            parentID: call.sessionID,
            parentAgent: call.agent,
            leaseSignal: activations.signal,
          }),
        observeStream(source: NativeAdmissionEventSource = { directory }) {
          if (!stopObserving && !activations.signal.aborted)
            stopObserving = openNativeAdmissionObserver(source);
        },
        invalidate,
        retire,
        waitForTasks,
        publishingClaim: () => {
          const scope = presetPublication.getStore();
          return scope?.lease === lease && scope.done !== undefined;
        },
        drainClaimedPublications: () =>
          lease.publications.size
            ? Promise.all(lease.publications).then(() => undefined)
            : undefined,
        wrapPresetPublication:
          (execute: Execute): Execute =>
          async (input, context) => {
            const scope: NonNullable<
              ReturnType<typeof presetPublication.getStore>
            > = { lease };
            return presetPublication.run(scope, async () => {
              try {
                return await execute(input, context);
              } finally {
                if (scope.done) {
                  lease.publications.delete(scope.done.promise);
                  scope.done.resolve();
                  scope.done = undefined;
                }
              }
            });
          },
        wrap: (execute: Execute, options?: WrapOptions) =>
          wrap(execute, lease, options),
        observeEvent(
          event: Record<string, unknown>,
          source?: NativeAdmissionEventSource,
        ) {
          observeNativeAdmissionEvidence(
            event,
            source,
            source?.directory ?? directory,
          );
          return observeEvent(event, source);
        },
        queueMirrorPublisher: mirror,
        async release() {
          if (released) return;
          released = true;
          retire();
          unregisterRecovery?.();
          if (showMirror) mirrorOwners -= 1;
          owners -= 1;
          if (mirrorOwners === 0 && owners > 0) {
            mirror?.dispose();
            mirror = undefined;
          }
          if (owners === 0) {
            teardown = setTimeout(() => {
              mirror?.dispose();
              scheduler.dispose();
              for (const binding of localBindings) remove(binding);
              runtimes.delete(directory);
            }, 0);
            teardown.unref?.();
          }
        },
      };
    },
  };
}

const runtimes = new Map<string, ReturnType<typeof createRuntime>>();

export function acquireNativeAdmissionRuntime(
  directory: string,
  config: Partial<BackgroundTaskConcurrencyConfig> = {},
  options: { mirror?: boolean; recover?: NativeAdmissionRecovery } = {},
) {
  const limits = { ...unlimited, ...config };
  let runtime = runtimes.get(directory);
  if (!runtime) {
    runtime = createRuntime(directory, limits);
    runtimes.set(directory, runtime);
  }
  return runtime.acquire(limits, options.mirror === true, options.recover);
}
