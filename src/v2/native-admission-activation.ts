import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { waitForAdmission } from '../utils/background-task-admission-wait';
import type { BackgroundTaskConcurrencyTicket } from '../utils/background-task-concurrency';
import { isRecord } from '../utils/guards';
import {
  activationField,
  armActivationTimer,
  type NativeActivationOptions,
  sendActivationNotice,
} from './native-admission-notice';

const QUEUE_MS = 15 * 60_000;
const READY_MS = 30_000;
const MAX_PENDING = 128;
const MAX_PENDING_PER_PARENT = 16;

export {
  activationField,
  type NativeActivationOptions,
} from './native-admission-notice';

type Owner = {
  readonly parentID: string;
  readonly parentAgent?: string;
  readonly leaseSignal: AbortSignal;
};

export type NativeActivationCall = {
  readonly id: string;
  readonly messageID: string;
};

type Pending = Owner & {
  readonly model?: string;
  readonly resumeAgent?: string;
  readonly modelWasImplicit?: boolean;
  readonly ticket: BackgroundTaskConcurrencyTicket;
  readonly input: Record<string, unknown>;
  readonly onClose?: () => void;
};

type Entry = Omit<Pending, 'input'> & {
  input?: Pending['input'];
  ready: boolean;
  attempt?: NativeActivationCall;
  close: (state?: 'error' | 'cancelled', notify?: boolean) => void;
};

/** One process-local handoff per blocked ticket. No tool execution context crosses this boundary. */
export function createNativeActivation() {
  const entries = new Map<string, Entry>();
  const parentCounts = new Map<string, number>();

  const owns = (entry: Entry, owner: Owner) =>
    entry.parentID === owner.parentID &&
    entry.parentAgent === owner.parentAgent &&
    entry.leaseSignal === owner.leaseSignal;
  const sameCall = (a?: NativeActivationCall, b?: NativeActivationCall) =>
    a !== undefined && a.id === b?.id && a.messageID === b?.messageID;
  const notReady = () =>
    new Error('Queued subagent activation is not ready or no longer available');
  function find(token: unknown, owner: Owner) {
    const entry = typeof token === 'string' ? entries.get(token) : undefined;
    if (
      !entry?.ready ||
      !entry.input ||
      !owns(entry, owner) ||
      entry.leaseSignal.aborted ||
      entry.ticket.snapshot().state !== 'starting'
    )
      throw notReady();
    return entry;
  }
  return {
    prepare(input: unknown, owner: Owner, call?: NativeActivationCall) {
      if (!isRecord(input) || !Object.hasOwn(input, activationField))
        return input;
      if (Object.keys(input).length !== 1)
        throw new Error('An activation call takes only activate_admission_id');
      const token = input[activationField];
      const entry = find(token, owner);
      if (entry.attempt) throw notReady();
      // Keep only correlation fields, never the original tool context or event.
      if (call) entry.attempt = { id: call.id, messageID: call.messageID };
      const hydrated: Record<string, unknown> = {
        ...entry.input,
        [activationField]: token,
      };
      if (entry.modelWasImplicit) delete hydrated.model;
      return hydrated;
    },
    claim(
      request: Owner & {
        token: unknown;
        call?: NativeActivationCall;
        model?: string;
        resumeAgent?: string;
        input: Record<string, unknown>;
      },
    ) {
      const entry = find(request.token, request);
      if (entry.attempt && !sameCall(entry.attempt, request.call))
        throw notReady();
      if (
        !isDeepStrictEqual(entry.input, request.input) ||
        entry.model !== request.model ||
        entry.resumeAgent !== request.resumeAgent
      ) {
        entry.close('error', false);
        throw new Error(
          'Queued subagent identity or model changed before activation',
        );
      }
      if (!entry.ticket.claimActivation()) throw notReady();
      entry.close();
      return entry.ticket;
    },
    refuse(parentID: string, call: NativeActivationCall, owner?: Owner) {
      for (const entry of entries.values()) {
        if (
          entry.parentID === parentID &&
          sameCall(entry.attempt, call) &&
          (!owner || owns(entry, owner))
        )
          entry.close('error', false);
      }
    },
    cancelParent(
      parentID: string,
      interrupted: (ticket: BackgroundTaskConcurrencyTicket) => boolean,
    ) {
      for (const entry of entries.values()) {
        if (entry.parentID === parentID && interrupted(entry.ticket))
          entry.close('cancelled', false);
      }
    },
    defer(pending: Pending, options: NativeActivationOptions) {
      const { ticket, parentID, leaseSignal } = pending;
      const parentCount = parentCounts.get(parentID) ?? 0;
      if (
        entries.size >= MAX_PENDING ||
        parentCount >= MAX_PENDING_PER_PARENT
      ) {
        ticket.settle('error');
        ticket.releaseIfUnbound();
        throw new Error('Too many pending subagent activations');
      }
      const token = `${ticket.id}.${randomUUID()}`;
      const operation = new AbortController();
      const notice = { parentID, admissionID: ticket.id };
      let cancelExpiry = () => {};
      let notifyingReady = false;
      const cancel = () => entry.close('cancelled', false);
      const entry: Entry = {
        ...pending,
        ready: false,
        close(state, notify = true) {
          if (!entries.delete(token)) return;
          // A successful claim hands this same ticket and parent fence to execute.
          if (state) pending.onClose?.();
          const remaining = (parentCounts.get(parentID) ?? 1) - 1;
          if (remaining) parentCounts.set(parentID, remaining);
          else parentCounts.delete(parentID);
          entry.input = undefined;
          cancelExpiry();
          leaseSignal.removeEventListener('abort', cancel);
          operation.abort();
          if (!state) return; // Claimed: the fresh native call now owns the ticket.
          ticket.settle(state);
          ticket.releaseIfUnbound();
          if (notify && !notifyingReady && !leaseSignal.aborted) {
            void sendActivationNotice(
              { ...notice, state },
              leaseSignal,
              options,
            ).catch(() => {
              // Terminal already: do not hold a ticket or retry delivery.
            });
          }
        },
      };
      if (
        !ticket.deferActivation((state) => {
          entry.close(state === 'cancelled' ? 'cancelled' : 'error');
        })
      )
        return false;
      entries.set(token, entry);
      parentCounts.set(parentID, parentCount + 1);
      leaseSignal.addEventListener('abort', cancel, { once: true });
      cancelExpiry = armActivationTimer(
        () => entry.close('cancelled'),
        QUEUE_MS,
        options.timers,
      );
      void (async () => {
        try {
          await waitForAdmission(ticket.ready, operation.signal);
          if (!entries.has(token)) return;
          if (ticket.snapshot().state !== 'starting') {
            entry.close('cancelled');
            return;
          }
          cancelExpiry();
          cancelExpiry = armActivationTimer(
            () => entry.close('cancelled'),
            READY_MS,
            options.timers,
          );
          entry.ready = true;
          notifyingReady = true;
          const delivery = await sendActivationNotice(
            { ...notice, state: 'ready', activationID: token },
            operation.signal,
            options,
          );
          notifyingReady = false;
          if (delivery === 'interrupted') entry.close('cancelled', false);
        } catch {
          if (entries.has(token)) {
            entry.close(
              ticket.snapshot().state === 'cancelled' ? 'cancelled' : 'error',
            );
          }
        }
      })();
      return true;
    },
  };
}
