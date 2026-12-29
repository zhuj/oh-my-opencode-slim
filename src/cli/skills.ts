import { AGENT_ALIASES } from '../config/constants';
import { normalizeListFilterEntries } from '../config/list-filter';
import {
  assertSkillIdentifier,
  assertSkillNames,
  assertSkillPattern,
} from '../utils/skill-policy-validation';
import { CUSTOM_SKILLS } from './custom-skills-registry';

/**
 * Names of the skills an agent is granted by default when no explicit
 * `skills` list is configured: bundled skills whose `allowedAgents`
 * includes `'*'` or the canonical agent name, in CUSTOM_SKILLS order.
 * Skills the plugin does not bundle get no named default grant, since
 * nothing guarantees they are installed.
 */
export function getDefaultGrantedSkillNames(agentName: string): string[] {
  const canonicalAgentName = AGENT_ALIASES[agentName] ?? agentName;
  const names: string[] = [];
  for (const skill of CUSTOM_SKILLS) {
    assertSkillIdentifier(skill.name, 'bundled skill registry');
    if (
      skill.allowedAgents.includes('*') ||
      skill.allowedAgents.includes(canonicalAgentName)
    ) {
      names.push(skill.name);
    }
  }
  return names;
}

/** Internal selections retain source identity after directive folding. */
type SkillSelectionEntry =
  | {
      readonly kind: 'literal';
      readonly name: string;
      readonly effect: 'allow';
    }
  | {
      readonly kind: 'directive';
      readonly name: string;
      readonly effect: 'allow' | 'ask' | 'deny';
      readonly token: string;
    };
export type SkillSelection = readonly SkillSelectionEntry[];

/** Normalize authored selectors, never literal catalog IDs. */
export function normalizeSkillDirectives(tokens: readonly string[]): string[] {
  return normalizeListFilterEntries(tokens).flatMap((token) => {
    if (!token.startsWith('?')) return [token];
    const name = token.slice(1).trim();
    return name ? [`?${name}`] : [];
  });
}

function directiveSelection(
  tokens: readonly string[],
): Extract<SkillSelectionEntry, { kind: 'directive' }>[] {
  const normalized = normalizeSkillDirectives(tokens);
  assertSkillNames(normalized, 'skill directives', true);
  return normalized.map((token) => ({
    kind: 'directive',
    token,
    name: /^[!?]/.test(token) ? token.slice(1) : token,
    effect: token.startsWith('!')
      ? 'deny'
      : token.startsWith('?')
        ? 'ask'
        : 'allow',
  }));
}

function literalSelection(names: readonly string[]): SkillSelectionEntry[] {
  assertSkillNames(names, 'literal skill IDs');
  return names.map((name) => ({ kind: 'literal', name, effect: 'allow' }));
}

function defaultSkillSelection(
  agentName: string,
  includeNamedGrants = true,
): SkillSelection {
  const grants = literalSelection(getDefaultGrantedSkillNames(agentName));
  return agentName === 'orchestrator'
    ? [...directiveSelection(['*']), ...(includeNamedGrants ? grants : [])]
    : grants;
}

/** Compatibility view only; never re-parse this lossy view as directives. */
export function skillSelectionValues(selection: SkillSelection): string[] {
  return selection.map((entry) =>
    entry.kind === 'directive' ? entry.token : entry.name,
  );
}

export function getSkillPermissionsForSelection(
  selection: SkillSelection,
  disabledSkillNames: readonly string[] = [],
): Record<string, 'allow' | 'ask' | 'deny'> {
  assertSkillNames(disabledSkillNames, 'disabled_skills');
  const disabled = new Set(
    Array.isArray(disabledSkillNames) ? disabledSkillNames : [],
  );
  const permissions: Record<string, 'allow' | 'ask' | 'deny'> = { '*': 'deny' };
  const denied = new Set(
    selection.filter((item) => item.effect === 'deny').map((item) => item.name),
  );
  for (const entry of selection) {
    if (entry.effect !== 'deny' && (denied.has('*') || denied.has(entry.name)))
      continue;
    switch (entry.kind) {
      case 'literal':
        assertSkillIdentifier(entry.name, 'resolved skill ID');
        break;
      case 'directive':
        assertSkillPattern(entry.name, 'resolved skill directive');
        break;
    }
    if (
      entry.effect !== 'allow' ||
      entry.name === '*' ||
      !disabled.has(entry.name)
    )
      Object.defineProperty(permissions, entry.name, {
        value: entry.effect,
        enumerable: true,
        configurable: true,
        writable: true,
      });
  }
  for (const name of disabled)
    Object.defineProperty(permissions, name, {
      value: 'deny',
      enumerable: true,
      configurable: true,
      writable: true,
    });
  return permissions;
}

/** Explicit lists are config directives; registry defaults are literal IDs. */
export function getSkillPermissionsForAgent(
  agentName: string,
  skillList?: readonly string[],
  disabledSkillNames?: readonly string[],
): Record<string, 'allow' | 'ask' | 'deny'> {
  const selection =
    skillList === undefined
      ? defaultSkillSelection(agentName)
      : directiveSelection(skillList);
  return getSkillPermissionsForSelection(selection, disabledSkillNames);
}

export function resolveSkillSelection(input: {
  readonly agentName: string;
  readonly base?: readonly string[];
  readonly add?: readonly string[];
  readonly remove?: readonly string[];
  readonly defaults?: readonly string[];
  readonly localNames?: readonly string[];
}): SkillSelection {
  const base = directiveSelection(input.base ?? []);
  const add = directiveSelection(input.add ?? []);
  const removals = directiveSelection(input.remove ?? []);
  const defaults =
    input.defaults === undefined
      ? defaultSkillSelection(
          input.agentName,
          !input.add?.length &&
            !input.remove?.length &&
            !input.localNames?.length,
        )
      : literalSelection(input.defaults);
  const locals = literalSelection(input.localNames ?? []);
  const remove = new Set(removals.map(({ token }) => token));
  const removedNames = new Set(
    [...remove].filter((token) => !/^[!?]/.test(token)),
  );
  const remaining = (input.base === undefined ? defaults : base).filter(
    (entry) =>
      entry.kind === 'directive'
        ? !remove.has(entry.token)
        : !removedNames.has(entry.name),
  );
  const excluded = new Set(
    remaining
      .filter((entry) => entry.kind === 'directive' && entry.effect === 'deny')
      .map((entry) => entry.name),
  );
  const selected = new Map<string, SkillSelectionEntry>();
  for (const entry of [
    ...remaining,
    ...add.filter(
      (entry) => !excluded.has(entry.token) && !remove.has(entry.token),
    ),
    ...locals.filter(
      (entry) => !excluded.has(entry.name) && !removedNames.has(entry.name),
    ),
  ]) {
    const key = JSON.stringify([entry.name, entry.effect]);
    if (selected.get(key)?.kind !== 'directive') selected.set(key, entry);
  }
  const list = [...selected.values()];
  if (list.some((entry) => entry.name === '*' && entry.effect === 'allow')) {
    for (const token of remove) {
      if (token.startsWith('!')) continue;
      const exclusion = `!${token}`;
      if (
        !list.some(
          (entry) => entry.kind === 'directive' && entry.token === exclusion,
        )
      )
        list.push(...directiveSelection([exclusion]));
    }
  }
  return list;
}

/**
 * Fold per-agent skill directives into an effective skills list.
 *
 * 1. Without a base `skills` list the working base is the agent's default
 *    grants (orchestrator defaults to allow-all, so its working base is
 *    `['*']`), so `skills_add` alone keeps the defaults and appends, and
 *    `skills_remove` alone prunes from the defaults.
 * 2. Explicit token removals are applied to the working base first. This
 *    lets `skills_remove: ['!name']` lift an inherited exclusion before
 *    additions are evaluated.
 * 3. Remaining exclusion (`'!name'`) tokens prevent `skills_add` from
 *    re-granting the excluded skill. Plain-name removals also suppress an
 *    addition of the same name, so removal wins over addition.
 * 4. If the result contains `'*'`, a plain-name removal is granted
 *    implicitly by the wildcard, so it is made explicit by appending the
 *    existing `'!name'` exclusion token - unless already present.
 *
 * This string view cannot encode literal/directive provenance. Policy
 * compilation must consume `resolveSkillSelection` instead of re-parsing it.
 *
 * Returns `undefined` when nothing is configured to resolve (no base, no
 * additions, no removals) so the agent keeps its default skill behavior.
 */
export function resolveEffectiveSkills(
  agentName: string,
  base: readonly string[] | undefined,
  add: readonly string[] | undefined,
  remove: readonly string[] | undefined,
  defaultSkills?: readonly string[],
): string[] | undefined {
  const selection = resolveSkillSelection({
    agentName,
    base,
    add,
    remove,
    defaults: defaultSkills,
  });
  if (base === undefined && !add?.length && !remove?.length) return undefined;
  return skillSelectionValues(selection);
}
