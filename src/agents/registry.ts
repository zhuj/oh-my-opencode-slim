import type { AgentConfig as SDKAgentConfig } from '@opencode-ai/sdk/v2';
import {
  AGENT_ALIASES,
  type AgentOverrideConfig,
  loadAgentPrompt,
} from '../config';
import { getAgentMcpList, parseList } from '../config/agent-mcps';
import type {
  EffectiveAgentProjection,
  SkillAdmission,
  SkillPermissions,
} from '../config/effective-agent-overrides';
import { splitListFilter } from '../config/list-filter';
import { usesSelectedModel } from '../config/model-sentinel';
import { resolvePreset } from '../config/presets';
import type { HostConfigSnapshot, RuntimeConfig } from '../config/runtime';
import { hostLegacyAgent } from '../config/runtime';
import { applyOrchestratorModelConfig } from '../config/strip-orchestrator-model';
import { lookupWithAliases } from '../config/utils';
import type { MarketplaceActivationStore } from '../marketplace/activation';
import { MARKETPLACE_TOOL_NAMES } from '../marketplace/capabilities';
import { marketplaceConfigFingerprint } from '../marketplace/config-identity';
import { ambiguousMcpNamespaces } from '../marketplace/mcp-namespaces';
import type {
  MarketplaceAgentMetadata,
  MarketplaceRegistryImplementation,
} from '../marketplace/registry-runtime';
import type { MarketplaceDependencyRequirements } from '../marketplace/skills';
import { normalizeAgentName } from '../utils/agent-variant';
import {
  assertSkillPolicyConfig,
  assertSkillRules,
} from '../utils/skill-policy-validation';
import { adaptPermissions, v1PermKeyToV2 } from '../v2/adapters';
import {
  compilePermissionPolicy,
  type PermissionCeilings,
} from '../v2/permissions';
import type { V2PermissionRule } from '../v2/types';
import { ensureCouncilCompactionException } from './council';
import {
  applyModelInheritanceToConfig,
  createAgents,
  getAgentConfigsFromDefinitions,
  resolveAgentInference,
} from './index';
import { type AgentDefinition, resolvePrompt } from './orchestrator';
import { mergeTaskStance } from './permissions';

export interface ResolvedAgentRegistry {
  readonly agentNames: readonly string[];
  readonly marketplaceAgentNames: readonly string[];
  readonly marketplacePackages: readonly MarketplaceLivePackage[];
  readonly marketplaceRequiredDependencies: readonly MarketplaceDependencyRequirements[];
  readonly identities: Readonly<Record<string, string>>;
  readonly modelCandidates: Readonly<
    Record<string, readonly { id: string; variant?: string }[]>
  >;
  /** Marketplace agents' pre-override manifest chains. Owner overrides
   *  rewrite `definition._modelArray`, so these are the only copy of the
   *  package's own chain — a refresh needs them when an override is
   *  removed while the package stays selected. */
  readonly marketplaceManifestChains: Readonly<
    Record<string, readonly { id: string; variant?: string }[]>
  >;
  /** Pure pre-owner inference only; never a resource/activation projection. */
  readonly marketplaceInferenceBase: Readonly<
    Record<
      string,
      {
        model?: string;
        variant?: string;
        temperature?: number;
        options?: Record<string, unknown>;
        inheritModelFrom?: 'session';
        modelFrom?: string;
      }
    >
  >;
  readonly effectiveStartupModels: Readonly<
    Record<string, { model?: string; variant?: string }>
  >;
  readonly tuiAgentModels: Readonly<Record<string, string>>;
  readonly tuiAgentVariants: Readonly<Record<string, string>>;
  readonly nativePolicies: Readonly<
    Record<string, ReturnType<typeof compilePermissionPolicy>>
  >;
  /** Whether this identity has effective declarative child restrictions. */
  hasChildDenyCeiling(agent: string): boolean;
  /** Apply child restrictions and Marketplace caps to finalized host rules.
   * Request 'deny-mask' for the ordinary in-memory veto policy. */
  compileChildPermissions(
    agent: string,
    input: readonly V2PermissionRule[] | 'deny-mask',
  ): readonly V2PermissionRule[];
  readonly mcpConfig: Readonly<Record<string, unknown>>;
  readonly managedMcpConfig: Readonly<Record<string, unknown>>;
  readonly finalAgentConfig: Readonly<Record<string, unknown>>;
  readonly managedAgentConfig: Readonly<Record<string, unknown>>;
  getSdkAgentProjection(): Record<string, SDKAgentConfig>;
}

export interface MarketplaceLivePackage {
  readonly id: string;
  readonly runtimeName: string;
  readonly version: string;
  readonly digest: string;
  readonly configFingerprint: string;
}

export interface RegistryHostSnapshot extends HostConfigSnapshot {
  agent?: Record<string, Record<string, unknown>>;
  mcp?: Record<string, unknown>;
}

export interface RegistryBuildOptions {
  readonly hostSnapshot: RegistryHostSnapshot;
  readonly projectDirectory?: string;
  /** Platform for ordinary child action matching. */
  readonly platform?: NodeJS.Platform;

  readonly definitions?: readonly AgentDefinition[];
  readonly pluginMcps?: Readonly<Record<string, unknown>>;
  readonly nativePermissionsByAgent?: Readonly<
    Record<string, readonly V2PermissionRule[]>
  >;
  readonly onHostModelSelected?: (agentName: string) => void;
  readonly marketplace?: {
    /** Loaded only after the existing marketplace activation gate. */
    readonly implementation: MarketplaceRegistryImplementation;
    readonly selectedPackageIds: readonly string[];
    readonly store: MarketplaceActivationStore;
    readonly pluginVersion: string;
    readonly availableSkillNames?: readonly string[];
  };
}

function ownValue<T>(
  record: Readonly<Record<string, T>> | undefined,
  key: string,
): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

function clone<T>(value: T): T {
  if (Array.isArray(value)) return value.map(clone) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, clone(item)]),
    ) as T;
  }
  return value;
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value as Record<string, unknown>).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

function isMcpEnabled(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return true;
  const config = value as { enabled?: unknown; disabled?: unknown };
  return config.enabled !== false && config.disabled !== true;
}

function applyMarketplaceOwnerOverride(
  definition: AgentDefinition,
  override: ReturnType<RuntimeConfig['agents']>[string] | undefined,
): void {
  if (!override) return;
  if (typeof override.prompt === 'string') {
    definition.config.prompt = override.prompt;
  }
  if (typeof override.description === 'string') {
    definition.description = override.description;
  }
  if (usesSelectedModel(override.model)) {
    delete definition.config.model;
    delete definition._modelArray;
    if (!override.variant) delete definition.config.variant;
  } else if (typeof override.model === 'string') {
    definition.config.model = override.model;
  } else if (Array.isArray(override.model) && override.model.length > 0) {
    const models = override.model.map((model) =>
      typeof model === 'string' ? { id: model } : { ...model },
    );
    definition._modelArray = models;
    if (definition.name !== 'orchestrator') {
      definition.config.model = models[0]?.id;
      if (models[0]?.variant) definition.config.variant = models[0].variant;
    }
  }
  if (override.inheritModelFrom === 'session') {
    delete definition.config.model;
    if (override.variant === undefined) delete definition.config.variant;
  }
  if (
    typeof override.variant === 'string' &&
    (!usesSelectedModel(override.model) || override.variant.length > 0)
  ) {
    definition.config.variant = override.variant;
  }
  if (typeof override.temperature === 'number') {
    definition.config.temperature = override.temperature;
  }
  if (override.color) definition.config.color = override.color;
  if (override.options) {
    definition.config.options = {
      ...definition.config.options,
      ...clone(override.options),
    };
  }
  if (override.permission !== undefined) {
    definition.config.permission = mergeTaskStance(
      clone(override.permission),
      definition.config.permission,
    );
  }
}

function permissionEffect(
  permission: Record<string, unknown> | string,
  key: string,
): 'allow' | 'ask' | 'deny' {
  if (typeof permission === 'string') {
    return permission === 'allow' || permission === 'ask' ? permission : 'deny';
  }
  const direct = Object.hasOwn(permission, key) ? permission[key] : undefined;
  const wildcard = Object.hasOwn(permission, '*') ? permission['*'] : undefined;
  if (direct === 'deny' || direct === 'ask' || direct === 'allow') {
    return direct;
  }
  if (wildcard === 'deny' || wildcard === 'ask' || wildcard === 'allow') {
    return wildcard;
  }
  return 'allow';
}

function normalizePermission(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') return { '*': value };
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return clone(value as Record<string, unknown>);
  }
  return {};
}

function nativeEditPermission(
  existing: Record<string, unknown>,
  tools: readonly string[],
): unknown {
  const rules = [
    existing.edit,
    ...tools
      .filter((tool) => tool === 'write' || tool === 'apply_patch')
      .map((tool) => existing[tool]),
  ].filter((rule) => rule !== undefined);
  if (rules.length === 0) return permissionEffect(existing, 'edit');
  if (rules.some((rule) => rule === 'deny')) return 'deny';
  const maps = rules.filter(
    (rule): rule is Record<string, unknown> =>
      !!rule && typeof rule === 'object' && !Array.isArray(rule),
  );
  // Distinct path maps cannot be safely intersected as one native edit rule.
  if (
    rules.some(
      (rule) =>
        rule !== 'allow' &&
        rule !== 'ask' &&
        !maps.includes(rule as Record<string, unknown>),
    ) ||
    maps.some((rule) => JSON.stringify(rule) !== JSON.stringify(maps[0]))
  ) {
    return 'deny';
  }
  if (maps.length > 0) {
    return Object.fromEntries(
      Object.entries(maps[0]).map(([pattern, effect]) => [
        pattern,
        rules.includes('ask') && effect === 'allow' ? 'ask' : effect,
      ]),
    );
  }
  return rules.includes('ask') ? 'ask' : 'allow';
}

function projectMarketplacePermission(
  existing: Record<string, unknown>,
  tools: readonly string[],
  skills: { admission: SkillAdmission; permissions: SkillPermissions },
  mcps: readonly string[],
  availableMcps: readonly string[],
): Record<string, unknown> & { skill: SkillPermissions } {
  const projected: Record<string, unknown> = { '*': 'deny' };
  for (const tool of MARKETPLACE_TOOL_NAMES) projected[tool] = 'deny';
  for (const tool of tools) {
    const existingRule = existing[tool];
    projected[tool] = permissionEffect(existing, tool);
    if (existingRule && typeof existingRule === 'object') {
      projected[tool] = clone(existingRule);
    }
  }
  if (tools.some((tool) => tool === 'write' || tool === 'apply_patch')) {
    projected.edit = nativeEditPermission(existing, tools);
  }
  // `external_directory` is a native safety guard, not a manifest tool
  // capability: it is never in `tools`, never inferred from a tool grant or
  // the wildcard fallback, and never synthesized. Only an explicit owner
  // declaration — a whole-tool effect or a resource map — carries through,
  // verbatim. The `'*': 'deny'` base keeps an absent declaration denied.
  const declaredExternal = existing.external_directory;
  if (typeof declaredExternal === 'string') {
    projected.external_directory =
      declaredExternal === 'allow' || declaredExternal === 'ask'
        ? declaredExternal
        : 'deny';
  } else if (
    declaredExternal &&
    typeof declaredExternal === 'object' &&
    !Array.isArray(declaredExternal)
  ) {
    projected.external_directory = clone(
      declaredExternal as Record<string, unknown>,
    );
  }
  // Admission is a capability ceiling, not an authorization effect. Keep the
  // ordered policy (including ask followed by a deliberate allow) in baseline
  // rules, then clip it and host overrides to the selected skill language.
  const skillPolicy = compilePermissionPolicy({
    baselineRules: Object.entries(skills.permissions).map(
      ([resource, effect]) => ({ action: 'skill', resource, effect }),
    ),
    hostRules: adaptPermissions({
      skill: existing.skill ?? permissionEffect(existing, 'skill'),
    }).filter(
      (rule): rule is V2PermissionRule =>
        rule.effect === 'allow' ||
        rule.effect === 'ask' ||
        rule.effect === 'deny',
    ),
    ceilings: {
      defaultEffect: 'allow',
      actions: { skill: 'allow' },
      namespaces: [],
      resources: { skill: skills.admission },
    },
  });
  const skillPermissions: Record<string, 'allow' | 'ask' | 'deny'> = {
    '*': 'deny',
  };
  for (const rule of skillPolicy.rules) {
    if (rule.action !== 'skill') continue;
    // SDK permission maps must retain the last occurrence's rule order.
    delete skillPermissions[rule.resource];
    Object.defineProperty(skillPermissions, rule.resource, {
      value: rule.effect,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  const allowedMcps = new Set(mcps);
  for (const name of availableMcps) {
    const key = `${name.replace(/[^a-zA-Z0-9_-]/g, '_')}_*`;
    projected[key] = allowedMcps.has(name)
      ? permissionEffect(existing, key)
      : 'deny';
  }
  return { ...projected, skill: skillPermissions };
}

/**
 * Conservative deny floor for the `external_directory` native safety guard.
 * Emitted as the FIRST baseline rule of every Marketplace policy — ahead of
 * the source and host rules but after the compiler's admission defaults — so
 * the ceiling's `defaultEffect: 'allow'` can never synthesize a grant for an
 * empty policy. Explicit owner declarations and finalized host rules follow
 * in their original order, so last-match-wins still lets a declared allow or
 * a resource map open (and re-restrict) the guard; nothing is ever granted
 * when nothing was declared. It is a policy default, not a declared denial:
 * it never enters the registered `baselineRules` and so never replays in the
 * child-payload deny ceiling behind authoritative host rules.
 */
const EXTERNAL_DIRECTORY_GUARD_FLOOR: readonly V2PermissionRule[] = [
  { action: 'external_directory', resource: '*', effect: 'deny' },
];

function marketplacePermissionCeilings(
  tools: readonly string[],
  admission: SkillAdmission,
  mcps: readonly string[],
): PermissionCeilings {
  const actions: Record<string, 'allow' | 'deny'> = {
    // The native safety guard is admitted so explicit owner declarations and
    // finalized host rules can reach the policy; the conservative guard floor
    // in `finalizeAgentPolicy` / `compileChildPermissions` keeps it denied
    // until something declares it. It is deliberately not a manifest tool:
    // a package's `tools` list can never open it.
    external_directory: 'allow',
  };
  for (const tool of tools) {
    if (tool === 'write' || tool === 'apply_patch') actions.edit = 'allow';
    if (tool === 'bash') {
      for (const { action } of v1PermKeyToV2(tool)) actions[action] = 'allow';
    } else if ((MARKETPLACE_TOOL_NAMES as readonly string[]).includes(tool)) {
      actions[tool] = 'allow';
    }
  }
  const permitted = Object.values(admission).includes('allow');
  actions.skill = permitted ? 'allow' : 'deny';
  const namespaces = mcps.map(
    (name) => `${name.replace(/[^a-zA-Z0-9_-]/g, '_')}_*`,
  );
  return {
    defaultEffect: 'allow',
    actions,
    namespaces,
    ...(permitted
      ? {
          resources: {
            skill: { ...admission },
          },
        }
      : {}),
  };
}

function marketplaceReadSafeguards(
  tools: readonly string[],
): V2PermissionRule[] {
  if (!tools.includes('read')) return [];
  return [
    { action: 'read', resource: '*.env', effect: 'ask' },
    { action: 'read', resource: '*.env.*', effect: 'ask' },
    { action: 'read', resource: '*.env.example', effect: 'allow' },
  ];
}

type ActionKey = (action: string) => string;

const exactActionKey: ActionKey = (action) => action;
// Fold only action comparisons in ordinary permission projection and masks.
// Keep authored rule spelling and resource patterns intact.
const foldAsciiActionKey: ActionKey = (action) =>
  action.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/**
 * The plugin-authored declarative deny ceiling for one agent: the specific
 * denials of its registered permission map, each riding with its declared
 * allow exceptions. Host replay omits declared asks and denies gated by them.
 * An in-memory deny mask can keep consent exceptions: it only vetoes, so
 * non-deny decisions still defer to the native host.
 */
function denyCeilingTail(
  baselineRules: readonly V2PermissionRule[],
  actionKey: ActionKey,
  includeWindowsMask: boolean,
): {
  tail: readonly V2PermissionRule[];
  windowsMask?: readonly V2PermissionRule[];
} {
  const tail: V2PermissionRule[] = [];
  const maskIndices = includeWindowsMask ? new Set<number>() : undefined;
  for (const [index, rule] of baselineRules.entries()) {
    // A later ask can defer a veto, even when its action is a wildcard.
    // Keep it only in the mask; the runtime still matches action and resource.
    if (rule.effect === 'ask' && maskIndices?.size) maskIndices.add(index);
    // Specific-action denies only: a wildcard-action deny is the default
    // floor, and replaying it last erases the declared allow exceptions
    // behind it (the factory read-only matrix and the marketplace
    // projection open with `'*': 'deny'`).
    if (rule.effect !== 'deny' || rule.action === '*') continue;
    const denyAction = actionKey(rule.action);
    // Exceptions ride with the deny in baseline order. A same-action
    // or exact-action allow inside a denied namespace is the exception of
    // the LAST same-action deny with the same resource target
    // whose resource does not strictly swallow it (an equal-target re-allow
    // rides too, so the factory task stances keep their deny→exception
    // adjacency). An ask-only shadow means the exception is a consent gate,
    // so the deny stays home too.
    const exceptions: V2PermissionRule[] = [];
    const seen = new Set<number>();
    for (
      let laterIndex = index + 1;
      laterIndex < baselineRules.length;
      laterIndex += 1
    ) {
      const later = baselineRules[laterIndex];
      const laterAction = actionKey(later.action);
      if (
        later.effect !== 'allow' ||
        (laterAction !== denyAction &&
          (/[*?]/.test(later.action) ||
            !resourcePatternCovers(denyAction, laterAction)))
      )
        continue;
      for (let denyIndex = laterIndex - 1; denyIndex >= index; denyIndex -= 1) {
        const peer = baselineRules[denyIndex];
        // Keep ownership within this action's chain. A namespace denial must
        // not steal an exact action's exception and cause its broader deny
        // to be dropped by the shadow check below.
        if (actionKey(peer.action) !== denyAction || peer.effect !== 'deny')
          continue;
        if (
          peer.resource === rule.resource ||
          (later.resource === rule.resource &&
            rule.resource !== '*' &&
            resourcePatternCovers(peer.resource, later.resource))
        ) {
          if (peer === rule && !seen.has(laterIndex)) {
            seen.add(laterIndex);
            maskIndices?.add(laterIndex);
            // Bound cross-action exceptions to the final declared policy.
            exceptions.push(
              ...(laterAction === denyAction
                ? [later]
                : boundGrantByHost(baselineRules, later, actionKey)),
            );
          }
          break;
        }
        if (
          peer.resource !== '*' &&
          later.resource !== '*' &&
          resourcePatternCovers(peer.resource, later.resource)
        ) {
          break;
        }
      }
    }
    // Keep the mask deny even when a consent exception covers part of it.
    maskIndices?.add(index);
    // Any later same-target or strictly narrower same-action allow/ask
    // decision (a consent gate or a narrowed re-allow) shadows a deny left
    // without a riding allow; replaying no exception must not kill it. A
    // broader later decision is the deny's own floor, not a shadow.
    const shadowed = baselineRules
      .slice(index + 1)
      .some(
        (later) =>
          actionKey(later.action) === denyAction &&
          (later.effect === 'allow' || later.effect === 'ask') &&
          (later.resource === rule.resource ||
            (rule.resource !== '*' &&
              later.resource !== '*' &&
              resourcePatternCovers(rule.resource, later.resource))),
      );
    if (exceptions.length === 0 && shadowed) continue;
    // A later same-action ask that can reach any resource of this deny is a
    // declared consent gate. Asks never ride (an appended ask parks a
    // background child), so replaying the deny would turn the gated
    // resources from ask into deny — the deny stays home instead.
    const askGated = baselineRules
      .slice(index + 1)
      .some(
        (later) =>
          later.effect === 'ask' &&
          resourcePatternsOverlap(actionKey(later.action), denyAction) &&
          resourcePatternsOverlap(later.resource, rule.resource),
      );
    if (askGated) continue;
    tail.push(
      { ...rule },
      ...exceptions.map((exception) => ({ ...exception })),
    );
  }
  // Preserve authored order so later matching denials still veto exceptions.
  return {
    tail,
    windowsMask: maskIndices?.size
      ? baselineRules.filter((_, index) => maskIndices.has(index))
      : undefined,
  };
}

/**
 * Whether a permission resource pattern covers a same-action declared
 * target (literal or pattern). Mirrors the host matcher for the shapes the
 * plugin emits: slash normalization, `?`, `*`, and trailing ` <space>*`.
 * Containment must hold for every target variant: a trailing ` *` matches
 * both the bare prefix and its subcommands. Host bounding uses this to pick
 * an authoritative cover, so accepting only one variant could widen access.
 */
function resourcePatternCovers(cover: string, target: string): boolean {
  const normalizedCover = cover.replaceAll('\\', '/');
  const normalizedTarget = target.replaceAll('\\', '/');
  const variants = (pattern: string): string[] => {
    if (!pattern.endsWith(' *') || pattern.endsWith(' **')) return [pattern];
    return [pattern.slice(0, -2), pattern];
  };
  return variants(normalizedTarget).every((targetVariant) =>
    variants(normalizedCover).some((coverVariant) =>
      globContains(coverVariant, targetVariant),
    ),
  );
}

/**
 * Whether every value matched by glob `target` is matched by glob `cover`
 * (`*` and `?` wildcards). A cover `?` absorbs one target literal or `?`,
 * never a target `*` (which may span zero or many characters). Sound but
 * conservative: an unprovable containment reports false.
 */
function globContains(cover: string, target: string): boolean {
  const memo = new Map<number, boolean>();
  const covers = (i: number, j: number): boolean => {
    const key = i * (target.length + 1) + j;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let result: boolean;
    if (i === cover.length) result = j === target.length;
    else if (cover[i] === '*')
      result = covers(i + 1, j) || (j < target.length && covers(i, j + 1));
    else if (j === target.length) result = false;
    else if (cover[i] === '?')
      result = target[j] !== '*' && covers(i + 1, j + 1);
    else result = target[j] === cover[i] && covers(i + 1, j + 1);
    memo.set(key, result);
    return result;
  };
  return covers(0, 0);
}

/**
 * Whether two permission patterns may match a common value. Exact when
 * either side is literal; for two patterns it checks only that the literal
 * heads and tails are compatible, which over-approximates overlap. Callers
 * use it only to keep restrictions, so an over-approximation can only make
 * the result stricter, never looser.
 */
function resourcePatternsOverlap(left: string, right: string): boolean {
  const variants = (pattern: string): string[] => {
    const normalized = pattern.replaceAll('\\', '/');
    if (!normalized.endsWith(' *') || normalized.endsWith(' **'))
      return [normalized];
    return [normalized.slice(0, -2), normalized];
  };
  const isPattern = (pattern: string) => /[*?]/.test(pattern);
  return variants(left).some((leftVariant) =>
    variants(right).some((rightVariant) => {
      if (!isPattern(leftVariant))
        return resourcePatternCovers(rightVariant, leftVariant);
      if (!isPattern(rightVariant))
        return resourcePatternCovers(leftVariant, rightVariant);
      const head = (pattern: string) =>
        pattern.slice(0, pattern.search(/[*?]/));
      const tail = (pattern: string) =>
        pattern.slice(
          Math.max(pattern.lastIndexOf('*'), pattern.lastIndexOf('?')) + 1,
        );
      const leftHead = head(leftVariant);
      const rightHead = head(rightVariant);
      const leftTail = tail(leftVariant);
      const rightTail = tail(rightVariant);
      return (
        (leftHead.startsWith(rightHead) || rightHead.startsWith(leftHead)) &&
        (leftTail.endsWith(rightTail) || rightTail.endsWith(leftTail))
      );
    }),
  );
}

const EFFECT_STRICTNESS = { allow: 0, ask: 1, deny: 2 } as const;

function stricterEffect(
  left: V2PermissionRule['effect'],
  right: V2PermissionRule['effect'],
): V2PermissionRule['effect'] {
  return EFFECT_STRICTNESS[left] >= EFFECT_STRICTNESS[right] ? left : right;
}

/**
 * Bound one replayed grant (a declared allow exception) by the host rules
 * across EVERY resource its pattern matches, not just the pattern string.
 *
 * Let `cover` be the last host rule whose action and resource patterns
 * cover the whole grant. For any resource the grant matches, the host's
 * findLast verdict is `cover` or a rule after it (default `ask` when there
 * is no cover). The grant is emitted at meet(grant, cover), followed, in
 * host order and narrowed to the grant's action, by every host rule after
 * `cover` that is a deny for the action, an ask clipped to the grant (kept
 * if within it, narrowed to the grant's pattern if it only overlaps), or an
 * allow whose pattern lies within the grant's pattern (the host's own
 * exceptions to its restrictions inside the grant).
 *
 * Never looser than the host: if the grant is a resource's final match, no
 * host deny/ask after `cover` matches it, so the host verdict is `cover` or
 * an allow. If a re-appended host rule is the final match, any later host
 * deny/ask matching the resource would itself have been re-appended after
 * it, so the host's own last match is that rule or an allow. Never looser
 * than the declared ceiling: a re-appended allow only matches resources
 * inside the grant's pattern, which the declared ceiling already allows.
 *
 * A grant whose action is itself a pattern cannot be narrowed safely, so it
 * folds every overlapping host deny/ask into its own effect instead.
 */
function boundGrantByHost(
  hostRules: readonly V2PermissionRule[],
  grant: V2PermissionRule,
  actionKey: ActionKey,
): V2PermissionRule[] {
  const grantAction = actionKey(grant.action);
  let coverIndex = -1;
  for (let index = hostRules.length - 1; index >= 0; index -= 1) {
    const rule = hostRules[index];
    if (
      resourcePatternCovers(actionKey(rule.action), grantAction) &&
      resourcePatternCovers(rule.resource, grant.resource)
    ) {
      coverIndex = index;
      break;
    }
  }
  let effect = stricterEffect(
    grant.effect,
    coverIndex >= 0 ? hostRules[coverIndex].effect : 'ask',
  );
  const later = hostRules
    .slice(coverIndex + 1)
    .filter((rule) =>
      resourcePatternsOverlap(actionKey(rule.action), grantAction),
    );
  if (/[*?]/.test(grant.action)) {
    for (const rule of later) {
      if (rule.effect === 'allow') continue;
      if (resourcePatternsOverlap(rule.resource, grant.resource))
        effect = stricterEffect(effect, rule.effect);
    }
    return effect === 'deny' ? [] : [{ ...grant, effect }];
  }
  // Within, not merely overlapping: an allow reaching outside the grant
  // would loosen the declared ceiling. The string match below implies set
  // inclusion only when the grant's pattern uses `*` alone as a wildcard.
  const resourceWithinGrant = (resource: string) =>
    !grant.resource.includes('?') &&
    // Every matcher variant of the rule (a trailing ` *` also matches the
    // bare prefix) must fall inside the grant.
    (resource.endsWith(' *') && !resource.endsWith(' **')
      ? [resource.slice(0, -2), resource]
      : [resource]
    ).every((variant) => resourcePatternCovers(grant.resource, variant));
  // Host denies replay as written: they only tighten. Host allows must lie
  // within the grant. Host asks must not reach outside the grant either,
  // where they would override a declared deny: an ask that only overlaps
  // the grant is widened to the grant's own pattern with earlier denies
  // re-asserted (stricter inside the grant, unchanged outside it); one that
  // misses the grant is dropped.
  const tail: V2PermissionRule[] = [];
  const hostDenies: string[] = [];
  for (const rule of later) {
    if (rule.effect === 'deny') {
      if (!hostDenies.includes(rule.resource)) hostDenies.push(rule.resource);
      tail.push({
        action: grant.action,
        resource: rule.resource,
        effect: rule.effect,
      });
    } else if (rule.effect === 'allow') {
      if (
        resourcePatternCovers(actionKey(rule.action), grantAction) &&
        resourceWithinGrant(rule.resource)
      )
        tail.push({
          action: grant.action,
          resource: rule.resource,
          effect: rule.effect,
        });
    } else if (resourceWithinGrant(rule.resource)) {
      tail.push({
        action: grant.action,
        resource: rule.resource,
        effect: rule.effect,
      });
    } else if (resourcePatternsOverlap(rule.resource, grant.resource)) {
      // The overlap is not always expressible as one pattern, so the whole
      // grant drops to ask (deny under a deny cover), and each earlier host
      // deny is re-asserted once so the widened ask cannot reopen a
      // host-denied path. A deny lying wholly inside the ask needs no
      // re-assertion: the host asks for all of it too. Paths in both a
      // re-asserted deny and the ask resolve to deny — stricter than the
      // host's ask, never looser.
      tail.push(
        {
          action: grant.action,
          resource: grant.resource,
          effect: stricterEffect('ask', effect),
        },
        ...hostDenies
          .filter((resource) => !globContains(rule.resource, resource))
          .map((resource) => ({
            action: grant.action,
            resource,
            effect: 'deny' as const,
          })),
      );
    }
  }
  // A denied grant still carries host allow/ask exceptions inside it.
  if (effect === 'deny' && tail.every((rule) => rule.effect === 'deny'))
    return [];
  return [{ ...grant, effect }, ...tail];
}

/**
 * The deny-ceiling tail for one compiled child payload: denies replay
 * verbatim, grants are bounded by the host rules (boundGrantByHost).
 */
function buildChildTail(
  hostRules: readonly V2PermissionRule[],
  denyCeiling: readonly V2PermissionRule[],
  actionKey: ActionKey,
): V2PermissionRule[] {
  return denyCeiling.flatMap((rule) =>
    rule.effect === 'deny'
      ? [{ ...rule }]
      : boundGrantByHost(hostRules, rule, actionKey),
  );
}

function keepLastRules(rules: readonly V2PermissionRule[]): V2PermissionRule[] {
  const seen = new Set<string>();
  // Last-match-wins: removing an earlier copy cannot change any decision.
  return rules
    .toReversed()
    .filter((rule) => {
      const key = JSON.stringify([rule.action, rule.resource, rule.effect]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .reverse();
}

/**
 * Shared permission-finalization tail for one agent: adapts the finalized
 * permission map into the v2 baseline, adds the marketplace read safeguards
 * and the owner-read override, and compiles the native policy against the
 * package ceilings.
 *
 * Write-free and projection-free by design. The caller keeps the policy and
 * child-constraint map writes (keyed by canonical name vs display name), the
 * MCP expansion / marketplace projection that produces `permission`, and the
 * host-rule resolution. `sourcePermission` must be the PRISTINE permission the
 * package ceiling was authored against, never the projected map: the
 * projection carries a `'*': 'deny'` base that would silently rewrite the
 * owner-read effect. Non-marketplace callers pass empty capabilities, which
 * yields no ceilings, no read safeguards, and an unwrapped host rule set.
 */
function finalizeAgentPolicy(input: {
  readonly permission: Record<string, unknown>;
  readonly sourcePermission: Record<string, unknown>;
  readonly tools: readonly string[];
  readonly skillAdmission: SkillAdmission;
  readonly mcps: readonly string[];
  readonly hostRules: readonly V2PermissionRule[];
  readonly packageMetadata: MarketplaceAgentMetadata | undefined;
}): {
  baselineRules: readonly V2PermissionRule[];
  ceilings: PermissionCeilings | undefined;
  policy: ReturnType<typeof compilePermissionPolicy>;
} {
  const {
    permission,
    sourcePermission,
    tools,
    skillAdmission,
    mcps,
    hostRules,
    packageMetadata,
  } = input;
  const baselineRules = adaptPermissions(permission).filter(
    (rule): rule is V2PermissionRule =>
      rule.effect === 'allow' ||
      rule.effect === 'ask' ||
      rule.effect === 'deny',
  );
  const ownerReadRule: V2PermissionRule[] =
    packageMetadata &&
    Object.hasOwn(sourcePermission, 'read') &&
    permissionEffect(sourcePermission, 'read') !== 'allow'
      ? [
          {
            action: 'read',
            resource: '*',
            effect: permissionEffect(sourcePermission, 'read'),
          },
        ]
      : [];
  const baselineBeforeReadSafeguards = ownerReadRule.length
    ? baselineRules.filter((rule) => rule.action !== 'read')
    : baselineRules;
  const ceilings = packageMetadata
    ? marketplacePermissionCeilings(tools, skillAdmission, mcps)
    : undefined;
  return {
    baselineRules,
    ceilings,
    policy: compilePermissionPolicy({
      baselineRules: [
        // Marketplace policies open with the conservative external_directory
        // guard floor.
        ...(ceilings ? EXTERNAL_DIRECTORY_GUARD_FLOOR : []),
        ...baselineBeforeReadSafeguards,
        ...marketplaceReadSafeguards(tools),
        ...ownerReadRule,
      ],
      // Keep host exceptions intact; the native policy compiler intersects
      // both axes with the package ceiling before applying them.
      hostRules,
      ...(ceilings ? { ceilings } : {}),
    }),
  };
}

function appendMarketplaceRouting(
  config: Record<string, unknown>,
  definitions: readonly AgentDefinition[],
  metadata: ReadonlyMap<string, MarketplaceAgentMetadata>,
  agentName = 'orchestrator',
): void {
  const routes = [...metadata.values()]
    .sort((left, right) => compareText(left.packageId, right.packageId))
    .map((entry) => {
      const definition = definitions.find(
        (candidate) => candidate.name === entry.runtimeName,
      );
      const runtimeName = definition?.displayName
        ? normalizeAgentName(definition.displayName)
        : entry.runtimeName;
      return `- @${runtimeName}`;
    });
  if (routes.length === 0) return;
  const target = ownValue(config, agentName);
  if (!target || typeof target !== 'object') return;
  const promptConfig = target as Record<string, unknown>;
  if (typeof promptConfig.prompt !== 'string') return;
  const block = `<Marketplace agents>\n\n${routes.join('\n\n')}\n\n</Marketplace agents>`;
  if (promptConfig.prompt.includes(block)) return;
  promptConfig.prompt = `${promptConfig.prompt}\n\n${block}`;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function resolvedPreset(runtime: RuntimeConfig) {
  // File presets already participate in RuntimeConfig.agents() and the
  // definitions. Only an explicit runtime selection is reapplied after host
  // merging, matching the historic config-hook precedence.
  const name = runtime.getRuntimePreset();
  if (!name || !runtime.plugin?.presets) return undefined;
  try {
    return resolvePreset(name, runtime.plugin.presets);
  } catch {
    return undefined;
  }
}

function presetForAgent(
  preset: ReturnType<typeof resolvePreset> | undefined,
  name: string,
) {
  if (!preset) return undefined;
  return lookupWithAliases(preset, name);
}

/**
 * Pass-local mirror of `RuntimeConfig.combinedModelInheritanceSource` over a
 * hoisted merged-override record: the `inheritModelFrom` source of an agent
 * whose configured model is a non-empty array chain, or undefined when its
 * model is fully static. The runtime getter stays authoritative everywhere
 * else; the registry's per-definition projection reads the pass-hoisted
 * record so `agents()` is not re-derived once per agent.
 */
function combinedModelInheritanceSource(
  overrides: Record<string, AgentOverrideConfig>,
  name: string,
): 'session' | 'orchestrator' | undefined {
  const override = lookupWithAliases(overrides, name);
  if (
    !Array.isArray(override?.model) ||
    override.model.length === 0 ||
    override.inheritModelFrom === undefined
  ) {
    return undefined;
  }
  return override.inheritModelFrom;
}

function followsSessionWithoutScalar(
  override: AgentOverrideConfig | undefined,
): boolean {
  return (
    usesSelectedModel(override?.model) ||
    (override?.inheritModelFrom === 'session' &&
      (override.model === undefined || Array.isArray(override.model)))
  );
}

function mcpPermissionKey(mcpName: string): string {
  return `${mcpName.replace(/[^a-zA-Z0-9_-]/g, '_')}_*`;
}

/** Project the selected MCPs as native namespace permissions. Explicit rules
 * are preserved; the host's ordered native rules still apply last. */
function applyMcpSelection(
  permission: Record<string, unknown>,
  requested: readonly string[],
  available: readonly string[],
  selectable: readonly string[],
  options: { readonly explicit: boolean; readonly actionKey: ActionKey },
): Record<string, unknown> {
  const allowed = new Set(parseList(requested, selectable));
  const { actionKey, explicit } = options;
  const authoredKeys = new Set(
    Object.getOwnPropertyNames(permission).map(actionKey),
  );
  const defaults = Object.fromEntries(
    available.flatMap((name) => {
      const key = mcpPermissionKey(name);
      if (authoredKeys.has(actionKey(key))) return [];
      return [[key, allowed.has(name) ? 'allow' : 'deny']];
    }),
  );
  return explicit
    ? { ...permission, ...defaults }
    : { ...defaults, ...permission };
}

function narrowCapabilities(
  ceiling: readonly string[],
  requested: readonly string[],
): string[] {
  const allowed = new Set(parseList(requested, ceiling));
  return ceiling.filter((name) => allowed.has(name));
}

function effectiveScalars(config: Record<string, unknown>): {
  model?: string;
  variant?: string;
} {
  const model = typeof config.model === 'string' ? config.model : undefined;
  const variant =
    typeof config.variant === 'string' ? config.variant : undefined;
  return {
    ...(model ? { model } : {}),
    ...(variant ? { variant } : {}),
  };
}

/** Finalize existing agents from the actual, pre-mutation host config. */
export function buildResolvedAgentRegistry(
  runtime: RuntimeConfig,
  options: RegistryBuildOptions,
): ResolvedAgentRegistry {
  assertSkillPolicyConfig(options.hostSnapshot, 'host registry configuration');
  for (const rules of Object.values(options.nativePermissionsByAgent ?? {}))
    assertSkillRules(rules, 'native agent permissions');
  const host = clone(options.hostSnapshot);
  const nativeRules = clone(options.nativePermissionsByAgent ?? {});
  // Populated when marketplace agents are constructed (before line-order
  // declarations below); owner overrides rewrite `_modelArray` on the
  // admitted definitions afterwards, so this pre-override snapshot is the
  // only copy of each package's own chain.
  const marketplaceManifestChains: Record<
    string,
    readonly { id: string; variant?: string }[]
  > = {};
  const marketplaceInferenceBase: Record<
    string,
    ResolvedAgentRegistry['marketplaceInferenceBase'][string]
  > = {};

  const pluginMcps = clone(options.pluginMcps ?? {});
  // Pass-local derived inputs: the merged plugin-layer overrides and the
  // configured model arrays are pure derivations of the frozen plugin config
  // that cannot change during a single build, so every projection below
  // reads these hoisted copies instead of re-deriving per agent. The
  // marketplace-defaults flavor (`agents(marketplaceSkillDefaults)`) stays a
  // separate derivation for package capability folds.
  const runtimeAgentOverrides = runtime.agentProjection().agents;
  const modelArrays = runtime.modelArrays;
  let definitions = options.definitions
    ? clone(options.definitions)
    : createAgents(runtime, {
        projectDirectory: options.projectDirectory,
      });
  for (const definition of definitions) {
    const hostDisplayName = ownValue(host.agent, definition.name)?.displayName;
    if (typeof hostDisplayName === 'string') {
      definition.displayName = hostDisplayName;
    }
  }
  const marketplaceMetadata = new Map<string, MarketplaceAgentMetadata>();
  let marketplaceProjection: EffectiveAgentProjection | undefined;
  let marketplacePackages: MarketplaceLivePackage[] = [];
  let marketplaceRequiredDependencies: MarketplaceDependencyRequirements[] = [];
  if (options.marketplace?.selectedPackageIds.length) {
    const customOwnerNames = new Set(runtime.customAgentNames);
    const reservedAgentNames = new Set<string>([
      ...Object.keys(AGENT_ALIASES),
      ...Object.values(AGENT_ALIASES),
      ...definitions.flatMap((definition) => [
        ...(customOwnerNames.has(definition.name)
          ? []
          : [
              definition.name,
              ...(definition.displayName ? [definition.displayName] : []),
            ]),
      ]),
      ...Object.keys(runtime.acpAgents),
    ]);
    const mcpNames = new Set([
      ...Object.entries(host.mcp ?? {})
        .filter(([, config]) => isMcpEnabled(config))
        .map(([name]) => name),
      ...Object.keys(pluginMcps),
    ]);
    const plan =
      options.marketplace.implementation.resolveMarketplaceActivation({
        selectedPackageIds: options.marketplace.selectedPackageIds,
        store: options.marketplace.store,
        pluginVersion: options.marketplace.pluginVersion,
        availableSkillNames: options.marketplace.availableSkillNames,
        availableMcpNames: [...mcpNames],
        disabledSkillNames: runtime.disabledSkills,
        disabledMcpNames: runtime.disabledMcps,
        reservedAgentNames,
      });
    marketplaceRequiredDependencies = plan.agents.map((admission) => ({
      packageId: admission.packageId,
      skills: [...admission.requiredSkills],
      mcps: [...admission.requiredMcps],
    }));
    marketplacePackages = plan.agents.map((admission) => ({
      id: admission.packageId,
      runtimeName: admission.agentName,
      version: admission.version,
      digest: admission.digest,
      configFingerprint: '',
    }));
    const constructed =
      options.marketplace.implementation.createMarketplaceAgentDefinitions(
        plan,
      );
    const marketplaceSkillDefaults = Object.fromEntries(
      constructed.metadata.map((metadata) => [
        metadata.runtimeName,
        metadata.capabilities.skills,
      ]),
    );
    const packageProjection = runtime.agentProjection(marketplaceSkillDefaults);
    marketplaceProjection = packageProjection;
    const admittedNames = new Set(
      constructed.agents.map((agent) => agent.name),
    );
    // A config key matching an admitted marketplace agent is an owner
    // override; the package definition replaces the custom one, so
    // `primary` cannot apply (marketplace agents are never primary, #1591).
    const ownerAgents = runtime.agentProjection().agents;
    for (const name of admittedNames) {
      if (
        customOwnerNames.has(name) &&
        ownerAgents[name]?.primary !== undefined
      ) {
        console.warn(
          `[oh-my-opencode-slim] agents.${name}.primary is ignored: '${name}' is a marketplace agent and marketplace agents cannot be primary.`,
        );
      }
    }
    // Snapshot the manifest chains BEFORE owner overrides rewrite
    // `_modelArray` on the admitted definitions (see
    // applyMarketplaceOwnerOverride) — the merged modelCandidates cannot
    // serve a refresh that removes an override.
    const sessionInherited = new Set(
      plan.agents
        .filter(({ manifest }) => manifest.model.source === 'session')
        .map(({ agentName }) => agentName),
    );
    const modelSources = new Map(
      plan.agents.flatMap(({ agentName, manifest }) => {
        const source =
          manifest.model.source === 'orchestrator'
            ? 'orchestrator'
            : manifest.model.source === 'builtin'
              ? manifest.extends?.builtin
              : undefined;
        return source ? [[agentName, source] as const] : [];
      }),
    );
    for (const sourceAgent of constructed.agents) {
      const config = sourceAgent.config;
      marketplaceInferenceBase[sourceAgent.name] = {
        ...(modelSources.has(sourceAgent.name)
          ? { modelFrom: modelSources.get(sourceAgent.name) }
          : {}),
        ...(typeof config.model === 'string' ? { model: config.model } : {}),
        ...(typeof config.variant === 'string'
          ? { variant: config.variant }
          : {}),
        ...(typeof config.temperature === 'number'
          ? { temperature: config.temperature }
          : {}),
        ...(config.options ? { options: clone(config.options) } : {}),
        ...(sessionInherited.has(sourceAgent.name)
          ? { inheritModelFrom: 'session' as const }
          : {}),
      };
      const manifest = sourceAgent._modelArray;
      marketplaceManifestChains[sourceAgent.name] = (manifest ?? []).map(
        (entry) => (typeof entry === 'string' ? { id: entry } : { ...entry }),
      );
    }
    const marketplaceAgents = constructed.agents.map((sourceAgent) => {
      const agent = clone(sourceAgent);
      const owner = ownValue(packageProjection.agents, agent.name);
      const hostOwner = ownValue(host.agent, agent.name);
      const displayName =
        (typeof hostOwner?.displayName === 'string'
          ? hostOwner.displayName
          : undefined) ??
        (typeof owner?.displayName === 'string'
          ? owner.displayName
          : undefined);
      applyMarketplaceOwnerOverride(agent, owner);
      const prompts = loadAgentPrompt(agent.name, {
        preset: runtime.preset,
        projectDirectory: options.projectDirectory,
      });
      agent.config.prompt = resolvePrompt(
        agent.name,
        owner?.prompt,
        prompts.prompt,
        sourceAgent.config.prompt ?? '',
        prompts.appendPrompt,
      );
      if (displayName) agent.displayName = displayName;
      return agent;
    });
    const reservedIdentityEntries: Array<{ name: string; owner?: string }> = [
      ...[...Object.keys(AGENT_ALIASES), ...Object.values(AGENT_ALIASES)].map(
        (name) => ({ name }),
      ),
      ...definitions.flatMap((definition) => [
        {
          name: definition.name,
          owner: customOwnerNames.has(definition.name)
            ? definition.name
            : undefined,
        },
        ...(definition.displayName
          ? [
              {
                name: definition.displayName,
                owner: definition.name,
              },
            ]
          : []),
      ]),
      ...Object.keys(runtime.acpAgents).map((name) => ({ name })),
      ...Object.entries(host.agent ?? {}).flatMap(([name, config]) => {
        // Only the actual configured custom-agent key establishes package
        // ownership. A displayName collision never transfers ownership to a
        // different host key (e.g. host key `PackageAlias`).
        const owner = customOwnerNames.has(name) ? name : undefined;
        return [
          { name, owner },
          ...(typeof config.displayName === 'string'
            ? [{ name: config.displayName, owner }]
            : []),
        ];
      }),
    ];
    const reservedIdentities = reservedIdentityEntries.map(
      ({ name, owner }) => ({
        name: normalizeAgentName(name).toLowerCase(),
        owner,
      }),
    );
    const packageIdentities = new Set<string>();
    for (const agent of marketplaceAgents) {
      const identities = [agent.name, agent.displayName]
        .filter((name): name is string => Boolean(name))
        .map((name) => normalizeAgentName(name).toLowerCase());
      for (const identity of identities) {
        if (
          reservedIdentities.some(
            (reserved) =>
              reserved.name === identity && reserved.owner !== agent.name,
          ) ||
          packageIdentities.has(identity)
        ) {
          throw new Error(
            `Marketplace agent identity '${identity}' collides with a reserved agent identity`,
          );
        }
      }
      identities.forEach((identity) => {
        packageIdentities.add(identity);
      });
    }
    constructed.metadata.forEach((metadata) => {
      marketplaceMetadata.set(metadata.runtimeName, {
        ...metadata,
        capabilities: {
          ...metadata.capabilities,
          mcps: metadata.capabilities.mcps.filter((name) => mcpNames.has(name)),
        },
      });
    });
    definitions = [
      ...definitions.filter(
        (definition) =>
          !(
            customOwnerNames.has(definition.name) &&
            admittedNames.has(definition.name)
          ),
      ),
      ...marketplaceAgents,
    ];
  }
  const baseline = getAgentConfigsFromDefinitions(definitions);
  const sdk = clone(baseline) as Record<
    string,
    SDKAgentConfig & Record<string, unknown>
  >;
  const candidateMap: Record<string, { id: string; variant?: string }[]> = {};
  const effective: Record<string, { model?: string; variant?: string }> = {};
  const tuiModels: Record<string, string> = {};
  const tuiVariants: Record<string, string> = {};
  const identities: Record<string, string> = {};
  const policyMap: Record<
    string,
    ReturnType<typeof compilePermissionPolicy>
  > = {};
  const childPolicyConstraints: Record<string, PermissionCeilings | undefined> =
    {};
  const childDenyCeilings: Record<
    string,
    {
      tail: readonly V2PermissionRule[];
      windowsMask?: readonly V2PermissionRule[];
    }
  > = {};
  const windows = (options.platform ?? process.platform) === 'win32';
  const ordinaryActionKey = windows ? foldAsciiActionKey : exactActionKey;

  // User/host entries win over plugin-injected built-ins on a key
  // collision (issue #1290).
  const mcpConfig = { ...pluginMcps, ...(host.mcp ?? {}) };
  const availableMcpNames = Object.keys(mcpConfig);
  const disabledMcps = new Set(runtime.disabledMcps);
  const selectableMcpNames = availableMcpNames.filter(
    (name) => isMcpEnabled(mcpConfig[name]) && !disabledMcps.has(name),
  );
  const selectableMcpSet = new Set(selectableMcpNames);
  const recordPolicy = (
    key: string,
    result: ReturnType<typeof finalizeAgentPolicy>,
  ) => {
    policyMap[key] = result.policy;
    childPolicyConstraints[key] = result.ceilings;
    const baseline = result.ceilings
      ? result.baselineRules.filter((rule) => rule.action !== 'skill')
      : result.baselineRules;
    const { tail, windowsMask } = denyCeilingTail(
      baseline,
      result.ceilings ? exactActionKey : ordinaryActionKey,
      windows && !result.ceilings,
    );
    // Marketplace directory guards and Skill admission are already applied
    // by the native cap compiler. Do not replace the host's guard decisions.
    childDenyCeilings[key] = {
      tail: result.ceilings
        ? tail.filter((rule) => rule.action !== 'external_directory')
        : tail,
      windowsMask,
    };
  };
  const selectableMcpNamespaces =
    marketplaceMetadata.size > 0
      ? new Map(
          selectableMcpNames.map((name) => [
            name,
            name.replace(/[^a-zA-Z0-9_-]/g, '_'),
          ]),
        )
      : undefined;
  const projection = marketplaceProjection ?? runtime.agentProjection();
  const configuredAgents = projection.agents;
  const preset = resolvedPreset(runtime);
  const overrideFor = (name: string) =>
    lookupWithAliases(configuredAgents, name);
  const hostEntries = host.agent ?? {};
  const finalAgentConfig: Record<string, unknown> = clone(hostEntries);

  for (const definition of definitions) {
    const name = definition.name;
    const displayName = definition.displayName
      ? normalizeAgentName(definition.displayName)
      : name;
    // Host-config boundary: resolve host overrides by canonical name,
    // explicit displayName, then pre-rename plugin names (e.g. host
    // `agent.librarian` feeds the merged `explorer`). Host-native alias
    // namespaces (e.g. host `explore`) belong to the host's native agent
    // namespace and must never map onto the plugin agent. Plugin-own alias
    // support (runtime overrides, presets, identity mirroring) is handled
    // separately.
    const hostEntry =
      ownValue(hostEntries, name) ??
      ownValue(hostEntries, displayName) ??
      hostLegacyAgent(hostEntries, name);
    let entry = ownValue(sdk, name) as
      | (SDKAgentConfig & Record<string, unknown>)
      | undefined;
    if (!entry) throw new Error(`Missing SDK projection for agent '${name}'`);
    const configuredScalarModel =
      typeof entry.model === 'string' ? entry.model : undefined;
    const configuredScalarVariant =
      typeof entry.variant === 'string' ? entry.variant : undefined;
    if (hostEntry) {
      const factoryPermission = entry.permission;
      Object.assign(entry, clone(hostEntry));
      entry.permission = mergeTaskStance(entry.permission, factoryPermission);
    }

    const configured =
      ownValue(modelArrays, name) ?? definition._modelArray ?? [];
    if (configured.length === 0 && configuredScalarModel) {
      candidateMap[name] = [
        {
          id: configuredScalarModel,
          ...(configuredScalarVariant
            ? { variant: configuredScalarVariant }
            : {}),
        },
      ];
    } else candidateMap[name] = clone(configured);
    const hostModel =
      typeof hostEntry?.model === 'string' ? hostEntry.model : undefined;
    if (
      hostModel &&
      configured[0]?.id &&
      hostModel !== configured[0].id &&
      combinedModelInheritanceSource(runtimeAgentOverrides, name) === undefined
    ) {
      options.onHostModelSelected?.(name);
    }
    const override = presetForAgent(preset, name);
    entry = resolveAgentInference(
      entry,
      configured,
      override && clone(override),
    );
    const packageMetadata = marketplaceMetadata.get(name);
    if (packageMetadata?.modelPolicy.source === 'orchestrator') {
      const orchestratorDefinition = definitions.find(
        (candidate) => candidate.name === 'orchestrator',
      );
      const visibleName = orchestratorDefinition?.displayName
        ? normalizeAgentName(orchestratorDefinition.displayName)
        : 'orchestrator';
      const orchestratorConfig =
        (ownValue(hostEntries, visibleName) as
          | Record<string, unknown>
          | undefined) ??
        (finalAgentConfig.orchestrator as Record<string, unknown> | undefined);
      const canonicalOrchestrator = finalAgentConfig.orchestrator as
        | Record<string, unknown>
        | undefined;
      if (typeof entry.model !== 'string') {
        if (typeof orchestratorConfig?.model === 'string') {
          entry.model = orchestratorConfig.model;
        } else if (typeof canonicalOrchestrator?.model === 'string') {
          entry.model = canonicalOrchestrator.model;
        } else if (candidateMap.orchestrator?.[0]) {
          entry.model = candidateMap.orchestrator[0].id;
        }
      }
      if (
        typeof entry.variant !== 'string' &&
        typeof orchestratorConfig?.variant === 'string'
      ) {
        entry.variant = orchestratorConfig.variant;
      } else if (
        typeof entry.variant !== 'string' &&
        typeof canonicalOrchestrator?.variant === 'string'
      ) {
        entry.variant = canonicalOrchestrator.variant;
      } else if (
        typeof entry.variant !== 'string' &&
        candidateMap.orchestrator?.[0]?.variant
      ) {
        entry.variant = candidateMap.orchestrator[0].variant;
      }
      if (typeof entry.model !== 'string') {
        delete entry.model;
        delete entry.variant;
      }
    } else if (packageMetadata?.modelPolicy.source === 'builtin') {
      if (!packageMetadata.extension) {
        throw new Error(
          `Marketplace agent '${name}' declares builtin model policy without a builtin role`,
        );
      }
      const roleName = packageMetadata.extension.builtin;
      const roleConfig = ownValue(finalAgentConfig, roleName) as
        | Record<string, unknown>
        | undefined;
      const roleDefinition = definitions.find(
        (candidate) => candidate.name === roleName,
      );
      const roleVisibleName = roleDefinition?.displayName
        ? normalizeAgentName(roleDefinition.displayName)
        : roleName;
      const visibleRoleConfig = ownValue(hostEntries, roleVisibleName) as
        | Record<string, unknown>
        | undefined;
      if (typeof entry.model !== 'string') {
        if (typeof visibleRoleConfig?.model === 'string') {
          entry.model = visibleRoleConfig.model;
        } else if (typeof roleConfig?.model === 'string')
          entry.model = roleConfig.model;
        else if (ownValue(candidateMap, roleName)?.[0]) {
          entry.model = ownValue(candidateMap, roleName)?.[0].id;
        }
      }
      const roleVariant =
        typeof visibleRoleConfig?.variant === 'string'
          ? visibleRoleConfig.variant
          : typeof roleConfig?.variant === 'string'
            ? roleConfig.variant
            : ownValue(candidateMap, roleName)?.[0]?.variant;
      if (
        typeof entry.variant !== 'string' &&
        typeof roleVariant === 'string'
      ) {
        entry.variant = roleVariant;
      }
      if (typeof entry.model !== 'string') {
        delete entry.model;
        delete entry.variant;
      }
    }
    finalAgentConfig[name] = entry;
  }

  appendMarketplaceRouting(finalAgentConfig, definitions, marketplaceMetadata);

  applyModelInheritanceToConfig(
    finalAgentConfig,
    runtime,
    runtimeAgentOverrides,
  );

  for (const definition of definitions) {
    const name = definition.name;
    const displayName = definition.displayName
      ? normalizeAgentName(definition.displayName)
      : name;
    const entry = ownValue(finalAgentConfig, name) as Record<string, unknown>;
    const modelOverride = overrideFor(name);
    const followsSession = followsSessionWithoutScalar(modelOverride);
    if (followsSession) {
      if (!modelOverride?.variant) delete entry.variant;
      else if (usesSelectedModel(modelOverride.model))
        entry.variant = modelOverride.variant;
    }
    if (name === 'council' && typeof entry.prompt === 'string')
      entry.prompt = ensureCouncilCompactionException(entry.prompt);
    const scalars = effectiveScalars(entry);
    effective[name] = scalars;
    const displayModel = followsSession
      ? undefined
      : ((typeof entry.model === 'string' ? entry.model : undefined) ??
        ownValue(candidateMap, name)?.[0]?.id ??
        (typeof definition.config.model === 'string'
          ? definition.config.model
          : undefined));
    tuiModels[name] = displayModel ?? 'default';
    if (scalars.variant) tuiVariants[name] = scalars.variant;
    identities[name] = displayName;
  }

  applyOrchestratorModelConfig({
    agents: finalAgentConfig,
    enabled: runtime.stripOrchestratorModel,
    presets: runtime.plugin?.presets,
    configPreset: runtime.preset,
    runtimePreset: runtime.getRuntimePreset(),
  });
  for (const definition of definitions) {
    const finalized = ownValue(finalAgentConfig, definition.name);
    if (finalized) {
      sdk[definition.name] = clone(finalized) as SDKAgentConfig &
        Record<string, unknown>;
    }
  }

  for (const definition of definitions) {
    const name = definition.name;
    const finalEntry = ownValue(finalAgentConfig, name) as Record<
      string,
      unknown
    >;
    const packageMetadata = marketplaceMetadata.get(name);
    let permission = normalizePermission(finalEntry.permission);
    const sourcePermission = clone(permission);
    if (!packageMetadata) {
      const role = name.startsWith('councillor-') ? 'councillor' : name;
      const configuredMcps =
        lookupWithAliases(configuredAgents, name)?.mcps ??
        lookupWithAliases(configuredAgents, role)?.mcps;
      const requestedMcps = Array.isArray(finalEntry.mcps)
        ? (finalEntry.mcps as string[])
        : getAgentMcpList(name, runtime, configuredAgents);
      permission = applyMcpSelection(
        permission,
        requestedMcps,
        availableMcpNames,
        selectableMcpNames,
        {
          explicit:
            configuredMcps !== undefined || Array.isArray(finalEntry.mcps),
          actionKey: ordinaryActionKey,
        },
      );
      if (configuredMcps !== undefined) finalEntry.mcps = requestedMcps;
    }
    // Finalized package capabilities (empty for non-marketplace agents); they
    // feed the marketplace metadata, the projected permission map, and the
    // policy ceilings below.
    let packageTools: readonly string[] = [];
    let packageSkills: readonly string[] = [];
    let packageSkillAdmission: SkillAdmission = {};
    let packageMcps: readonly string[] = [];
    if (packageMetadata) {
      const requestedTools = finalEntry.tools as
        | Record<string, boolean>
        | undefined;
      packageTools = packageMetadata.capabilities.tools.filter(
        (tool) => requestedTools?.[tool] !== false,
      );
      packageSkillAdmission = ownValue(projection.skillAdmission, name) ?? {};
      packageSkills = Object.entries(packageSkillAdmission)
        .filter(([key, effect]) => key !== '*' || effect === 'allow')
        .map(([key, effect]) => (effect === 'allow' ? key : `!${key}`));
      const requestedMcps =
        ownValue(configuredAgents, name)?.mcps ??
        packageMetadata.capabilities.mcps;
      const requestedAllow = new Set(splitListFilter(requestedMcps).allow);
      packageMcps = parseList(requestedMcps, selectableMcpNames).filter(
        // A `*` expansion must not brick the registry over an MCP the user
        // never named: drop wildcard-only picks with ambiguous namespaces
        // (fail closed). Explicitly named ones still throw below.
        (mcp) =>
          requestedAllow.has(mcp) ||
          ambiguousMcpNamespaces(
            [mcp],
            selectableMcpSet,
            selectableMcpNamespaces,
          ).length === 0,
      );
      const displayHostName = definition.displayName
        ? normalizeAgentName(definition.displayName)
        : name;
      const hostMcps =
        ownValue(hostEntries, name)?.mcps ??
        ownValue(hostEntries, displayHostName)?.mcps;
      if (Array.isArray(hostMcps)) {
        packageMcps = narrowCapabilities(packageMcps, hostMcps as string[]);
      }
      const ambiguous = ambiguousMcpNamespaces(
        packageMcps,
        selectableMcpSet,
        selectableMcpNamespaces,
      );
      if (ambiguous.length > 0) {
        throw new Error(
          `Marketplace agent '${name}' has ambiguous MCP namespaces: ` +
            ambiguous.join(', '),
        );
      }
      marketplaceMetadata.set(name, {
        ...packageMetadata,
        capabilities: {
          ...packageMetadata.capabilities,
          tools: packageTools,
          skills: packageSkills,
          mcps: packageMcps,
        },
      });
      finalEntry.tools = Object.fromEntries(
        packageTools.map((tool) => [tool, true]),
      );
      const hostPermission = normalizePermission(
        (
          ownValue(hostEntries, name) ??
          ownValue(hostEntries, displayHostName) ??
          hostLegacyAgent(hostEntries, name)
        )?.permission,
      );
      const ownerPermission = ownValue(configuredAgents, name)?.permission;
      const projected = projectMarketplacePermission(
        {
          ...sourcePermission,
          skill:
            hostPermission.skill ??
            hostPermission['*'] ??
            (typeof ownerPermission === 'string'
              ? ownerPermission
              : projection.skillPermissions[name]),
        },
        packageTools,
        {
          admission: packageSkillAdmission,
          permissions: projection.skillPermissions[name],
        },
        packageMcps,
        availableMcpNames,
      );
      permission = projected;
    }
    finalEntry.permission = permission;
    const visibleNativeRules = definition.displayName
      ? Object.entries(nativeRules).find(
          ([agentName]) =>
            normalizeAgentName(agentName).toLowerCase() ===
            normalizeAgentName(definition.displayName as string).toLowerCase(),
        )?.[1]
      : undefined;
    // Same host-config boundary as above: host native rules keyed by a
    // legacy alias (e.g. `explore`) must not apply to the plugin agent.
    const hostRuleSet = ownValue(nativeRules, name) ?? visibleNativeRules ?? [];
    recordPolicy(
      name,
      finalizeAgentPolicy({
        permission,
        sourcePermission,
        tools: packageTools,
        skillAdmission: packageSkillAdmission,
        mcps: packageMcps,
        hostRules: hostRuleSet,
        packageMetadata,
      }),
    );
    finalAgentConfig[name] = clone(finalEntry);
    sdk[name] = clone(finalEntry) as SDKAgentConfig & Record<string, unknown>;
  }

  for (const [alias, canonical] of Object.entries(AGENT_ALIASES)) {
    if (!ownValue(finalAgentConfig, canonical)) continue;
    identities[alias] = ownValue(identities, canonical) ?? canonical;
    candidateMap[alias] = clone(ownValue(candidateMap, canonical) ?? []);
    effective[alias] = clone(ownValue(effective, canonical) ?? {});
    const canonicalPolicy = ownValue(policyMap, canonical);
    if (canonicalPolicy) policyMap[alias] = canonicalPolicy;
    if (Object.hasOwn(childPolicyConstraints, canonical))
      childPolicyConstraints[alias] = childPolicyConstraints[canonical];
    const denyCeiling = ownValue(childDenyCeilings, canonical);
    if (denyCeiling) childDenyCeilings[alias] = denyCeiling;
  }
  for (const definition of definitions) {
    const display = ownValue(identities, definition.name);
    if (display && display !== definition.name) {
      const canonicalConfig = ownValue(
        finalAgentConfig,
        definition.name,
      ) as Record<string, unknown>;
      const aliasHost = ownValue(hostEntries, display);
      identities[display] = display;
      const visibleConfig: Record<string, unknown> = {
        ...clone(canonicalConfig),
        ...(aliasHost ? clone(aliasHost) : {}),
        permission: {
          ...normalizePermission(canonicalConfig.permission),
          ...normalizePermission(aliasHost?.permission),
        },
      };
      const modelOverride = overrideFor(definition.name);
      if (followsSessionWithoutScalar(modelOverride)) {
        delete visibleConfig.model;
        if (!modelOverride?.variant) delete visibleConfig.variant;
        else if (usesSelectedModel(modelOverride.model)) {
          visibleConfig.variant = modelOverride.variant;
        }
      }
      if (!aliasHost || !('hidden' in aliasHost)) delete visibleConfig.hidden;
      if (
        definition.name === 'council' &&
        typeof visibleConfig.prompt === 'string'
      ) {
        visibleConfig.prompt = ensureCouncilCompactionException(
          visibleConfig.prompt,
        );
      }
      let visiblePermission = normalizePermission(visibleConfig.permission);
      const packageMetadata = marketplaceMetadata.get(definition.name);
      const sourceVisiblePermission = {
        ...normalizePermission(
          ownValue(hostEntries, definition.name)?.permission ??
            ownValue(
              hostEntries,
              ownValue(identities, definition.name) ?? definition.name,
            )?.permission ??
            definition.config.permission,
        ),
        ...normalizePermission(aliasHost?.permission),
      };
      const visibleTools = packageMetadata
        ? packageMetadata.capabilities.tools.filter(
            (tool) =>
              (visibleConfig.tools as Record<string, boolean> | undefined)?.[
                tool
              ] !== false,
          )
        : [];
      const visibleSkills = packageMetadata
        ? packageMetadata.capabilities.skills
        : [];
      const cappedMcps = packageMetadata
        ? packageMetadata.capabilities.mcps
        : [];
      if (!packageMetadata && Array.isArray(aliasHost?.mcps)) {
        visiblePermission = applyMcpSelection(
          sourceVisiblePermission,
          aliasHost.mcps as string[],
          availableMcpNames,
          selectableMcpNames,
          { explicit: true, actionKey: ordinaryActionKey },
        );
      }
      if (packageMetadata) {
        marketplaceMetadata.set(definition.name, {
          ...packageMetadata,
          capabilities: {
            ...packageMetadata.capabilities,
            tools: visibleTools,
            skills: visibleSkills,
            mcps: cappedMcps,
          },
        });
        visibleConfig.tools = Object.fromEntries(
          visibleTools.map((tool) => [tool, true]),
        );
        visiblePermission = projectMarketplacePermission(
          visiblePermission,
          visibleTools,
          {
            admission: projection.skillAdmission[definition.name],
            permissions: projection.skillPermissions[definition.name],
          },
          cappedMcps,
          availableMcpNames,
        );
      }
      visibleConfig.permission = visiblePermission;
      finalAgentConfig[display] = visibleConfig;
      sdk[display] = clone(visibleConfig) as SDKAgentConfig &
        Record<string, unknown>;
      if (!aliasHost || !('hidden' in aliasHost)) {
        delete (sdk[display] as Record<string, unknown>).hidden;
      }
      candidateMap[display] = clone(
        ownValue(candidateMap, definition.name) ?? [],
      );
      effective[display] = effectiveScalars(visibleConfig);
      const visibleRules =
        ownValue(nativeRules, display) ??
        ownValue(nativeRules, definition.name) ??
        [];
      recordPolicy(
        display,
        finalizeAgentPolicy({
          permission: visiblePermission,
          sourcePermission: sourceVisiblePermission,
          tools: visibleTools,
          skillAdmission: packageMetadata
            ? projection.skillAdmission[definition.name]
            : {},
          mcps: cappedMcps,
          hostRules: visibleRules,
          packageMetadata,
        }),
      );
      if (definition.name === 'orchestrator') {
        appendMarketplaceRouting(
          { orchestrator: visibleConfig },
          definitions,
          marketplaceMetadata,
        );
      }
    }
  }

  const ownedSdk = freeze(clone(sdk));
  const frozenFinal = freeze(clone(finalAgentConfig));
  const frozenCandidates = freeze(clone(candidateMap));
  const frozenEffective = freeze(clone(effective));
  const frozenTuiModels = freeze(clone(tuiModels));
  const frozenTuiVariants = freeze(clone(tuiVariants));
  const frozenIdentities = freeze(clone(identities));
  const frozenPolicies = Object.freeze({ ...policyMap });
  const frozenChildConstraints = freeze(clone(childPolicyConstraints));
  const frozenChildDenyCeilings = freeze(clone(childDenyCeilings));
  const frozenMcps = freeze(clone(mcpConfig));
  const frozenPluginMcps = freeze(clone(pluginMcps));
  const managedAgentConfig: Record<string, unknown> = {};
  for (const definition of definitions) {
    const display = ownValue(identities, definition.name) ?? definition.name;
    for (const key of new Set([definition.name, display])) {
      const entry = ownValue(finalAgentConfig, key);
      if (entry !== undefined) {
        managedAgentConfig[key] = clone(entry);
      }
    }
  }
  const frozenManagedAgents = freeze(managedAgentConfig);
  const frozenMarketplacePackages = marketplacePackages.map((item) => {
    const visibleName = ownValue(identities, item.runtimeName);
    return {
      ...item,
      configFingerprint: marketplaceConfigFingerprint({
        id: item.id,
        runtimeName: item.runtimeName,
        identity: visibleName,
        canonicalConfig: ownValue(finalAgentConfig, item.runtimeName),
        visibleConfig:
          visibleName && visibleName !== item.runtimeName
            ? ownValue(finalAgentConfig, visibleName)
            : undefined,
        canonicalPolicy: ownValue(policyMap, item.runtimeName),
        visiblePolicy:
          visibleName && visibleName !== item.runtimeName
            ? ownValue(policyMap, visibleName)
            : undefined,
        canonicalModelCandidates: ownValue(candidateMap, item.runtimeName),
        visibleModelCandidates:
          visibleName && visibleName !== item.runtimeName
            ? ownValue(candidateMap, visibleName)
            : undefined,
      }),
    };
  });
  return Object.freeze({
    agentNames: Object.freeze(definitions.map((definition) => definition.name)),
    marketplaceAgentNames: Object.freeze([...marketplaceMetadata.keys()]),
    marketplacePackages: freeze(clone(frozenMarketplacePackages)),
    marketplaceRequiredDependencies: freeze(
      clone(marketplaceRequiredDependencies),
    ),
    identities: frozenIdentities,
    modelCandidates: frozenCandidates,
    marketplaceManifestChains: freeze(marketplaceManifestChains),
    marketplaceInferenceBase: freeze(marketplaceInferenceBase),
    effectiveStartupModels: frozenEffective,
    tuiAgentModels: frozenTuiModels,
    tuiAgentVariants: frozenTuiVariants,
    nativePolicies: frozenPolicies,
    hasChildDenyCeiling: (agent: string) => {
      const ceiling = ownValue(frozenChildDenyCeilings, agent);
      return Boolean(ceiling?.windowsMask || ceiling?.tail.length);
    },
    compileChildPermissions: (
      agent: string,
      input: readonly V2PermissionRule[] | 'deny-mask',
    ) => {
      if (!Object.hasOwn(frozenChildConstraints, agent)) {
        throw new Error(
          `child permission constraints unavailable for '${agent}'`,
        );
      }
      const ceilings = frozenChildConstraints[agent];
      const { tail, windowsMask } =
        ownValue(frozenChildDenyCeilings, agent) ?? {};
      const rules: readonly V2PermissionRule[] =
        input === 'deny-mask'
          ? [{ action: '*', resource: '*', effect: 'allow' }]
          : input;
      // The in-memory mask can only veto: allow/ask exceptions leave the
      // native decision alone, without dropping the enclosing namespace deny.
      if (input === 'deny-mask' && windowsMask) {
        return [...rules, ...windowsMask];
      }
      if (!ceilings && !tail?.length) return rules;
      const hostRules = keepLastRules(rules);
      const compiled = ceilings
        ? compilePermissionPolicy({
            baselineRules: EXTERNAL_DIRECTORY_GUARD_FLOOR,
            hostRules,
            ceilings,
          }).rules
        : hostRules;
      return tail?.length
        ? keepLastRules([
            ...compiled,
            ...buildChildTail(
              compiled,
              tail,
              ceilings ? exactActionKey : ordinaryActionKey,
            ),
          ])
        : compiled;
    },
    mcpConfig: frozenMcps,
    managedMcpConfig: frozenPluginMcps,
    finalAgentConfig: frozenFinal,
    managedAgentConfig: frozenManagedAgents,
    getSdkAgentProjection: () => clone(ownedSdk),
  });
}
