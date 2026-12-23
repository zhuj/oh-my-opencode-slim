import { spyOn } from 'bun:test';
import * as projectSkills from './project-skills';
import type { RuntimeConfig } from './runtime';

export function mockNativeSkillNames(names: readonly string[]) {
  return spyOn(projectSkills, 'discoverProjectLocalSkillNames').mockReturnValue(
    [...names],
  );
}

/** Seed the real runtime memo from a simulated native project scan. */
export function primeNativeSkillNames(
  runtime: RuntimeConfig,
  names: readonly string[],
): void {
  const read = mockNativeSkillNames(names);
  try {
    runtime.agentProjection();
  } finally {
    read.mockRestore();
  }
}
