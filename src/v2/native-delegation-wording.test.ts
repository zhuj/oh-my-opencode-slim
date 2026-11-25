/**
 * Native delegation vocabulary belongs to host tool descriptions. Generated
 * role prompts keep workflow policy without repeating tool names, argument
 * syntax, or model-selection mechanics.
 */

import { describe, expect, test } from 'bun:test';
import { createAgents } from '../agents';
import { buildOrchestratorPrompt } from '../agents/orchestrator';
import type { PluginConfig } from '../config';
import { CouncilConfigSchema } from '../config';
import { RuntimeConfig } from '../config/runtime';
import { delegationWording } from './delegation';

const TEST_DIRECTORY = 'runtime-test-native-delegation-wording';

function runtimeFor(config: PluginConfig | undefined = {}) {
  RuntimeConfig.reset(TEST_DIRECTORY);
  RuntimeConfig.init(TEST_DIRECTORY, config ?? {});
  return RuntimeConfig.get(TEST_DIRECTORY);
}

function councilConfig() {
  return CouncilConfigSchema.parse({
    presets: { default: { alpha: { model: 'test/councillor' } } },
  });
}

function configuredAgents(hostFlavor?: string) {
  return createAgents(
    runtimeFor({
      council: councilConfig(),
      disabled_agents: [],
    }),
    { hostFlavor },
  );
}

describe('delegationWording', () => {
  test("v2 → { tool: 'subagent', agentParam: 'agent', resumeParam: 'sessionID' }", () => {
    expect(delegationWording()).toEqual({
      tool: 'subagent',
      agentParam: 'agent',
      resumeParam: 'sessionID',
    });
  });
});

describe('buildOrchestratorPrompt delegation vocabulary', () => {
  test('v2 leaves completion mechanics to native tool descriptions', () => {
    const prompt = buildOrchestratorPrompt();

    expect(prompt).not.toContain('completion notifications resume you');
    expect(prompt).not.toContain('wake scheduler resume you');
    expect(prompt).not.toContain('`subagent` calls in one message');
    expect(prompt).not.toContain('subagent_type');
    expect(prompt).not.toContain('task(');
    expect(prompt).not.toContain('task_id');
  });

  test('the default prompt does not repeat host completion guidance', () => {
    const prompt = buildOrchestratorPrompt();

    expect(prompt).not.toContain('completion notifications resume you');
    expect(prompt).not.toContain('`task` calls in one message');
    expect(prompt).not.toContain('subagent(');
  });
});

describe('createAgents native delegation vocabulary', () => {
  test.each([undefined, 'v2'])(
    '%s does not disclose hidden Council seat identities in the registered prompt',
    (hostFlavor) => {
      const agents = configuredAgents(hostFlavor);
      expect(agents.map(({ name }) => name)).toContain('councillor-alpha');
      const prompt = agents.find(({ name }) => name === 'orchestrator')?.config
        .prompt;
      expect(prompt).toBeString();
      expect(prompt).not.toContain('councillor-alpha');
    },
  );

  test('v2 does not adopt the v1 task_revive-first rule', () => {
    const v2 = configuredAgents('v2').find(
      ({ name }) => name === 'orchestrator',
    )?.config.prompt;
    expect(v2).toBeString();

    expect(v2).not.toContain('task_result');
    expect(v2).not.toContain('task_revive');
    expect(v2).not.toContain(
      'Only sessions listed under Reusable Sessions may be resumed with `subagent()`.',
    );
    expect(v2).not.toContain('task_revive(task_id:');
    expect(v2).not.toContain('task_id');
    expect(v2).not.toContain('task(');
  });
});
