import { isRecord } from '../utils/guards';
import { PresetAgentsSchema } from './schema';

/** Old generated presets used an empty explorer MCP list beside librarian's
 * research defaults. Repair that exact shape before aliases merge the lists. */
const OLD_GENERATED_MCPS = ['context7', 'gh_grep'] as const;

export function repairLegacyExplorerMcps(
  rawConfig: unknown,
  warn: (message: string) => void,
): void {
  if (!isRecord(rawConfig) || !isRecord(rawConfig.presets)) return;
  for (const [name, preset] of Object.entries(rawConfig.presets)) {
    if (!isRecord(preset)) continue;
    const wrapper =
      isRecord(preset.agents) &&
      PresetAgentsSchema.safeParse(preset.agents).success
        ? preset.agents
        : undefined;
    const agents = wrapper ?? preset;
    const legacy = agents.librarian;
    const canonical = agents.explorer;
    if (!isRecord(legacy) || !isRecord(canonical)) continue;
    if (!Array.isArray(canonical.mcps) || canonical.mcps.length !== 0) continue;
    const legacyMcps = legacy.mcps;
    if (
      !Array.isArray(legacyMcps) ||
      legacyMcps.length !== OLD_GENERATED_MCPS.length ||
      !OLD_GENERATED_MCPS.every((mcp) => legacyMcps.includes(mcp))
    )
      continue;

    delete canonical.mcps;
    const path = `presets.${name}.${wrapper ? 'agents.' : ''}explorer.mcps`;
    warn(
      `Config key "${path}" matches the old generated preset shape (empty explorer MCPs beside librarian's context7/gh_grep); it is ignored on load so the retained librarian MCP list is inherited. Config files are not rewritten. See docs/configuration.md.`,
    );
  }
}
