import { describe, expect, mock, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { CUSTOM_SKILLS } from '../cli/custom-skills-registry';
import { OhMyOpenCodeLite } from '../index';
import { withTmpDir } from '../test-utils';
import { InvalidSkillPolicyError } from '../utils/skill-policy-validation';
import {
  createPermissionRulesBridge,
  createV2Setup,
  resetV2GenerationWarnings,
} from './setup';
import type { V2Context, V2PermissionRule, V2Session } from './types';

const KEY = 'oh-my-opencode-slim.marketplace-permissions';
const DENY: V2PermissionRule = {
  action: 'read',
  resource: 'private/*',
  effect: 'deny',
};
const PACKAGE: V2PermissionRule[] = [
  { action: '*', resource: '*', effect: 'deny' },
  { action: 'read', resource: '*', effect: 'allow' },
];

function harness() {
  const stored: Record<string, unknown> = {
    id: 'child',
    parentID: 'parent',
    agent: 'oracle',
    permissions: [DENY],
    metadata: { other: 'preserved' },
  };
  const writes: Record<string, unknown>[] = [];
  const session = {
    get: mock(async ({ sessionID }: { sessionID: string }) =>
      sessionID === stored.id ? structuredClone(stored) : undefined,
    ),
    update: mock(
      async ({ sessionID: _id, ...fields }: Record<string, unknown>) => {
        writes.push(structuredClone(fields));
        Object.assign(stored, structuredClone(fields));
      },
    ),
  } as unknown as V2Session;
  const update = session.update;
  if (!update) throw new Error('Expected session update fixture');
  const names = new Set(['package', 'PackageAlias']);
  const policy = mock(
    async (_agent: string, rules: readonly V2PermissionRule[]) => [
      ...PACKAGE,
      ...rules,
    ],
  );
  const create = () =>
    createPermissionRulesBridge(session, {
      marketplaceAgentNames: () => names,
      permissionForAgent: policy,
    });
  return { stored, writes, session, update, names, policy, create };
}

describe('native permission ownership', () => {
  test.each(['allow', 'ask', 'deny'] as const)(
    'ordinary agent and explicit session %s rules receive zero writes',
    async (effect) => {
      const h = harness();
      h.stored.permissions = [{ action: '*', resource: '*', effect }];
      const bridge = h.create();
      await bridge.ensurePromptPermission('child');
      await bridge.ensurePromptPermission('child');
      expect(h.writes).toEqual([]);
      expect(h.policy).not.toHaveBeenCalled();
      await bridge.verifyRequestAgent('child', 'oracle');
      expect(await bridge.parentOf('child')).toBe('parent');
      await bridge.dispose();
    },
  );

  test('package admission keeps native session restrictions, then restores them across restart', async () => {
    const h = harness();
    const bridge = h.create();
    h.stored.agent = 'package';
    await bridge.ensurePromptPermission('child');
    expect(h.writes).toEqual([
      {
        metadata: {
          other: 'preserved',
          [KEY]: { sessionID: 'child', permissions: [DENY] },
        },
      },
      { permissions: [...PACKAGE, DENY] },
    ]);
    await bridge.verifyRequestAgent('child', 'package');
    await bridge.ensurePromptPermission('child');
    expect(h.writes).toHaveLength(2);
    await bridge.dispose();

    h.stored.agent = 'oracle';
    h.names.clear(); // The package can be disabled in the new generation.
    const reloaded = h.create();
    await reloaded.ensurePromptPermission('child');
    expect(h.stored.permissions).toEqual([DENY]);
    expect(h.stored.metadata).toEqual({ other: 'preserved' });
    expect(h.writes.slice(2)).toEqual([
      { permissions: [DENY] },
      { metadata: { other: 'preserved' } },
    ]);
    await reloaded.dispose();
  });

  test('actual request identity cannot reuse an ordinary or another package admission', async () => {
    const h = harness();
    const bridge = h.create();
    await bridge.ensurePromptPermission('child');
    h.stored.agent = 'package';
    await expect(bridge.verifyRequestAgent('child', 'package')).rejects.toThrow(
      'not admitted',
    );
    expect(h.writes).toHaveLength(0);
    await bridge.ensurePromptPermission('child');
    h.stored.agent = 'PackageAlias';
    await expect(
      bridge.verifyRequestAgent('child', 'PackageAlias'),
    ).rejects.toThrow('not admitted');
    await expect(bridge.verifyRequestAgent('child', 'oracle')).rejects.toThrow(
      'not admitted',
    );
    await bridge.ensurePromptPermission('child');
    await bridge.verifyRequestAgent('child', 'PackageAlias');
    h.stored.agent = 'oracle';
    await bridge.ensurePromptPermission('child');
    await bridge.verifyRequestAgent('child', 'oracle');
    await bridge.dispose();
  });

  test('restart recovery verifies a durable package ceiling without another permission write', async () => {
    const h = harness();
    h.stored.agent = 'package';
    const first = h.create();
    await first.ensurePromptPermission('child');
    await first.dispose();
    const restarted = h.create();
    await restarted.verifyRequestAgent('child', 'package');
    expect(h.writes).toHaveLength(2);
    await restarted.dispose();
    h.stored.permissions = [];
    const changed = h.create();
    await expect(
      changed.verifyRequestAgent('child', 'package'),
    ).rejects.toThrow('not admitted');
    expect(h.writes).toHaveLength(2);
    await changed.dispose();
  });

  test('ordinary requests continue while a no-op ordinary prompt lookup is held', async () => {
    const h = harness();
    const bridge = h.create();
    await bridge.ensurePromptPermission('child');
    const held = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const read = h.session.get;
    if (!read) throw new Error('Missing session lookup');
    h.session.get = async (input) => {
      h.session.get = read;
      reading.resolve();
      await held.promise;
      return read(input);
    };
    const prompt = bridge.ensurePromptPermission('child');
    await reading.promise;
    try {
      await expect(
        bridge.verifyRequestAgent('child', 'oracle'),
      ).resolves.toBeUndefined();
      expect(h.writes).toEqual([]);
    } finally {
      held.resolve();
      await prompt;
      await bridge.dispose();
    }
    expect(h.writes).toEqual([]);
  });

  test('ordinary requests reject immediately while Marketplace restore is held', async () => {
    const h = harness();
    const bridge = h.create();
    h.stored.agent = 'package';
    await bridge.ensurePromptPermission('child');
    h.stored.agent = 'oracle';
    const held = Promise.withResolvers<void>();
    const restoring = Promise.withResolvers<void>();
    h.session.update = async (input) => {
      if (input.permissions) {
        restoring.resolve();
        await held.promise;
      }
      return h.update(input);
    };
    const prompt = bridge.ensurePromptPermission('child');
    await restoring.promise;
    try {
      const request = bridge.verifyRequestAgent('child', 'oracle').then(
        () => 'allowed',
        () => 'rejected',
      );
      expect(
        await Promise.race([request, Promise.resolve().then(() => 'pending')]),
      ).toBe('rejected');
      expect(h.stored.permissions).toEqual([...PACKAGE, DENY]);
    } finally {
      held.resolve();
      await prompt;
      await bridge.verifyRequestAgent('child', 'oracle');
      await bridge.dispose();
    }
    expect(h.stored.permissions).toEqual([DENY]);
    expect(h.stored.metadata).toEqual({ other: 'preserved' });
  });

  test('a failed switch lookup cannot reuse the old Marketplace admission', async () => {
    const h = harness();
    h.stored.agent = 'package';
    const bridge = h.create();
    await bridge.ensurePromptPermission('child');
    h.stored.agent = 'oracle';
    const read = h.session.get;
    if (!read) throw new Error('Missing session lookup');
    h.session.get = async () => {
      h.session.get = read;
      throw new Error('lookup rejected');
    };
    try {
      await expect(bridge.ensurePromptPermission('child')).rejects.toThrow(
        'lookup rejected',
      );
      await expect(
        bridge.verifyRequestAgent('child', 'package'),
      ).rejects.toThrow('not admitted');
      await expect(
        bridge.verifyRequestAgent('child', 'oracle'),
      ).rejects.toThrow('not admitted');
      expect(h.stored.permissions).toEqual([...PACKAGE, DENY]);
    } finally {
      await bridge.dispose();
    }
  });

  test('ordinary requests reject an unrestored Marketplace switch even after restart', async () => {
    const h = harness();
    h.stored.agent = 'PackageAlias';
    const bridge = h.create();
    await bridge.ensurePromptPermission('child');
    h.stored.agent = 'oracle';
    h.session.update = async () => {
      throw new Error('restore rejected');
    };
    await expect(bridge.ensurePromptPermission('child')).rejects.toThrow(
      'restore rejected',
    );
    await expect(bridge.verifyRequestAgent('child', 'oracle')).rejects.toThrow(
      'not admitted',
    );
    await bridge.dispose();

    const restarted = h.create();
    await expect(
      restarted.verifyRequestAgent('child', 'oracle'),
    ).rejects.toThrow('not admitted');
    expect(h.stored.permissions).toEqual([...PACKAGE, DENY]);
    h.session.update = h.update;
    await restarted.ensurePromptPermission('child');
    await expect(
      restarted.verifyRequestAgent('child', 'oracle'),
    ).resolves.toBeUndefined();
    expect(h.stored.permissions).toEqual([DENY]);
    await restarted.dispose();
  });

  test('ordinary requests reject a policy switch during verification', async () => {
    const h = harness();
    h.stored.agent = 'package';
    const first = h.create();
    await first.ensurePromptPermission('child');
    await first.dispose();
    h.stored.agent = 'oracle';
    const bridge = h.create();
    const reading = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const read = h.session.get;
    if (!read) throw new Error('Missing session lookup');
    h.session.get = async (input) => {
      h.session.get = read;
      reading.resolve();
      await held.promise;
      return read(input);
    };
    const stale = bridge.verifyRequestAgent('child', 'oracle');
    const result = stale.then(
      () => 'allowed',
      () => 'rejected',
    );
    try {
      await reading.promise;
      await bridge.ensurePromptPermission('child');
      held.resolve();
      expect(await result).toBe('rejected');
      await bridge.verifyRequestAgent('child', 'oracle');
    } finally {
      held.resolve();
      await bridge.dispose();
    }
  });

  test('native child inheritance never restores an ancestor baseline over inherited restrictions', async () => {
    const h = harness();
    h.stored.permissions = PACKAGE;
    h.stored.metadata = {
      other: 'keep',
      [KEY]: { sessionID: 'parent', permissions: [] },
    };
    const bridge = h.create();
    await bridge.ensurePromptPermission('child');
    expect(h.writes).toEqual([]);
    expect(h.stored.permissions).toEqual(PACKAGE);
    h.stored.agent = 'package';
    await bridge.ensurePromptPermission('child');
    expect(h.policy).toHaveBeenCalledWith('package', PACKAGE);
    expect(h.stored.metadata).toEqual({
      other: 'keep',
      [KEY]: { sessionID: 'child', permissions: PACKAGE },
    });
    await bridge.dispose();
  });

  test('failed policy or original-metadata write never installs stale package rules', async () => {
    const h = harness();
    h.stored.agent = 'package';
    const bridge = h.create();
    h.policy.mockRejectedValueOnce(new Error('finalized host unavailable'));
    await expect(bridge.ensurePromptPermission('child')).rejects.toThrow(
      'host unavailable',
    );
    expect(h.writes).toEqual([]);
    const update = h.update as ReturnType<typeof mock>;
    update.mockRejectedValueOnce(new Error('metadata unavailable'));
    await expect(bridge.ensurePromptPermission('child')).rejects.toThrow(
      'metadata unavailable',
    );
    expect(h.writes).toEqual([]);
    await bridge.ensurePromptPermission('child');
    expect(h.stored.permissions).toEqual([...PACKAGE, DENY]);
    await bridge.dispose();
  });

  test('failed replacing write retains the original baseline for retry and restore', async () => {
    const h = harness();
    h.stored.agent = 'package';
    const update = h.update;
    h.session.update = async (input) => {
      if (input.permissions) throw new Error('permission write rejected');
      return update(input);
    };
    const bridge = h.create();
    await expect(bridge.ensurePromptPermission('child')).rejects.toThrow(
      'write rejected',
    );
    expect(h.stored.permissions).toEqual([DENY]);
    expect((h.stored.metadata as Record<string, unknown>)[KEY]).toBeDefined();
    h.session.update = update;
    await bridge.ensurePromptPermission('child');
    h.stored.agent = 'oracle';
    await bridge.ensurePromptPermission('child');
    expect(h.stored.permissions).toEqual([DENY]);
    await bridge.dispose();
  });

  test('malformed stored rules, unknown identity and direct package roots block admission', async () => {
    const h = harness();
    h.stored.agent = 'package';
    const bridge = h.create();
    delete h.stored.parentID;
    await expect(bridge.ensurePromptPermission('child')).rejects.toThrow(
      'direct root',
    );
    await expect(bridge.ensurePromptPermission('missing')).rejects.toThrow(
      'identity unavailable',
    );
    h.stored.parentID = 'parent';
    h.stored.metadata = {
      [KEY]: { sessionID: 'child', permissions: 'invalid' },
    };
    await expect(bridge.ensurePromptPermission('child')).rejects.toThrow(
      'Malformed',
    );
    expect(h.writes).toHaveLength(0);
    await bridge.dispose();
  });

  test('duplicate admissions share a pending write, and disposal stops subsequent writes', async () => {
    const h = harness();
    h.stored.agent = 'package';
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const update = h.update;
    h.session.update = async (input) => {
      if (input.metadata) {
        entered.resolve();
        await gate.promise;
      }
      return update(input);
    };
    const bridge = h.create();
    const a = bridge.ensurePromptPermission('child');
    const b = bridge.ensurePromptPermission('child');
    await entered.promise;
    const disposal = bridge.dispose();
    const observed = Promise.allSettled([a, b]);
    gate.resolve();
    expect(
      (await observed).every((result) => result.status === 'rejected'),
    ).toBe(true);
    await disposal;
    expect(h.writes).toHaveLength(1);
    expect(h.stored.permissions).toEqual([DENY]);
  });
});

async function withFixture<T>(
  callback: (fixtureRoot: string) => Promise<T>,
): Promise<T> {
  const originalEnv = { ...process.env };

  return await withTmpDir(async (tmp) => {
    const configDir = path.join(tmp, 'config');
    await Bun.write(
      path.join(configDir, 'oh-my-opencode-slim.json'),
      JSON.stringify({ companion: { enabled: false } }),
    );
    process.env.OPENCODE_CONFIG_DIR = configDir;
    process.env.XDG_CONFIG_HOME = path.join(tmp, 'xdg-config');
    process.env.XDG_DATA_HOME = path.join(tmp, 'xdg-data');
    process.env.XDG_CACHE_HOME = path.join(tmp, 'xdg-cache');
    process.env.OPENCODE_LOG_DIR = path.join(tmp, 'logs');
    process.env.OPENCODE_TEST_HOME = path.join(tmp, 'home');
    delete process.env.OPENCODE_CONFIG;
    delete process.env.OPENCODE_CONFIG_CONTENT;
    delete process.env.OH_MY_OPENCODE_SLIM_DISABLE;
    resetV2GenerationWarnings();
    try {
      return await callback(tmp);
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in originalEnv)) delete process.env[key];
      }
      Object.assign(process.env, originalEnv);
    }
  });
}

function makeSetupContext(projectDir: string): Record<string, unknown> {
  return {
    app: { name: 'opencode', version: 'v2-permission-bridge-test' },
    options: {},
    location: {
      directory: projectDir,
      project: { id: 'project', directory: projectDir, canonical: projectDir },
    },
    agent: {
      transform: async (callback: (draft: unknown) => void) => {
        callback({
          list: () => [],
          get: () => undefined,
          default: () => {},
          update: () => {},
          remove: () => {},
        });
        return { dispose: () => {} };
      },
      reload: async () => ({}),
      list: async () => [],
    },
    mcp: {
      transform: async (callback: (draft: unknown) => void) => {
        callback({ list: () => [], set: () => {} });
        return { dispose: () => {} };
      },
    },
    session: { hook: async () => ({ dispose: () => {} }) },
  };
}

describe('createV2Setup permission rules wiring', () => {
  test.each(['project', 'bundled'] as const)(
    'R1: invalid %s skill setup cannot silently register a partial plugin',
    async (source) => {
      await withFixture(async (root) => {
        const ctx = makeSetupContext(root);
        if (source === 'project') {
          const directory = path.join(root, '.local', 'skills', 'probe');
          mkdirSync(directory, { recursive: true });
          writeFileSync(
            path.join(directory, 'SKILL.md'),
            '---\nname: 123\ndescription: fixture\n---\nbody',
          );
        } else {
          ctx.skill = {
            transform: async () => {
              throw new InvalidSkillPolicyError(
                '123',
                'bundled registration fixture',
              );
            },
          };
        }
        let cleanup: (() => void | Promise<void>) | undefined;
        try {
          const started = createV2Setup()(ctx as unknown as V2Context).then(
            (dispose) => {
              cleanup = dispose;
            },
          );
          await expect(started).rejects.toBeInstanceOf(InvalidSkillPolicyError);
        } finally {
          await cleanup?.();
        }
      });
    },
  );

  function skillDraftInventory(
    projectDir: string,
  ): NonNullable<V2Context['skill']> {
    let apply:
      | Parameters<NonNullable<V2Context['skill']>['transform']>[0]
      | undefined;
    return {
      async transform(callback) {
        apply = callback;
        return {
          dispose: () => {
            apply = undefined;
          },
        };
      },
      async list() {
        const data = [
          {
            id: 'editor-only',
            name: 'Editor display name',
            path: path.join(projectDir, 'editor', 'SKILL.md'),
            content: 'Native skill.',
          },
        ];
        apply?.({
          list: () => data,
          get: (id) => data.find((skill) => skill.id === id),
          add: (skill) => data.push(skill),
          update: () => {},
          remove: () => {},
        });
        return { location: {}, data };
      },
    };
  }

  test('registers supplemental sources without forwarding permission identities to the factory', async () => {
    await withFixture(async (fixtureRoot) => {
      const projectDir = path.join(fixtureRoot, 'project');
      const skillDir = path.join(
        projectDir,
        '.local',
        'skills',
        'supplemental-one',
      );
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        '---\nname: supplemental-one\n---\nlocal',
      );
      const ctx = makeSetupContext(projectDir);
      const inventory = skillDraftInventory(projectDir);
      ctx.skill = inventory;
      let received: Record<string, unknown> | undefined;
      const cleanup = await createV2Setup(async (input) => {
        received = input as Record<string, unknown>;
        return await OhMyOpenCodeLite(input);
      })(ctx as unknown as V2Context);
      try {
        expect(received).not.toHaveProperty('projectSkillPermissionNames');
        expect((await inventory.list?.())?.data).toContainEqual(
          expect.objectContaining({ id: 'supplemental-one' }),
        );
      } finally {
        await cleanup();
      }
    });
  }, 20_000);

  test('registers supplemental skills separately from native discovery roots', async () => {
    await withFixture(async (fixtureRoot) => {
      const projectDir = path.join(fixtureRoot, 'project');
      const createSkill = (root: string, name: string) => {
        const directory = path.join(root, name);
        mkdirSync(directory, { recursive: true });
        writeFileSync(
          path.join(directory, 'SKILL.md'),
          `---\nname: ${name}\n---\nfixture`,
        );
      };
      createSkill(path.join(projectDir, '.opencode', 'skills'), 'local-only');
      createSkill(path.join(projectDir, '.claude', 'skills'), 'native-only');
      createSkill(path.join(projectDir, '.local', 'skills'), 'eligible');
      const ctx = makeSetupContext(projectDir);
      const inventory = skillDraftInventory(projectDir);
      ctx.skill = inventory;
      const cleanup = await createV2Setup()(ctx as unknown as V2Context);
      try {
        const names = (await inventory.list?.())?.data.map(({ id }) => id);
        expect(names).toContain('eligible');
        expect(names).not.toContain('local-only');
        expect(names).not.toContain('native-only');
      } finally {
        await cleanup();
      }
    });
  }, 20_000);

  test('omits supplemental registrations when a native scan is incomplete', async () => {
    await withFixture(async (fixtureRoot) => {
      const projectDir = path.join(fixtureRoot, 'project');
      const nativeRoot = path.join(projectDir, '.claude', 'skills');
      mkdirSync(nativeRoot, { recursive: true });
      writeFileSync(path.join(nativeRoot, 'broken.md'), '---\nname: broken');
      const eligible = path.join(projectDir, '.local', 'skills', 'eligible');
      mkdirSync(eligible, { recursive: true });
      writeFileSync(
        path.join(eligible, 'SKILL.md'),
        '---\nname: eligible\n---',
      );
      const ctx = makeSetupContext(projectDir);
      const inventory = skillDraftInventory(projectDir);
      ctx.skill = inventory;
      const cleanup = await createV2Setup()(ctx as unknown as V2Context);
      try {
        const names = (await inventory.list?.())?.data.map(({ id }) => id);
        expect(names).toContain('deepwork');
        expect(names).not.toContain('eligible');
      } finally {
        await cleanup();
      }
    });
  }, 20_000);

  test('failed editor inventory withholds supplemental registrations but still calls factory', async () => {
    await withFixture(async (fixtureRoot) => {
      const projectDir = path.join(fixtureRoot, 'project');
      const nativeDir = path.join(projectDir, '.claude', 'skills', 'native');
      const eligible = path.join(projectDir, '.local', 'skills', 'eligible');
      mkdirSync(nativeDir, { recursive: true });
      mkdirSync(eligible, { recursive: true });
      writeFileSync(path.join(nativeDir, 'SKILL.md'), '---\nname: native\n---');
      writeFileSync(
        path.join(eligible, 'SKILL.md'),
        '---\nname: eligible\n---',
      );
      const ctx = makeSetupContext(projectDir);
      ctx.skill = {
        list: async () => {
          throw new Error('editor unavailable');
        },
      };
      let calls = 0;
      const added: string[] = [];
      ctx.skill.transform = async (callback: (draft: unknown) => void) => {
        callback({
          list: () => [],
          add: (entry: { id: string }) => added.push(entry.id),
        });
        return { dispose: () => {} };
      };
      const cleanup = await createV2Setup(async (input) => {
        calls++;
        return await OhMyOpenCodeLite(input);
      })(ctx as unknown as V2Context);
      try {
        expect(calls).toBe(1);
        expect(added).toEqual(CUSTOM_SKILLS.map(({ name }) => name));
      } finally {
        await cleanup();
      }
    });
  }, 20_000);

  test('incomplete editor inventory preserves the shared local-skill opt-in', async () => {
    await withFixture(async (fixtureRoot) => {
      const projectDir = path.join(fixtureRoot, 'project');
      const skillDir = path.join(
        projectDir,
        '.opencode',
        'skills',
        'local-one',
      );
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        '---\nname: local-one\n---',
      );
      const configDir = process.env.OPENCODE_CONFIG_DIR as string;
      await Bun.write(
        path.join(configDir, 'oh-my-opencode-slim.json'),
        JSON.stringify({
          companion: { enabled: false },
          agents: { oracle: { skills_include_local: true } },
        }),
      );
      const ctx = makeSetupContext(projectDir);
      ctx.skill = {
        list: async () => {
          throw new Error('editor unavailable');
        },
      };
      const registered: Array<{ name: string; [key: string]: unknown }> = [];
      ctx.agent.transform = async (callback: (draft: unknown) => void) => {
        callback({
          list: () => [],
          default: () => {},
          update: (
            name: string,
            update: (agent: Record<string, unknown>) => void,
          ) => {
            const agent: Record<string, unknown> = {};
            update(agent);
            registered.push({ name, ...agent });
          },
          remove: () => {},
        });
        return { dispose: () => {} };
      };
      const cleanup = await createV2Setup(OhMyOpenCodeLite)(
        ctx as unknown as V2Context,
      );
      try {
        const oracle = registered.find(({ name }) => name === 'oracle');
        expect(oracle).toBeDefined();
        expect(JSON.stringify(oracle)).toContain('local-one');
      } finally {
        await cleanup();
      }
    });
  }, 20_000);

  test('does not add supplemental duplicates of native or editor identities', async () => {
    await withFixture(async (fixtureRoot) => {
      const projectDir = path.join(fixtureRoot, 'project');
      const createSkill = (root: string, name: string) => {
        const directory = path.join(root, name);
        mkdirSync(directory, { recursive: true });
        writeFileSync(
          path.join(directory, 'SKILL.md'),
          `---\nname: ${name}\n---`,
        );
      };
      createSkill(
        path.join(projectDir, '.claude', 'skills'),
        'native-conflict',
      );
      createSkill(
        path.join(projectDir, '.opencode', 'skills'),
        'local-conflict',
      );
      createSkill(path.join(projectDir, '.local', 'skills'), 'native-conflict');
      createSkill(path.join(projectDir, '.local', 'skills'), 'local-conflict');
      createSkill(path.join(projectDir, '.local', 'skills'), 'editor-conflict');
      const ctx = makeSetupContext(projectDir);
      ctx.skill = {
        list: async () => ({
          location: {},
          data: [{ id: 'editor-conflict', name: 'Editor display name' }],
        }),
      };
      const addedSkills: string[] = [];
      ctx.skill.transform = async (callback: (draft: unknown) => void) => {
        callback({
          list: () => [],
          add: (skill: { id: string }) => addedSkills.push(skill.id),
        });
        return { dispose() {} };
      };
      const cleanup = await createV2Setup()(ctx as unknown as V2Context);
      try {
        expect(addedSkills).not.toContain('native-conflict');
        expect(addedSkills).not.toContain('local-conflict');
        expect(addedSkills).not.toContain('editor-conflict');
      } finally {
        await cleanup();
      }
    });
  }, 20_000);

  test('uses configured resource prefixes as a replacement, including explicit empty prefixes', async () => {
    await withFixture(async (fixtureRoot) => {
      const projectDir = path.join(fixtureRoot, 'project');
      const configDir = process.env.OPENCODE_CONFIG_DIR as string;
      const customSkill = path.join(
        projectDir,
        '.custom',
        'skills',
        'custom-one',
      );
      const defaultSkill = path.join(
        projectDir,
        '.opencode',
        'skills',
        'default-one',
      );
      mkdirSync(customSkill, { recursive: true });
      mkdirSync(defaultSkill, { recursive: true });
      writeFileSync(
        path.join(customSkill, 'SKILL.md'),
        '---\nname: custom-one\n---\ncustom',
      );
      writeFileSync(
        path.join(defaultSkill, 'SKILL.md'),
        '---\nname: default-one\n---\ndefault',
      );
      const registrations: string[][] = [];
      const base = makeSetupContext(projectDir);
      base.skill = {
        list: async () => ({ location: {}, data: [] }),
        transform: async (callback: (draft: unknown) => void) => {
          const added: Array<{ id: string }> = [];
          callback({
            list: () => [],
            add: (item: { id: string }) => added.push(item),
          });
          registrations.push(added.map(({ id }) => id));
          return { dispose: () => {} };
        },
      };

      await Bun.write(
        path.join(configDir, 'oh-my-opencode-slim.json'),
        JSON.stringify({
          companion: { enabled: false },
          resource_prefixes: ['.custom'],
        }),
      );
      const cleanupCustom = await createV2Setup()(base as unknown as V2Context);
      await cleanupCustom();
      expect(registrations).toEqual([
        [...CUSTOM_SKILLS.map(({ name }) => name), 'custom-one'],
      ]);

      registrations.length = 0;
      await Bun.write(
        path.join(configDir, 'oh-my-opencode-slim.json'),
        JSON.stringify({
          companion: { enabled: false },
          resource_prefixes: [],
        }),
      );
      const cleanupEmpty = await createV2Setup()(base as unknown as V2Context);
      await cleanupEmpty();
      expect(registrations).toEqual([CUSTOM_SKILLS.map(({ name }) => name)]);
    });
  }, 20_000);
});
