/** Normalize native v2 delegation for shared tool guards and inference policy.
 * The host remains the sole owner of child jobs and completion delivery. */

import { JsonSchema, Schema, SchemaRepresentation } from 'effect';
import { isRecord } from '../utils/guards';

/** Keep the host's parser independent of the model-facing projection. */
export function nativeSchemaProjection(input: unknown) {
  const native = Schema.isSchema(input) ? input : undefined;
  const source = native
    ? Schema.toJsonSchemaDocument(native, {
        onExcessProperty: 'error',
        referencePolicy: () => undefined,
      }).schema
    : input;
  if (!isRecord(source) || source.type !== 'object') {
    throw new Error('OpenCode subagent schema is not an object');
  }
  const decode = native
    ? (value: unknown) => native.make(value as never)
    : Schema.decodeUnknownSync(
        Schema.make<Schema.Codec<unknown>>(
          SchemaRepresentation.fromJsonSchemaDocument(
            JsonSchema.fromSchemaDraft2020_12(source),
            { patterns: 'apply' },
          ).ast,
        ),
      );
  return { source, decode };
}

export function projectImplicitResumeSchema(source: Record<string, unknown>) {
  if (
    !isRecord(source.properties) ||
    !Object.hasOwn(source.properties, 'sessionID') ||
    !Array.isArray(source.required) ||
    !source.required.includes('agent') ||
    source.anyOf !== undefined
  )
    return source;
  return {
    ...source,
    required: source.required.filter((name) => name !== 'agent'),
    anyOf: [{ required: ['agent'] }, { required: ['sessionID'] }],
  };
}

export function projectPresetResumeInput(input: unknown): unknown {
  const { source, decode } = nativeSchemaProjection(input);
  const json = projectImplicitResumeSchema(source);
  if (json === source) return input;
  return {
    '~standard': {
      version: 1,
      vendor: 'oh-my-opencode-slim',
      validate(value: unknown) {
        try {
          return { value: decode(value) };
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
export const DELEGATION_TOOL_V2 = 'subagent';
const DELEGATION_TOOL_V1 = 'task';

/** Host identity already read by the preset wrapper, never tool input. */
export const resumeIdentityEvidence = Symbol('resumeIdentityEvidence');
/** Internal handoff for an agent inferred by the before hook. */
export const implicitResumeIdentity = Symbol('implicitResumeIdentity');
export type ResumeIdentityEvidence = {
  readonly sessionID: string;
  readonly identity: {
    readonly parentID?: string;
    readonly agent?: string;
  } | null;
};

/** v2 `subagent` tool name → the `task` name the v1 pipeline expects;
 * every other name is returned unchanged. */
export function toolNameToV1(tool: string): string {
  return tool.toLowerCase() === DELEGATION_TOOL_V2 ? DELEGATION_TOOL_V1 : tool;
}

/** Shallow-copy record view with an `{}` fallback for non-objects.
 * Deliberately NOT `isRecord` from `utils/guards` (a pure type guard):
 * both subagentArgsToV1 copies rely on the copy + fallback semantics. */
function asRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object'
    ? { ...(input as Record<string, unknown>) }
    : {};
}

/** v2 subagent args → v1 task args view (shallow copy):
 * agent→subagent_type, sessionID→task_id, rest unchanged.
 *
 * Accepts a legacy `task_id` as the resume id too (a v2 model may still
 * emit the v1 parameter name): canonical `sessionID` wins when both are
 * present, otherwise `task_id` is surfaced as-is. */
export function subagentArgsToV1(input: unknown): Record<string, unknown> {
  const args = asRecord(input);
  const resume = args.sessionID !== undefined ? args.sessionID : args.task_id;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (key === 'agent') out.subagent_type = value;
    else if (key !== 'sessionID' && key !== 'task_id') out[key] = value;
  }
  if (resume !== undefined) out.task_id = resume;
  return out;
}

/** Legacy new-session sentinels mean omission, before native validation.
 * Real resume IDs stay byte-identical and are resolved by OpenCode. */
export function normalizeNewSessionResume(args: Record<string, unknown>): void {
  const value = args.task_id;
  if (typeof value === 'string' && value.trim() === '') {
    throw new Error(
      'subagent() received an empty sessionID. Omit sessionID to start a new session.',
    );
  }
  const trimmed = typeof value === 'string' ? value.trim() : undefined;
  if (
    value === undefined ||
    value === null ||
    trimmed === 'ses:new' ||
    trimmed === 'ses_new' ||
    trimmed === 'ses_<<new>>' ||
    trimmed === 'ses_' ||
    (trimmed !== undefined && /^ses\?*$/.test(trimmed))
  )
    delete args.task_id;
}

/** v1 task args → v2 subagent args (shallow copy, reverse mapping).
 * A hook deleting task_id → result has no sessionID; a hook writing
 * task_id → sessionID stays in sync. `task_id` is never emitted: the
 * host only understands the canonical `sessionID`. */
export function v1ArgsToSubagent(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const resume = args.task_id !== undefined ? args.task_id : args.sessionID;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (key === 'subagent_type') out.agent = value;
    else if (key !== 'task_id' && key !== 'sessionID') out[key] = value;
  }
  if (resume !== undefined) out.sessionID = resume;
  return out;
}

/** Host delegation tool and its agent-selector and session parameters. */
export function delegationWording() {
  return { tool: 'subagent', agentParam: 'agent', resumeParam: 'sessionID' };
}

/** Wrap the native executor so Council can join its seats before dispatch.
 * The wrapper adds no execution state: the same host executor and signal own
 * permissions, child creation, completion, and cancellation. */
export function wrapCouncilSubagent(options: {
  execute: (input: unknown, context: unknown) => Promise<unknown>;
  prepare: (
    input: unknown,
    context: { sessionID: string; signal: AbortSignal },
  ) => Promise<unknown>;
}): (input: unknown, context: unknown) => Promise<unknown> {
  return async (input, rawContext) => {
    const context = rawContext as {
      readonly sessionID: string;
      readonly signal: AbortSignal;
    };
    const prepared = await options.prepare(input, {
      sessionID: context.sessionID,
      signal: context.signal,
    });
    context.signal.throwIfAborted();
    return options.execute(prepared, rawContext);
  };
}
