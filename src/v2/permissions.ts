import {
  assertSkillPermissionMap,
  assertSkillRules,
  permissionPatternMatches as patternMatches,
} from '../utils/skill-policy-validation';
import type { V2PermissionRule } from './types';

type PermissionEffect = V2PermissionRule['effect'];

export interface PermissionCeilings {
  /** Default effect within admitted capability ceilings. */
  readonly defaultEffect?: PermissionEffect;
  /** Exact native action names and their maximum admitted effect. */
  readonly actions: Readonly<Record<string, PermissionEffect>>;
  /** Resource ceilings keyed by exact native action. */
  readonly resources?: Readonly<
    Record<string, Readonly<Record<string, PermissionEffect>>>
  >;
  /** Admitted native action namespaces, using literal-prefix `*` patterns. */
  readonly namespaces: readonly string[];
  /** Maximum effect for each admitted namespace; absent means allow. */
  readonly namespaceEffects?: Readonly<Record<string, PermissionEffect>>;
}

export interface PermissionPolicyInput {
  readonly baselineRules: readonly V2PermissionRule[];
  readonly hostRules: readonly V2PermissionRule[];
  readonly ceilings?: PermissionCeilings;
  readonly finalDenials?: readonly string[];
}

export interface PermissionPolicy {
  readonly rules: readonly V2PermissionRule[];
  decide(action: string, resource: string): PermissionEffect;
}

const EFFECT_RANK: Record<PermissionEffect, number> = {
  allow: 0,
  ask: 1,
  deny: 2,
};

/** Compile ordered native rules with optional immutable admission ceilings. */
export function compilePermissionPolicy(
  input: PermissionPolicyInput,
): PermissionPolicy {
  assertSkillRules(input.baselineRules);
  assertSkillRules(input.hostRules);
  assertSkillPermissionMap(
    input.ceilings?.resources,
    'permission resource ceilings',
  );
  const rules = input.ceilings
    ? compileCeilingRules(
        input.baselineRules,
        input.hostRules,
        cloneCeilings(input.ceilings),
      )
    : [...input.baselineRules, ...input.hostRules].map(cloneRule);
  rules.push(
    ...(input.finalDenials ?? []).map((action) => ({
      action,
      resource: '*',
      effect: 'deny' as const,
    })),
  );
  assertSkillRules(rules, 'compiled permission rules');
  const frozenRules = Object.freeze(rules.map((rule) => Object.freeze(rule)));
  return Object.freeze({
    rules: frozenRules,
    decide: (action: string, resource: string) =>
      evaluateRules(frozenRules, action, resource),
  });
}

/** A narrow exception may still be allowed or ask via permission.evaluate. */
export function deniesWholeAction(
  policy: PermissionPolicy,
  action: string,
  platform: NodeJS.Platform = process.platform,
) {
  for (let i = policy.rules.length - 1; i >= 0; i--) {
    const rule = policy.rules[i];
    if (!patternMatches(rule.action, action, platform === 'win32')) continue;
    if (rule.effect !== 'deny') return false;
    if (/^\*+(?: \*)?$/.test(rule.resource)) return true;
  }
  return false;
}

const WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|\/\/|\\\\)/;
const PAIRED_MACHINE = /^(?!local$)[a-z][a-z0-9-]{1,62}$/;
const MACHINE_PATH = /^(?:\/(?!\/)|~|[A-Za-z]:[\\/]|\\|\*$)/;
const WORKSPACE = /^wrk_[A-Za-z0-9_-]+$/;

function resourceCasing(
  action: string,
  resource: string,
  platform: NodeJS.Platform,
  workspace: boolean,
): 'exact' | 'folded' | 'unknown' {
  if (action !== 'read' && action !== 'edit' && action !== 'external_directory')
    return platform === 'win32' ? 'folded' : 'exact';
  if (WINDOWS_PATH.test(resource)) return 'folded';
  const colon = resource.indexOf(':');
  if (colon > 1) {
    const prefix = resource.slice(0, colon);
    const path = resource.slice(colon + 1);
    const machine = PAIRED_MACHINE.test(prefix);
    const sandbox = WORKSPACE.test(prefix);
    if ((prefix === 'local' || machine || sandbox) && WINDOWS_PATH.test(path))
      return 'folded';
    if (sandbox) return 'exact';
    // The hook has no access to the paired worker's case-sensitivity report.
    if (machine && MACHINE_PATH.test(path)) return 'unknown';
  }
  return !workspace && (platform === 'darwin' || platform === 'win32')
    ? 'folded'
    : 'exact';
}

export function deniesChildResource(
  policy: PermissionPolicy,
  action: string,
  resource: string,
  { platform = process.platform, workspace = false } = {},
): boolean {
  const casing = resourceCasing(action, resource, platform, workspace);
  const denies = (ignoreResourceCase: boolean) =>
    evaluateRules(policy.rules, action, resource, {
      ignoreActionCase: platform === 'win32',
      ignoreResourceCase,
    }) === 'deny';
  return (
    (casing !== 'folded' && denies(false)) ||
    (casing !== 'exact' && denies(true))
  );
}

function compileCeilingRules(
  baseline: readonly V2PermissionRule[],
  host: readonly V2PermissionRule[],
  ceilings: PermissionCeilings,
): V2PermissionRule[] {
  const actions = Object.keys(ceilings.actions).map(normalizePattern);
  const namespaces = ceilings.namespaces.map((pattern) =>
    normalizeCeilingPattern(pattern, 'namespace'),
  );
  const resources = Object.fromEntries(
    Object.entries(ceilings.resources ?? {}).map(([action, patterns]) => [
      normalizePattern(action),
      Object.entries(patterns).map(
        ([pattern, effect]) =>
          [normalizeCeilingPattern(pattern, 'resource'), effect] as const,
      ),
    ]),
  );
  for (const action of actions) {
    if (!isLiteral(action)) {
      throw new Error(
        `Permission action ceiling must be an exact action: ${action}`,
      );
    }
  }
  for (const action of Object.keys(resources)) {
    if (!isLiteral(action)) {
      throw new Error(
        `Permission resource ceiling action must be exact: ${action}`,
      );
    }
  }
  const allRules = [...baseline, ...host];
  const defaultEffect = ceilings.defaultEffect ?? 'ask';
  const output: V2PermissionRule[] = [
    {
      action: '*',
      resource: '*',
      effect: 'deny',
    },
  ];

  // Admission defaults follow the configured ceiling policy. Specific source rules follow in their original
  // order, with each rule's ceilings emitted before the next source rule.
  const defaults: V2PermissionRule[] = [
    ...actions.map((action) => ({
      action,
      resource: '*',
      effect: moreRestrictive(
        defaultEffect,
        moreRestrictive(
          ceilings.actions[action] ?? 'allow',
          namespaces
            .filter((namespace) => patternMatches(namespace, action))
            .reduce<PermissionEffect>(
              (effect, namespace) =>
                moreRestrictive(
                  effect,
                  ceilings.namespaceEffects?.[namespace] ?? 'allow',
                ),
              'allow',
            ),
        ),
      ),
    })),
    ...namespaces.map((action) => ({
      action,
      resource: '*',
      effect: moreRestrictive(
        defaultEffect,
        ceilings.namespaceEffects?.[action] ?? 'allow',
      ),
    })),
  ];
  const resourceDefaults: V2PermissionRule[] = [];
  for (const [action, resourceCeilings] of Object.entries(resources)) {
    const actionCeiling = namespaces
      .filter((namespace) => patternMatches(namespace, action))
      .reduce<PermissionEffect>(
        (effect, namespace) =>
          moreRestrictive(
            effect,
            ceilings.namespaceEffects?.[namespace] ?? 'allow',
          ),
        ceilings.actions[action] ?? 'allow',
      );
    for (const [resource, effect] of resourceCeilings) {
      resourceDefaults.push({
        action,
        resource,
        effect: moreRestrictive(
          moreRestrictive(
            defaultEffect,
            actions.includes(action) ||
              namespaces.some((namespace) => patternMatches(namespace, action))
              ? actionCeiling
              : 'deny',
          ),
          effect,
        ),
      });
    }
  }
  // The wildcard is an allowlist default, so admitted exact resources may
  // override it. For overlapping non-wildcard ceilings, the strongest effect
  // must win regardless of whether a broad prefix or an exact path matches.
  resourceDefaults.sort((left, right) => {
    if (left.resource === '*') return -1;
    if (right.resource === '*') return 1;
    return (
      EFFECT_RANK[left.effect] - EFFECT_RANK[right.effect] ||
      left.resource.length - right.resource.length
    );
  });
  defaults.sort(
    (left, right) => EFFECT_RANK[left.effect] - EFFECT_RANK[right.effect],
  );
  output.push(...defaults, ...resourceDefaults);

  for (const source of allRules) {
    const actionPatterns = [...actions, ...namespaces]
      .flatMap((ceiling) => intersectPattern(source.action, ceiling))
      .filter((pattern, index, all) => all.indexOf(pattern) === index);
    const block: V2PermissionRule[] = [];
    for (const action of actionPatterns) {
      const actionEffect = moreRestrictive(
        moreRestrictive(source.effect, ceilings.actions[action] ?? 'allow'),
        namespaces
          .filter((namespace) => patternContains(namespace, action))
          .reduce<PermissionEffect>(
            (effect, namespace) =>
              moreRestrictive(
                effect,
                ceilings.namespaceEffects?.[namespace] ?? 'allow',
              ),
            'allow',
          ),
      );
      const actionResourceCeilings = resources[action] ?? [];
      const hasWildcardResourceDeny = actionResourceCeilings.some(
        ([resource, effect]) => resource === '*' && effect === 'deny',
      );
      if (!hasWildcardResourceDeny) {
        for (const resource of intersectPattern(source.resource, '*')) {
          block.push({ action, resource, effect: actionEffect });
        }
      }
      for (const [resourceAction, ceilingsForResource] of Object.entries(
        resources,
      )) {
        if (!patternMatches(action, resourceAction)) continue;
        const exactAction = intersectPattern(source.action, resourceAction)[0];
        if (!exactAction) continue;
        const hasWildcardDeny = ceilingsForResource.some(
          ([resource, effect]) => resource === '*' && effect === 'deny',
        );
        if (!hasWildcardDeny && resourceAction !== action) {
          for (const resource of intersectPattern(source.resource, '*')) {
            block.push({ action, resource, effect: actionEffect });
          }
        }
        for (const [ceiling, effect] of ceilingsForResource) {
          if (ceiling === '*' && effect === 'deny') continue;
          const overlap = intersectPattern(source.resource, ceiling);
          for (const resource of overlap) {
            block.push({
              action: exactAction,
              resource,
              effect: moreRestrictive(actionEffect, effect),
            });
          }
        }
      }
    }
    block.sort(
      (left, right) => EFFECT_RANK[left.effect] - EFFECT_RANK[right.effect],
    );
    output.push(...block);
  }
  return output;
}

function intersectPattern(source: string, ceiling: string): string[] {
  const normalizedSource = normalizePattern(source);
  const normalizedCeiling = normalizePattern(ceiling);
  if (normalizedCeiling === '*') return [normalizedSource];
  return sourceVariants(normalizedSource)
    .flatMap((sourceVariant) =>
      sourceVariants(normalizedCeiling).flatMap((ceilingVariant) => {
        if (!ceilingVariant.includes('*')) {
          return patternMatches(sourceVariant, ceilingVariant)
            ? [ceilingVariant]
            : [];
        }
        const prefix = ceilingVariant.slice(0, -1);
        if (!prefix) return [sourceVariant];
        let states = globClosure(sourceVariant, new Set([0]));
        for (const character of prefix) {
          const next = new Set<number>();
          for (const state of states) {
            const token = sourceVariant[state];
            if (token === '*') next.add(state);
            else if (token === '?' || token === character) next.add(state + 1);
          }
          states = globClosure(sourceVariant, next);
          if (states.size === 0) return [];
        }
        return [...states].flatMap((state) =>
          safeNativePatterns(`${prefix}${sourceVariant.slice(state)}`),
        );
      }),
    )
    .filter((pattern, index, all) => all.indexOf(pattern) === index);
}

function normalizeCeilingPattern(pattern: string, kind: string): string {
  const normalized = normalizePattern(pattern).replace(/\*+/g, '*');
  if (
    normalized !== '*' &&
    !isLiteral(normalized) &&
    !isPrefixPattern(normalized)
  ) {
    throw new Error(
      `Unsupported permission ${kind} ceiling pattern: ${JSON.stringify(pattern)}; expected a literal, *, or literal-prefix *`,
    );
  }
  return normalized;
}

function normalizePattern(pattern: string): string {
  return pattern.replaceAll('\\', '/');
}

function isLiteral(pattern: string): boolean {
  return !/[?*]/.test(pattern);
}

function isPrefixPattern(pattern: string): boolean {
  return pattern.endsWith('*') && !/[?*]/.test(pattern.slice(0, -1));
}

function patternContains(container: string, value: string): boolean {
  if (container === '*') return true;
  if (isLiteral(container)) return container === value;
  return value.startsWith(container.slice(0, -1));
}

function sourceVariants(pattern: string): string[] {
  if (!pattern.endsWith(' *') || pattern.endsWith(' **')) return [pattern];
  return [pattern.slice(0, -2), pattern];
}

function safeNativePatterns(pattern: string): string[] {
  if (!pattern.endsWith(' *') || pattern.endsWith(' **')) return [pattern];
  const prefix = pattern.slice(0, -1);
  return [prefix, `${prefix}?*`];
}

function globClosure(pattern: string, states: Set<number>): Set<number> {
  for (let state = 0; state < pattern.length; state++) {
    if (states.has(state) && pattern[state] === '*') states.add(state + 1);
  }
  return states;
}

function evaluateRules(
  rules: readonly V2PermissionRule[],
  action: string,
  resource: string,
  { ignoreActionCase = false, ignoreResourceCase = false } = {},
): PermissionEffect {
  const match = rules.findLast(
    (rule) =>
      patternMatches(rule.action, action, ignoreActionCase) &&
      patternMatches(rule.resource, resource, ignoreResourceCase),
  );
  return match?.effect ?? 'ask';
}

function moreRestrictive(
  left: PermissionEffect,
  right: PermissionEffect,
): PermissionEffect {
  return EFFECT_RANK[left] >= EFFECT_RANK[right] ? left : right;
}

function cloneCeilings(ceilings: PermissionCeilings): PermissionCeilings {
  const namespaceEffects = Object.fromEntries(
    Object.entries(ceilings.namespaceEffects ?? {}).map(([pattern, effect]) => [
      normalizeCeilingPattern(pattern, 'namespace'),
      effect,
    ]),
  );
  return {
    defaultEffect: ceilings.defaultEffect,
    actions: Object.freeze(
      Object.fromEntries(
        Object.entries(ceilings.actions).map(([action, effect]) => [
          normalizePattern(action),
          effect,
        ]),
      ),
    ),
    resources: Object.freeze(
      Object.fromEntries(
        Object.entries(ceilings.resources ?? {}).map(([action, patterns]) => [
          action,
          Object.freeze({ ...patterns }),
        ]),
      ),
    ),
    namespaces: Object.freeze(
      ceilings.namespaces.map((pattern) =>
        normalizeCeilingPattern(pattern, 'namespace'),
      ),
    ),
    namespaceEffects: Object.freeze(namespaceEffects),
  };
}

function cloneRule(rule: V2PermissionRule): V2PermissionRule {
  return { action: rule.action, resource: rule.resource, effect: rule.effect };
}
