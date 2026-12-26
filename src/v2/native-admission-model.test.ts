import { describe, expect, test } from 'bun:test';
import { readNativeModel, toNativeModel } from './model-selection';
import { resolveNativeAdmissionModel } from './setup';
import type { V2Context } from './types';

describe('native model reference compatibility', () => {
  test('prefers the selectable id and falls back to a legacy modelID', () => {
    expect(
      readNativeModel({
        providerID: 'proxy',
        modelID: 'upstream-name',
        id: 'team/model:latest',
        variant: 'high',
      }),
    ).toEqual({ id: 'proxy/team/model:latest', variant: 'high' });
    expect(readNativeModel({ providerID: 'proxy', modelID: 'model' })?.id).toBe(
      'proxy/model',
    );
  });

  test('requires a provider and honors an explicit variant over the suffix', () => {
    expect(toNativeModel({ id: 'model' })).toBeUndefined();
    expect(toNativeModel({ id: 'proxy/model#high' })).toEqual({
      providerID: 'proxy',
      id: 'model',
      variant: 'high',
    });
    expect(toNativeModel({ id: 'proxy/model#high', variant: 'low' })).toEqual({
      providerID: 'proxy',
      id: 'model',
      variant: 'low',
    });
  });
});

describe('native admission model accounting', () => {
  const context = (
    session: Record<string, unknown>,
    agent: Record<string, unknown>,
  ) =>
    ({
      session: { get: async () => ({ data: session }) },
      agent: { list: async () => ({ data: [agent] }) },
    }) as Pick<V2Context, 'agent' | 'session'>;

  test('R8: only named child absence is advisory for model accounting', async () => {
    const missing = Object.assign(new Error('Session not found'), {
      _tag: 'SessionNotFoundError',
      sessionID: 'ses_missing',
    });
    let error: Error = missing;
    const ctx = context({}, { id: 'explorer' });
    ctx.session.get = async () => {
      throw error;
    };
    const input = { agent: 'explorer', sessionID: 'ses_missing' };
    await expect(
      resolveNativeAdmissionModel(ctx, input, 'ses_parent'),
    ).resolves.toBeUndefined();
    await expect(
      resolveNativeAdmissionModel(
        ctx,
        { sessionID: input.sessionID },
        'ses_parent',
      ),
    ).rejects.toBe(missing);
    await expect(
      resolveNativeAdmissionModel(
        ctx,
        { ...input, sessionID: 'ses_other' },
        'ses_parent',
      ),
    ).rejects.toBe(missing);
    error = new Error('Cannot account');
    await expect(
      resolveNativeAdmissionModel(ctx, input, 'ses_parent'),
    ).rejects.toBe(error);
  });

  test('retains the literal model ID and variant for activation identity', async () => {
    const ctx = context(
      { model: { providerID: 'openai', id: 'selected' } },
      {
        id: 'explorer',
        model: {
          providerID: 'proxy',
          id: 'team/model:latest',
          variant: 'high',
        },
      },
    );
    expect(
      await resolveNativeAdmissionModel(
        ctx,
        { agent: 'explorer' },
        'ses_parent',
      ),
    ).toBe('proxy/team/model:latest#high');
  });

  test('inherits the native parent selection when the agent has no pin', async () => {
    const ctx = context(
      { model: { providerID: 'ollama', modelID: 'qwen:latest' } },
      { id: 'explorer' },
    );
    expect(
      await resolveNativeAdmissionModel(
        ctx,
        { agent: 'explorer' },
        'ses_parent',
      ),
    ).toBe('ollama/qwen:latest');
  });

  test('uses the resolved parent prompt model when Session.Info has no pin', async () => {
    const ctx = context({}, { id: 'explorer' });
    expect(
      await resolveNativeAdmissionModel(
        ctx,
        { agent: 'explorer' },
        'ses_parent',
        { providerID: 'openai', id: 'selected' },
      ),
    ).toBe('openai/selected');
  });

  test('an unchanged native continuation retains the child selection', async () => {
    const ctx = context(
      {
        id: 'ses_child',
        parentID: 'ses_parent',
        agent: 'explorer',
        model: { providerID: 'openai', id: 'manual-child' },
      },
      { id: 'explorer', model: { providerID: 'openai', id: 'configured' } },
    );
    expect(
      await resolveNativeAdmissionModel(
        ctx,
        { agent: 'explorer', sessionID: 'ses_child' },
        'ses_parent',
      ),
    ).toBe('openai/manual-child');
  });

  test('a native agent switch uses its new model, or retains the child model without one', async () => {
    const session = {
      id: 'ses_child',
      parentID: 'ses_parent',
      agent: 'fixer',
      model: { providerID: 'openai', id: 'manual-child' },
    };
    const input = { agent: 'explorer', sessionID: 'ses_child' };
    expect(
      await resolveNativeAdmissionModel(
        context(session, {
          id: 'explorer',
          model: { providerID: 'openai', id: 'configured' },
        }),
        input,
        'ses_parent',
      ),
    ).toBe('openai/configured');
    expect(
      await resolveNativeAdmissionModel(
        context(session, { id: 'explorer' }),
        input,
        'ses_parent',
      ),
    ).toBe('openai/manual-child');
  });

  test('does not invent a model when the native selection is unavailable', async () => {
    expect(
      await resolveNativeAdmissionModel(
        context({}, {}),
        { agent: 'unknown' },
        'ses_parent',
      ),
    ).toBeUndefined();
  });

  test.each([
    { id: 'ses_child', parentID: 'ses_other' },
    { id: 'ses_other', parentID: 'ses_parent' },
  ])(
    'F2: no admission model from an unowned or mismatched child (%j)',
    async (identity) => {
      const ctx = context(
        {
          ...identity,
          agent: 'explorer',
          model: { providerID: 'private', id: 'child' },
        },
        { id: 'explorer' },
      );
      expect(
        await resolveNativeAdmissionModel(
          ctx,
          { agent: 'explorer', sessionID: 'ses_child' },
          'ses_parent',
        ),
      ).toBeUndefined();
    },
  );
});
