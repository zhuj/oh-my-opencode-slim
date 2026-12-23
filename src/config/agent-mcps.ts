import type { AgentName } from './constants';
import { matchesListFilter, splitListFilter } from './list-filter';
import type { RuntimeConfig } from './runtime';
import type { AgentOverrideConfig } from './schema';
import { lookupWithAliases } from './utils';

/** Default MCPs per agent - "*" means all MCPs, "!item" excludes specific MCPs */

export const DEFAULT_AGENT_MCPS: Record<AgentName, string[]> = {
  orchestrator: ['*', '!context7'],
  designer: [],
  oracle: [],
  explorer: ['context7', 'gh_grep'],
  fixer: [],
  observer: [],
  council: [],
  councillor: [],
};

/** Expand selection in authored order (in available order for a wildcard). */
export function parseList(
  items: readonly string[],
  allAvailable: readonly string[],
): string[] {
  const filter = splitListFilter(items);
  if (filter.allow.includes('*')) {
    return allAvailable.filter((item) => matchesListFilter(item, filter));
  }
  return filter.allow.filter(
    (item) => allAvailable.includes(item) && matchesListFilter(item, filter),
  );
}

/** Preset-aware MCP list; an explicit empty list overrides role defaults. */
export function getAgentMcpList(
  agentName: string,
  runtime: RuntimeConfig,
  derivedAgents = runtime.agentProjection().agents,
): string[] {
  const agent = lookupWithAliases<AgentOverrideConfig>(
    derivedAgents,
    agentName,
  );
  if (agent?.mcps !== undefined) return agent.mcps;
  const role = agentName.startsWith('councillor-') ? 'councillor' : agentName;
  const roleOverride = lookupWithAliases(derivedAgents, role)?.mcps;
  if (roleOverride !== undefined) return roleOverride;
  return Object.hasOwn(DEFAULT_AGENT_MCPS, role)
    ? DEFAULT_AGENT_MCPS[role as AgentName]
    : [];
}
