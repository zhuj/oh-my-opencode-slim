import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildResolvedAgentRegistry } from '../agents/registry';
import { compileEffectiveAgentProjection } from '../config/effective-agent-overrides';
import { loadPluginConfig } from '../config/loader';
import { RuntimeConfig } from '../config/runtime';
import { withTmpDirSync } from '../test-utils';
import {
  assertSkillIdentifier,
  assertSkillPermissionMap,
  InvalidSkillPolicyError,
  isIntegerIndexSkill,
} from './skill-policy-validation';

const INDEX_KEYS = ['0', '1', '123', '2147483648', '4294967294'];
const OTHER_KEYS = [
  '01',
  '00',
  '-0',
  '+1',
  '1.0',
  '1e2',
  '4294967295',
  '*',
  '123?',
];

test.each([...INDEX_KEYS, ...OTHER_KEYS])(
  'skill index predicate follows ECMAScript key ordering for %s',
  (value) => {
    expect(isIntegerIndexSkill(value)).toBe(
      Object.keys({ sentinel: true, [value]: false })[0] === value,
    );
  },
);

test.each(['?123', '*123', 'wild?card', 'wild*card'])(
  'rejects wildcard literal ID %s but permits the same permission pattern',
  (id) => {
    expect(() => assertSkillIdentifier(id)).toThrow(InvalidSkillPolicyError);
    expect(() =>
      compileEffectiveAgentProjection({ oracle: {} }, () => [], {
        defaultSkills: { oracle: [id] },
      }),
    ).toThrow(InvalidSkillPolicyError);
    expect(() =>
      assertSkillPermissionMap({ skill: { [id]: 'deny' } }),
    ).not.toThrow();
  },
);

test.each(['skill', '*', 's*', '?kill', 'sk???'])(
  'rejects a numeric skill key behind action pattern %s',
  (action) => {
    expect(() =>
      assertSkillPermissionMap({ [action]: { '123': 'deny' } }),
    ).toThrow(InvalidSkillPolicyError);
    expect(() =>
      assertSkillPermissionMap({ read: { '123': 'deny' } }),
    ).not.toThrow();
  },
);

test('an invalid reseed does not replace the existing projection', () => {
  const directory = 'virtual-skill-policy-reseed';
  const runtime = RuntimeConfig.init(directory, {
    agents: { oracle: { skills: ['*'] } },
  });
  const before = runtime.agentProjection();
  try {
    expect(() =>
      RuntimeConfig.init(directory, {
        agents: { oracle: { skills: ['!123'] } },
      }),
    ).toThrow(InvalidSkillPolicyError);
    expect(runtime.agentProjection()).toBe(before);
    expect(() =>
      buildResolvedAgentRegistry(runtime, {
        hostSnapshot: {
          agent: { oracle: { permission: { skill: { '123': 'deny' } } } },
        },
      }),
    ).toThrow(InvalidSkillPolicyError);
  } finally {
    RuntimeConfig.reset(directory);
  }
});

test('an invalid project denial cannot fall back to a user wildcard grant', () => {
  withTmpDirSync((root) => {
    const user = join(root, 'user');
    const project = join(root, 'project');
    mkdirSync(join(user, 'opencode'), { recursive: true });
    mkdirSync(join(project, '.opencode'), { recursive: true });
    writeFileSync(
      join(user, 'opencode', 'oh-my-opencode-slim.json'),
      JSON.stringify({ agents: { oracle: { skills: ['*'] } } }),
    );
    writeFileSync(
      join(project, '.opencode', 'oh-my-opencode-slim.json'),
      JSON.stringify({
        autoUpdate: 'invalid',
        agents: { oracle: { permission: { skill: { '123': 'deny' } } } },
      }),
    );
    const original = {
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
    };
    process.env.XDG_CONFIG_HOME = user;
    delete process.env.OPENCODE_CONFIG_DIR;
    try {
      expect(() => loadPluginConfig(project, { silent: true })).toThrow(
        InvalidSkillPolicyError,
      );
    } finally {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
