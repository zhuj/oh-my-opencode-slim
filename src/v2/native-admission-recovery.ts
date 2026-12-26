import { AsyncLocalStorage } from 'node:async_hooks';
import { normalizeScopeDirectory } from '../utils/event-directory-scope';
import { getGlobalStore } from '../utils/global-store';
import { isRecord } from '../utils/guards';

export type NativeAdmissionRecovery = (
  event: Record<string, unknown>,
  sessionID: string,
  message: string,
  evidence?: { stepID?: string },
) => Promise<string | undefined> | undefined;

export type NativeAdmissionEventSource = {
  readonly directory: string;
  readonly workspaceID?: string;
};

// The Promise executor preserves the native call's async context across
// Effect fibers. A moved child reaches the existing prompt hook in its own
// plugin scope, even if that scope has admission disabled.
type CapturePrompt = (
  event: unknown,
  source?: NativeAdmissionEventSource,
) => void;
const promptAdmission = getGlobalStore(
  'oh-my-opencode-slim.native-admission-prompt',
  () => new AsyncLocalStorage<CapturePrompt>(),
);

export function captureNativeAdmissionPrompt(
  event: unknown,
  source?: NativeAdmissionEventSource,
) {
  promptAdmission.getStore()?.(event, source);
}

export function withNativeAdmissionPrompt<T>(
  capture: CapturePrompt,
  execute: () => T,
): T {
  return promptAdmission.run(capture, execute);
}

export function nativeAdmissionScope(source: NativeAdmissionEventSource) {
  return JSON.stringify([
    normalizeScopeDirectory(source.directory),
    source.workspaceID,
  ]);
}

const observers = getGlobalStore(
  'oh-my-opencode-slim.admission-observers',
  () => ({
    epoch: 0,
    scopes: new Map<string, Map<NativeAdmissionEventSource, number>>(),
    listeners: new Set<() => void>(),
  }),
);

export function openNativeAdmissionObserver(
  source: NativeAdmissionEventSource,
) {
  const key = nativeAdmissionScope(source);
  const sources = observers.scopes.get(key) ?? new Map();
  sources.set(source, ++observers.epoch);
  observers.scopes.set(key, sources);
  for (const listener of observers.listeners) listener();
  return () => {
    if (!sources.delete(source)) return;
    if (!sources.size) observers.scopes.delete(key);
    for (const listener of observers.listeners) listener();
  };
}

export function watchNativeAdmissionObservers(listener: () => void) {
  observers.listeners.add(listener);
  return () => observers.listeners.delete(listener);
}

export const nativeAdmissionObserverEpoch = () => observers.epoch;
export const nativeAdmissionObservers = (key: string | undefined) =>
  key === undefined ? undefined : observers.scopes.get(key);
type RecoveryOwner = symbol | NativeAdmissionEventSource;

const resolvers = getGlobalStore(
  'oh-my-opencode-slim.native-admission-recovery',
  () => new Map<string, Map<RecoveryOwner, NativeAdmissionRecovery>>(),
);

// Origin and destination subscribers can overlap a reload. Retain only the
// exact failures already dispatched, even after their admission settles.
const HANDLED_FAILURE_LIMIT = 512;
const handledFailures = getGlobalStore(
  'oh-my-opencode-slim.native-admission-handled-failures',
  () => new Set<string>(),
);

export function wasAdmissionFailureHandled(sessionID: string, seq: number) {
  return handledFailures.has(JSON.stringify([sessionID, seq]));
}

export function markAdmissionFailureHandled(sessionID: string, seq: number) {
  handledFailures.add(JSON.stringify([sessionID, seq]));
  if (handledFailures.size > HANDLED_FAILURE_LIMIT) {
    const oldest = handledFailures.values().next().value;
    if (oldest !== undefined) handledFailures.delete(oldest);
  }
}
export function wasTrackedAdmissionFailureDispatched(
  event: Record<string, unknown>,
) {
  const { data, durable } = event;
  return (
    event.type === 'session.execution.failed' &&
    isRecord(data) &&
    typeof data.sessionID === 'string' &&
    isRecord(durable) &&
    durable.aggregateID === data.sessionID &&
    typeof durable.seq === 'number' &&
    wasAdmissionFailureHandled(data.sessionID, durable.seq)
  );
}

export const nativeAdmissionChildrenKey =
  'oh-my-opencode-slim.native-admission-children';

export function registerNativeAdmissionRecovery(
  location: string | NativeAdmissionEventSource,
  resolver: NativeAdmissionRecovery,
  workspaceID?: string,
): () => void {
  const source =
    typeof location === 'string'
      ? { directory: location, workspaceID }
      : location;
  const path = nativeAdmissionScope(source);
  const owner = typeof location === 'string' ? Symbol() : source;
  const local =
    resolvers.get(path) ?? new Map<RecoveryOwner, NativeAdmissionRecovery>();
  local.set(owner, resolver);
  resolvers.set(path, local);
  return () => {
    if (local.get(owner) !== resolver) return;
    local.delete(owner);
    if (!local.size && resolvers.get(path) === local) resolvers.delete(path);
  };
}

export function nativeAdmissionRecoveryFor(
  scope: string | undefined,
  source?: NativeAdmissionEventSource,
): NativeAdmissionRecovery | undefined {
  const local = scope === undefined ? undefined : resolvers.get(scope);
  if (!local) return;
  return (source && local.get(source)) ?? [...local.values()].at(-1);
}

type CensusReceiver = (
  event: Record<string, unknown>,
  directory: string,
  source?: NativeAdmissionEventSource,
) => void;
const censusReceivers = getGlobalStore(
  'oh-my-opencode-slim.native-admission-censuses',
  () => new Set<CensusReceiver>(),
);

export function registerNativeAdmissionCensus(receive: CensusReceiver) {
  if (censusReceivers.size >= 64)
    throw new Error('Native admission census registration limit reached');
  censusReceivers.add(receive);
  return () => censusReceivers.delete(receive);
}

// Only final native reads register here. Simultaneous calls for one child
// have independent baselines; the last reader leaves no retained history.
const resumeReaders = getGlobalStore(
  'oh-my-opencode-slim.native-resume-readers',
  () => new Map<string, { readers: number; agent: number; model: number }>(),
);

export function watchNativeResumeSelection(
  sessionID: string,
  known: { agent?: number; model?: number },
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const entry = resumeReaders.get(sessionID) ?? {
    readers: 0,
    agent: -1,
    model: -1,
  };
  entry.agent = Math.max(entry.agent, known.agent ?? -1);
  entry.model = Math.max(entry.model, known.model ?? -1);
  const { agent, model } = entry;
  entry.readers += 1;
  resumeReaders.set(sessionID, entry);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', close);
    if (--entry.readers === 0) resumeReaders.delete(sessionID);
  };
  signal.addEventListener('abort', close, { once: true });
  return {
    close,
    changed: (compareModel: boolean) =>
      entry.agent > agent || (compareModel && entry.model > model),
  };
}

export function observeResumeSelection(event: Record<string, unknown>) {
  const { data, durable, type } = event;
  if (type !== 'session.agent.selected' && type !== 'session.model.selected')
    return;
  if (!isRecord(data) || typeof data.sessionID !== 'string') return;
  const reader = resumeReaders.get(data.sessionID);
  if (
    !reader ||
    !isRecord(durable) ||
    durable.aggregateID !== data.sessionID ||
    typeof durable.seq !== 'number' ||
    !Number.isSafeInteger(durable.seq)
  )
    return;
  if (type === 'session.agent.selected' && typeof data.agent === 'string')
    reader.agent = Math.max(reader.agent, durable.seq);
  if (
    type === 'session.model.selected' &&
    isRecord(data.model) &&
    typeof data.model.providerID === 'string' &&
    typeof data.model.id === 'string'
  )
    reader.model = Math.max(reader.model, durable.seq);
}

export function observeNativeAdmissionEvidence(
  event: Record<string, unknown>,
  source?: NativeAdmissionEventSource,
  localDirectory = source?.directory,
) {
  if (
    localDirectory === undefined ||
    (!censusReceivers.size && !resumeReaders.size)
  )
    return;
  if (
    source &&
    !nativeAdmissionObservers(nativeAdmissionScope(source))?.has(source)
  )
    return;
  if (resumeReaders.size) observeResumeSelection(event);
  if (!censusReceivers.size) return;
  const directory = normalizeScopeDirectory(localDirectory);
  for (const receive of censusReceivers) receive(event, directory, source);
}

/** Route the tracked child's ordered stream even when its destination has
 * admission disabled. Failures alone cannot prove an execution boundary. */
export function observeTrackedAdmissionEvent(
  event: Record<string, unknown>,
  source?: NativeAdmissionEventSource,
): boolean {
  if (!isRecord(event.data) || typeof event.data.sessionID !== 'string')
    return false;
  observeNativeAdmissionEvidence(event, source);
  const child = getGlobalStore(
    nativeAdmissionChildrenKey,
    () =>
      new Map<
        string,
        {
          observe: (
            event: Record<string, unknown>,
            source?: NativeAdmissionEventSource,
          ) => boolean;
        }
      >(),
  ).get(event.data.sessionID);
  if (child) return child.observe(event, source);
  return wasTrackedAdmissionFailureDispatched(event);
}
