import { afterEach, beforeEach, spyOn } from 'bun:test';
import { isAbsolute, join, relative, sep } from 'node:path';
import * as loader from './loader';
import * as projectSkills from './project-skills';
import type { RuntimeConfig } from './runtime';

/** Keep ancestor discovery real within a fixture, while excluding checkout/host paths. */
export function isolateFixtureSkillAncestors(): void {
  const scratch = join(import.meta.dir, '..', '..', '.tmp');
  const inherited = loader.getProjectConfigDirectories;
  const insideScratch = (path: string) => {
    const suffix = relative(scratch, path);
    return (
      suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix)
    );
  };
  let restore: (() => void) | undefined;
  beforeEach(() => {
    const read = spyOn(
      loader,
      'getProjectConfigDirectories',
    ).mockImplementation((directory) => {
      const ancestors = inherited(directory);
      return insideScratch(directory)
        ? ancestors.filter(insideScratch)
        : ancestors;
    });
    restore = () => read.mockRestore();
  });
  afterEach(() => restore?.());
}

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
