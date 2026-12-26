// Setup-fixed subset of the pinned host event union. The mirror guard checks
// each name. The in-process stream has no server.connected handshake.
const IDENTITY_TYPES = [
  'session.created',
  'session.deleted',
  'session.agent.selected',
  'session.moved',
] as const;

const EXECUTION_TYPES = [
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
] as const;

const LIFECYCLE_TYPES = [
  ...EXECUTION_TYPES,
  'session.status',
  'session.idle',
] as const;

const STEP_TYPES = [
  'session.step.started',
  'session.step.failed',
  'session.step.ended',
] as const;

const INBOX_TYPES = [
  'session.inbox.enqueued',
  'session.inbox.delivered',
  'session.inbox.cancelled',
] as const;
type InboxEventType = (typeof INBOX_TYPES)[number];
export const isV2InboxEvent = (type: string): type is InboxEventType =>
  INBOX_TYPES.some((name) => name === type);

const INPUT_TYPES = [
  'form.created',
  'form.replied',
  'form.cancelled',
  'permission.asked',
  'permission.replied',
] as const;

const QUEUE_TYPES = [
  ...EXECUTION_TYPES,
  'session.inbox.enqueued',
  'session.inbox.delivered',
  'session.inbox.cancelled',
  'session.model.selected',
] as const;

const INTERVIEW_TEXT_TYPES = ['session.text.ended'] as const;
const SKILL_INVENTORY_TYPES = ['skill.updated', 'plugin.updated'] as const;

export type V2EventSubscriptionType =
  | (typeof IDENTITY_TYPES)[number]
  | (typeof LIFECYCLE_TYPES)[number]
  | (typeof STEP_TYPES)[number]
  | InboxEventType
  | (typeof INPUT_TYPES)[number]
  | (typeof INTERVIEW_TEXT_TYPES)[number]
  | (typeof SKILL_INVENTORY_TYPES)[number]
  | (typeof QUEUE_TYPES)[number]
  | 'session.tool.failed';

export interface V2EventSubscriptionOptions {
  sidebar: boolean;
  fallback: boolean;
  companion: boolean;
  cacheMonitor: boolean;
  toolLoopGuard: boolean;
  interview: boolean;
  skills?: boolean;
  queue?: boolean;
  trackedQueue?: boolean;
  toolFailures?: boolean;
}

export function buildV2EventSubscriptionTypes(
  options: V2EventSubscriptionOptions,
): ReadonlyArray<V2EventSubscriptionType> {
  const types = new Set<V2EventSubscriptionType>(IDENTITY_TYPES);
  if (
    options.sidebar ||
    options.fallback ||
    options.companion ||
    options.toolLoopGuard ||
    options.interview
  ) {
    for (const type of LIFECYCLE_TYPES) types.add(type);
  }
  if (options.queue || options.trackedQueue) {
    for (const type of QUEUE_TYPES) types.add(type);
  }
  if (options.toolFailures) types.add('session.tool.failed');
  if (options.fallback) {
    for (const type of STEP_TYPES) types.add(type);
    for (const type of INBOX_TYPES) types.add(type);
  }
  if (options.cacheMonitor) {
    types.add('session.step.started');
    types.add('session.step.ended');
  }
  if (options.interview) {
    types.add('session.step.failed');
    for (const type of INTERVIEW_TEXT_TYPES) types.add(type);
  }
  if (options.companion) {
    for (const type of INPUT_TYPES) types.add(type);
  }
  if (options.skills) {
    for (const type of SKILL_INVENTORY_TYPES) types.add(type);
  }
  return Object.freeze([...types]);
}
