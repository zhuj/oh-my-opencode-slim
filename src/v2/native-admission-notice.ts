import { getGlobalStore } from '../utils/global-store';
import { isRecord } from '../utils/guards';
import { SLIM_INTERNAL_INITIATOR_MARKER } from '../utils/internal-initiator';
import { hostRunningSince } from '../utils/session-runtime-status';
import type { TimerSeam } from '../utils/timer-seam';
import { admitInternalSynthetic } from './internal-admissions';
import type { V2Session } from './types';

const MAX_OUTSTANDING_NOTICES = 16;
const MAX_NOTICES_PER_PARENT = 8;
const MAX_TERMINAL_NOTICES = MAX_OUTSTANDING_NOTICES - 1;
const parentNotices = getGlobalStore(
  'oh-my-opencode-slim.activation-terminal-notices',
  () => new Map<string, number>(),
);
const noticeCalls = getGlobalStore(
  'oh-my-opencode-slim.activation-notices',
  () => ({ outstanding: 0, terminal: 0 }),
);
noticeCalls.terminal ??= 0;

const NOTICE_MS = 5_000;
export const activationField = 'activate_admission_id';

type Notice = {
  readonly parentID: string;
  readonly admissionID: string;
} & (
  | { readonly state: 'ready'; readonly activationID: string }
  | { readonly state: 'error' | 'cancelled' }
);

export type NativeActivationOptions = {
  readonly notify: (
    notice: Notice,
    signal: AbortSignal,
  ) => Promise<'accepted' | 'interrupted'>;
  readonly isAvailable?: () => boolean;
  readonly shouldDefer?: (agent: string | undefined) => boolean;
  readonly timers?: TimerSeam;
};

export function armActivationTimer(
  callback: () => void,
  ms: number,
  timers?: TimerSeam,
) {
  if (timers) {
    const handle = timers.setTimeout(callback, ms);
    return () => timers.clearTimeout(handle);
  }
  const handle = setTimeout(callback, ms);
  handle.unref?.();
  return () => clearTimeout(handle);
}

export async function sendActivationNotice(
  notice: Notice,
  signal: AbortSignal,
  options: NativeActivationOptions,
) {
  signal.throwIfAborted();
  if (noticeCalls.outstanding >= MAX_OUTSTANDING_NOTICES)
    throw new Error('Too many outstanding subagent notices');
  const terminal = notice.state !== 'ready';
  if (terminal && noticeCalls.terminal >= MAX_TERMINAL_NOTICES)
    throw new Error('Too many outstanding terminal subagent notices');
  const parentCount = parentNotices.get(notice.parentID) ?? 0;
  if (parentCount >= MAX_NOTICES_PER_PARENT)
    throw new Error('Too many outstanding notices for subagent parent');
  const deadline = new AbortController();
  const effectiveSignal = AbortSignal.any([signal, deadline.signal]);
  const cancelDeadline = armActivationTimer(
    () => deadline.abort(),
    NOTICE_MS,
    options.timers,
  );
  const stopped = Promise.withResolvers<never>();
  const abort = () => stopped.reject(effectiveSignal.reason);
  effectiveSignal.addEventListener('abort', abort, { once: true });
  noticeCalls.outstanding += 1;
  if (terminal) noticeCalls.terminal += 1;
  parentNotices.set(notice.parentID, parentCount + 1);
  // This slot belongs to the host call, not its local waiter. An abort-
  // ignoring host cannot regain slots by timing out or retiring leases.
  const request = (async () => {
    try {
      return await options.notify(notice, effectiveSignal);
    } finally {
      noticeCalls.outstanding -= 1;
      if (terminal) noticeCalls.terminal -= 1;
      const remaining = (parentNotices.get(notice.parentID) ?? 1) - 1;
      if (remaining) parentNotices.set(notice.parentID, remaining);
      else parentNotices.delete(notice.parentID);
    }
  })();
  try {
    return await Promise.race([request, stopped.promise]);
  } finally {
    cancelDeadline();
    effectiveSignal.removeEventListener('abort', abort);
  }
}

/** Compose notices only with a delivery seam that guards Stop atomically.
 * The pinned host's ordinary synthetic endpoint cannot satisfy this contract. */
export function nativeActivationNotifier({
  get,
  guardedSynthetic,
}: {
  get: NonNullable<V2Session['get']>;
  guardedSynthetic: NonNullable<V2Session['synthetic']>;
}): NativeActivationOptions['notify'] {
  return async (notice, signal) => {
    const { parentID, admissionID, state } = notice;
    signal.throwIfAborted();
    const parent = await get({ sessionID: parentID }, { signal });
    signal.throwIfAborted();
    if (!isRecord(parent) || parent.id !== parentID)
      throw new Error('Queued subagent parent is unavailable');
    const dormant =
      parent.outcome === 'interrupted' &&
      hostRunningSince(parent) === undefined;
    if (dormant && state === 'ready') return 'interrupted';
    const message =
      state === 'ready'
        ? `Queued subagent ${admissionID} is ready. If still authorized, call subagent with exactly ${JSON.stringify({ [activationField]: notice.activationID })}.`
        : `Queued subagent ${admissionID} ended before launch (${state}). Do not activate it.`;
    await admitInternalSynthetic(
      { synthetic: (input) => guardedSynthetic(input, { signal }) },
      {
        sessionID: parentID,
        description: 'oh-my-opencode-slim internal initiator',
        text: `${message}\n${SLIM_INTERNAL_INITIATOR_MARKER}`,
        delivery: 'steer',
        resume: !dormant,
      },
      () => {
        throw new Error('The parent did not accept the queued subagent notice');
      },
      signal,
    );
    return 'accepted';
  };
}
