/**
 * v2 setup orchestration.
 *
 * Returns the `setup(ctx)` function v2 calls via `default.setup`. The setup
 * wraps the existing v1 factory (reusing ALL build logic) and translates the
 * returned v1 `Hooks` into v2 registrations: agent/tool/command transforms,
 * a single session context hook (messages transform, chat.message tracking,
 * and interview + generic command marker dispatch), the native
 * `session.prompt` hook (once-per-admission chat.message fidelity), the
 * native `session.model.request` hook (v1 chat.headers — Copilot
 * initiator header), tool execute hooks, and the event stream. Required
 * hook registration failures fail setup loudly. Domain transforms
 * (agent/tool/mcp/command) stay independently try/catch-guarded.
 */

import path from 'node:path';
import type { RegistryFactoryBridge } from '../agents/registry-bridge';
import {
  buildBundledSkillInfos,
  hasLegacySkillSyncState,
  removeLegacySkillSyncState,
} from '../cli/custom-skills';
import { BUILTIN_OPENCODE_SUBAGENTS_TO_DISABLE } from '../config/constants';
import { resolveFeatureGates } from '../config/feature-gates';
import {
  classifyOpenCodeVersion,
  MINIMUM_OPENCODE_VERSION,
  parseOpenCodeVersion,
} from '../config/opencode-version';
import { DEFAULT_RESOURCE_PREFIXES } from '../config/project-resource-paths';
import { InterviewConfigSchema } from '../config/schema';
import type { PluginConfigSnapshot } from '../config/snapshot';
import { readPluginConfigSnapshot } from '../config/snapshot';
import { getBuildInfo } from '../generated/build-info';
import { getCurrentRuntimePackageJsonPath } from '../hooks/auto-update-checker/runtime-package';
import {
  isTaggedPart,
  isVolatileTaggedMessage,
  stripTaggedContent,
} from '../hooks/cache-safe-injection';
import {
  CHAT_INITIATOR_HEADER_AGENT,
  CHAT_INITIATOR_HEADER_NAME,
  isCopilotProvider,
} from '../hooks/chat-headers';
import { isCommandEnabled } from '../hooks/command-hook-utils';
import type { createCouncilSeatHook } from '../hooks/council-seats';
import type {
  ForegroundFallbackManager,
  ForegroundFallbackService,
} from '../hooks/foreground-fallback';
import {
  COUNCIL_INJECT_METADATA_KEY,
  GOAL_POINTER_METADATA_KEY,
  PHASE_REMINDER_METADATA_KEY,
} from '../hooks/prompt-tags';
import { appendRefusalCorrections } from '../hooks/refusal-corrections';
import { BACKGROUND_JOB_BOARD_METADATA_KEY } from '../hooks/volatile-message';
import { OhMyOpenCodeLite } from '../index';
import { MarketplaceBusyError } from '../marketplace/errors';
import {
  retryMarketplaceLeases,
  withImmediateMarketplaceLeases,
} from '../marketplace/lease';
import { loadMergedOpenCodeConfig } from '../marketplace/preflight';
import { nativeIdsFromResponse } from '../marketplace/skills';
import type { McpConfig } from '../mcp/types';
import {
  rewriteDelegationDescription,
  rewriteDelegationSchema,
} from '../utils/delegation-description';
import { isPluginDisabledByEnv } from '../utils/env';
import { createEventDirectoryScope } from '../utils/event-directory-scope';
import { isRecord } from '../utils/guards';
import {
  INTERNAL_INITIATOR_METADATA_KEY,
  SLIM_INTERNAL_INITIATOR_MARKER,
} from '../utils/internal-initiator';
import { initLogger, log } from '../utils/logger';
import type {
  ChatModelAvailability,
  ModelImageCapabilityCache,
} from '../utils/model-image-capability';
import { OperationTimeoutError, withTimeout } from '../utils/session';
import {
  assertSkillRules,
  InvalidSkillPolicyError,
} from '../utils/skill-policy-validation';
import type { TimerSeam } from '../utils/timer-seam';
import {
  adaptTool,
  applyAgentToDraft,
  snapshotNativeAgentForRegistry,
} from './adapters';
import { sessionAdmissionProfiles } from './admission-view';
import {
  buildPluginInput,
  resetClientShimGenerationWarnings,
  resolveV2Directory,
} from './client-shim';
import {
  createProfileRefreshRunner,
  watchPluginConfigFiles,
} from './config-watch';
import {
  DELEGATION_TOOL_V2,
  implicitResumeIdentity,
  normalizeNewSessionResume,
  projectPresetResumeInput,
  type ResumeIdentityEvidence,
  subagentArgsToV1,
  toolNameToV1,
  v1ArgsToSubagent,
  wrapCouncilSubagent,
} from './delegation';
import { mapV2EventToV1 } from './event-adapter';
import {
  buildV2EventSubscriptionTypes,
  isV2InboxEvent,
} from './event-subscription';
import { appendFreshDelegationPolicy } from './fresh-delegation';
import {
  admissionKey,
  hasInternalAdmissionMetadata,
  hasPendingSynthetic,
  isInternalAdmission,
  isInternalSynthetic,
  observeSyntheticHistory,
  recordInternalAdmission,
  sameAdmission,
  type V2Admission,
} from './internal-admissions';
import type { V2InterviewBridge } from './interview-bridge';
import { createModelListSnapshot } from './model-list-shim';
import { readNativeModel } from './model-selection';
import type { NativeActivationOptions } from './native-admission-activation';
import {
  compilePermissionPolicy,
  deniesChildResource,
  deniesWholeAction,
  type PermissionPolicy,
} from './permissions';
import { createPresetCommand, PRESET_COMMAND_NAME } from './preset-command';
import { registerSessionPresetRpc } from './preset-rpc';
import {
  addMissingV2ProjectSkills,
  prepareV2ProjectSkillProjection,
} from './project-skill-loader';
import {
  applyRuntimeProfileOptions,
  createSessionProfileBridge,
  reconcileRuntimeProfileOptionKeys,
  resolveV2EventPayload,
  type SessionProfileBridge,
  type V2AgentRuntimeProfiles,
} from './runtime-profiles';
import type {
  SessionPresets,
  SessionTeamAdmission,
  SessionTeamBundle,
} from './session-presets';
import {
  createSessionSubmit,
  MARKER_PREFIX,
  type MarkerMatch,
  replayMarkerExpansions,
  type V1CommandBeforeHook,
  type V2CommandSubmit,
} from './session-submit';
import { createSkillCommandController } from './skill-command-lifecycle';
import { resolveV2TouchedFilePaths } from './tool-path-shim';
import type {
  V2AgentDraft,
  V2Cleanup,
  V2CommandDefinition,
  V2CommandDraft,
  V2Context,
  V2PermissionRule,
  V2SessionCompactionEvent,
  V2SessionContextEvent,
  V2SessionModelRequestEvent,
  V2SessionPromptEvent,
  V2ToolAfterEvent,
  V2ToolBeforeEvent,
  V2ToolDefinition,
  V2ToolDraft,
} from './types';

/** Probe callback editing first; object-only hosts need an inspectable snapshot. */
function qualifyNativeFollowup(description: string | undefined) {
  return description?.replace(
    'A follow-up to a running child joins its current run.',
    'A follow-up to a running child may join its current run.',
  );
}

function updateToolDraft(
  draft: V2ToolDraft,
  id: string,
  patchFor: (tool: Partial<V2ToolDefinition>) => Partial<V2ToolDefinition>,
): void {
  if (typeof draft.update !== 'function') return;
  let callbackCalled = false;
  try {
    draft.update(id, (tool) => {
      callbackCalled = true;
      Object.assign(tool, patchFor(tool));
    });
  } catch (err) {
    // Never retry a callback that already ran: it may have partially mutated.
    if (callbackCalled || typeof draft.get !== 'function') throw err;
  }
  if (callbackCalled || typeof draft.get !== 'function') return;
  const tool = draft.get(id);
  if (!tool) return;
  const patch = patchFor(tool);
  if (Object.keys(patch).length > 0) draft.update(id, patch);
}

/** Wrap slash-command arguments in the generic v2 command marker. v2 command
 * drafts are add-only (no `template`), so `execute` submits this marker as a
 * plain user prompt and the session context hook recovers it below. */
export function wrapCommandMarker(name: string, args: string): string {
  return `<omos-cmd-command data-name="${name}">${args}</omos-cmd-command>`;
}

// v2 writes the marker as the entire submitted prompt, so it must end the
// text and only MARKER_PREFIX annotations may precede it. A user-typed
// embedded marker must not hijack dispatch in the merged context hook.
const COMMAND_MARKER_PATTERN = new RegExp(
  String.raw`${MARKER_PREFIX}<omos-cmd-command\s+data-name="([\w.-]+)">([\s\S]*?)<\/omos-cmd-command>\s*$`,
  'u',
);

/** Parse the generic command marker from a message text, if present. */
export function parseCommandMarker(text: string): MarkerMatch | undefined {
  const match = text.match(COMMAND_MARKER_PATTERN);
  if (!match) return undefined;
  const [, prefix, name, args] = match;
  return { name, args, ...(prefix.trim() ? { prefix } : {}) };
}

/** Register one v1 synth command on a v2 command draft. Uses `add` when
 * present; callers wrap per-command in try/catch so a throwing `draft.add`
 * only skips that command. */
export function createCommandRegistration(
  draft: V2CommandDraft,
  name: string,
  cmd: { description?: string },
  submit: V2CommandSubmit,
): void {
  if (typeof draft.add !== 'function') {
    log('[v2] command draft has no add', { name });
    return;
  }
  const definition: V2CommandDefinition = {
    name,
    ...(typeof cmd.description === 'string'
      ? { description: cmd.description }
      : {}),
    execute: async (invocation) => {
      // Never throw: v2 surfaces command execution errors to the user.
      try {
        await submit(
          invocation?.sessionID ?? '',
          wrapCommandMarker(name, invocation?.prompt?.text ?? ''),
          ...(invocation?.prompt?.files ? [[...invocation.prompt.files]] : []),
        );
      } catch (err) {
        log('[v2] command submit failed', { name, err: String(err) });
      }
    },
  };
  draft.add(definition);
}

/** Register the v1 synth commands on a v2 command draft. `interview` and
 * `implement` are owned by the interview bridge's own registration (whose
 * context hook owns their markers), so they are skipped here — a duplicate
 * `draft.add` would break those commands on host builds that are first-wins
 * or throw on duplicates. */
export function registerSynthCommands(
  draft: V2CommandDraft,
  entries: Array<[string, { description?: string }]>,
  submit: V2CommandSubmit,
): void {
  for (const [name, cmd] of entries) {
    if (name === 'interview' || name === 'implement') continue;
    try {
      createCommandRegistration(draft, name, cmd, submit);
    } catch (err) {
      log('[v2] command adapt failed', { name, err: String(err) });
    }
  }
}

/** Replay the same expansion whenever the host rebuilds its message history. */
export async function applyCommandMarkerToContext(
  event: V2SessionContextEvent,
  commandBefore: V1CommandBeforeHook,
): Promise<void> {
  await replayMarkerExpansions(event, commandBefore, parseCommandMarker);
}

/** Payload the v1 `chat.message` bridge feeds its consumers (a subset of
 * the real v1 hook input — see src/index.ts wiring). */
export type V1ChatMessageInput = {
  sessionID: string;
  agent?: string;
  model?: { providerID: string; modelID: string; variant?: string };
  messageID?: string;
  parts?: unknown[];
  v2Admission?: true;
};

/** Deps injected into the single session context hook. */
export interface V2SessionContextHandlerDeps {
  /** Interview bridge handleContext (transcript projection + /interview
   * marker dispatch). */
  interviewHandleContext?: (event: V2SessionContextEvent) => Promise<void>;
  /** v1 `command.execute.before` hook (generic command marker dispatch). */
  commandBefore?: V1CommandBeforeHook;
  /** v1 `chat.message` hook (per-request context emulation). Omitted when
   * the native v2 `session.prompt` hook owns message-scoped delivery. */
  chatMessage?: (input: V1ChatMessageInput, output: unknown) => Promise<void>;
  /** Native prompt-hook mode: records per-session agent/model from
   * context events and forwards newly learned state to the v1
   * `chat.message` hook (see createSessionPromptBridge). */
  observeContextAgent?: (event: V2SessionContextEvent) => Promise<void>;
  /** v1 `chat.headers` support: records the trailing user message
   * identity + internal-initiator state per session from context events
   * (context fires before every `model.request` — see
   * createChatHeadersBridge). */
  observeChatHeaders?: (event: V2SessionContextEvent) => void;
  /** Stored session history: the full `SessionMessage.Info` stream
   * (markers included, compaction-bounded — the same window the request
   * loader reads). Drives per-message agent attribution from durable
   * `agent-switched` markers; a failed/absent read degrades attribution to
   * the context event's current agent. */
  sessionContext?: (
    sessionID: string,
  ) => Promise<Array<Record<string, unknown>> | undefined>;
  /** v1 `experimental.chat.messages.transform` hook. The second `hints`
   * argument carries request-scoped facts the v1 signature has no slot for
   * (currently the model this exact request will run on, so image routing
   * never keys on a stale session model). */
  messagesTransform?: (
    input: unknown,
    output: {
      messages: Array<{ info: { role: string }; parts: unknown[] }>;
    },
    hints?: {
      model?: { providerID: string; id: string };
      isCouncilCaller?: (
        agent: string,
        messageID?: string,
      ) => boolean | Promise<boolean>;
    },
  ) => Promise<void>;
  isCouncilCaller?: (sessionID: string, agent: string) => Promise<boolean>;
  refusalRecovery?: ForegroundFallbackManager['refusalRecovery'];
  /** Session-frozen runtime profile application: mutates ONLY the request
   * `options` record (temperature/provider options) for a captured child
   * session. Never touches system/messages/tools. */
  applyRuntimeProfile?: (event: V2SessionContextEvent) => void | Promise<void>;
}

class CouncilCatalogUnavailableError extends Error {}

/** Keep primary options not superseded by the host's variant defaults. */
function withoutVariantSettings(
  options: Record<string, unknown>,
  settings: Record<string, unknown>,
): Record<string, unknown> {
  const entries: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(options)) {
    const selected = Object.hasOwn(settings, key) ? settings[key] : undefined;
    if (selected === undefined) {
      entries.push([key, value]);
    } else if (
      isRecord(value) &&
      !Array.isArray(value) &&
      isRecord(selected) &&
      !Array.isArray(selected)
    ) {
      const remaining = withoutVariantSettings(value, selected);
      if (Object.keys(remaining).length > 0) entries.push([key, remaining]);
    }
  }
  return Object.fromEntries(entries);
}

/**
 * Map each stored user-message id to the agent that owned it at send time,
 * walking the compaction-bounded history. A switch marker closes the prior
 * segment; the first assistant step records the actual agent for a batch
 * without an explicit selection. For the open batch (including multiple
 * promoted steers), the request provides the same agent the step will record.
 */
export function attributeAgentsByHistory(
  history: ReadonlyArray<Record<string, unknown>> | undefined,
  requestAgent?: string,
): Map<string, string | undefined> {
  const attribution = new Map<string, string | undefined>();
  if (!Array.isArray(history)) return attribution;
  let current: string | undefined;
  let segment: string[] = [];
  const attribute = (agent: string | undefined) => {
    for (const id of segment) attribution.set(id, agent);
    segment = [];
  };
  for (const entry of history) {
    if (!isRecord(entry)) continue;
    if (entry.type === 'agent-switched') {
      const seed =
        current ??
        (typeof entry.previous === 'string' && entry.previous
          ? entry.previous
          : undefined);
      attribute(seed);
      if (typeof entry.agent === 'string' && entry.agent) {
        current = entry.agent;
      }
      continue;
    }
    if (entry.type === 'user' && typeof entry.id === 'string') {
      segment.push(entry.id);
    } else if (entry.type === 'assistant' && typeof entry.agent === 'string') {
      attribute(current ?? entry.agent);
    }
  }
  attribute(current ?? requestAgent);
  return attribution;
}

/** Session-frozen runtime-profile step: a captured child session gets its
 * profile's temperature/provider options on the request `options` record.
 * Model/variant travel through session.switchModel at capture time;
 * system/messages/tools stay byte-stable. Shared by the `context` and
 * `generate` hooks so both request kinds see identical options. */
async function applyRuntimeProfileStep(
  event: V2SessionContextEvent,
  applyRuntimeProfile: V2SessionContextHandlerDeps['applyRuntimeProfile'],
): Promise<void> {
  if (!applyRuntimeProfile) return;
  try {
    await applyRuntimeProfile(event);
  } catch (err) {
    log('[v2] runtime profile apply failed', String(err));
  }
}

/** Build the single `ctx.session.hook("context")` handler: interview marker
 * bridge, generic command marker dispatch, chat.message agent tracking, and
 * the v1 messages transform — each independently try/catch-guarded. The
 * native system parts are host-owned and never rewritten. */
export function createSessionContextHandler(
  deps: V2SessionContextHandlerDeps,
): (event: V2SessionContextEvent) => Promise<void> {
  return async (event) => {
    // Interview marker bridge (transcript projection + /interview).
    try {
      await deps.interviewHandleContext?.(event);
    } catch (err) {
      log('[v2] interview context bridge failed', String(err));
    }
    // Generic command marker dispatch (deepwork / reflect).
    if (deps.commandBefore) {
      try {
        await applyCommandMarkerToContext(event, deps.commandBefore);
      } catch (err) {
        log('[v2] command context bridge failed', String(err));
      }
    }
    // Agent/model discovery (native prompt-hook mode): the prompt hook
    // fires before the first context event, so first-admission agent/model
    // must be discovered here and forwarded to the v1 chat.message hook
    // (once per newly learned state, not per request).
    if (deps.observeContextAgent) {
      try {
        await deps.observeContextAgent(event);
      } catch (err) {
        log('[v2] chat.message agent-discovery bridge failed', String(err));
      }
    }
    // Share the attribution read with synthetic classification before headers.
    let storedHistory: Array<Record<string, unknown>> | undefined;
    if (
      Array.isArray(event.messages) &&
      (hasPendingSynthetic(event.sessionID) ||
        (deps.messagesTransform &&
          event.messages.some(
            (message) =>
              message.role === 'user' &&
              (deps.isCouncilCaller || message.agent === undefined),
          )))
    ) {
      try {
        storedHistory = await deps.sessionContext?.(event.sessionID);
        if (storedHistory)
          observeSyntheticHistory(event.sessionID, storedHistory);
      } catch (err) {
        log('[v2] session.context attribution read failed', String(err));
      }
    }
    // chat.headers state (trailing user message identity + internal
    // initiator marker) for the model.request bridge below.
    if (deps.observeChatHeaders) {
      try {
        deps.observeChatHeaders(event);
      } catch (err) {
        log('[v2] chat.headers context tracking failed', String(err));
      }
    }
    // Agent tracking (chat.message equivalent, per-request emulation —
    // only when the native prompt hook did NOT take over).
    if (deps.chatMessage) {
      try {
        const userMessage = trailingUserMessage(event.messages);
        await deps.chatMessage(
          {
            sessionID: event.sessionID,
            agent: event.agent,
            ...(userMessage?.id ? { messageID: userMessage.id } : {}),
          },
          undefined,
        );
      } catch (err) {
        log('[v2] chat.message bridge failed', String(err));
      }
    }
    // Messages transform: v2 Message.content -> v1 {info, parts} -> back.
    // Pass the full v2 message as `info` (preserves id/metadata identity;
    // isMessageWithParts only needs info.role + parts) with content as
    // `parts` (shared ref so in-place part edits propagate). The transform
    // can splice/reorder/replace the array, so rebuild event.messages from
    // the transformed v1messages rather than index-based content copy-back.
    if (
      (deps.messagesTransform || deps.refusalRecovery) &&
      Array.isArray(event.messages)
    ) {
      // Transcript identity enrichment (v2-only): stamp missing session IDs
      // on every role; reconstruct each user message's agent per request
      // from durable `agent-switched` markers in stored history (same
      // compaction window the request loader reads) so switches never
      // re-write attribution.
      // Envelope-only and absence-gated: host-provided values win; read
      // failure or map miss degrades to the event's current agent. Synthetic
      // wakes need their first text part re-flagged (host drops internal
      // part metadata). Idempotent across context events.
      const attribution = attributeAgentsByHistory(storedHistory, event.agent);
      for (const message of event.messages) {
        if (message.sessionID === undefined) {
          message.sessionID = event.sessionID;
        }
        if (message.role !== 'user') continue;
        if (message.agent === undefined) {
          const attributed =
            message.id !== undefined ? attribution.get(message.id) : undefined;
          const fallback =
            typeof event.agent === 'string' && event.agent
              ? event.agent
              : undefined;
          const agent = attributed ?? fallback;
          if (agent !== undefined) {
            message.agent = agent;
          }
        }
        // session.synthetic bypasses session.prompt and the host turns its
        // text into a flagless user part. Restore the v1 internal marker by
        // stored synthetic admission. Foreground fallback can carry the
        // same metadata on a normal prompt.
        if (message.id && isInternalSynthetic(event.sessionID, message.id)) {
          const index = message.content.findIndex(
            (part) => part.type === 'text',
          );
          if (index >= 0) {
            const part = message.content[index];
            if (
              part &&
              (part.synthetic !== true ||
                !isRecord(part.metadata) ||
                part.metadata[INTERNAL_INITIATOR_METADATA_KEY] !== true)
            ) {
              message.content[index] = {
                ...part,
                synthetic: true,
                metadata: {
                  ...(isRecord(part.metadata) ? part.metadata : {}),
                  [INTERNAL_INITIATOR_METADATA_KEY]: true,
                },
              };
            }
          }
        }
      }
      try {
        const v1messages = event.messages.map((m) => ({
          info: m,
          parts: m.content.map((part) =>
            ((part.type === 'tool-call' || part.type === 'tool-result') &&
              (part.toolName ?? part.name) === 'interview_submit_state') ||
            (part.type === 'text' &&
              typeof part.text === 'string' &&
              part.text.includes('<interview_state'))
              ? { ...part }
              : part,
          ),
        }));
        const requestModel = v1ModelFromContext(event.model);
        const isCouncilCaller = deps.isCouncilCaller;
        await deps.messagesTransform?.(
          {},
          { messages: v1messages },
          requestModel || isCouncilCaller
            ? {
                ...(requestModel && {
                  model: {
                    providerID: requestModel.providerID,
                    id: requestModel.modelID,
                  },
                }),
                ...(isCouncilCaller && {
                  isCouncilCaller: (_agent, id) => {
                    const caller = id ? attribution.get(id) : undefined;
                    return caller
                      ? isCouncilCaller(event.sessionID, caller)
                      : false;
                  },
                }),
              }
            : undefined,
        );
        const refusalRecovery = deps.refusalRecovery;
        if (refusalRecovery) {
          const notices = new Map<string, (typeof v1messages)[number]>();
          for (const message of v1messages) {
            const metadata = message.info.metadata;
            if (
              isRecord(metadata) &&
              metadata.source === 'subagent' &&
              typeof metadata.childID === 'string'
            ) {
              notices.delete(metadata.childID);
              notices.set(metadata.childID, message);
            }
          }
          const corrections = (
            await Promise.all(
              Array.from(notices, async ([taskID, notice]) => {
                if (notice.info.metadata?.state !== 'error') return;
                const recovery = refusalRecovery(taskID);
                if (
                  !recovery ||
                  !notice.parts.some(
                    (part) =>
                      part.type === 'text' &&
                      typeof part.text === 'string' &&
                      part.text.includes(recovery.message),
                  )
                )
                  return;
                const model = await recovery.model;
                if (model) return { taskID, model };
              }),
            )
          ).filter((correction) => correction !== undefined);
          if (corrections.length)
            appendRefusalCorrections(
              v1messages,
              event.sessionID,
              event.agent,
              corrections,
            );
        }
        event.messages = v1messages.map((m) => {
          const info = m.info as { content?: unknown };
          info.content = m.parts;
          return m.info;
        }) as V2SessionContextEvent['messages'];

        // One manual breakpoint, after the shared transform: never spend
        // the host's four slots on historical reminders or a volatile board
        // message. Keep all v1 injected parts byte-identical, and copy only
        // the v2 target part (the host may reuse its original object).
        const hasInjection = event.messages.some((message) =>
          message.content.some(
            (part) =>
              isTaggedPart(part, PHASE_REMINDER_METADATA_KEY) ||
              isTaggedPart(part, COUNCIL_INJECT_METADATA_KEY) ||
              isTaggedPart(part, BACKGROUND_JOB_BOARD_METADATA_KEY),
          ),
        );
        if (hasInjection) {
          const target = event.messages.findLast(
            (message) =>
              message.content.length > 0 &&
              !isVolatileTaggedMessage(
                { info: message, parts: message.content },
                BACKGROUND_JOB_BOARD_METADATA_KEY,
              ),
          );
          const part = target?.content.at(-1);
          if (target && part && part.cache === undefined) {
            target.content[target.content.length - 1] = {
              ...part,
              cache: { type: 'ephemeral' },
            };
          }
        }
      } catch (err) {
        // Sending the trigger without its block would make recovery rewrite history.
        if (err instanceof CouncilCatalogUnavailableError) throw err;
        log('[v2] messages transform bridge failed', String(err));
      }
    }
    // Session-frozen runtime profile (options record only).
    await applyRuntimeProfileStep(event, deps.applyRuntimeProfile);
  };
}

/** Cap on per-session bookkeeping maps (FIFO eviction) — mirrors the
 * tool-loop guard's MAX_TRACKED_SESSIONS rationale. */
const MAX_PROMPT_BRIDGE_SESSIONS = 1024;

function pruneSessionMap<T>(map: Map<string, T>): void {
  while (map.size > MAX_PROMPT_BRIDGE_SESSIONS) {
    const oldest = map.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** v2 Model.Ref from a context event (`{id, providerID, variant?}`) →
 * v1 chat.message model (`{providerID, modelID, variant?}`). */
function v1ModelFromContext(
  model: Record<string, unknown> | undefined,
): { providerID: string; modelID: string; variant?: string } | undefined {
  if (!model) return undefined;
  const id = model.id;
  const providerID = model.providerID;
  if (typeof id !== 'string' || typeof providerID !== 'string') {
    return undefined;
  }
  return {
    providerID,
    modelID: id,
    ...(typeof model.variant === 'string' ? { variant: model.variant } : {}),
  };
}

export interface V2SessionPromptBridge {
  /** `ctx.session.hook("prompt")` handler — one v1 chat.message delivery
   * per admitted input (dedupe by messageID). The FIRST admission per
   * session is deferred until the agent is learned (see
   * `observeContext`) so it is delivered with parts + agent together.
   * The raw admission feed (when wired) still fires immediately, before
   * that deferral. */
  handlePrompt(
    event: V2SessionPromptEvent,
    checkActive?: () => void,
  ): Promise<void>;
  /** Early synchronous external-prompt intent observer. Runs on the first line
   *  of the registered `prompt` callback before any permission or profile awaits. */
  observePromptIntent(event: V2SessionPromptEvent): (() => void) | undefined;
  forgetCancelledAdmission(
    admission: V2Admission & { sessionID: string },
  ): void;
  /** Record per-session agent/model from context events; forward NEWLY
   * learned state to the v1 chat.message hook, flushing any deferred
   * first admission with the agent attached. */
  observeContext(event: V2SessionContextEvent): Promise<void>;
  /** Latest agent known for a session from the learned state above (the
   * identity source for transcript user-message enrichment). */
  agentForSession(sessionID: string): string | undefined;
  /** Model resolved for the session's latest observed primary request. */
  modelForSession(
    sessionID: string,
  ): { providerID: string; id: string; variant?: string } | undefined;
}

/** Trailing (last) message with `role === 'user'`, or undefined. Hot
 * path — runs per LLM request on v2 hosts — so it scans backward in
 * place instead of allocating a reversed copy. */
function trailingUserMessage(
  messages: V2SessionContextEvent['messages'],
): V2SessionContextEvent['messages'][number] | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === 'user') return message;
  }
  return undefined;
}

/** Non-empty id of the trailing user message (see `trailingUserMessage`),
 * or undefined when there is none. */
function trailingUserId(event: V2SessionContextEvent): string | undefined {
  const id = trailingUserMessage(event.messages)?.id;
  return typeof id === 'string' && id ? id : undefined;
}

/** Trailing-user-message internal-initiator state per session, learned
 * from context events by `observeChatHeaderState` and consumed by
 * `createChatHeadersBridge`. Bounded via `pruneSessionMap`. */
interface ChatHeaderSessionState {
  messageID?: string;
  internal: boolean;
}
export type ChatHeaderSessionStates = Map<string, ChatHeaderSessionState>;

/** Record the current trailing user message identity and whether it is an
 * internal-initiator admission (plugin-driven wake/fallback prompt). The
 * v1 chat.headers hook answered this per request by fetching the message's
 * parts; on v2 the marker is visible in-band — prompt `metadata` persisted
 * onto the transcript user message (spread onto the LLM Message envelope
 * the context event carries) or the admission tracker for synthetic
 * admissions — so no per-request transcript fetch is needed. Overwrites
 * per context event: each event is the current request's view. */
export function observeChatHeaderState(
  states: ChatHeaderSessionStates,
  event: V2SessionContextEvent,
): void {
  const trailing = trailingUserMessage(event.messages);
  if (!trailing) return;
  const messageID = trailingUserId(event);
  const metadataMarked =
    isRecord(trailing.metadata) &&
    trailing.metadata[INTERNAL_INITIATOR_METADATA_KEY] === true;
  states.set(event.sessionID, {
    ...(messageID ? { messageID } : {}),
    internal:
      metadataMarked ||
      (messageID ? isInternalAdmission(event.sessionID, messageID) : false),
  });
  pruneSessionMap(states);
}

/** One-time (per setup generation) drift canary: a primary `model.request` for a
 * session with NO context-event observation recorded means the host fired
 * the request hook before (or instead of) the context hook — the one
 * dangerous ordering direction, because later requests would then read a
 * STALE internal marker and could stamp `x-initiator: agent` on a genuine
 * user request. Behavior is unchanged (missing state still skips the
 * header); this only surfaces the drift deterministically. */
const MODEL_REQUEST_BEFORE_CONTEXT_WARNING =
  '[v2][chat-headers] model.request observed before any context event ' +
  'for session; host hook ordering may have changed (x-initiator marking ' +
  'may be stale)';
let modelRequestOrderingWarned = false;

/**
 * v1 `chat.headers` → v2 `session.model.request` bridge.
 *
 * The v1 hook sets `x-initiator: agent` on GitHub Copilot provider requests
 * whose user message is an internal-initiator admission, so Copilot's
 * backend does not account plugin-driven turns (orchestrator wake prompts)
 * as user activity. v2 exposes the same transport-level surface via
 * `session.hook("model.request")` with a mutable `headers` record the host
 * merges into the outgoing HTTP request.
 *
 * Translation notes (deliberate deviations, both verified against the v2
 * host source):
 * - The v1 `model.api.npm === '@ai-sdk/github-copilot'` exclusion is not
 *   reproducible (v2 Model.Ref carries no npm package) and not desirable:
 *   v2's built-in Copilot provider hook leaves `x-initiator` unset exactly
 *   for primary requests in root sessions, and the native fetch layer only
 *   escalates (`x-initiator` pre-set to `agent` is honored, never reset to
 *   `user`) — so this bridge composes with the built-in instead of
 *   conflicting.
 * - Auxiliary kinds (compaction/title/generate) are skipped: v2's built-in
 *   Copilot hook already marks those (`conversation-background` /
 *   `conversation-compaction` → `x-initiator: agent`).
 * - The decision constants and provider gate come from
 *   `src/hooks/chat-headers.ts` so both hosts stamp the same header.
 * - Escalation-only writes: an already-present `x-initiator: agent`
 *   (e.g. set by the built-in or another plugin hook) is never rewritten,
 *   mirroring the upstream fetch-layer contract.
 *
 * Headers are transport-level only — no payload content is read or mutated
 * (prompt-cache safety is unaffected).
 *
 * @param onOrderingDrift invoked (once per setup generation — module-global
 *   latch, rearmed by resetV2GenerationWarnings) when a primary request
 *   arrives for a session with no context-event observation; injectable so
 *   tests can observe the tripwire without mocking the logger.
 */
export function createChatHeadersBridge(
  states: ChatHeaderSessionStates,
  onOrderingDrift: () => void = () => log(MODEL_REQUEST_BEFORE_CONTEXT_WARNING),
): (event: V2SessionModelRequestEvent) => Promise<void> {
  return async (event) => {
    try {
      if (event.kind !== 'primary') return;
      // Ordering tripwire (primary requests always have a context event
      // first on conforming hosts — see the canary note above). Any
      // provider: the drift is host-wide, not Copilot-specific.
      if (!states.has(event.sessionID)) {
        if (!modelRequestOrderingWarned) {
          modelRequestOrderingWarned = true;
          onOrderingDrift();
        }
        return;
      }
      if (!isCopilotProvider(event.model.providerID)) return;
      if (!states.get(event.sessionID)?.internal) return;
      if (
        event.headers[CHAT_INITIATOR_HEADER_NAME] !==
        CHAT_INITIATOR_HEADER_AGENT
      ) {
        event.headers[CHAT_INITIATOR_HEADER_NAME] = CHAT_INITIATOR_HEADER_AGENT;
      }
    } catch (err) {
      log('[v2] chat.headers bridge failed', String(err));
    }
  };
}

/**
 * Metadata keys whose tagged synthetic parts the compaction bridge
 * strips: phase reminders, the keyword-triggered Council Mode block, and
 * the deepwork goal pointer are regenerated on the next turn
 * (pure-function re-derivation over the surviving message history).
 * Background job boards must survive to tell the summary which jobs are
 * running; internal wakes do not receive fresh boards. Untagged synthetic
 * parts (e.g. command-marker expansions) are also conversation content.
 */
const COMPACTION_STRIP_METADATA_KEYS: readonly string[] = [
  PHASE_REMINDER_METADATA_KEY,
  COUNCIL_INJECT_METADATA_KEY,
  GOAL_POINTER_METADATA_KEY,
];

/**
 * Native `session.compaction` hook bridge.
 *
 * The host's session summarizer fires `compaction` with the request's
 * message list; without this bridge the summary would bake the plugin's
 * phase reminders into the compacted transcript permanently. The callback
 * strips ONLY tagged phase reminders, reusing `stripTaggedContent` from
 * cache-safe-injection (the same helper every injection strips with) —
 * user text, command markers, job boards, untagged synthetic parts, and
 * message order are untouched; reminder-only messages are dropped.
 *
 * Deliberately read-only on the rest of the event: `system` is never
 * rewritten (open host bug: the compaction system prompt may be absent —
 * adding one would corrupt the request) and `result` is host-owned.
 * Fail-soft like every other bridge.
 */
export function createSessionCompactionBridge(
  metadataKeys: readonly string[] = COMPACTION_STRIP_METADATA_KEYS,
  v1Compacting?: (input: { sessionID: string }) => Promise<void>,
): (event: V2SessionCompactionEvent) => Promise<void> {
  return async (event) => {
    try {
      if (!event || typeof event !== 'object') return;
      // Clear session-scoped v1 state before compaction completes. Keep this
      // fail-soft and independent from stripping so a cleanup failure cannot
      // preserve volatile injected content in the compacted transcript.
      if (v1Compacting && typeof event.sessionID === 'string') {
        try {
          await v1Compacting({ sessionID: event.sessionID });
        } catch (err) {
          log('[v2] v1 compacting hook failed', String(err));
        }
      }
      if (!Array.isArray(event.messages)) return;
      // Same v1-view bridging as the context handler's messages
      // transform: `parts` shares the `content` array reference so
      // in-place part edits propagate, and `event.messages` is rebuilt
      // because stripTaggedContent splices messages it empties.
      const v1messages = event.messages.map((m) => ({
        info: m,
        parts: m.content,
      }));
      for (const key of metadataKeys) {
        stripTaggedContent(v1messages, key);
      }
      event.messages = v1messages.map((m) => {
        const info = m.info as { content?: unknown };
        info.content = m.parts;
        return m.info;
      }) as V2SessionCompactionEvent['messages'];
    } catch (err) {
      log('[v2] compaction bridge failed', String(err));
    }
  };
}

const PERMISSION_RULES_OPERATION_TIMEOUT_MS = 5_000;
const MAX_PENDING_PERMISSION_UPDATES = 128;

/**
 * Rearm the one-time degradation warnings for a new setup generation.
 * `opencode reload` (OpenCode v2.0.7) destroys and recreates plugin
 * instances inside one process while module-level state survives the
 * disposal; without this reset the reloaded generation would stay
 * silent about host-capability degradations the previous generation
 * already reported. Also serves as the test-facing reset seam for the
 * latched warning bridges.
 */
export function resetV2GenerationWarnings(): void {
  modelRequestOrderingWarned = false;
  resetClientShimGenerationWarnings();
}

/**
 * #1582: built-in agent names whose host config entry is a non-disable
 * directive. An entry counts as the user's when it holds an object that does
 * not itself request disabling (`disable`/`disabled` true) — such entries own
 * the key and are never removed. Both the v2 `agents` key and the legacy
 * `agent` key are honored.
 */
export function resolveDeclaredBuiltinAgents(
  merged: Record<string, unknown>,
): Set<string> {
  const declares = (entry: unknown): boolean => {
    if (!isRecord(entry)) return false;
    if (entry.disable === true || entry.disabled === true) return false;
    return true;
  };
  const agents = merged.agents as Record<string, unknown> | undefined;
  const legacy = merged.agent as Record<string, unknown> | undefined;
  return new Set(
    BUILTIN_OPENCODE_SUBAGENTS_TO_DISABLE.filter(
      (name) => declares(agents?.[name]) || declares(legacy?.[name]),
    ),
  );
}

/**
 * #1582: drop host built-in subagents so slim agents are the only
 * delegation targets. Declared names are recomputed per pass (rebuilds
 * follow host config edits); exact names only, so removal replays
 * idempotently and never touches the plugin's `explorer`.
 */
function removeHostBuiltinSubagents(
  draft: V2AgentDraft,
  directory: string,
): void {
  let declared: ReadonlySet<string>;
  try {
    declared = resolveDeclaredBuiltinAgents(
      loadMergedOpenCodeConfig(directory),
    );
  } catch (error) {
    // Fail-safe: if the host config can't be read, keep the built-ins.
    // Note: a malformed config FILE is skipped silently by the reader
    // (parse errors yield no entry), so declarations in a broken file
    // don't protect the built-in until the file is fixed.
    declared = new Set(BUILTIN_OPENCODE_SUBAGENTS_TO_DISABLE);
    log(
      '[v2] host config unreadable; keeping built-in subagents',
      String(error),
    );
  }
  for (const name of BUILTIN_OPENCODE_SUBAGENTS_TO_DISABLE) {
    if (declared.has(name)) continue;
    try {
      draft.remove(name);
    } catch (error) {
      log(`[v2] failed to disable built-in agent '${name}'`, String(error));
    }
  }
}

/** Finalized host agent inventory, in native default-first order. */
async function listHostAgents(
  agentApi: Partial<Pick<V2Context['agent'], 'list'>> | undefined,
): Promise<Array<Record<string, unknown> & { id: string }>> {
  if (typeof agentApi?.list !== 'function') return [];
  const response = await withTimeout(
    agentApi.list(),
    PERMISSION_RULES_OPERATION_TIMEOUT_MS,
    'Host agent list timed out',
  );
  const listed =
    isRecord(response) && Array.isArray(response.data)
      ? response.data
      : response;
  if (!Array.isArray(listed)) return [];
  return listed.filter(
    (entry): entry is Record<string, unknown> & { id: string } =>
      isRecord(entry) && typeof entry.id === 'string',
  );
}

function isVisiblePrimary(agent: Record<string, unknown>): boolean {
  return (
    agent.hidden !== true && (agent.mode === 'primary' || agent.mode === 'all')
  );
}

function nativeAdmissionAgent(listed: unknown, name: unknown) {
  if (!Array.isArray(listed)) return undefined;
  const agents = listed.filter(isRecord);
  return (
    agents.find((entry) => entry.id === name) ??
    agents.find((entry) => entry.name === name)
  );
}

function nativeResumeModel(
  session: Record<string, unknown>,
  agent: Record<string, unknown>,
) {
  return session.agent === agent.id
    ? session.model
    : (agent.model ?? session.model);
}

async function resolveNamedResumeModel(
  domain: V2Context['agent'],
  name: string,
  session: Record<string, unknown>,
) {
  const response = await withTimeout(
    Promise.resolve(domain.list?.()),
    PERMISSION_RULES_OPERATION_TIMEOUT_MS,
    'Native admission agent lookup timed out',
  );
  const listed =
    isRecord(response) && response.data !== undefined
      ? response.data
      : response;
  const agent = nativeAdmissionAgent(listed, name);
  if (typeof agent?.id !== 'string' || agent.mode === 'primary') return;
  const model = readNativeModel(nativeResumeModel(session, agent), true)?.id;
  if (model) return { agent: agent.id, model };
}

/** Observe native selection for admission accounting without selecting a model.
 * The official executor still owns overrides, agent changes and validation. */
export async function resolveNativeAdmissionModel(
  ctx: Pick<V2Context, 'agent' | 'session'>,
  input: Record<string, unknown>,
  parentSessionID: string,
  knownParentModel?: Record<string, unknown>,
): Promise<string | undefined> {
  const unwrap = (value: unknown): unknown =>
    isRecord(value) && value.data !== undefined ? value.data : value;
  const target =
    typeof input.sessionID === 'string' ? input.sessionID : undefined;
  const sessionRead = ctx.session
    .get?.({ sessionID: target ?? parentSessionID })
    .then(unwrap, (error: unknown) => {
      if (
        target &&
        typeof input.agent === 'string' &&
        isRecord(error) &&
        error._tag === 'SessionNotFoundError' &&
        error.sessionID === target
      )
        return;
      throw error;
    });
  const [session, listed] = await withTimeout(
    Promise.all([sessionRead, ctx.agent.list?.().then(unwrap)]),
    PERMISSION_RULES_OPERATION_TIMEOUT_MS,
    'Native admission model lookup timed out',
  );
  if (
    target !== undefined &&
    (!isRecord(session) ||
      session.id !== target ||
      session.parentID !== parentSessionID)
  )
    return;
  const agent = nativeAdmissionAgent(listed, input.agent);
  const current = isRecord(session) ? session.model : undefined;
  const selected =
    target !== undefined && isRecord(session) && agent
      ? nativeResumeModel(session, agent)
      : (agent?.model ?? current ?? (target ? undefined : knownParentModel));
  const model = readNativeModel(selected, true);
  return model?.variant ? `${model.id}#${model.variant}` : model?.id;
}

/** Registry as finalized by the setup closure's agent transform. */
export type V2FinalizedRegistry = ReturnType<
  RegistryFactoryBridge['requireRegistry']
>;

/** Agent-membership sets the permission rules bridge consults to classify an
 * admitted prompt's session identity. */
export interface V2AgentNameSets {
  /** Canonical and visible identities of finalized marketplace agents. */
  readonly marketplace: ReadonlySet<string>;
  /** Every finalized plugin/native identity, foreign agents included. */
  readonly known: ReadonlySet<string>;
}

/** Inputs the membership sets are derived from. An absent registry means
 * agent finalization has not produced one yet, which yields an empty
 * marketplace set — the same fail-open state an unfinalized setup had. */
export interface V2AgentNameSetInputs {
  readonly registry: V2FinalizedRegistry | undefined;
  /** Plugin-managed roster, refilled IN PLACE by its single writer. */
  readonly pluginAgents: ReadonlySet<string>;
  /** Bumped by that writer so an in-place refill invalidates the cache. */
  readonly pluginAgentsGeneration: number;
  readonly nativeAgents:
    | Readonly<Record<string, Readonly<Record<string, unknown>>>>
    | undefined;
}

function buildAgentNameSets(inputs: V2AgentNameSetInputs): V2AgentNameSets {
  const registry = inputs.registry;
  const marketplace = new Set<string>();
  const known = new Set<string>(inputs.pluginAgents);
  for (const [name, config] of Object.entries(inputs.nativeAgents ?? {})) {
    known.add(name);
    if (typeof config.displayName === 'string') known.add(config.displayName);
  }
  if (registry) {
    for (const name of registry.marketplaceAgentNames) {
      marketplace.add(name);
      marketplace.add(registry.identities[name] ?? name);
    }
    for (const [name, identity] of Object.entries(registry.identities)) {
      known.add(name);
      known.add(identity);
    }
  }
  return { marketplace, known };
}

/**
 * Cached reader for the two agent-membership sets the permission rules
 * bridge reads on every prompt admission (its awaited prompt barrier makes
 * one membership test per admitted prompt). Each set is rebuilt only when
 * one of its inputs changes identity — registry finalization, the native
 * agent snapshot, or a plugin-agent roster refill — so repeated admissions
 * over a stable roster cost four comparisons instead of reconstructing both
 * sets. Membership results are identical to building on every call; only
 * the build frequency changes, so no admission can observe a stale or
 * widened set.
 *
 * @internal `build` is a seam so tests can count set constructions, which
 * cannot be observed without instrumentation.
 */
export function createAgentNameSetsReader(
  readInputs: () => V2AgentNameSetInputs,
  build: (inputs: V2AgentNameSetInputs) => V2AgentNameSets = buildAgentNameSets,
): () => V2AgentNameSets {
  let cache:
    | { inputs: V2AgentNameSetInputs; sets: V2AgentNameSets }
    | undefined;
  return () => {
    const inputs = readInputs();
    if (
      cache &&
      cache.inputs.registry === inputs.registry &&
      cache.inputs.pluginAgents === inputs.pluginAgents &&
      cache.inputs.pluginAgentsGeneration === inputs.pluginAgentsGeneration &&
      cache.inputs.nativeAgents === inputs.nativeAgents
    ) {
      return cache.sets;
    }
    const sets = build(inputs);
    cache = { inputs, sets };
    return sets;
  };
}

export interface V2PermissionRulesOptions {
  permissionForAgent(
    agent: string,
    sessionRules: readonly V2PermissionRule[],
  ): Promise<readonly V2PermissionRule[]>;
  marketplaceAgentNames(): ReadonlySet<string>;
  allowAdmission?: () => boolean;
}

const MARKETPLACE_PERMISSION_KEY =
  'oh-my-opencode-slim.marketplace-permissions';

function marketplacePermissionMarker(metadata: unknown) {
  const marker = isRecord(metadata)
    ? metadata[MARKETPLACE_PERMISSION_KEY]
    : undefined;
  if (marker === undefined) return;
  if (!isRecord(marker) || typeof marker.sessionID !== 'string')
    throw new Error('Malformed Marketplace permission marker');
  return marker;
}

function permissionRules(value: unknown): V2PermissionRule[] {
  assertSkillRules(value, 'native permission rules');
  if (
    !Array.isArray(value) ||
    value.some(
      (rule) =>
        !isRecord(rule) ||
        typeof rule.action !== 'string' ||
        typeof rule.resource !== 'string' ||
        (rule.effect !== 'allow' &&
          rule.effect !== 'deny' &&
          rule.effect !== 'ask'),
    )
  ) {
    throw new Error('Malformed native permission rules');
  }
  return value.map(({ action, resource, effect }) => ({
    action,
    resource,
    effect,
  }));
}

async function readFinalizedAgentPermissions(
  agentApi: V2Context['agent'],
  agent: string,
): Promise<V2PermissionRule[]> {
  const response = await agentApi.list();
  const listed =
    isRecord(response) && Array.isArray(response.data)
      ? response.data
      : response;
  if (!Array.isArray(listed))
    throw new Error('Native agent catalog unavailable');
  const entry = listed.find((entry) => isRecord(entry) && entry.id === agent);
  if (!entry)
    throw new Error(`Finalized host policy unavailable for '${agent}'`);
  return permissionRules(entry.permissions);
}

async function readPermissionSession(
  session: V2Context['session'],
  sessionID: string,
) {
  const response = await session.get?.({ sessionID });
  const record =
    isRecord(response) && isRecord(response.data) ? response.data : response;
  if (!isRecord(record) || (record.id ?? record.sessionID) !== sessionID)
    throw new Error(`Native session identity unavailable for '${sessionID}'`);
  return record;
}

function normalizedToolName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function toolPermissionAction({ info, tool }: V2ToolBeforeEvent): string {
  if (!info) return tool;
  if (info.options?.permission !== undefined) return info.options.permission;
  // The registry keeps its effective ID even if the editor changes options.
  if ('id' in info && typeof info.id === 'string') return info.id;
  const name = normalizedToolName(info.name);
  const namespace = info.options?.namespace;
  return namespace === undefined
    ? name
    : `${namespace.replaceAll('.', '_')}_${name}`;
}

/** A top-level Code Mode fallback can arrive without info before the host
 * resolves the name. Consult the live catalog only for that case. */
async function readCodeModeToolAction(tool: V2Context['tool'], name: string) {
  if (!tool.list) throw new Error('Native tool catalog unavailable');
  const catalog = await withTimeout(
    tool.list(),
    PERMISSION_RULES_OPERATION_TIMEOUT_MS,
    'Native tool catalog lookup timed out',
  );
  const info =
    catalog.find(({ id }) => id === name) ??
    catalog.find(({ name: registered, options }) => {
      if (registered === undefined) return false;
      const normalized = normalizedToolName(registered);
      const namespace = options?.namespace;
      const qualified =
        namespace === undefined ? normalized : `${namespace}.${normalized}`;
      return name === qualified;
    });
  return info?.options?.permission ?? info?.id ?? name;
}

/** Only Marketplace children receive session-scoped replay. Their original
 * rules live in host metadata and are restored when leaving the package. */
export function createPermissionRulesBridge(
  session: V2Context['session'],
  options: V2PermissionRulesOptions,
) {
  // A policy transition changes the token before any write, so a verification
  // that overlaps it cannot authorize a previously built tool catalog.
  const admitted = new Map<string, { agent?: string }>();
  type Attempt = {
    operation: Promise<void>;
    expired: boolean;
    changingPolicy: boolean;
  };
  const pending = new Map<string, Attempt>();
  let disposed = false;
  const read = (sessionID: string) => readPermissionSession(session, sessionID);

  function active(attempt?: { expired: boolean }) {
    if (attempt?.expired) throw new Error('Permission admission expired');
    if (disposed || options.allowAdmission?.() === false)
      throw new Error('permission rules bridge is disposed');
  }
  async function update(
    sessionID: string,
    fields: {
      permissions?: V2PermissionRule[];
      metadata?: Record<string, unknown>;
    },
    attempt: { expired: boolean },
  ) {
    active(attempt);
    if (!session.update) throw new Error('ctx.session.update unavailable');
    await session.update({ sessionID, ...fields });
    active(attempt);
  }
  async function apply(sessionID: string, attempt: Attempt) {
    active(attempt);
    const beginTransition = () => {
      if (attempt.changingPolicy) return;
      attempt.changingPolicy = true;
      admitted.set(sessionID, {});
      pruneSessionMap(admitted);
    };
    // An existing package admission cannot survive a failed switch lookup.
    if (admitted.get(sessionID)?.agent !== undefined) beginTransition();
    const record = await read(sessionID);
    active(attempt);
    const metadata = isRecord(record.metadata) ? record.metadata : {};
    const marker = marketplacePermissionMarker(metadata);
    // An inherited marker belongs to the ancestor. Its original rules must
    // never replace this child's actual inherited (possibly narrower) rules.
    const ownsMarker = marker?.sessionID === sessionID;
    const agent = typeof record.agent === 'string' ? record.agent : undefined;
    if (!agent || !options.marketplaceAgentNames().has(agent)) {
      if (!ownsMarker) return;
      beginTransition();
      await update(
        sessionID,
        { permissions: permissionRules(marker.permissions) },
        attempt,
      );
      const rest = { ...metadata };
      delete rest[MARKETPLACE_PERMISSION_KEY];
      await update(sessionID, { metadata: rest }, attempt);
      return;
    }
    if (!record.parentID) {
      throw new Error(
        `direct root marketplace agent '${agent}' cannot be admitted`,
      );
    }
    beginTransition();
    const original = ownsMarker
      ? permissionRules(marker.permissions)
      : permissionRules(record.permissions ?? []);
    const compiled = [...(await options.permissionForAgent(agent, original))];
    active(attempt);
    if (!ownsMarker) {
      // Persist the native baseline before the replacing write; either failure
      // remains recoverable through the same marker on the next admission.
      await update(
        sessionID,
        {
          metadata: {
            ...metadata,
            [MARKETPLACE_PERMISSION_KEY]: { sessionID, permissions: original },
          },
        },
        attempt,
      );
    }
    if (JSON.stringify(record.permissions) !== JSON.stringify(compiled)) {
      await update(sessionID, { permissions: compiled }, attempt);
    }
    admitted.set(sessionID, { agent });
    pruneSessionMap(admitted);
  }
  async function ensurePromptPermission(sessionID: string) {
    active();
    let task = pending.get(sessionID);
    if (!task) {
      if (pending.size >= MAX_PENDING_PERMISSION_UPDATES) {
        throw new Error('too many unresolved child permission updates');
      }
      task = {
        operation: Promise.resolve(),
        expired: false,
        changingPolicy: false,
      };
      const admittedTask = task;
      task.operation = Promise.resolve().then(() =>
        apply(sessionID, admittedTask),
      );
      pending.set(sessionID, task);
      const clear = () => {
        if (pending.get(sessionID) === admittedTask) pending.delete(sessionID);
      };
      void task.operation.then(clear, clear);
    }
    try {
      await withTimeout(
        task.operation,
        PERMISSION_RULES_OPERATION_TIMEOUT_MS,
        'Permission admission timed out',
      );
    } catch (error) {
      if (error instanceof OperationTimeoutError) task.expired = true;
      throw error;
    }
  }
  return {
    ensurePromptPermission,
    async verifyRequestAgent(sessionID: string, agent: string) {
      active();
      const notAdmitted = () =>
        new Error(
          `Marketplace policy not admitted for '${agent}'; prompt the session again`,
        );
      const packageAgents = options.marketplaceAgentNames();
      const marketplace = packageAgents.has(agent);
      const checkPending = () => {
        active();
        const attempt = pending.get(sessionID);
        // A queued ordinary prompt may only be reading identity. A known
        // transition must reject an already-built catalog without waiting.
        if (attempt && (marketplace || attempt.changingPolicy))
          throw notAdmitted();
      };
      checkPending();
      const expected = admitted.get(sessionID);
      if (expected?.agent === agent) return;
      if (expected?.agent !== undefined) throw notAdmitted();

      const record = await withTimeout(
        read(sessionID),
        PERMISSION_RULES_OPERATION_TIMEOUT_MS,
        'Marketplace permission identity lookup timed out',
      );
      checkPending();
      const marker = marketplacePermissionMarker(record.metadata);
      const ownsMarker = marker?.sessionID === sessionID;
      if (!marketplace) {
        if (
          ownsMarker ||
          admitted.get(sessionID) !== expected ||
          (pending.has(sessionID) &&
            typeof record.agent === 'string' &&
            packageAgents.has(record.agent))
        )
          throw notAdmitted();
        return;
      }
      // Restart recovery verifies the durable package ceiling without writes.
      if (!record.parentID || record.agent !== agent || !ownsMarker)
        throw notAdmitted();
      const rules = await withTimeout(
        options.permissionForAgent(agent, permissionRules(marker.permissions)),
        PERMISSION_RULES_OPERATION_TIMEOUT_MS,
        'Marketplace request permission verification timed out',
      );
      checkPending();
      if (
        admitted.get(sessionID) !== expected ||
        JSON.stringify(record.permissions) !== JSON.stringify(rules)
      )
        throw notAdmitted();
      admitted.set(sessionID, { agent });
      pruneSessionMap(admitted);
    },
    async parentOf(sessionID: string): Promise<string | null> {
      const record = await read(sessionID);
      return typeof record.parentID === 'string' ? record.parentID : null;
    },
    async dispose() {
      disposed = true;
      await withTimeout(
        Promise.allSettled([...pending.values()].map((task) => task.operation)),
        PERMISSION_RULES_OPERATION_TIMEOUT_MS,
        'Permission bridge shutdown timed out',
      );
      admitted.clear();
    },
  };
}

/**
 * Native `session.prompt` hook → v1 `chat.message` bridge.
 *
 * v2's prompt hook fires ONCE per admitted input — endpoint prompts AND
 * subagent-tool child prompts (synthetic/shell/compaction inputs skip
 * it) — with the eventual inbox User `messageID`, the exact identity the
 * v1 chat.message consumers key on (task-session-manager +
 * orchestrator-wake `observeChatMessage`, toolLoopGuard
 * `observeNewUserMessage`). The context-hook emulation cannot provide
 * this: it fires per LLM request and has no prompt parts, so
 * `observeChatMessage`'s non-synthetic-part gate never passed on v2.
 *
 * The prompt payload carries NO agent/model, so `observeContext` learns
 * them from the (immediately following) context events and forwards
 * first-seen/changed state — preserving the v1 timing where the session
 * agent is known before the first tool call of a turn.
 *
 * First-admission deferral: the v1 chat.message handler only registers
 * the session agent (sessionMetadata.setAgent) when a delivery carries
 * one, and its consumers gate on that registration
 * (shouldManageSession → getAgent === 'orchestrator'). Forwarding the
 * FIRST admitted prompt before any agent was learned would therefore be
 * dropped by every consumer, and the follow-up agent-only forward (no
 * parts) is dropped by the parts gate — the first external message's
 * state effects (input-wait latch clearing, wake-progress rearm) would
 * be lost. The bridge instead latches that first prompt per session and
 * flushes it once the first agent-bearing context event arrives (parts +
 * agent delivered together, mirroring v1's single chat.message). Bounded
 * fallbacks keep delivery from being lost outright when no agent is ever
 * learned: the next admitted prompt for the session flushes a
 * still-pending one best-known, and so does a context event whose
 * trailing user message shows the conversation has moved past it.
 *
 * Child-session filtering: none, deliberately — the context-hook
 * emulation never filtered child sessions either, and every consumer
 * gates itself (e.g. `shouldManageSession`).
 */
export function createSessionPromptBridge(
  chatMessage: (input: V1ChatMessageInput, output: unknown) => Promise<void>,
  noteExternalPromptIntent?: (
    sessionID: string,
    messageID: string,
    ticket?: number,
  ) => unknown,
  noteExternalSelection?: ForegroundFallbackManager['noteV2ExternalSelection'],
  stampExternalPrompt?: ForegroundFallbackManager['stampV2ExternalPrompt'],
): V2SessionPromptBridge {
  const preparing = new Map<
    string,
    { count: number; ticket?: number; handled?: true; finish?: () => void }
  >();
  /** Last admitted messageID per session (once-per-admission dedupe). */
  const seenAdmissions = new Map<string, V2Admission>();
  /** Latest known agent/model per session (learned from context). */
  const sessionState = new Map<
    string,
    {
      agent?: string;
      model?: { providerID: string; modelID: string; variant?: string };
    }
  >();
  /** First admitted prompt per session, deferred until the agent is
   * learned from a context event (bounded: one per session). */
  const pendingPrompts = new Map<
    string,
    { input: V1ChatMessageInput; admission: V2Admission }
  >();

  async function deliver(
    label: string,
    input: V1ChatMessageInput,
  ): Promise<void> {
    try {
      await chatMessage(input, undefined);
    } catch (err) {
      log(`[v2] ${label} chat.message bridge failed`, String(err));
    }
  }

  return {
    observePromptIntent(event) {
      if (!noteExternalPromptIntent) return;
      if (!event || typeof event !== 'object') return;
      const sessionID = event.sessionID;
      const messageID = event.messageID;
      if (typeof sessionID !== 'string' || !sessionID) return;
      if (typeof messageID !== 'string' || !messageID) return;

      const internalMetadata = hasInternalAdmissionMetadata(event.metadata);
      const promptText =
        isRecord(event.prompt) && typeof event.prompt.text === 'string'
          ? event.prompt.text
          : '';
      const internalMarker = promptText.includes(
        SLIM_INTERNAL_INITIATOR_MARKER,
      );

      // Only metadata proves a Slim admission; marker text alone (which a
      // user can paste) skips the fence without widening the registry.
      if (internalMetadata) recordInternalAdmission(sessionID, messageID);
      if (internalMetadata || (internalMarker && !stampExternalPrompt)) return;

      if (isInternalAdmission(sessionID, messageID)) {
        return;
      }

      const key = admissionKey(sessionID, messageID);
      let slot = preparing.get(key);
      const ticket = stampExternalPrompt?.(event, slot?.ticket);
      if (!slot) {
        slot = { count: 0, ticket };
        preparing.set(key, slot);
        try {
          const finish = internalMarker
            ? undefined
            : noteExternalPromptIntent(sessionID, messageID, ticket);
          if (typeof finish === 'function')
            slot.finish = () => {
              finish();
            };
        } catch (err) {
          log('[v2] external prompt intent observer failed', String(err));
        }
      }
      slot.count++;
      return () => {
        if (--slot.count === 0) {
          preparing.delete(key);
          slot.finish?.();
        }
      };
    },

    forgetCancelledAdmission(admission) {
      const { sessionID } = admission;
      if (sameAdmission(seenAdmissions.get(sessionID), admission))
        seenAdmissions.delete(sessionID);
      if (sameAdmission(pendingPrompts.get(sessionID)?.admission, admission))
        pendingPrompts.delete(sessionID);
    },

    async handlePrompt(event, checkActive) {
      if (!event || typeof event !== 'object') return;
      const sessionID = event.sessionID;
      const messageID = event.messageID;
      if (typeof sessionID !== 'string' || !sessionID) return;
      if (typeof messageID !== 'string' || !messageID) return;
      const state = sessionState.get(sessionID);
      const prompt: Record<string, unknown> = isRecord(event.prompt)
        ? event.prompt
        : {};
      // Internal-initiator admissions (v2 orchestrator-wake queue prompts)
      // arrive as prompt `metadata` — the part metadata cannot survive the
      // text-only v2 translation (see client-shim). Restore it onto the
      // text part so isInternalInitiatorPart consumers classify the
      // admission as internal (wake admissions must not rearm the
      // no-progress cap or clear wake timers as user activity would).
      const internalInitiator = hasInternalAdmissionMetadata(event.metadata);
      // Record the admission for the chat-headers bridge: prompt-path
      // internal admissions keep their metadata on the transcript user
      // message (and thus the context-event envelope), but recording here
      // covers hosts that strip envelope metadata.
      if (internalInitiator) {
        recordInternalAdmission(sessionID, messageID);
      }
      const slot = preparing.get(admissionKey(sessionID, messageID));
      if (slot?.handled) return;
      if (slot) slot.handled = true;
      // Rebuild the v1 parts view: observeChatMessage gates on a
      // non-synthetic text/file part being present.
      const parts: Array<Record<string, unknown>> = [];
      if (typeof prompt.text === 'string' && prompt.text) {
        parts.push(
          internalInitiator
            ? {
                type: 'text',
                text: prompt.text,
                synthetic: true,
                metadata: { [INTERNAL_INITIATOR_METADATA_KEY]: true },
              }
            : { type: 'text', text: prompt.text },
        );
      }
      if (Array.isArray(prompt.files)) {
        for (const file of prompt.files) {
          if (isRecord(file)) parts.push({ type: 'file', ...file });
        }
      }
      const ticket =
        !isInternalAdmission(sessionID, messageID) &&
        !isInternalSynthetic(sessionID, messageID)
          ? (slot?.ticket ?? stampExternalPrompt?.(event))
          : undefined;
      const admission = { messageID, ticket };
      if (sameAdmission(seenAdmissions.get(sessionID), admission)) return;
      seenAdmissions.set(sessionID, admission);
      pruneSessionMap(seenAdmissions);
      const input: V1ChatMessageInput = {
        sessionID,
        messageID,
        ...(noteExternalSelection ? { v2Admission: true } : {}),
        ...(state?.agent ? { agent: state.agent } : {}),
        ...(state?.model ? { model: state.model } : {}),
        ...(parts.length > 0 ? { parts } : {}),
      };
      if (state?.agent) {
        await deliver('prompt-hook', input);
        return;
      }
      // Agent not yet learned: forwarding now would be dropped by every
      // v1 consumer (see the first-admission deferral note above). Latch
      // the prompt; the first agent-bearing context event flushes it with
      // the agent attached. Bounded fallback: a still-pending prompt is
      // flushed best-known when the next admission arrives, so delivery
      // is deferred, never lost.
      const pending = pendingPrompts.get(sessionID);
      if (pending) {
        pendingPrompts.delete(sessionID);
        await deliver('prompt-hook', pending.input);
        checkActive?.();
      }
      if (seenAdmissions.get(sessionID) !== admission) return;
      pendingPrompts.set(sessionID, { input, admission });
      pruneSessionMap(pendingPrompts);
    },

    async observeContext(event) {
      if (!event || typeof event !== 'object') return;
      const sessionID = event.sessionID;
      if (typeof sessionID !== 'string' || !sessionID) return;
      const agent =
        typeof event.agent === 'string' && event.agent
          ? event.agent
          : undefined;
      const model = v1ModelFromContext(event.model);
      const previous = sessionState.get(sessionID);
      const unchanged =
        !!previous &&
        previous.agent === agent &&
        ((previous.model === undefined && model === undefined) ||
          (previous.model !== undefined &&
            model !== undefined &&
            previous.model.providerID === model.providerID &&
            previous.model.modelID === model.modelID &&
            previous.model.variant === model.variant));
      if (!unchanged) {
        sessionState.set(sessionID, {
          ...(agent ? { agent } : {}),
          ...(model ? { model } : {}),
        });
        pruneSessionMap(sessionState);
      }
      const trailing = trailingUserMessage(event.messages);
      const trailingId = trailing?.id;
      if (model) noteExternalSelection?.(sessionID, event.messages, model);
      const pending = pendingPrompts.get(sessionID);
      if (pending) {
        if (agent && previous?.agent !== agent) {
          // Agent newly learned: flush the deferred first admission with
          // the agent attached — one delivery carrying parts + agent
          // together, so the v1 chat.message handler registers the
          // session agent BEFORE its consumers gate on it. This flush
          // supersedes the no-parts state forward below (same trailing
          // messageID, strictly more information).
          pendingPrompts.delete(sessionID);
          await deliver('agent-discovery', {
            ...pending.input,
            agent,
            ...(model ? { model } : {}),
          });
          return;
        }
        if (trailingId && trailingId !== pending.input.messageID) {
          // The conversation moved past the pending admission without the
          // agent ever being learned (e.g. a synthetic/compaction request
          // followed): flush best-known so the delivery is not lost.
          pendingPrompts.delete(sessionID);
          await deliver('agent-discovery', pending.input);
        }
      }
      if (unchanged) return; // nothing newly learned — once-per-admission fidelity holds
      await deliver('agent-discovery', {
        sessionID,
        ...(agent ? { agent } : {}),
        ...(model ? { model } : {}),
        ...(trailingId ? { messageID: trailingId } : {}),
        ...(noteExternalSelection ? { v2Admission: true } : {}),
      });
    },

    agentForSession(sessionID) {
      return sessionState.get(sessionID)?.agent;
    },

    modelForSession(sessionID) {
      const model = sessionState.get(sessionID)?.model;
      return model
        ? {
            providerID: model.providerID,
            id: model.modelID,
            ...(model.variant ? { variant: model.variant } : {}),
          }
        : undefined;
    },
  };
}

/** The v2→v1 tool.execute bridge pair produced by
 * `createToolExecuteBridges`. */
export interface V2ToolBridgeEvents {
  beforeBridge: (
    event: Record<string, unknown> & { input: unknown },
    resumeProof?: ResumeIdentityEvidence,
    signal?: AbortSignal,
  ) => Promise<void>;
  afterBridge: (
    event: Record<string, unknown> & { result?: unknown },
  ) => Promise<void>;
}

function textContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .filter(isRecord)
    .filter((part) => part.type === 'text')
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .join('');
}

function renderOutput(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  try {
    const serialized = JSON.stringify(value);
    return serialized ?? String(value);
  } catch {
    return String(value);
  }
}

function causeTextOf(error: Record<string, unknown>): string {
  if (error._tag !== 'Tool.Error' || error.error === undefined) return '';
  return error.error instanceof Error
    ? errorTextOf(error.error)
    : String(error.error);
}

/** Model-visible text from a v2 execute.after error, unwrapping tool causes. */
function errorTextOf(error: unknown): string {
  if (isRecord(error)) {
    const cause = causeTextOf(error);
    if (cause) return cause;
  }
  if (typeof error === 'string') return error;
  if (isRecord(error) && typeof error.message === 'string') {
    return error.message;
  }
  return renderOutput(error);
}

/**
 * Copy a v1 after-hook's string output back into v2 without changing the
 * representation chosen by the v2 tool. In particular, image/file parts
 * must survive a v1 hook which can only see the concatenated text output.
 */
function updateToolResultContent(
  original: unknown,
  originalText: string,
  updated: unknown,
): unknown {
  const text = typeof updated === 'string' ? updated : renderOutput(updated);
  if (typeof original === 'string') return text;
  if (!Array.isArray(original)) return updated;

  // The common after-hook mutation appends a warning. Put only the suffix on
  // the last text part so mixed content keeps its original ordering.
  if (text.startsWith(originalText) && text.length > originalText.length) {
    const suffix = text.slice(originalText.length);
    for (let index = original.length - 1; index >= 0; index -= 1) {
      const part = original[index];
      if (isRecord(part) && part.type === 'text') {
        return original.map((entry, entryIndex) =>
          entryIndex === index
            ? { ...part, text: `${part.text ?? ''}${suffix}` }
            : entry,
        );
      }
    }
  }

  let replacedTextPart = false;
  const content = original.map((part) => {
    if (!isRecord(part) || part.type !== 'text') return part;
    if (replacedTextPart) return { ...part, text: '' };
    replacedTextPart = true;
    return { ...part, text };
  });
  if (!replacedTextPart && text !== '') {
    content.push({ type: 'text', text });
  }
  return content;
}

/** Build the tool.execute.before/after v2→v1 bridges, including the
 * `subagent`→`task` delegation normalization. Exported for tests. */
export function createToolExecuteBridges(
  before:
    | ((
        i: { tool: string; sessionID: string; callID: string },
        o: { args: unknown },
      ) => Promise<void>)
    | undefined,
  after: ((i: unknown, o: unknown) => Promise<void>) | undefined,
  resolveDelegatedModel?: (input: {
    agentType: string;
    parentSessionID: string;
    callID: string;
    args: Record<string, unknown>;
    resumeProof?: ResumeIdentityEvidence;
    signal?: AbortSignal;
  }) => string | undefined | Promise<string | undefined>,
  resultPaths?: (tool: string, result: unknown) => readonly string[],
): V2ToolBridgeEvents {
  const beforeBridge = async (
    event: Record<string, unknown> & { input: unknown },
    resumeProof?: ResumeIdentityEvidence,
    signal?: AbortSignal,
  ): Promise<void> => {
    if (!before) return;
    const e = event as unknown as V2ToolBeforeEvent;
    const isDelegation = e.tool.toLowerCase() === 'subagent';
    const argsView = isDelegation
      ? subagentArgsToV1(e.input)
      : { ...(e.input as object) };
    if (isDelegation) normalizeNewSessionResume(argsView);
    if (
      isDelegation &&
      resolveDelegatedModel &&
      isRecord(argsView) &&
      // A continuation may omit the agent; it still needs the admission the
      // session-preset wrapper consumes, or the wrapped executor throws.
      (typeof argsView.subagent_type === 'string' ||
        typeof argsView.task_id === 'string')
    ) {
      const model = await resolveDelegatedModel({
        agentType:
          typeof argsView.subagent_type === 'string'
            ? argsView.subagent_type
            : '',
        parentSessionID: e.sessionID,
        callID: e.id,
        args: argsView,
        resumeProof,
        signal,
      });
      if (model && typeof argsView.model !== 'string') argsView.model = model;
    }
    signal?.throwIfAborted();
    const out: { args: unknown } = { args: argsView };
    // Rethrow: the host must reject a call that a shared tool guard refuses.
    await before(
      { tool: toolNameToV1(e.tool), sessionID: e.sessionID, callID: e.id },
      out,
    );
    signal?.throwIfAborted();
    // Hooks like apply-patch replace output.args with recovered/normalized
    // arguments; write back (translated back to v2 names for delegation)
    // so v2 executes the repaired input instead of the original.
    e.input = isDelegation
      ? v1ArgsToSubagent(out.args as Record<string, unknown>)
      : out.args;
  };

  const afterBridge = async (
    event: Record<string, unknown> & { result?: unknown },
  ): Promise<void> => {
    if (!after) return;
    const e = event as unknown as V2ToolAfterEvent;
    const isDelegation = e.tool.toLowerCase() === 'subagent';
    // v2 execute.after is status-discriminated: `completed` → mutable
    // result; `error` → `error` payload (result may be absent or stale).
    // Absent status (defensive null-safety) keeps the completed path.
    // On error, synthesize v1 output from the failure message and return
    // after-hook changes through the failure, not a stale result.
    const errored = e.status === 'error';
    // Map v2 Tool.Result.content (string | Content[]) -> v1 output.output
    // string so shared after-hooks can inspect tool errors without owning
    // the native task result or lifecycle.
    const result = e.result as
      | {
          content?: unknown;
          output?: unknown;
          metadata?: Record<string, unknown>;
        }
      | undefined;
    const rawContent = result?.content;
    const hasRenderableContent =
      result !== undefined &&
      (typeof rawContent === 'string' ||
        (Array.isArray(rawContent) && rawContent.length > 0));
    const rawOutput = result?.output;
    const content = errored
      ? errorTextOf(e.error)
      : hasRenderableContent
        ? textContent(rawContent)
        : renderOutput(rawOutput);
    const originalMetadata = result?.metadata;
    const initialTitle =
      isRecord(result?.metadata) && typeof result.metadata.title === 'string'
        ? result.metadata.title
        : '';
    const output: {
      output: unknown;
      title: string;
      metadata: Record<string, unknown>;
      status?: 'error';
      resolvedFilePaths?: readonly string[];
    } = {
      output: content,
      title: initialTitle,
      metadata: isRecord(originalMetadata) ? originalMetadata : {},
      ...(errored ? { status: 'error' as const } : {}),
      ...(resultPaths
        ? { resolvedFilePaths: errored ? [] : resultPaths(e.tool, e.result) }
        : {}),
    };
    await after(
      {
        tool: toolNameToV1(e.tool),
        sessionID: e.sessionID,
        callID: e.id,
        status: e.status,
        args: isDelegation ? subagentArgsToV1(e.input) : e.input,
      },
      output,
    );

    const updatedText =
      typeof output.output === 'string'
        ? output.output
        : renderOutput(output.output);
    if (errored) {
      if (updatedText !== content && isRecord(e.error)) {
        if (causeTextOf(e.error))
          e.error.error = new Error(updatedText, { cause: e.error.error });
        else e.error.message = updatedText;
      }
      return;
    }
    if (result) {
      if (updatedText !== content) {
        if (hasRenderableContent) {
          result.content = updateToolResultContent(
            rawContent,
            content,
            output.output,
          );
        } else if (Object.hasOwn(result, 'output')) {
          // Keep output as the machine-readable value. The hook's transformed
          // text belongs in the model-visible content field.
          result.content = updatedText;
        }
      }
      const metadataChanged =
        isRecord(output.metadata) &&
        output.metadata !== originalMetadata &&
        (isRecord(originalMetadata) || Object.keys(output.metadata).length > 0);
      if (metadataChanged) {
        result.metadata = output.metadata;
      }
      if (output.title !== initialTitle) {
        result.metadata = {
          ...(isRecord(result.metadata) ? result.metadata : {}),
          title: output.title,
        };
      }
    }
  };

  return { beforeBridge, afterBridge };
}

/** v1 McpConfig → v2 Mcp.ServerConfig（字段几乎同构；仅剔除 undefined）。 */
export function adaptMcpServer(v1: McpConfig): Record<string, unknown> {
  const out: Record<string, unknown> = { type: v1.type };
  if (v1.type === 'remote') {
    out.url = v1.url;
    if (v1.headers) out.headers = v1.headers;
    if (v1.oauth === false) out.oauth = false;
  } else {
    out.command = v1.command;
    if (v1.environment) out.environment = v1.environment;
  }
  return out;
}

/** OpenCode 2.3 always runs subagents in the background and reports every
 * child idle period. Older v2 hosts would silently lose refusal recovery,
 * so fail before registering anything when the version is parseable. */
function assertSupportedV2Host(ctx: V2Context): void {
  const rawVersion = ctx?.app?.version;
  const version =
    typeof rawVersion === 'string' ? parseOpenCodeVersion(rawVersion) : null;
  const classification = classifyOpenCodeVersion(
    typeof rawVersion === 'string' ? rawVersion : '',
  );
  if (classification === 'unknown') {
    log('[v2] host version is preview or not semver; skipping minimum check', {
      version: rawVersion,
    });
    return;
  }
  if (classification === 'unsupported') {
    throw new Error(
      `OpenCode ${version} is unsupported: oh-my-opencode-slim requires OpenCode ${MINIMUM_OPENCODE_VERSION} or newer. Update with npm install -g @opencode/cli@latest.`,
    );
  }
}

/**
 * Test-only seams. Production never registers one: the cached membership
 * reader and the generation its single writer bumps both live inside the
 * setup closure, so the writer→cache invalidation wiring cannot be observed
 * from outside it. Asserting that wiring needs the real objects, never a
 * replica of the writer. Optional and inert when omitted — `readAgentNameSets`
 * and `pluginAgents` are passed by reference, so registering a seam cannot
 * change what any bridge observes.
 */
export interface V2SetupSeams {
  /** Drives the existing shutdown timeout in deterministic setup tests. */
  publicationDrainTimers?: TimerSeam;
  /** Drives the resume identity deadline in deterministic mock tests. */
  resumeIdentityTimers?: TimerSeam;
  /** Drives deferred handoffs with a guarded notifier only in mock tests. */
  guardedActivationNotice?: NativeActivationOptions['notify'];
  /** Receives the production reader (calling it drives the real cache) and
   * the roster Set the production writer refills in place. */
  agentNameSets?: (state: {
    read: () => V2AgentNameSets;
    pluginAgents: ReadonlySet<string>;
  }) => void;
}

export function createV2Setup(
  factory: typeof OhMyOpenCodeLite = OhMyOpenCodeLite,
  seams: V2SetupSeams = {},
): (ctx: V2Context) => Promise<V2Cleanup> {
  return async (ctx: V2Context): Promise<V2Cleanup> => {
    let beginPresetRetirement: (() => void) | undefined;
    let retireSessionPresets: (() => Promise<void>) | undefined;
    initLogger();
    // First logged line: identify the build that produced every following
    // log entry (logging-only — build info never enters prompt payloads).
    log('[v2] build info', getBuildInfo());
    // The v1 factory returns an empty hook object when disabled. Stop here
    // instead of continuing through v2 bridge setup, which requires the
    // registry bridge that only an enabled factory creates.
    if (isPluginDisabledByEnv()) {
      log('[v2] setup skipped: disabled by OH_MY_OPENCODE_SLIM_DISABLE');
      return async () => {};
    }
    assertSupportedV2Host(ctx);
    // Capability guard: some hosts load this same `setup` with a reduced or
    // TUI-side context where agent/tool/session/event domains are missing.
    // Skip registration instead of crashing the host (and retry-storming).
    if (!ctx || typeof ctx.agent?.transform !== 'function') {
      log(
        '[v2] setup skipped: host context lacks agent.transform (TUI-side or reduced host)',
      );
      return async () => {};
    }
    // A registration-only context cannot run the server plugin.
    if (!ctx.tool && !ctx.session && !ctx.event) {
      log('[v2] setup skipped: registration-only embedded context');
      return async () => {};
    }
    // Directory/location resolution lives in the shim now (single source);
    // setup still needs the directory for config loading and tool adapters.
    const directory = resolveV2Directory(ctx);
    // Validate the host-specific config before claiming a location or wiring
    // any registration. Unsupported positive limits must fail setup, not degrade.
    const startupConfigSnapshot = readPluginConfigSnapshot(directory);
    const preFlightConfig = startupConfigSnapshot.config;
    const featureGates = resolveFeatureGates(preFlightConfig);
    const presetRoutingEnabled = featureGates.presetRouting;

    log('[v2] setup invoked', {
      app: ctx.app,
      cwd: process.cwd(),
      directory,
    });

    // Reload generations: rearm the one-time degradation warning latches
    // BEFORE any bridge of this generation can fire them — module-level
    // state survives instance disposal inside one process.
    resetV2GenerationWarnings();

    // Directory scope (multi-instance): the host loads this plugin once per
    // location and broadcasts every event to every instance in the process.
    // Process only this location's events; unresolved events fall through.
    const eventDirectoryScope = createEventDirectoryScope(directory);
    const disposers: Array<() => Promise<void> | void> = [];
    let generationDisposed = false;
    let publicationOpen = true;
    let retireNativeAdmission: (() => void) | undefined;
    let stopPermissionPromptAdmission: (() => Promise<void>) | undefined;
    let stopPermissionEventIntake: (() => Promise<void>) | undefined;
    let v1Hooks: Record<string, unknown> | undefined;
    let switchModel: NonNullable<
      ReturnType<typeof buildPluginInput>['experimental_v2']
    >['switchModel'];
    let registryBridge: RegistryFactoryBridge | undefined;
    let skillCommands:
      | ReturnType<typeof createSkillCommandController>
      | undefined;
    const modelListSnapshot = createModelListSnapshot();
    let projectSkillInfos: Awaited<
      ReturnType<typeof prepareV2ProjectSkillProjection>
    >;

    const boundedPermissionStop = (
      stop: () => Promise<void> | void,
      message: string,
    ): (() => Promise<void>) => {
      let stopping: Promise<void> | undefined;
      return () => {
        if (stopping) return stopping;
        stopping = withTimeout(
          Promise.resolve().then(stop),
          PERMISSION_RULES_OPERATION_TIMEOUT_MS,
          message,
        );
        return stopping;
      };
    };

    const defaultAgent = async () =>
      (await listHostAgents(ctx.agent)).find(isVisiblePrimary)?.id;
    try {
      projectSkillInfos = await prepareV2ProjectSkillProjection({
        activeDirectory: directory,
        boundaryDirectory: ctx.location?.project?.directory,
        prefixes:
          preFlightConfig.resource_prefixes ?? DEFAULT_RESOURCE_PREFIXES,
        readHostSkills: ctx.skill?.list?.bind(ctx.skill),
      });
      log('[v2] importing v1 factory...');
      // Capability probe: the v2 model registry (`ctx.model`) resolves the
      // catalog ⊕ config view the host itself uses for media gating. Powers
      // capability-aware image routing; hosts without the domain keep the
      // conservative default.
      const modelDomain = (ctx as V2Context).model?.list
        ? (ctx as V2Context).model
        : undefined;
      log('[v2] ctx.model', { available: Boolean(modelDomain) });
      const pluginInput = {
        ...buildPluginInput(
          ctx,
          {
            ...(modelDomain ? { modelDomain } : {}),
            ...(typeof ctx.agent?.list === 'function'
              ? { resolveDefaultAgent: defaultAgent }
              : {}),
          },
          modelListSnapshot,
          modelDomain?.list?.bind(modelDomain),
        ),
        pluginConfigSnapshot: startupConfigSnapshot,
      };
      switchModel = pluginInput.experimental_v2?.switchModel;
      log('[v2] calling OhMyOpenCodeLite...');
      v1Hooks = (await factory(pluginInput as never)) as unknown as Record<
        string,
        unknown
      >;
      registryBridge = v1Hooks.registryBridge as RegistryFactoryBridge;
      log('[v2] v1 factory initialized', {
        agents: Object.keys((v1Hooks as { agent?: object }).agent ?? {}).length,
        tools: Object.keys((v1Hooks as { tool?: object }).tool ?? {}).length,
      });
    } catch (err) {
      log('[v2] FATAL: v1 factory init failed', String(err));
      console.error('[oh-my-opencode-slim][v2] factory init failed:', err);
      eventDirectoryScope.release();
      throw err;
    }

    if (!v1Hooks) {
      eventDirectoryScope.release();
      throw new Error('v1 factory returned no plugin hooks');
    }
    const fallback = v1Hooks.fallbackService as
      | ForegroundFallbackService
      | undefined;

    // Fail-loud unwinding: session hooks register
    // unconditionally, so any throw from here through the return below
    // must not leak the resources setup already registered (transforms,
    // hooks, the interview bridge, v1 resources). Run the saved
    // disposers LIFO — most recent registration first — each in its own
    // try/catch so a failing disposer cannot mask the original error,
    // then the v1 dispose hook best-effort, then rethrow the original
    // error unchanged. The success path's returned cleanup keeps its
    // own semantics.
    try {
      const pluginConfig = startupConfigSnapshot.config;
      if (typeof ctx.model?.transform === 'function') {
        const reg = await ctx.model.transform((draft) =>
          modelListSnapshot.capture(draft),
        );
        disposers.push(() => reg.dispose());
      } else if (typeof ctx.provider?.transform === 'function') {
        const reg = await ctx.provider.transform((draft) =>
          modelListSnapshot.capture(draft),
        );
        disposers.push(() => reg.dispose());
      }
      const interviewConfig = InterviewConfigSchema.parse(
        pluginConfig.interview ?? {},
      );
      const disabledCommands = new Set(pluginConfig.disabled_commands ?? []);
      const interviewCommandEnabled = isCommandEnabled('interview', {
        disabledCommands,
      });
      const implementCommandEnabled = isCommandEnabled('implement', {
        disabledCommands,
      });
      // Master switches share the validated startup snapshot; the parsed
      // interview config still supplies the bridge's own options.
      const interviewEnabled = featureGates.interview;
      const sidebarEnabled = featureGates.sidebar;
      const sidebarState = sidebarEnabled
        ? await import('../tui-state')
        : undefined;
      const liveRefreshEnabled = featureGates.liveConfigRefresh;
      const batchEvent = <T>(operation: () => Promise<T>): Promise<T> =>
        sidebarState
          ? sidebarState.withTuiSnapshotBatch(operation)
          : operation();
      const admissionRecovery = await import('./native-admission-recovery');
      const eventSource = { directory, workspaceID: ctx.location?.workspaceID };
      const eventHook = v1Hooks.event as
        | ((input: { event: Record<string, unknown> }) => Promise<void>)
        | undefined;
      const refusalRecovery = fallback?.refusalRecovery.bind(fallback);
      const refusalOutcome = fallback?.pendingRefusalOutcome.bind(fallback);
      const projectedAdmissionFailures = new WeakSet<Record<string, unknown>>();
      // A moved child can use this location's fallback even if this location
      // has no admission queue. The shared observer calls exactly one live
      // destination resolver before deciding the existing reservation.
      disposers.push(
        admissionRecovery.registerNativeAdmissionRecovery(
          eventSource,
          (raw, sessionID, _message, evidence) => {
            if (generationDisposed || eventDirectoryScope.isForeign(raw))
              return undefined;
            return batchEvent(async () => {
              const stepRecovery = evidence?.stepID
                ? refusalOutcome?.(sessionID, evidence.stepID)
                : undefined;
              if (eventHook) {
                // Publish the failed round's lifecycle before fallback can
                // wake a new round on the independently drained event feed.
                if (!projectedAdmissionFailures.has(raw)) {
                  projectedAdmissionFailures.add(raw);
                  for (const event of mapV2EventToV1(raw).slice(1))
                    await eventHook({ event });
                }
              }
              await eventHook?.({ event: raw });
              return stepRecovery ?? fallback?.pendingExecutionOutcome(raw);
            });
          },
        ),
      );
      const admissionModule =
        featureGates.admissionQueue && typeof ctx.tool?.transform === 'function'
          ? await import('./native-admission')
          : undefined;
      const nativeAdmission = admissionModule?.acquireNativeAdmissionRuntime(
        directory,
        pluginConfig.backgroundJobs?.concurrency,
        { mirror: sidebarEnabled },
      );
      if (nativeAdmission) {
        retireNativeAdmission = nativeAdmission.retire;
        disposers.push(() => nativeAdmission.release());
      }
      const canPublishClaim = () =>
        publicationOpen && nativeAdmission?.publishingClaim() === true;
      const canFinishNativeAdmission = () =>
        !generationDisposed || canPublishClaim();
      const checkNativeAdmission = () => {
        if (!canFinishNativeAdmission())
          throw new Error('Native prompt admission retired');
      };
      const isPrimarySession = v1Hooks['v2.isPrimarySession'] as
        | ((sessionID: string) => boolean)
        | undefined;
      const shouldManageQueueSession = (sessionID: string) =>
        isPrimarySession?.(sessionID) === true ||
        nativeAdmission?.ownsSession(sessionID) === true;
      log('[v2] feature switches', {
        backgroundJobsMode: featureGates.backgroundJobsMode,
        admissionQueue: featureGates.admissionQueue,
        interview: featureGates.interview,
        sidebar: featureGates.sidebar,
        liveConfigRefresh: featureGates.liveConfigRefresh,
        updateChecker: featureGates.updateChecker,
      });
      let interviewBridge: V2InterviewBridge | undefined;
      if (interviewEnabled) {
        const { createV2InterviewBridge } = await import('./interview-bridge');
        interviewBridge = createV2InterviewBridge(ctx, interviewConfig, {
          commandEnabled: interviewCommandEnabled,
          implementEnabled: implementCommandEnabled,
          refusalOutcome: fallback?.pendingRefusalOutcome.bind(fallback),
        });
      }
      if (interviewBridge) disposers.push(() => interviewBridge.dispose());
      // Point the submit tool at the bridge service, which owns the live
      // transcript and active interviews. With interviews disabled there is
      // no bridge service to hand over.
      if (interviewBridge) {
        (
          v1Hooks as {
            'v2.setInterviewService'?: (service: unknown) => void;
          }
        )['v2.setInterviewService']?.(interviewBridge.service);
      }

      // Commands do not depend on agent finalization or host state.
      let finalizedRegistry:
        | ReturnType<RegistryFactoryBridge['requireRegistry']>
        | undefined;
      let permissionSnapshotReady = false;
      let agentProjection: 'deferred' | 'pending' | 'applied' | 'failed' =
        'deferred';
      let permissionSnapshotFailure: Error | undefined;
      let resolvePermissionSnapshotReady!: () => void;
      const permissionSnapshotReadiness = new Promise<void>((resolve) => {
        resolvePermissionSnapshotReady = resolve;
      });
      let pendingAgentDraft: V2AgentDraft | undefined;
      let pendingMarketplaceLeaseRetry: Promise<void> | undefined;
      const marketplaceLeaseAbort = new AbortController();
      disposers.push(() => marketplaceLeaseAbort.abort());
      // An agent pass that ended before the MCP snapshot existed: our agents
      // were added to it afterwards, missing later host transforms.
      let agentPassDeferred = false;
      let agentRebuild: Promise<unknown> | undefined;
      let nativeAgentSnapshot:
        | {
            agents: Record<string, Record<string, unknown>>;
            permissions: Record<string, V2PermissionRule[]>;
          }
        | undefined;
      const pluginAgents = new Set<string>();
      const permission = ctx.permission;
      // Reduced contexts may expose controls without native evaluation.
      const enforceNativeChildCeilings =
        permission != null && ('hook' in permission || 'assert' in permission);
      let childMasks = new Map<string, PermissionPolicy>();
      let pluginAgentsGeneration = 0;
      const setPluginAgents = (names: Iterable<string>) => {
        pluginAgents.clear();
        for (const name of names) pluginAgents.add(name);
        pluginAgentsGeneration += 1;
      };
      const readAgentNameSets = createAgentNameSetsReader(() => ({
        registry: finalizedRegistry,
        pluginAgents,
        pluginAgentsGeneration,
        nativeAgents: nativeAgentSnapshot?.agents,
      }));
      seams.agentNameSets?.({ read: readAgentNameSets, pluginAgents });
      // Startup request settings per agent. Primaries apply these in every
      // routing mode (a captured child profile supersedes them); `off` has no
      // profiles, so every agent applies its own static settings.
      const staticRequestOptions = new Map<
        string,
        { options: Record<string, unknown>; temperature?: number }
      >();
      let permissionRulesBridge:
        | ReturnType<typeof createPermissionRulesBridge>
        | undefined;
      let synthCommands:
        | Record<string, { template?: string; description?: string }>
        | undefined;
      if (!registryBridge)
        throw new Error('v1 factory registry bridge is unavailable');
      if (registryBridge.hasSelectedMarketplaceAgents && !ctx.session) {
        throw new Error(
          'Marketplace agents require session model request hooks',
        );
      }
      const nativeSkillReader = async (): Promise<readonly string[]> => {
        if (typeof ctx.skill?.list !== 'function') {
          throw new Error('Native skill inventory unavailable');
        }
        return nativeIdsFromResponse(await ctx.skill.list(), 'id');
      };
      const nativeMcpReader = async (): Promise<readonly string[]> => {
        if (typeof ctx.mcp?.list !== 'function') {
          throw new Error('Native MCP inventory unavailable');
        }
        return nativeIdsFromResponse(
          await ctx.mcp.list({ location: { directory } }),
          'name',
        );
      };
      registryBridge.setNativeSkillReader(nativeSkillReader);
      registryBridge.setNativeMcpReader(nativeMcpReader);
      const configCommands: Record<string, unknown> = {};
      registryBridge.prepareCommands(configCommands);
      const command = configCommands.command as
        | Record<string, { template?: string; description?: string }>
        | undefined;
      if (command) synthCommands = command;

      // Read configured namespaces from the MCP transform draft, before
      // finalizing agent permissions. `mcp.list()` would describe live
      // connections, not the configured namespace inventory.
      const mcps = (v1Hooks.mcp ?? {}) as Record<string, McpConfig>;
      let hostMcpSnapshot: Record<string, unknown> | undefined;

      const finalizeAgentDraft = (draft: V2AgentDraft) => {
        if (permissionSnapshotFailure) return;
        if (
          hostMcpSnapshot === undefined ||
          nativeAgentSnapshot === undefined
        ) {
          return;
        }
        // Consume before applying: MCP replays must not reuse this editor.
        pendingAgentDraft = undefined;
        if (pendingMarketplaceLeaseRetry && !finalizedRegistry) return;
        const agentSnapshot = nativeAgentSnapshot;
        const mcpSnapshot = hostMcpSnapshot;
        let registry: ReturnType<RegistryFactoryBridge['requireRegistry']>;
        try {
          registry =
            finalizedRegistry ??
            withImmediateMarketplaceLeases(() =>
              registryBridge.finalize(
                { agent: agentSnapshot.agents, mcp: mcpSnapshot },
                agentSnapshot.permissions,
              ),
            );
        } catch (error) {
          if (!(error instanceof MarketplaceBusyError)) throw error;
          agentPassDeferred = true;
          if (typeof ctx.agent?.reload !== 'function') {
            throw new Error(
              'Marketplace registry needs agent reload after a busy lease',
            );
          }
          pendingMarketplaceLeaseRetry = retryMarketplaceLeases(
            () =>
              registryBridge.finalize(
                { agent: agentSnapshot.agents, mcp: mcpSnapshot },
                agentSnapshot.permissions,
              ),
            marketplaceLeaseAbort.signal,
          )
            .then((result) => {
              if (generationDisposed) return;
              finalizedRegistry = result;
              requestAgentRebuild();
            })
            .catch((cause) => {
              if (generationDisposed) return;
              permissionSnapshotFailure =
                cause instanceof Error ? cause : new Error(String(cause));
              resolvePermissionSnapshotReady();
            });
          return;
        }
        finalizedRegistry = registry;
        // Deferred agent finalization is the first point where marketplace
        // agents are known. Latch capability failures for the readiness barrier.
        if (
          registry.marketplaceAgentNames.length &&
          (typeof ctx.session?.update !== 'function' ||
            typeof ctx.session?.get !== 'function')
        ) {
          permissionSnapshotFailure = new Error(
            'Marketplace agents require ctx.session.update and ctx.session.get to enforce child permission ceilings',
          );
          resolvePermissionSnapshotReady();
          return;
        }
        const resolvedAgents = registry.getSdkAgentProjection() as Record<
          string,
          Record<string, unknown>
        >;
        const names: string[] = [];
        const failed: string[] = [];
        for (const [name, cfg] of Object.entries(resolvedAgents)) {
          if (
            !registry.agentNames.includes(name) &&
            !Object.hasOwn(registry.identities, name)
          )
            continue;
          if (
            (cfg.mode === 'primary' || !presetRoutingEnabled) &&
            (isRecord(cfg.options) || typeof cfg.temperature === 'number')
          ) {
            staticRequestOptions.set(name, {
              options: isRecord(cfg.options) ? { ...cfg.options } : {},
              ...(typeof cfg.temperature === 'number'
                ? { temperature: cfg.temperature }
                : {}),
            });
          }
          const applied = applyAgentToDraft(
            draft,
            name,
            cfg,
            registry.nativePolicies[name]?.rules,
          );
          (applied ? names : failed).push(name);
        }
        setPluginAgents(names);
        if (typeof permission?.hook === 'function') {
          const masks = new Map<string, PermissionPolicy>();
          const { marketplace } = readAgentNameSets();
          for (const name of names) {
            if (marketplace.has(name) || !registry.hasChildDenyCeiling(name))
              continue;
            masks.set(
              name,
              childMasks.get(name) ??
                compilePermissionPolicy({
                  baselineRules: [],
                  hostRules: registry.compileChildPermissions(
                    name,
                    'deny-mask',
                  ),
                }),
            );
          }
          childMasks = masks;
        }
        if (
          preFlightConfig.setDefaultAgent !== false &&
          resolvedAgents.orchestrator
        ) {
          try {
            draft.default(registry.identities.orchestrator ?? 'orchestrator');
          } catch {
            /* default() optional */
          }
        }
        // Finalization publishes the startup sidebar identity snapshot.
        // Refresh reads the same frozen registry identity table.
        if (sidebarEnabled) {
          sidebarState?.recordTuiAgentDisplayNames(
            sidebarState.collectAgentDisplayNames(registry.identities),
            directory,
          );
        }
        // Log inside finalization because the transform await only confirms
        // registration; the callback may not have run yet.
        agentProjection = failed.length ? 'failed' : 'applied';
        log(
          failed.length
            ? '[v2] agent draft projection failed'
            : '[v2] agent draft applied',
          { count: names.length, names, failed },
        );
        permissionSnapshotReady = true;
        resolvePermissionSnapshotReady();
      };
      // The host rebuilds agents by running every transform in order; its
      // config transform (global and per-agent permissions) runs after ours.
      // When our agents were added to a pass that already finished, they
      // missed those rules (#1374). Rebuild once so they exist in-pass.
      const requestAgentRebuild = () => {
        if (typeof ctx.agent?.reload !== 'function') return;
        agentRebuild = Promise.resolve()
          .then(() => (generationDisposed ? undefined : ctx.agent.reload()))
          .catch((err) => {
            log(
              '[v2] agent rebuild after deferred finalization failed',
              String(err),
            );
            if (!permissionSnapshotReady && !generationDisposed) {
              permissionSnapshotFailure =
                err instanceof Error ? err : new Error(String(err));
              resolvePermissionSnapshotReady();
            }
          });
      };
      const captureAgentDraft = (draft: V2AgentDraft) => {
        agentProjection = 'pending';
        if (permissionSnapshotFailure) {
          if (generationDisposed) {
            throw new Error(
              'Agent transform callback belongs to a retired generation',
            );
          }
          return;
        }
        if (featureGates.replaceBuiltinSubagents) {
          removeHostBuiltinSubagents(draft, directory);
        }
        pendingAgentDraft = draft;
        try {
          if (nativeAgentSnapshot === undefined) {
            const nativeByAgent: Record<string, V2PermissionRule[]> = {};
            const hostAgents: Record<string, Record<string, unknown>> = {};
            const listedAgents = draft.list();
            if (!Array.isArray(listedAgents)) {
              throw new Error('agent transform did not expose a native list');
            }
            for (const listed of listedAgents) {
              const name = typeof listed.id === 'string' ? listed.id : '';
              if (!name) continue;
              const native = draft.get(name) ?? listed;
              // `permissions` is optional in the host type surface: absent
              // means "no native rule overrides", not a fatal condition.
              // Only a malformed non-array value latches a failure (surfaced
              // at prompt time with its cause, never a silent setup death).
              if (
                native.permissions !== undefined &&
                !Array.isArray(native.permissions)
              ) {
                throw new Error(
                  `Native agent '${name}' exposed a malformed permissions field`,
                );
              }
              const snapshot = snapshotNativeAgentForRegistry(native);
              hostAgents[name] = snapshot.config;
              nativeByAgent[name] = snapshot.permissions;
            }
            nativeAgentSnapshot = {
              agents: hostAgents,
              permissions: nativeByAgent,
            };
          }
          finalizeAgentDraft(draft);
          agentPassDeferred = !permissionSnapshotReady;
        } catch (error) {
          if (generationDisposed) throw error;
          log('[v2] agent finalization failed', String(error));
          permissionSnapshotFailure =
            error instanceof Error ? error : new Error(String(error));
          resolvePermissionSnapshotReady();
        }
      };
      try {
        if (typeof ctx.mcp?.transform !== 'function') {
          throw new Error('ctx.mcp.transform is unavailable');
        }
        const reg = await ctx.mcp.transform((draft) => {
          const configured = draft.list();
          if (!Array.isArray(configured)) {
            throw new Error('MCP configuration draft returned no inventory');
          }
          hostMcpSnapshot = Object.fromEntries(configured);
          for (const [name, config] of Object.entries(mcps)) {
            // User/host-configured namespaces own their key (issue #1290):
            // never inject a built-in over an existing entry.
            if (Object.hasOwn(hostMcpSnapshot, name)) continue;
            draft.set(name, adaptMcpServer(config));
          }
          if (pendingAgentDraft) finalizeAgentDraft(pendingAgentDraft);
          if (agentPassDeferred && permissionSnapshotReady) {
            agentPassDeferred = false;
            requestAgentRebuild();
          }
        });
        disposers.push(() => reg.dispose());
      } catch (err) {
        throw new Error(
          'Unable to snapshot configured MCP namespaces: this host cannot ' +
            'expose configured MCP namespaces; update to a supported v2 host',
          { cause: err },
        );
      }

      function checkChildSnapshot() {
        if (permissionSnapshotFailure) throw permissionSnapshotFailure;
        if (!canFinishNativeAdmission())
          throw new Error('Permission scope retired');
      }
      async function awaitChildSnapshot() {
        if (!permissionSnapshotReady) {
          await withTimeout(
            permissionSnapshotReadiness,
            PERMISSION_RULES_OPERATION_TIMEOUT_MS,
            'Agent registry readiness timed out',
          );
        }
        checkChildSnapshot();
      }
      async function childDenied(
        sessionID: string,
        agent: string | undefined,
        denies: (mask: PermissionPolicy) => boolean,
      ): Promise<boolean> {
        if (!permissionSnapshotReady) await awaitChildSnapshot();
        else checkChildSnapshot();
        const candidate =
          agent === undefined ? undefined : childMasks.get(agent);
        if (
          agent === undefined
            ? ![...childMasks.values()].some(denies)
            : !candidate || !denies(candidate)
        )
          return false;
        const record = await withTimeout(
          readPermissionSession(ctx.session, sessionID),
          PERMISSION_RULES_OPERATION_TIMEOUT_MS,
          'Child permission identity lookup timed out',
        );
        checkChildSnapshot();
        if (record.parentID == null) return false;
        if (typeof record.parentID !== 'string' || !record.parentID)
          throw new Error('Malformed child permission parent identity');
        const current = agent ?? record.agent;
        if (typeof current !== 'string' || !current)
          throw new Error('Native child permission agent unavailable');
        const mask = childMasks.get(current);
        return mask !== undefined && (mask === candidate || denies(mask));
      }
      async function enforceChildTool(event: V2ToolBeforeEvent) {
        let action = toolPermissionAction(event);
        if (event.codemode && !event.info) {
          if (!permissionSnapshotReady) await awaitChildSnapshot();
          else checkChildSnapshot();
          if (!childMasks.has(event.agent)) return;
          try {
            action = await readCodeModeToolAction(ctx.tool, event.tool);
          } catch (cause) {
            if (await childDenied(event.sessionID, event.agent, () => true)) {
              throw new Error('Slim child permission tool action unavailable', {
                cause,
              });
            }
            return;
          }
        }
        if (
          await childDenied(event.sessionID, event.agent, (mask) =>
            deniesWholeAction(mask, action),
          )
        ) {
          throw new Error(`Slim child permission denies '${action}'`);
        }
      }

      // Deny resource requests without persisting rules that descendants inherit.
      if (enforceNativeChildCeilings) {
        if (
          typeof permission?.hook !== 'function' ||
          typeof ctx.session?.get !== 'function'
        ) {
          throw new Error(
            'Native child ceilings require ctx.permission.hook and ctx.session.get',
          );
        }
        const reg = await permission.hook('evaluate', async (event) => {
          // Native evaluateAll treats no resource as no decision to tighten.
          if (event.effect === 'deny' || !event.resources.length) return;
          try {
            const pathContext = {
              workspace: ctx.location?.workspaceID !== undefined,
            };
            if (
              await childDenied(event.sessionID, event.agent, (mask) =>
                event.resources.some((resource) =>
                  deniesChildResource(
                    mask,
                    event.action,
                    resource,
                    pathContext,
                  ),
                ),
              )
            )
              event.effect = 'deny';
          } catch (error) {
            event.effect = 'deny';
            event.message = 'Slim child permission policy unavailable';
            log('[v2] child permission evaluation failed', String(error));
          }
        });
        if (typeof reg?.dispose !== 'function')
          throw new Error(
            'Native permission hook did not return a registration',
          );
        disposers.push(() => reg.dispose());
      }

      // ── Agents ──
      try {
        const reg = await ctx.agent.transform(captureAgentDraft);
        disposers.push(() => reg.dispose());
        log('[v2] agent transform registered', { projection: agentProjection });
        if (permissionSnapshotFailure) {
          if (
            permissionSnapshotFailure.message.startsWith(
              'Marketplace agents require ctx.session.update',
            )
          ) {
            throw permissionSnapshotFailure;
          }
          throw new Error('Agent permission snapshot finalization failed', {
            cause: permissionSnapshotFailure,
          });
        }
      } catch (err) {
        registryBridge.retire();
        throw err;
      }
      // ── Runtime profiles + config-file watcher ──
      // Watches every config candidate (user + project, .json + .jsonc,
      // including not-yet-created files/directories). On a settled change the
      // v1 factory's `v2.refreshProfiles` hook re-reads the config and
      // resolves ONLY model/variant/temperature/options per agent, atomically
      // swapped here and projected to the sidebar through the existing
      // tui-state writer. Failure is honest: no swap, one logged cause.
      //
      // Static fallback uses finalized chains; keep refreshing for active
      // Marketplace candidates and live config without seeding unused views.
      let currentProfiles: V2AgentRuntimeProfiles = {};
      let registeredProfiles: V2AgentRuntimeProfiles = {};
      // Host model catalog cache for stale-pin invalidation (issue #1689).
      // Dropped on every profile refresh so a retired/added model is re-read.
      const modelCatalogCache: ModelImageCapabilityCache = {};
      let currentBundle: SessionTeamBundle | undefined;
      let profilesRegistry: typeof finalizedRegistry;
      const runtimeProfilesNeeded =
        presetRoutingEnabled ||
        sidebarEnabled ||
        ((liveRefreshEnabled || registryBridge.hasSelectedMarketplaceAgents) &&
          typeof v1Hooks['v2.session.retry'] === 'function');
      const factoryRefreshProfiles = v1Hooks['v2.refreshProfiles'] as
        | ((options?: {
            allowInvalidFallback?: boolean;
            presetName?: string;
            detached?: boolean;
            configSnapshot?: PluginConfigSnapshot;
          }) => Promise<
            | {
                ok: true;
                profiles: V2AgentRuntimeProfiles;
                bundle: SessionTeamBundle;
              }
            | { ok: false; reason: string }
          >)
        | undefined;
      const refreshProfiles = async (
        options?: {
          allowInvalidFallback?: boolean;
          configSnapshot?: PluginConfigSnapshot;
        },
        checkActive?: () => void,
      ) => {
        const registryAtResolution = finalizedRegistry;
        if (!factoryRefreshProfiles)
          return { ok: false as const, reason: 'Runtime profiles unavailable' };
        const result = await factoryRefreshProfiles(options);
        checkActive?.();
        if (result.ok) {
          modelCatalogCache.promise = undefined;
          const profiles = reconcileRuntimeProfileOptionKeys(
            currentProfiles,
            result.profiles,
          );
          currentBundle = { ...result.bundle, profiles };
          profilesRegistry = registryAtResolution;
        }
        return result;
      };
      // ── Session presets (routing modes only) ──
      // `off` leaves delegation entirely native: no preset store, no KV
      // reads/writes, no RPC bundle and no server `/preset` command. The
      // preset module loads only when routing is enabled.
      let sessionPresets: SessionPresets | undefined;
      if (presetRoutingEnabled) {
        const { createSessionPresets } = await import('./session-presets');
        const presets = createSessionPresets({
          allowClaimedPublication: canPublishClaim,
          resumeIdentityTimers: seams.resumeIdentityTimers,
          storage: ctx.storage,
          session: ctx.session,
          directory,
          current: () => {
            if (!currentBundle)
              throw new Error('Session team snapshot unavailable');
            return currentBundle;
          },
          named: async (presetName) => {
            await withTimeout(
              permissionSnapshotReadiness,
              PERMISSION_RULES_OPERATION_TIMEOUT_MS,
              'Agent registry readiness timed out',
            );
            if (permissionSnapshotFailure) throw permissionSnapshotFailure;
            await ensureFinalizedProfiles();
            if (!factoryRefreshProfiles)
              throw new Error('Runtime profiles unavailable');
            const result = await factoryRefreshProfiles({
              presetName,
              detached: true,
            });
            if (!result.ok) throw new Error(result.reason);
            return {
              ...result.bundle,
              profiles: reconcileRuntimeProfileOptionKeys(
                registeredProfiles,
                result.profiles,
              ),
            };
          },
        });
        sessionPresets = presets;
        beginPresetRetirement = presets.beginRetirement;
        const disposePresets = boundedPermissionStop(
          () => presets.dispose(),
          'Session preset shutdown timed out',
        );
        retireSessionPresets = () =>
          disposePresets().catch((error) => {
            log('[v2] session preset shutdown failed', String(error));
          });
        disposers.push(retireSessionPresets);
        const setSessionTeamResolver = v1Hooks['v2.setSessionTeamResolver'] as
          | ((
              resolver: (sessionID: string) => SessionTeamBundle | undefined,
            ) => void)
          | undefined;
        setSessionTeamResolver?.(
          (sessionID) => presets.peek(sessionID)?.bundle,
        );
        if (
          presets.available &&
          ctx.rpc?.register &&
          isCommandEnabled('preset', { disabledCommands })
        ) {
          const registration = await registerSessionPresetRpc(ctx.rpc, {
            read: ({ sessionID }) => presets.readState(sessionID),
            apply: ({ sessionID, presetName }, { signal }) =>
              presets.apply(sessionID, presetName, signal),
          });
          disposers.push(() => registration.dispose());
        }
      }
      try {
        if (
          typeof factoryRefreshProfiles === 'function' &&
          runtimeProfilesNeeded
        ) {
          // Startup has no last-good table. Seed from the loader's normal
          // fallback config so malformed input stays non-fatal, then make all
          // later watcher refreshes strict and retain this seed on failure.
          // The one-shot seed is unconditional: an explicit `/preset` write
          // must keep resolving even when the file watcher is disabled.
          const initial = await refreshProfiles({
            allowInvalidFallback: true,
            configSnapshot: startupConfigSnapshot,
          });
          if (!initial.ok) {
            throw new Error(initial.reason);
          }
          registeredProfiles = initial.profiles;
          currentProfiles = reconcileRuntimeProfileOptionKeys(
            {},
            initial.profiles,
          );
          if (liveRefreshEnabled) {
            const runner = createProfileRefreshRunner({
              refresh: refreshProfiles,
              apply: (profiles) => {
                currentProfiles = reconcileRuntimeProfileOptionKeys(
                  currentProfiles,
                  profiles,
                );
              },
            });
            const watch = watchPluginConfigFiles({
              directory,
              onChanged: (signal) => runner(signal),
            });
            disposers.push(() => watch.dispose());
          } else {
            log(
              '[v2] live config refresh disabled by config; profile reload needs a restart',
            );
          }
        } else {
          log('[v2] runtime profiles not seeded: no active profile consumer');
        }
      } catch (err) {
        log('[v2] config watcher registration failed', String(err));
      }
      // Deferred host transforms can finalize the roster/host overrides after
      // startup's first projection. Resolve that finalized inference baseline
      // once, before the first managed admission (never after root binding).
      let finalizedProfilesRefresh: Promise<void> | undefined;
      const ensureFinalizedProfiles = async (signal?: AbortSignal) => {
        if (!runtimeProfilesNeeded) return;
        if (profilesRegistry === finalizedRegistry) return;
        finalizedProfilesRefresh ??= (async () => {
          const check = () => {
            signal?.throwIfAborted();
            checkNativeAdmission();
          };
          check();
          const result = await refreshProfiles(
            { allowInvalidFallback: true },
            check,
          );
          check();
          if (!result.ok) throw new Error(result.reason);
          registeredProfiles = result.profiles;
          currentProfiles = reconcileRuntimeProfileOptionKeys(
            currentProfiles,
            result.profiles,
          );
          profilesRegistry = finalizedRegistry;
        })();
        const refresh = finalizedProfilesRefresh;
        try {
          await refresh;
        } finally {
          if (finalizedProfilesRefresh === refresh)
            finalizedProfilesRefresh = undefined;
        }
      };

      // ── Tools ──
      try {
        const tools = { ...(v1Hooks.tool ?? {}) } as Record<
          string,
          Record<string, unknown>
        >;
        const disabledTools = new Set(pluginConfig.disabled_tools ?? []);
        if (
          featureGates.backgroundJobsMode === 'native' &&
          !disabledTools.has('task_list')
        ) {
          const { createTaskListTool } = await import('../tools/task-list');
          Object.assign(tools, createTaskListTool({ session: ctx.session }));
        }
        if (nativeAdmission) {
          const options = {
            scheduler: nativeAdmission.scheduler,
            shouldManageSession: shouldManageQueueSession,
          };
          if (!disabledTools.has('task_queue_list')) {
            const { createTaskQueueListTool } = await import(
              '../tools/task-queue-list'
            );
            Object.assign(tools, createTaskQueueListTool(options));
          }
          if (!disabledTools.has('task_queue_manage')) {
            const { createTaskQueueManageTool } = await import(
              '../tools/task-queue-manage'
            );
            Object.assign(tools, createTaskQueueManageTool(options));
          }
          if (!disabledTools.has('task_wait')) {
            const { createTaskWaitTool } = await import('../tools/task-wait');
            Object.assign(
              tools,
              createTaskWaitTool({
                ...options,
                scheduler: { waitForTasks: nativeAdmission.waitForTasks },
              }),
            );
          }
          if (!disabledTools.has('task_dependency_tree')) {
            const { createTaskDependencyTreeTool } = await import(
              '../tools/task-dependency-tree'
            );
            Object.assign(tools, createTaskDependencyTreeTool(options));
          }
        }
        const toolEntries = Object.entries(tools);
        if (toolEntries.length > 0) {
          // Use the schema creator's converter to preserve its metadata.
          const zod = (await import('@opencode-ai/plugin')).tool.schema;
          const schemaFor = (def: Record<string, unknown>): unknown => {
            const args = def.args;
            if (!args || typeof args !== 'object') {
              return { type: 'object', properties: {} };
            }
            try {
              return zod.toJSONSchema(
                zod.object(args as Parameters<typeof zod.object>[0]),
              );
            } catch {
              /* fall through */
            }
            return { type: 'object', properties: {} };
          };

          let toolProjection: 'applied' | 'failed' | 'deferred' = 'deferred';
          const reg = await ctx.tool.transform((draft) => {
            updateToolDraft(draft, DELEGATION_TOOL_V2, (tool) => ({
              ...(typeof tool.description === 'string'
                ? {
                    description: rewriteDelegationDescription(tool.description),
                  }
                : {}),
              ...(tool.input
                ? { input: rewriteDelegationSchema(tool.input) }
                : {}),
            }));
            const names: string[] = [];
            const failed: string[] = [];
            for (const [name, def] of toolEntries) {
              try {
                // adaptTool stamps `options: { codemode: false }` on every
                // registration (CodeMode opt-out) — without it v2's
                // Tool.snapshot() confines the tool to the `execute` tool's
                // JS runtime instead of the model-visible tool catalog.
                draft.add(
                  adaptTool(
                    name,
                    def,
                    directory,
                    schemaFor(def),
                    ctx.permission,
                    name === 'ast_grep_search' || name === 'ast_grep_replace'
                      ? ctx.session
                      : undefined,
                  ),
                );
                names.push(name);
              } catch (err) {
                failed.push(name);
                log('[v2] tool adapt failed', { name, err: String(err) });
              }
            }
            toolProjection = failed.length ? 'failed' : 'applied';
            log(
              failed.length
                ? '[v2] core tool draft projection failed'
                : '[v2] core tool draft applied',
              { names, failed },
            );
          });
          disposers.push(() => reg.dispose());
          log('[v2] core tool transform registered', {
            expected: toolEntries.map(([name]) => name),
            projection: toolProjection,
          });
        }
      } catch (err) {
        log('[v2] tool.transform failed', String(err));
      }

      // Opt-in delegation policy lives in the native subagent tool
      // description. It registers independently of Slim task controls and
      // session-preset routing, which may both be off.
      if (pluginConfig.freshForIndependentWork) {
        try {
          const reg = await ctx.tool.transform((draft) => {
            updateToolDraft(draft, DELEGATION_TOOL_V2, ({ description }) =>
              typeof description === 'string'
                ? { description: appendFreshDelegationPolicy(description) }
                : {},
            );
          });
          disposers.push(() => reg.dispose());
          log('[v2] fresh delegation policy transform registered');
        } catch (err) {
          log('[v2] fresh delegation policy failed', String(err));
        }
      }

      log('[v2] mcp servers registered', { count: Object.keys(mcps).length });

      // ── Commands (deepwork / reflect slash commands) ──
      try {
        const entries = Object.entries(synthCommands ?? {});
        if (entries.length > 0) {
          const submitCommand = createSessionSubmit(ctx);
          const reg = await ctx.command.transform((draft) => {
            registerSynthCommands(draft, entries, submitCommand);
          });
          disposers.push(() => reg.dispose());
          log('[v2] commands registered', {
            // Includes `interview`, which the bridge registers below.
            count: entries.length,
          });
        }
      } catch (err) {
        log('[v2] command.transform failed', String(err));
      }

      // ── /preset (server-side, non-TUI clients; routing modes only) ──
      // Absent in `off`: no store backs it, so the command must not exist
      // (a no-store registration would only report failure).
      try {
        const presets = sessionPresets;
        if (
          presetRoutingEnabled &&
          presets &&
          isCommandEnabled('preset', { disabledCommands })
        ) {
          const reg = await ctx.command.transform((draft) => {
            if (typeof draft.add !== 'function') {
              log('[v2] command draft has no add', {
                name: PRESET_COMMAND_NAME,
              });
              return;
            }
            draft.add(
              createPresetCommand({
                directory,
                applyToSession: (sessionID: string, presetName: string) =>
                  presets.apply(sessionID, presetName),
                readSessionPreset: (sessionID: string) =>
                  presets.readState(sessionID),
              }),
            );
          });
          disposers.push(() => reg.dispose());
        }
      } catch (err) {
        log('[v2] preset command registration failed', String(err));
      }

      // `/interview` is a v2 command marker. The context bridge consumes the
      // rendered marker and delegates the actual behavior to the interview
      // service without expanding the global v2 client shim.
      // Skipped together with the bridge when the interview subsystem is
      // disabled: no marker registration exists to consume.
      if (interviewBridge) {
        try {
          const reg = await ctx.command.transform((draft) => {
            try {
              if (interviewCommandEnabled || implementCommandEnabled) {
                interviewBridge.registerCommand(draft);
              }
            } catch (err) {
              log('[v2] interview command adapt failed', String(err));
            }
          });
          disposers.push(() => reg.dispose());
        } catch (err) {
          log('[v2] interview command registration failed', String(err));
        }
      }

      // Register supplemental sources without minting ID-only permission grants.
      try {
        if (typeof ctx.skill?.transform === 'function') {
          const runtimePackageJson = getCurrentRuntimePackageJsonPath();
          const disabled = [...(pluginConfig.disabled_skills ?? [])];
          const infos = runtimePackageJson
            ? buildBundledSkillInfos(
                path.dirname(runtimePackageJson),
                pluginConfig.autoinvoke_skills,
                disabled,
              )
            : [];
          if (!runtimePackageJson) {
            log(
              '[v2] bundled skill registration skipped: runtime package.json unresolved',
            );
          } else if (infos.length === 0) {
            log(
              '[v2] bundled skill registration produced no skills (check package root)',
            );
          }
          if (
            infos.length ||
            projectSkillInfos.length ||
            (runtimePackageJson && hasLegacySkillSyncState())
          ) {
            let legacyMigrated = false;
            const reg = await ctx.skill.transform((draft) => {
              if (typeof draft.add !== 'function') {
                log(
                  '[v2] ctx.skill draft lacks add(); supplemental skills not registered',
                );
                return;
              }
              for (const info of infos) draft.add(info);
              addMissingV2ProjectSkills(draft, projectSkillInfos);
              log('[v2] skill draft applied', {
                bundled: infos.length,
                projectCandidates: projectSkillInfos.length,
              });
              // A qualified package owns migration even if all bundled skills
              // are disabled and have no in-process replacement.
              if (runtimePackageJson && !legacyMigrated) {
                try {
                  const legacy = removeLegacySkillSyncState(
                    undefined,
                    disabled,
                  );
                  legacyMigrated = true;
                  if (legacy.kept.length || legacy.backedUp.length) {
                    log(
                      '[v2] legacy skill copies: kept customized, backed up disabled',
                      {
                        kept: legacy.kept,
                        backedUp: legacy.backedUp,
                      },
                    );
                  }
                  if (legacy.manifestUnreadable) {
                    log(
                      '[v2] legacy skills manifest unreadable — stale copies may shadow registrations',
                    );
                  }
                } catch (error) {
                  log('[v2] legacy skill cleanup failed', String(error));
                }
              }
            });
            if (typeof reg?.dispose === 'function') {
              disposers.push(() => reg.dispose());
            }
          }
        } else {
          log(
            '[v2] ctx.skill.transform unavailable; supplemental skills not registered',
          );
        }
      } catch (error) {
        if (error instanceof InvalidSkillPolicyError) throw error;
        log('[v2] supplemental skill registration failed', String(error));
      }

      if (
        typeof ctx.skill?.list === 'function' &&
        typeof ctx.command?.list === 'function' &&
        typeof ctx.command.transform === 'function'
      ) {
        skillCommands = createSkillCommandController(
          ctx,
          [
            ...Object.keys(synthCommands ?? {}),
            'interview',
            'implement',
            PRESET_COMMAND_NAME,
            ...disabledCommands,
            ...(pluginConfig.disabled_skills ?? []),
          ],
          pluginConfig.skillCommandMode,
        );
        disposers.push(() => skillCommands?.dispose());
      }

      // ── Session context hook: command markers + messages transform ──
      // One registration handles: the interview marker bridge, generic command
      // marker dispatch (deepwork/reflect), chat.message agent tracking
      // (or agent/model discovery when the native prompt hook is active), and
      // the v1 messages transform. System parts stay host-owned.
      const commandBefore = v1Hooks['command.execute.before'] as
        | V1CommandBeforeHook
        | undefined;
      const messagesTransform = v1Hooks[
        'experimental.chat.messages.transform'
      ] as V2SessionContextHandlerDeps['messagesTransform'];
      let councilCallers: Promise<ReadonlySet<string>> | undefined;
      const isCouncilCaller =
        v1Hooks['v2.hasCouncilInject'] === true
          ? async (sessionID: string, agent: string) => {
              if ((await permissionRulesBridge?.parentOf(sessionID)) !== null)
                return false;
              // The first trigger snapshots the finalized native directory for
              // this generation. Ordinary turns do not read the agent catalog.
              councilCallers ??= listHostAgents(ctx.agent)
                .then(
                  (agents) =>
                    new Set(
                      agents.filter(isVisiblePrimary).map(({ id }) => id),
                    ),
                )
                .catch((cause) => {
                  councilCallers = undefined;
                  throw new CouncilCatalogUnavailableError(
                    'Council agent catalog unavailable. Retry the request.',
                    { cause },
                  );
                });
              return (await councilCallers).has(agent);
            }
          : undefined;
      const chatMessage = v1Hooks['chat.message'] as
        | ((i: V1ChatMessageInput, o: unknown) => Promise<void>)
        | undefined;
      const chatHeadersHook = v1Hooks['chat.headers'] as
        | ((i: unknown, o: unknown) => Promise<void>)
        | undefined;
      // v1 chat.headers marker state, learned from the context events
      // handled below and consumed by the model.request bridge registered
      // after this block. Intentionally NOT cleared on session.deleted /
      // dispose: entries are bounded (FIFO prune), matched by exact
      // message id, and memory-only — stale entries age out and can never
      // fabricate a marking (a marking requires the session's CURRENT
      // trailing user message id to match). Clearing would only add a
      // churn path keyed on events this bridge does not otherwise need.
      const chatHeaderStates = chatHeadersHook
        ? new Map<string, ChatHeaderSessionState>()
        : undefined;

      // Session-frozen runtime profiles: freeze the current profile for each
      // newly seen plugin CHILD session, switching host defaults before the
      // first request but preserving per-call models. Existing children keep
      // their profile until an authorized continuation adopts a changed bound
      // team; parents and foreign agents are never touched.
      //
      // Created BEFORE the native prompt hook below so the hook can await
      // `ensureSessionProfile`: the prompt hook is the guaranteed
      // request-path capture (a child's first admission cannot race the
      // asynchronous event pump), while `observeEvent` remains a
      // prewarm/cleanup consumer of `session.created`/`session.deleted`.
      let promptBridge: V2SessionPromptBridge | undefined;
      // Session-frozen profiles exist only with preset routing; `off` never
      // captures or switches a child profile, so the bridge is not built.
      let sessionProfileBridge: SessionProfileBridge | undefined;
      const fallbackBinding = (sessionID: string) =>
        sessionProfileBridge?.effectiveBinding(sessionID) ??
        sessionPresets?.peek(sessionID);
      const launchFor = (record: ReturnType<typeof fallbackBinding>) => {
        if (!record?.parentID) return;
        const launch = record.explicitLaunch;
        if (launch === undefined && !record.explicitModel) return;
        const execution = record.execution ?? record.bundle;
        return launch && pluginAgents.has(launch.agent)
          ? {
              ...launch,
              entries: execution.chains[launch.agent] ?? [],
              enabled: execution.fallbackEnabled,
            }
          : (false as const);
      };
      const switchLaunch:
        | NonNullable<
            Parameters<ForegroundFallbackManager['setPolicyLoader']>[2]
          >
        | undefined =
        typeof switchModel === 'function'
          ? async (sessionID, from, model, operation) => {
              const presets = sessionPresets;
              if (!presets)
                throw new Error('Session fallback binding unavailable');
              await presets.switchLaunchModel(
                sessionID,
                from,
                model,
                () => switchModel(sessionID, model),
                operation.canAdvance,
                operation.signal,
              );
            }
          : undefined;
      const pinBoundSessionChains = (
        sessionID: string,
        identity?: Parameters<ForegroundFallbackManager['pinSessionChains']>[3],
      ) => {
        const record = fallbackBinding(sessionID);
        const parentID = identity ? identity.parentID : record?.parentID;
        if (!parentID || (identity?.agent && !pluginAgents.has(identity.agent)))
          return;
        const execution = record?.execution ?? record?.bundle;
        const launch = launchFor(record);
        fallback?.pinSessionChains(
          sessionID,
          execution?.chains,
          launch === undefined
            ? execution?.fallbackEnabled
            : !!launch && launch.enabled,
          identity ?? { parentID },
          launch,
        );
      };
      if (presetRoutingEnabled) {
        const presets = sessionPresets;
        if (!presets) throw new Error('Session preset routing unavailable');
        if (presets.available)
          fallback?.setPolicyLoader(
            (sessionID, signal) => {
              const pending = presets.loadFallbackBinding(sessionID, signal);
              if (pending)
                return pending.then(() => {
                  if (!signal.aborted) pinBoundSessionChains(sessionID);
                });
              pinBoundSessionChains(sessionID);
            },
            (sessionID) => launchFor(fallbackBinding(sessionID)),
            switchLaunch,
          );
        const { modelExistsInCatalog } = await import(
          '../utils/model-image-capability'
        );
        sessionProfileBridge = createSessionProfileBridge({
          checkActive: checkNativeAdmission,
          profiles: () => currentProfiles,
          profilesForSession: async (sessionID) =>
            sessionAdmissionProfiles(
              await presets.ensure(sessionID),
              currentProfiles,
              registeredProfiles,
            ),
          preserveSessionModel: (sessionID) =>
            presets.peek(sessionID)?.preserveModel === true,
          isModelAvailable: (ref) =>
            modelExistsInCatalog(ref, {
              ...(ctx.model?.list ? { modelDomain: ctx.model } : {}),
              cache: modelCatalogCache,
            }),
          registeredProfiles,
          pluginAgents,
          session: ctx.session,
          knownAgent: (sessionID) => promptBridge?.agentForSession(sessionID),
          onSessionCaptured: pinBoundSessionChains,
          onSessionCaptureFailed: (sessionID) => {
            fallback?.releaseSessionChains(sessionID);
          },
        });
      }

      if (ctx.session) {
        if (typeof ctx.session.get === 'function') {
          permissionRulesBridge = createPermissionRulesBridge(ctx.session, {
            allowAdmission: canFinishNativeAdmission,
            permissionForAgent: async (agent, sessionRules) => {
              const registry = finalizedRegistry;
              if (!registry) throw new Error('Agent registry unavailable');
              if (agentRebuild) await agentRebuild;
              const finalized = await readFinalizedAgentPermissions(
                ctx.agent,
                agent,
              );
              return registry.compileChildPermissions(agent, [
                ...finalized,
                ...sessionRules,
              ]);
            },
            marketplaceAgentNames: () => readAgentNameSets().marketplace,
          });
          const permissionBridge = permissionRulesBridge;
          disposers.push(() => permissionBridge.dispose());
        }
        // The native inbox message ID is observed in the same awaited
        // barrier that installs permissions and profiles. The queue never
        // encodes its correlation state in the prompt.
        // Native per-admission prompt hook (v2): `session.prompt` fires once
        // per admitted input with the eventual inbox User messageID — the
        // identity v1 chat.message consumers key on. With it registered the
        // context hook's per-request chat.message emulation narrows to
        // agent/model discovery (registration is unconditional on full
        // contexts — a registration failure fails setup).
        {
          const bridge = chatMessage
            ? createSessionPromptBridge(
                chatMessage,
                fallback?.observeExternalPromptIntent.bind(fallback),
                fallback?.noteV2ExternalSelection.bind(fallback),
                fallback?.stampV2ExternalPrompt.bind(fallback),
              )
            : undefined;
          promptBridge = bridge;
          const preparePrompt = async (event: V2SessionPromptEvent) => {
            checkNativeAdmission();
            if (!permissionSnapshotReady) {
              await withTimeout(
                permissionSnapshotReadiness,
                PERMISSION_RULES_OPERATION_TIMEOUT_MS,
                'Agent permission snapshot readiness timed out',
              );
            }
            checkNativeAdmission();
            if (permissionSnapshotFailure) {
              if (
                permissionSnapshotFailure.message.startsWith(
                  'Marketplace agents require ctx.session.update',
                )
              ) {
                throw permissionSnapshotFailure;
              }
              throw new Error('Agent permission snapshot finalization failed', {
                cause: permissionSnapshotFailure,
              });
            }
            const permissionBridge = permissionRulesBridge;
            if (permissionBridge) {
              await permissionBridge.ensurePromptPermission(event.sessionID);
            }
            checkNativeAdmission();
            await ensureFinalizedProfiles();
            checkNativeAdmission();
            const presets = sessionPresets;
            const profiles = sessionProfileBridge;
            if (presets && profiles) {
              // Freeze and switch the inference profile before the admitted
              // input's first model request; the event stream is only a
              // prewarm.
              const admission = await presets.ensureAdmission(event.sessionID);
              checkNativeAdmission();
              const binding =
                profiles.effectiveBinding(event.sessionID) ?? admission?.record;
              // A resumed, already-profiled child may acquire an explicit
              // per-call model. Re-pin its execution policy on every admission.
              if (admission)
                pinBoundSessionChains(event.sessionID, admission.identity);
              await profiles.ensureSessionProfile(
                event.sessionID,
                admission?.identity,
                admission
                  ? {
                      profiles: sessionAdmissionProfiles(
                        binding,
                        currentProfiles,
                        registeredProfiles,
                      ),
                    }
                  : undefined,
              );
            }
            checkNativeAdmission();
            await bridge?.handlePrompt(event, checkNativeAdmission);
            checkNativeAdmission();
            admissionRecovery.captureNativeAdmissionPrompt(
              event,
              typeof ctx.location?.directory === 'string'
                ? eventSource
                : undefined,
            );
          };
          const promptReg = await ctx.session.hook('prompt', async (event) => {
            checkNativeAdmission();
            const finishIntent = bridge?.observePromptIntent(event);
            try {
              await preparePrompt(event);
            } finally {
              finishIntent?.();
            }
          });
          stopPermissionPromptAdmission = boundedPermissionStop(
            () => promptReg.dispose(),
            'Permission prompt hook disposal timed out',
          );
          disposers.push(stopPermissionPromptAdmission);
          log('[v2] native session prompt hook registered');
        }

        // Per-message agent attribution: stored history (markers included)
        // via the session domain read. Optional: hosts without a context
        // read degrade attribution to the event's current agent.
        const contextRead = ctx.session.context;
        const sessionContextRead = contextRead
          ? (sessionID: string) => contextRead({ sessionID })
          : undefined;
        const variantCompatibleOptions = async (
          options: Record<string, unknown>,
          modelRef: V2SessionContextEvent['model'],
          owner: 'primary' | 'child',
        ): Promise<Record<string, unknown>> => {
          const { providerID, id, variant } = modelRef;
          if (
            !Object.keys(options).length ||
            !variant ||
            variant === 'default'
          ) {
            return options;
          }
          try {
            const catalog = ctx.model?.list
              ? await withTimeout(
                  ctx.model.list(),
                  2_000,
                  'Model variant lookup timed out',
                )
              : undefined;
            const models =
              isRecord(catalog) && Array.isArray(catalog.data)
                ? catalog.data
                : [];
            const model = models.find(
              (entry) =>
                isRecord(entry) &&
                entry.providerID === providerID &&
                entry.id === id,
            );
            const selected =
              isRecord(model) && Array.isArray(model.variants)
                ? model.variants.find(
                    (entry: unknown) => isRecord(entry) && entry.id === variant,
                  )
                : undefined;
            if (isRecord(selected) && selected.settings === undefined) {
              return options;
            }
            if (
              isRecord(selected) &&
              isRecord(selected.settings) &&
              !Array.isArray(selected.settings)
            ) {
              return withoutVariantSettings(options, selected.settings);
            }
            log(`[v2] ${owner} options omitted: model variant unavailable`, {
              providerID,
              modelID: id,
              variant,
            });
          } catch (err) {
            log(`[v2] ${owner} options omitted: model variant lookup failed`, {
              providerID,
              modelID: id,
              variant,
              error: String(err),
            });
          }
          return {};
        };
        // Primaries use the startup registry; child profiles stay
        // session-frozen. `off` has no profile bridge: every agent applies
        // its own startup registry settings instead.
        const applyRuntimeProfile = async (event: V2SessionContextEvent) => {
          const profiles = sessionProfileBridge;
          if (!profiles && staticRequestOptions.size === 0) return;
          const binding =
            profiles?.effectiveBinding(event.sessionID) ??
            sessionPresets?.peek(event.sessionID);
          const profile =
            profiles?.profileForSession(event.sessionID, event.agent) ??
            (binding?.parentID && pluginAgents.has(event.agent)
              ? sessionAdmissionProfiles(
                  binding,
                  currentProfiles,
                  registeredProfiles,
                )[event.agent]
              : undefined);
          if (profile) {
            const providerOptions = await variantCompatibleOptions(
              profile.providerOptions ?? {},
              event.model,
              'child',
            );
            applyRuntimeProfileOptions(
              event,
              { ...profile, providerOptions },
              binding,
            );
          } else if (!binding?.parentID && isRecord(event.options)) {
            const primary = staticRequestOptions.get(event.agent);
            if (!primary) return;
            const options = await variantCompatibleOptions(
              primary.options,
              event.model,
              'primary',
            );
            Object.assign(event.options, options);
            if (primary.temperature !== undefined) {
              event.options.temperature = primary.temperature;
            }
          }
        };
        // Native activation batches can defer the agent transform until setup
        // returns; a not-yet-populated options map does not mean it is empty.
        const requestOptionsNeeded =
          presetRoutingEnabled ||
          !permissionSnapshotReady ||
          staticRequestOptions.size > 0;
        if (
          interviewBridge ||
          commandBefore ||
          promptBridge ||
          chatHeaderStates ||
          messagesTransform ||
          refusalRecovery ||
          requestOptionsNeeded
        ) {
          const handler = createSessionContextHandler({
            interviewHandleContext: interviewBridge
              ? (event) => interviewBridge.handleContext(event)
              : undefined,
            commandBefore,
            observeContextAgent: promptBridge?.observeContext,
            observeChatHeaders: chatHeaderStates
              ? (event) => observeChatHeaderState(chatHeaderStates, event)
              : undefined,
            sessionContext: sessionContextRead,
            messagesTransform,
            isCouncilCaller,
            refusalRecovery,
            applyRuntimeProfile: requestOptionsNeeded
              ? applyRuntimeProfile
              : undefined,
          });
          const reg = await ctx.session.hook('context', handler);
          disposers.push(() => reg.dispose());
          log('[v2] session context hook registered');
        }

        // v2 session.generate: auxiliary generate requests (e.g. warm-up)
        // get the same session-frozen runtime-profile options as the primary
        // loop. System parts and messages stay exactly as the host built
        // them: the host owns prompt assembly and serialization.
        if (requestOptionsNeeded) {
          const reg = await ctx.session.hook('generate', (event) =>
            applyRuntimeProfileStep(event, applyRuntimeProfile),
          );
          disposers.push(() => reg.dispose());
        }

        // v1 chat.headers → v2 session.model.request (per-provider-request
        // HTTP headers; registered unconditionally when the v1
        // hook exists — a failure fails setup rather than silently skipping
        // the Copilot initiator header).
        if (chatHeaderStates || registryBridge.hasSelectedMarketplaceAgents) {
          const headers = chatHeaderStates
            ? createChatHeadersBridge(chatHeaderStates)
            : undefined;
          const headerReg = await ctx.session.hook(
            'model.request',
            async (event) => {
              if (registryBridge.hasSelectedMarketplaceAgents) {
                if (!permissionSnapshotReady) {
                  await withTimeout(
                    permissionSnapshotReadiness,
                    PERMISSION_RULES_OPERATION_TIMEOUT_MS,
                    'Agent registry readiness timed out',
                  );
                }
                if (permissionSnapshotFailure) throw permissionSnapshotFailure;
                if (event.kind === 'primary') {
                  await permissionRulesBridge?.verifyRequestAgent(
                    event.sessionID,
                    event.agent,
                  );
                }
                await registryBridge.verifyMarketplaceDependencies(event.agent);
              }
              await headers?.(event);
            },
          );
          disposers.push(() => headerReg.dispose());
          log('[v2] chat.headers bridge registered (session.model.request)');
        }

        // v2 native compaction hook: strip the plugin's tagged
        // synthetic injections from the host's summarization request so
        // the compacted transcript never bakes volatile board/status
        // content. Also clear session-scoped rule state when enabled.
        const compacting = v1Hooks['experimental.session.compacting'] as
          | ((input: { sessionID: string }) => Promise<void>)
          | undefined;
        if (v1Hooks['v2.hasPromptTags'] === true || compacting) {
          const reg = await ctx.session.hook(
            'compaction',
            createSessionCompactionBridge(undefined, compacting),
          );
          disposers.push(() => reg.dispose());
          log('[v2] compaction bridge registered (session.compaction)');
        }

        const retryHook = v1Hooks['v2.session.retry'] as
          | ForegroundFallbackManager['handleV2Retry']
          | undefined;
        // Without switchModel the retry hook must not register: it would mask
        // the deferred fallback path on hosts that can't switch in place.
        const nativeSwitch = switchModel;
        if (typeof retryHook === 'function' && nativeSwitch) {
          try {
            const reg = await ctx.session.hook('retry', (event) =>
              retryHook(event, nativeSwitch),
            );
            disposers.push(() => reg.dispose());
            log('[v2] retry hook registered');
          } catch (err) {
            log('[v2] retry hook registration failed', String(err));
          }
        }

        // ── Tool execute hooks ──
        let requiredToolGuardReady = !enforceNativeChildCeilings;
        let activationHooksReady = false;
        let eventObserverLive = false;
        let forgetFailedCapture:
          | ((event: Record<string, unknown>) => void)
          | undefined;
        try {
          const before = v1Hooks['tool.execute.before'] as
            | ((
                i: { tool: string; sessionID: string; callID: string },
                o: { args: unknown },
              ) => Promise<void>)
            | undefined;
          const after = v1Hooks['tool.execute.after'] as
            | ((i: unknown, o: unknown) => Promise<void>)
            | undefined;
          const prepareDelegatedModel = v1Hooks['v2.resolveDelegatedModel'] as
            | ((input: {
                agentType: string;
                parentSessionID: string;
                bundle: SessionTeamBundle | null;
                parentModel?: {
                  providerID: string;
                  id: string;
                  variant?: string;
                };
              }) => (isAvailable?: ChatModelAvailability) => string | undefined)
            | undefined;
          const readAvailability = async () =>
            (
              await import('../utils/model-image-capability')
            ).readChatModelAvailability(ctx.model);
          const councilSeats = v1Hooks['v2.councilSeats'] as
            | ReturnType<typeof createCouncilSeatHook>
            | undefined;
          const prepareCouncil = councilSeats?.prepare;
          const captures = presetRoutingEnabled
            ? new Map<
                string,
                { admission: SessionTeamAdmission; messageID?: string }
              >()
            : undefined;
          const captureKey = (parentID: string, callID: string) =>
            JSON.stringify([parentID, callID]);
          const hydrateResume = async (
            call: V2ToolBeforeEvent,
            signal?: AbortSignal,
          ) => {
            const args = subagentArgsToV1(call.input);
            if (args.subagent_type !== undefined) return;
            normalizeNewSessionResume(args);
            const sessionID = args.task_id;
            if (typeof sessionID !== 'string') return;
            const target = sessionPresets?.available
              ? await sessionPresets.readAdmissionIdentity(sessionID, signal)
              : await withTimeout(
                  readPermissionSession(ctx.session, sessionID),
                  PERMISSION_RULES_OPERATION_TIMEOUT_MS,
                  'Native resume identity lookup timed out',
                );
            signal?.throwIfAborted();
            if (
              generationDisposed ||
              target?.parentID !== call.sessionID ||
              typeof target.agent !== 'string' ||
              target.agent.trim() === ''
            )
              throw new Error('Subagent resume identity changed');
            const identity = { parentID: call.sessionID, agent: target.agent };
            args.subagent_type = identity.agent;
            call.input = v1ArgsToSubagent(args);
            return { sessionID, identity };
          };
          let nativePresetWrapperReady = false;
          let councilWrapperReady = false;
          disposers.push(() => {
            councilWrapperReady = false;
          });
          if (captures) disposers.push(() => captures.clear());
          const rememberCapture = (
            key: string,
            admission: SessionTeamAdmission,
          ) => {
            if (!captures) return;
            captures.set(key, { admission });
            // A host refusal or interruption can leave a before-hook capture
            // without execute/after. Never recapture an evicted admission.
            if (captures.size > 1024) {
              const oldest = captures.keys().next().value;
              if (oldest !== undefined) captures.delete(oldest);
            }
          };
          const captureTeam = async (callID: string, parentID: string) => {
            if (generationDisposed)
              throw new Error('Session preset generation retired');
            if (!captures) throw new Error('Session preset routing disabled');
            const key = captureKey(parentID, callID);
            const captured = captures.get(key);
            captures.delete(key);
            if (!captured)
              throw new Error(
                `Subagent team admission capture missing for ${parentID}`,
              );
            return captured.admission;
          };
          const resolvePresetRouting = presetRoutingEnabled
            ? (() => {
                const presets = sessionPresets;
                const profiles = sessionProfileBridge;
                if (!presets || !profiles)
                  throw new Error('Session preset routing unavailable');
                return async ({
                  agentType,
                  parentSessionID,
                  callID,
                  args,
                  resumeProof,
                  signal,
                }: {
                  agentType: string;
                  parentSessionID: string;
                  callID: string;
                  args: Record<string, unknown>;
                  resumeProof?: ResumeIdentityEvidence;
                  signal?: AbortSignal;
                }) => {
                  const key = captureKey(parentSessionID, callID);
                  const explicitModel = typeof args.model === 'string';
                  const resume = typeof args.task_id === 'string';
                  // Legacy configuration aliases do not own native agents.
                  // Even passthrough calls need a handoff to the wrapper.
                  if (!pluginAgents.has(agentType)) {
                    if (nativePresetWrapperReady)
                      rememberCapture(key, {
                        bundle: null,
                        explicitModel,
                        resumeProof,
                      });
                    return;
                  }
                  if (presets.available && !nativePresetWrapperReady)
                    throw new Error(
                      'Native subagent session preset wrapper unavailable',
                    );
                  await ensureFinalizedProfiles(signal);
                  signal?.throwIfAborted();
                  const parent = signal
                    ? await presets.readResumeParent(parentSessionID, signal)
                    : undefined;
                  const binding = signal
                    ? parent?.binding
                    : await presets.ensure(parentSessionID);
                  // A child's independent Apply wins over its in-flight
                  // execution.
                  const bundle =
                    (binding?.execution
                      ? binding.bundle
                      : (profiles.effectiveBinding(parentSessionID)?.bundle ??
                        binding?.bundle)) ?? null;
                  let parentModel:
                    | { providerID: string; id: string; variant?: string }
                    | undefined;
                  if (bundle?.inheritance[agentType]) {
                    const response = signal
                      ? parent?.info
                      : await ctx.session.get?.({ sessionID: parentSessionID });
                    const info =
                      isRecord(response) && isRecord(response.data)
                        ? response.data
                        : response;
                    const stored = isRecord(info) ? info.model : undefined;
                    // Session.Info.model is a pin, not the host's resolved default.
                    const model = isRecord(stored)
                      ? stored
                      : promptBridge?.modelForSession(parentSessionID);
                    if (
                      !isRecord(model) ||
                      typeof model.providerID !== 'string' ||
                      typeof model.id !== 'string'
                    ) {
                      if (!explicitModel && !resume)
                        throw new Error(
                          'Inherited subagent parent model unavailable',
                        );
                    } else
                      parentModel = {
                        providerID: model.providerID,
                        id: model.id,
                        // Native 2.1.2 session/info.fromRow projects an absent
                        // stored variant as "default". That is a
                        // default-selection sentinel, not an explicit
                        // subagent #variant. Keep named variants, and leave
                        // explicit per-call/profile variants untouched by
                        // normalizing only this observed parent ref.
                        ...(typeof model.variant === 'string' &&
                        model.variant !== 'default'
                          ? { variant: model.variant }
                          : {}),
                      };
                  }
                  let model: string | undefined;
                  let comparedModel: string | undefined;
                  let preserveNativeModel: true | undefined;
                  let resolveResumeModel: SessionTeamAdmission['resolveResumeModel'];
                  if (prepareDelegatedModel) {
                    const selection = {
                      agentType,
                      parentSessionID,
                      bundle,
                      parentModel,
                    };
                    if (explicitModel) {
                      if (bundle?.presetName) {
                        comparedModel = prepareDelegatedModel(selection)();
                      }
                    } else if (resume) {
                      const pick = prepareDelegatedModel(selection);
                      resolveResumeModel = async () =>
                        pick(await readAvailability());
                    } else {
                      const isAvailable = await readAvailability();
                      model = prepareDelegatedModel(selection)(isAvailable);
                      if (!model && isAvailable) preserveNativeModel = true;
                    }
                  }
                  signal?.throwIfAborted();
                  rememberCapture(key, {
                    bundle,
                    explicitModel,
                    resumeProof,
                    ...((comparedModel ?? model)
                      ? { model: comparedModel ?? model }
                      : {}),
                    resolveResumeModel,
                    preserveNativeModel,
                    ...(binding?.selection
                      ? { selection: binding.selection }
                      : {}),
                    ...(parentModel
                      ? { inheritedProviderID: parentModel.providerID }
                      : {}),
                  });
                  return model;
                };
              })()
            : undefined;
          const bridges = createToolExecuteBridges(
            before,
            after,
            resolvePresetRouting,
            (tool, result) =>
              resolveV2TouchedFilePaths(tool, result, ctx.location?.directory),
          );
          // Pinned OpenCode synthetic delivery cannot guard a wake against
          // Stop at commit time. Keep the original tool call waiting instead.
          const notifyActivation = seams.guardedActivationNotice;
          const mandatoryBefore =
            enforceNativeChildCeilings || Boolean(councilSeats);
          const registerToolHook = async (
            name: 'execute.before' | 'execute.after',
            callback: Parameters<V2Context['tool']['hook']>[1],
            required = false,
          ): Promise<boolean> => {
            let active = false;
            try {
              const reg = await ctx.tool?.hook?.(name, async (event) => {
                if (
                  name === 'execute.before' &&
                  generationDisposed &&
                  isRecord(event) &&
                  event.tool === DELEGATION_TOOL_V2
                )
                  throw new Error('Native tool admission retired');
                if (active) await callback(event);
                else if (required && !generationDisposed)
                  throw new Error('Required native tool guard is not active');
              });
              if (typeof reg?.dispose !== 'function')
                throw new Error(
                  'Native tool hook did not return a registration',
                );
              active = true;
              disposers.push(() => {
                active = false;
                return reg.dispose();
              });
              return true;
            } catch (err) {
              if (required) throw err;
              log('[v2] optional tool hook unavailable', {
                name,
                error: String(err),
              });
              return false;
            }
          };
          const beforeReady =
            Boolean(
              before || mandatoryBefore || nativeAdmission || notifyActivation,
            ) &&
            (await registerToolHook(
              'execute.before',
              async (event) => {
                const call = event as V2ToolBeforeEvent;
                let hydrated = false;
                try {
                  if (
                    activationHooksReady &&
                    nativeAdmission &&
                    call.tool === DELEGATION_TOOL_V2
                  ) {
                    const input = nativeAdmission.prepareActivation(
                      call.input,
                      call.sessionID,
                      call.agent,
                      call,
                    );
                    hydrated = input !== call.input;
                    call.input = input;
                  }
                  const route = async (signal?: AbortSignal) => {
                    if (enforceNativeChildCeilings)
                      await enforceChildTool(call);
                    signal?.throwIfAborted();
                    const resumeProof =
                      call.tool === DELEGATION_TOOL_V2 &&
                      (nativeAdmission || sessionPresets?.available)
                        ? await hydrateResume(call, signal)
                        : undefined;
                    if (
                      call.tool === DELEGATION_TOOL_V2 &&
                      isRecord(call.input) &&
                      typeof call.input.agent === 'string' &&
                      councilSeats?.isCouncilAgent(call.input.agent) &&
                      !councilWrapperReady
                    ) {
                      throw new Error(
                        'Native Council seat wrapper unavailable',
                      );
                    }
                    await bridges.beforeBridge(
                      call as never,
                      resumeProof,
                      signal,
                    );
                    signal?.throwIfAborted();
                    const capture = captures?.get(
                      captureKey(call.sessionID, call.id),
                    );
                    if (capture) capture.messageID = call.messageID;
                    if (resumeProof) {
                      const args = call.input;
                      if (
                        !isRecord(args) ||
                        args.sessionID !== resumeProof.sessionID ||
                        args.agent !== resumeProof.identity.agent
                      )
                        throw new Error('Subagent resume identity changed');
                      if (!capture) {
                        if (!nativeAdmission)
                          throw new Error(
                            'Native subagent session preset wrapper unavailable',
                          );
                        // The in-process Standard decoder sees this exact payload.
                        // Without its proof, the required agent is absent.
                        const { agent: _, ...remaining } = args;
                        call.input = {
                          ...remaining,
                          [implicitResumeIdentity]: resumeProof,
                        };
                      }
                    }
                  };
                  // The pinned before-hook event has no caller AbortSignal.
                  if (
                    sessionPresets?.available &&
                    call.tool === DELEGATION_TOOL_V2 &&
                    isRecord(call.input) &&
                    call.input.agent === undefined &&
                    typeof call.input.sessionID === 'string'
                  )
                    await sessionPresets.boundedResumeRead(route);
                  else await route();
                } catch (err) {
                  if (hydrated) nativeAdmission?.refuseActivation(call);
                  captures?.delete(captureKey(call.sessionID, call.id));
                  log('[v2] tool.execute.before rejected call', String(err));
                  throw err;
                }
              },
              mandatoryBefore,
            ));
          requiredToolGuardReady = !mandatoryBefore || beforeReady;
          // Preserve preset captures if before works even when after is absent.
          // An activation must also observe host validation and wrapper refusals.
          const afterReady =
            Boolean(
              after ||
                (beforeReady &&
                  (captures || nativeAdmission || notifyActivation)),
            ) &&
            (await registerToolHook('execute.after', async (event) => {
              const call = event as V2ToolAfterEvent;
              if (
                activationHooksReady &&
                call.tool === DELEGATION_TOOL_V2 &&
                call.status === 'error'
              ) {
                nativeAdmission?.refuseActivation(call);
              }
              try {
                await bridges.afterBridge(call as never);
              } catch (err) {
                log('[v2] tool.execute.after bridge failed', String(err));
              } finally {
                captures?.delete(captureKey(call.sessionID, call.id));
              }
            }));
          if (captures && beforeReady && !afterReady) {
            forgetFailedCapture = ({ type, data, durable }) => {
              if (
                type !== 'session.tool.failed' ||
                !isRecord(data) ||
                !isRecord(durable) ||
                typeof data.sessionID !== 'string' ||
                durable.aggregateID !== data.sessionID ||
                typeof data.id !== 'string' ||
                typeof data.assistantMessageID !== 'string'
              )
                return;
              const key = captureKey(data.sessionID, data.id);
              if (captures.get(key)?.messageID === data.assistantMessageID)
                captures.delete(key);
            };
          }
          activationHooksReady = Boolean(
            notifyActivation && beforeReady && afterReady,
          );
          const publicationOwnedByPresetWrapper = Boolean(
            beforeReady && before && sessionPresets?.available,
          );
          // The admission layer reserves capacity before native dispatch.
          // The preset wrapper goes outside it so each captured team is consumed
          // before queueing, and accounting sees the already-routed model.
          const admissionExecutors = new WeakSet<object>();
          if (nativeAdmission && admissionModule) {
            const registration = await ctx.tool.transform((draft) => {
              updateToolDraft(draft, DELEGATION_TOOL_V2, (tool) => {
                if (!tool.execute || admissionExecutors.has(tool.execute))
                  return {};
                let output: unknown;
                if (
                  activationHooksReady &&
                  notifyActivation &&
                  tool.output !== undefined
                ) {
                  try {
                    output = admissionModule.extendNativeSubagentOutput(
                      tool.output,
                    );
                  } catch (error) {
                    log(
                      '[v2] native subagent output projection unavailable',
                      String(error),
                    );
                  }
                }
                const activation =
                  notifyActivation && output !== undefined
                    ? {
                        notify: notifyActivation,
                        isAvailable: () => eventObserverLive,
                        shouldDefer: (agent: string | undefined) =>
                          Boolean(
                            agent && !councilSeats?.isCouncilAgent(agent),
                          ),
                      }
                    : undefined;
                const input = admissionModule.extendNativeSubagentInput(
                  tool.input,
                  Boolean(activation),
                  beforeReady && typeof ctx.session.get === 'function',
                );
                let execute = nativeAdmission.wrap(tool.execute, {
                  session: ctx.session,
                  scope: eventSource,
                  activation,
                  requireObserverForWait: true,
                  resolveModel: (args, parentID) =>
                    resolveNativeAdmissionModel(
                      ctx,
                      args,
                      parentID,
                      promptBridge?.modelForSession(parentID),
                    ),
                  resolveResumeModel: (agent, session) =>
                    resolveNamedResumeModel(ctx.agent, agent, session),
                });
                // Activated native prompts need the same hold without presets.
                // Managed presets place it outside their publication work.
                if (activation && !publicationOwnedByPresetWrapper)
                  execute = nativeAdmission.wrapPresetPublication(execute);
                admissionExecutors.add(execute);
                const description = qualifyNativeFollowup(tool.description);
                if (!activation)
                  return {
                    input,
                    execute,
                    description: description?.replace(
                      'the call returns immediately with a sessionID',
                      'the call may wait for admission before returning a sessionID',
                    ),
                  };
                const queuedDescription = description?.replace(
                  'the call returns immediately with a sessionID',
                  'an admitted call returns a sessionID',
                );
                return {
                  input,
                  execute,
                  output,
                  description: `${queuedDescription ?? ''}\nIf queued, acknowledge it and end your response. Do not wait, poll, or resubmit. On a ready notice, activate only if still authorized, using only its exact activate_admission_id token.`,
                };
              });
            });
            disposers.push(() => registration.dispose());
          }
          // The preset wrapper consumes admission before Council's native join;
          // no call capture is retained while the discussion is still running.
          if (
            (beforeReady && before && presetRoutingEnabled) ||
            prepareCouncil
          ) {
            try {
              const wrapSessionPresetSubagent =
                beforeReady && before && presetRoutingEnabled
                  ? (await import('./session-presets'))
                      .wrapSessionPresetSubagent
                  : undefined;
              const presets = sessionPresets;
              const profiles = sessionProfileBridge;
              if (wrapSessionPresetSubagent && (!presets || !profiles))
                throw new Error('Session preset routing unavailable');
              const wrapped = new WeakSet<object>();
              const reg = await ctx.tool.transform((draft) => {
                nativePresetWrapperReady = false;
                councilWrapperReady = false;
                try {
                  if (typeof draft.update !== 'function') return;
                  draft.update(DELEGATION_TOOL_V2, (tool) => {
                    if (!tool.execute) return;
                    if (wrapped.has(tool.execute)) {
                      nativePresetWrapperReady = Boolean(
                        wrapSessionPresetSubagent,
                      );
                      councilWrapperReady = Boolean(prepareCouncil);
                      return;
                    }
                    let execute = tool.execute;
                    if (prepareCouncil && !wrapSessionPresetSubagent) {
                      execute = wrapCouncilSubagent({
                        execute,
                        prepare: prepareCouncil,
                      });
                    }
                    // Preset admission must be consumed before Council's join,
                    // so its capture is not retained for the whole discussion.
                    if (wrapSessionPresetSubagent && presets && profiles) {
                      execute = wrapSessionPresetSubagent({
                        execute,
                        prepare: prepareCouncil,
                        queueChecksIdentity: admissionExecutors.has(execute),
                        presets,
                        capture: captureTeam,
                        effectiveBinding: profiles.effectiveBinding,
                        replaceProfile: (sessionID, identity, record) =>
                          profiles.replaceSessionProfile(
                            sessionID,
                            identity,
                            {
                              profiles: sessionAdmissionProfiles(
                                record,
                                currentProfiles,
                                registeredProfiles,
                              ),
                            },
                            record,
                          ),
                      });
                      if (nativeAdmission && publicationOwnedByPresetWrapper)
                        execute =
                          nativeAdmission.wrapPresetPublication(execute);
                      if (
                        !nativeAdmission &&
                        presets.available &&
                        typeof ctx.session.get === 'function' &&
                        tool.input !== undefined
                      ) {
                        const input = projectPresetResumeInput(tool.input);
                        if (
                          input !== tool.input &&
                          tool.description !== undefined
                        )
                          tool.description = qualifyNativeFollowup(
                            tool.description,
                          );
                        tool.input = input;
                      }
                      nativePresetWrapperReady = true;
                    }
                    wrapped.add(execute);
                    tool.execute = execute;
                    councilWrapperReady = Boolean(prepareCouncil);
                  });
                } catch (err) {
                  nativePresetWrapperReady = false;
                  councilWrapperReady = false;
                  log('[v2] delegation wrapper failed', String(err));
                }
              });
              disposers.push(() => reg.dispose());
            } catch (err) {
              nativePresetWrapperReady = false;
              councilWrapperReady = false;
              log('[v2] tool transform registration failed', String(err));
            }
          }
          log('[v2] tool hooks registered', {
            before: beforeReady,
            after: afterReady,
          });
        } catch (err) {
          log('[v2] tool.hook registration failed', String(err));
          if (
            !requiredToolGuardReady ||
            nativeAdmission ||
            v1Hooks['v2.councilSeats']
          )
            throw err;
        }

        // ── Event stream ──
        try {
          const tracksNativeAdmission =
            nativeAdmission !== undefined ||
            featureGates.backgroundJobsMode === 'native';
          if (
            eventHook ||
            interviewBridge ||
            nativeAdmission ||
            forgetFailedCapture ||
            skillCommands ||
            sessionPresets ||
            tracksNativeAdmission
          ) {
            const eventTypes = buildV2EventSubscriptionTypes({
              sidebar: sidebarEnabled,
              fallback: typeof v1Hooks['v2.session.retry'] === 'function',
              companion: pluginConfig.companion?.enabled === true,
              cacheMonitor:
                !pluginConfig.disabled_hooks?.includes('cache-monitor'),
              toolLoopGuard:
                !pluginConfig.disabled_hooks?.includes('tool-loop-guard'),
              interview: interviewEnabled,
              skills: skillCommands !== undefined,
              queue: nativeAdmission !== undefined,
              trackedQueue: featureGates.backgroundJobsMode === 'native',
              toolFailures:
                activationHooksReady || forgetFailedCapture !== undefined,
            });
            const iter = ctx.event.subscribe({ types: eventTypes });
            const eventIterator = iter[Symbol.asyncIterator]();
            // A pending first read can cover synchronous work, but is not a
            // connected handshake and cannot enable guarded notices.
            const closeObservation = tracksNativeAdmission
              ? admissionRecovery.openNativeAdmissionObserver(eventSource)
              : undefined;
            let eventStopped = false;
            void (async () => {
              try {
                while (!eventStopped) {
                  const next = await eventIterator.next();
                  if (eventStopped || next.done) break;
                  const rawType =
                    typeof next.value?.type === 'string' ? next.value.type : '';
                  if (rawType && !generationDisposed) eventObserverLive = true;
                  // A preset-only, mode-off stream sees identity events but
                  // is not a witness for queue receipts or census coverage.
                  if (
                    !tracksNativeAdmission &&
                    sessionPresets &&
                    rawType === 'session.agent.selected' &&
                    !generationDisposed
                  )
                    admissionRecovery.observeResumeSelection(next.value);
                  // Only exact tracked children can affect this queue. See
                  // moves without widening any other subsystem's scope.
                  const queueHandledFailure = nativeAdmission
                    ? nativeAdmission.observeEvent(next.value, eventSource)
                    : tracksNativeAdmission &&
                      admissionRecovery.observeTrackedAdmissionEvent(
                        next.value,
                        eventSource,
                      );
                  const recoveryDispatched =
                    admissionRecovery.wasTrackedAdmissionFailureDispatched(
                      next.value,
                    );
                  eventDirectoryScope.note(next.value);
                  if (eventDirectoryScope.isForeign(next.value)) {
                    continue;
                  }
                  forgetFailedCapture?.(next.value);
                  try {
                    if (isV2InboxEvent(rawType)) {
                      const cancelled = await fallback?.handleEvent(next.value);
                      if (cancelled)
                        promptBridge?.forgetCancelledAdmission(cancelled);
                      continue;
                    }
                    await batchEvent(async () => {
                      skillCommands?.observeEvent(next.value);
                      await interviewBridge?.handleEvent(next.value);
                      let presetRemoval: Promise<void> | undefined;
                      // Only reduced hosts retain legacy created prewarming.
                      // With persistence, native progress must bind before the
                      // first capture; a created event may precede that barrier.
                      if (
                        sessionPresets &&
                        sessionProfileBridge &&
                        rawType === 'session.created' &&
                        !sessionPresets.available
                      ) {
                        // Never hold the shared event pump behind a deferred
                        // roster. The awaited prompt barrier captures later.
                        if (
                          permissionSnapshotReady &&
                          !permissionSnapshotFailure
                        ) {
                          await ensureFinalizedProfiles();
                          await sessionProfileBridge.observeEvent(next.value);
                        }
                      } else if (
                        sessionPresets &&
                        sessionProfileBridge &&
                        rawType === 'session.deleted'
                      ) {
                        await sessionProfileBridge.observeEvent(next.value);
                        const payload = resolveV2EventPayload(next.value);
                        const id = payload.sessionID ?? payload.id;
                        if (typeof id === 'string')
                          presetRemoval = sessionPresets
                            .remove(id)
                            .catch((error) => {
                              log(
                                '[v2] session preset removal failed',
                                String(error),
                              );
                            });
                      }
                      try {
                        if (eventHook && !recoveryDispatched) {
                          const mapped = mapV2EventToV1(next.value);
                          // Tracked failures reserve raw fallback for the
                          // evidence owner, not the error/idle projections.
                          if (queueHandledFailure)
                            projectedAdmissionFailures.add(next.value);
                          // Deletion has one consumer-facing identity: use the
                          // projection when present, otherwise the raw event.
                          for (const ev of rawType === 'session.deleted'
                            ? mapped.slice(-1)
                            : queueHandledFailure
                              ? mapped.slice(1)
                              : mapped) {
                            await eventHook({ event: ev });
                          }
                        }
                      } finally {
                        if (presetRemoval) await presetRemoval;
                      }
                    });
                  } catch (err) {
                    log('[v2] event handler failed', String(err));
                  }
                }
              } catch (err) {
                log('[v2] event stream ended', String(err));
              } finally {
                eventObserverLive = false;
                closeObservation?.();
                nativeAdmission?.invalidate();
              }
            })();
            stopPermissionEventIntake = boundedPermissionStop(async () => {
              eventStopped = true;
              closeObservation?.();
              await eventIterator.return?.();
            }, 'Permission event intake stop timed out');
            disposers.push(stopPermissionEventIntake);
            log('[v2] event stream subscribed');
          }
        } catch (err) {
          nativeAdmission?.invalidate();
          log('[v2] event.subscribe failed', String(err));
        }
      } else {
        throw new Error('ctx.session is unavailable');
      }
      // ── Health check: surface silent zero-registration failures ──
      // Every bridge is fail-soft; without this, a fully broken registration
      // would look like a successful load with an empty session.
      if (disposers.length === 0) {
        console.error(
          '[oh-my-opencode-slim][v2] WARNING: no bridges registered — ' +
            'the plugin loaded but registered nothing. Check the plugin log.',
        );
        log('[v2] health check: zero bridges registered');
      } else {
        log('[v2] health check passed', { bridges: disposers.length });
      }

      // Native activation completes after setup returns; inventory events retry this initial scan.
      void skillCommands?.refresh();
      const dispose = v1Hooks.dispose as (() => Promise<void>) | undefined;

      return async () => {
        log('[v2] dispose invoked');
        generationDisposed = true;
        retireNativeAdmission?.();
        skillCommands?.stop();
        beginPresetRetirement?.();
        // Preserve the prompt and preset barriers for already claimed calls,
        // not the duration of the child execution or a stalled host RPC.
        const publicationDrain = nativeAdmission?.drainClaimedPublications();
        if (publicationDrain) {
          try {
            await withTimeout(
              publicationDrain,
              PERMISSION_RULES_OPERATION_TIMEOUT_MS,
              'Claimed subagent publication drain timed out',
              seams.publicationDrainTimers,
            );
          } catch (error) {
            log(
              '[v2] claimed subagent publication drain failed',
              String(error),
            );
          }
        }
        publicationOpen = false;
        const presetDrain = retireSessionPresets?.();
        eventDirectoryScope.release();
        registryBridge?.retire();
        // Mark disposed immediately, then stop new admissions and event
        // intake before awaiting the bounded drain. The OpenCode plugin
        // adapter does not forward AbortSignal; a timed-out host update may
        // still commit remotely later, but it cannot mark this generation
        // successful locally.
        const permissionDrain = permissionRulesBridge
          ?.dispose()
          .catch((error) => {
            log('[v2] permission bridge shutdown failed', String(error));
          });
        for (const stop of [
          stopPermissionPromptAdmission,
          stopPermissionEventIntake,
        ]) {
          try {
            if (!stop) continue;
            await stop();
          } catch (err) {
            log('[v2] permission bridge stop failed', String(err));
          }
        }
        await permissionDrain;
        await presetDrain;
        // FIFO is intentional: the success path preserves the historical
        // registration-order teardown; only the abort path unwinds LIFO.
        for (const d of disposers) {
          if (
            d === stopPermissionPromptAdmission ||
            d === stopPermissionEventIntake
          ) {
            continue;
          }
          try {
            await d();
          } catch (err) {
            log('[v2] disposer failed', String(err));
          }
        }
        // Shared factory consumers still own resources outside the native job
        // lifecycle, so always run their cleanup.
        try {
          log('[v2] v1 dispose hook invoked');
          await dispose?.();
        } catch (err) {
          log('[v2] v1 dispose failed', String(err));
        }
      };
    } catch (err) {
      generationDisposed = true;
      publicationOpen = false;
      retireNativeAdmission?.();
      skillCommands?.stop();
      beginPresetRetirement?.();
      // The abort path never reaches the returned cleanup, so release the
      // scope claim here: a leaked live-directory entry would keep other
      // instances from ever reclaiming this location and would block the
      // last-instance wake reset.
      await retireSessionPresets?.();
      eventDirectoryScope.release();
      registryBridge?.retire();
      // The original cause MUST reach the plugin log and stderr before the
      // unwind: without it a live setup failure is invisible (the host only
      // sees a rejected plugin load). Walk the `cause` chain too — wrapper
      // errors alone hide the host-side reason.
      const causes: string[] = [];
      let cursor: unknown = err;
      while (cursor !== undefined && cursor !== null && causes.length < 5) {
        causes.push(
          cursor instanceof Error
            ? (cursor.stack ?? cursor.message)
            : String(cursor),
        );
        cursor = cursor instanceof Error ? cursor.cause : undefined;
      }
      log(
        '[v2] FATAL: setup failed after factory init',
        causes.join('\ncaused by: '),
      );
      console.error('[oh-my-opencode-slim][v2] setup failed:', err);
      // Best-effort abort-path cleanup: LIFO over the saved disposers,
      // each isolated so a failing disposer cannot mask the original
      // error, then the v1 dispose hook, then rethrow unchanged.
      for (const d of [...disposers].reverse()) {
        try {
          await d();
        } catch (disposerErr) {
          log('[v2] abort-path disposer failed', String(disposerErr));
        }
      }
      const v1Dispose = v1Hooks?.dispose as (() => Promise<void>) | undefined;
      try {
        log('[v2] v1 dispose hook invoked (abort path)');
        await v1Dispose?.();
      } catch (disposeErr) {
        log('[v2] v1 dispose failed (abort path)', String(disposeErr));
      }
      throw err;
    }
  };
}
