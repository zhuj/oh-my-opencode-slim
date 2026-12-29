import { expect, test } from 'bun:test';
import { BackgroundTaskConcurrency } from './background-task-concurrency';

const CONFIG = {
  defaultConcurrency: 1,
  providerConcurrency: {},
  modelConcurrency: {},
};

function holdReservation(
  scheduler: BackgroundTaskConcurrency,
  admissionID: string,
  taskID: string,
) {
  const hold = scheduler.tryHoldReservation(admissionID, taskID);
  if (!hold) throw new Error('Expected a live reservation');
  return hold;
}

test('reservation continuity keeps the sole slot while an approval is pending', async () => {
  const dependencyModel = 'openai/dependent';
  const scheduler = new BackgroundTaskConcurrency({
    ...CONFIG,
    modelConcurrency: { [dependencyModel]: 1 },
  });
  try {
    const original = scheduler.acquire({
      id: 'original',
      parentSessionID: 'owner',
    });
    original.bind('native');
    const hold = holdReservation(scheduler, original.id, 'native');
    const claimed = hold.claimDispatch();
    const next = scheduler.acquire({ parentSessionID: 'foreign' });
    const dependent = scheduler.acquire({
      parentSessionID: 'owner',
      model: dependencyModel,
      dependsOn: ['original'],
    });

    original.settle('completed');

    expect(next.snapshot().state).toBe('queued');
    expect(original.snapshot().state).toBe('completed');
    expect(dependent.snapshot().state).toBe('starting');
    expect(hold.id).not.toBe(original.id);
    expect(hold.snapshot()).toMatchObject({
      parentSessionID: 'owner',
      previousSessionIDs: ['native'],
      state: 'starting',
    });
    expect(hold.snapshot().assignedSessionID).toBeUndefined();
    expect(claimed).toBe(true);
    await hold.ready;
    hold.settle('error');
    hold.releaseIfUnbound();
    expect(next.snapshot().state).toBe('starting');
  } finally {
    scheduler.dispose();
  }
});

test('reservation continuity shares one charge across independently settled holds', () => {
  const scheduler = new BackgroundTaskConcurrency(CONFIG);
  try {
    const original = scheduler.acquire({});
    original.bind('native');
    const first = holdReservation(scheduler, original.id, 'native');
    const second = holdReservation(scheduler, original.id, 'native');
    const next = scheduler.acquire({});
    expect(scheduler.snapshot()).toEqual({ active: 1, queued: 1 });

    expect(first.claimDispatch()).toBe(true);
    first.bind('native');
    first.settle('completed');
    first.releaseIfUnbound();
    expect(original.snapshot().state).toBe('running');
    expect(next.snapshot().state).toBe('queued');

    original.settle('completed');
    expect(second.claimDispatch()).toBe(true);
    second.bind('native', { share: true });
    second.bind('native', { share: true });
    const third = holdReservation(scheduler, second.id, 'native');
    second.settle('completed');
    second.release();
    expect(next.snapshot().state).toBe('queued');
    third.releaseIfUnbound();
    third.releaseIfUnbound();
    expect(next.snapshot().state).toBe('starting');
    expect(scheduler.snapshot()).toEqual({ active: 1, queued: 0 });
  } finally {
    scheduler.dispose();
  }
});

test('reservation continuity fails closed on stale, mismatched, borrowed or recovered records', () => {
  const scheduler = new BackgroundTaskConcurrency(CONFIG);
  try {
    const original = scheduler.acquire({});
    original.bind('native');
    const borrower = scheduler.acquire({
      parentSessionID: 'native',
      shareCapacity: true,
    });
    borrower.bind('borrower');
    scheduler.restoreTask('recovered', undefined, 'owner');
    const recovered = scheduler.list('owner')[0];
    if (!recovered) throw new Error('Expected a recovery record');
    const before = scheduler.list();

    expect(scheduler.tryHoldReservation(original.id, 'other')).toBeUndefined();
    expect(
      scheduler.tryHoldReservation(borrower.id, 'borrower'),
    ).toBeUndefined();
    expect(
      scheduler.tryHoldReservation(recovered.id, 'recovered'),
    ).toBeUndefined();
    expect(scheduler.list()).toEqual(before);
    const hold = holdReservation(scheduler, original.id, 'native');
    expect(() => hold.bind('other')).toThrow();
    expect(hold.snapshot().state).toBe('starting');
    original.settle('completed');
    expect(scheduler.tryHoldReservation(original.id, 'native')).toBeUndefined();
    hold.releaseIfUnbound();
  } finally {
    scheduler.dispose();
  }
});

test('reservation continuity migrates the charge while its only hold is unbound', () => {
  const model = 'openai/migrated';
  const scheduler = new BackgroundTaskConcurrency({
    ...CONFIG,
    modelConcurrency: { [model]: 1 },
  });
  try {
    const original = scheduler.acquire({});
    original.bind('native');
    const hold = holdReservation(scheduler, original.id, 'native');
    original.settle('completed');
    const defaultLane = scheduler.acquire({});
    expect(defaultLane.snapshot().state).toBe('queued');
    expect(scheduler.restoreTask('native')).toBeUndefined();
    expect(scheduler.holdsReservation('native')).toBe(false);

    scheduler.migrateTask('native', model);

    expect(defaultLane.snapshot().state).toBe('starting');
    expect(hold.snapshot().model).toBe(model);
    const next = scheduler.acquire({ model });
    expect(next.snapshot().state).toBe('queued');
    expect(scheduler.waitsOnBoundTask(next.id)).toBe(false);
    expect(hold.claimDispatch()).toBe(true);
    hold.bind('native', { share: true });
    expect(scheduler.holdsReservation('native')).toBe(true);
    expect(
      scheduler.waitsOnBoundTask(
        next.id,
        (id, taskID) => id === hold.id && taskID === 'native',
      ),
    ).toBe(true);
    hold.cancel();
    expect(next.snapshot().state).toBe('starting');
  } finally {
    scheduler.dispose();
  }
});

test('reservation continuity counts a shared slot once in the blocker walk', () => {
  const scheduler = new BackgroundTaskConcurrency({
    ...CONFIG,
    defaultConcurrency: 2,
  });
  try {
    const original = scheduler.acquire({});
    original.bind('native');
    const hold = holdReservation(scheduler, original.id, 'native');
    expect(hold.claimDispatch()).toBe(true);
    hold.bind('native', { share: true });
    const other = scheduler.acquire({});
    other.bind('other');
    const next = scheduler.acquire({});

    expect(
      scheduler.waitsOnBoundTask(next.id, (_id, taskID) => taskID === 'native'),
    ).toBe(false);
    expect(
      scheduler.waitsOnBoundTask(next.id, (id) => id !== original.id),
    ).toBe(true);
    expect(scheduler.waitsOnBoundTask(next.id)).toBe(true);
  } finally {
    scheduler.dispose();
  }
});

test('reservation continuity releases an outstanding hold on disposal', () => {
  const scheduler = new BackgroundTaskConcurrency(CONFIG);
  try {
    const original = scheduler.acquire({});
    original.bind('native');
    const hold = holdReservation(scheduler, original.id, 'native');
    const next = scheduler.acquire({});
    original.release();
    expect(next.snapshot().state).toBe('queued');

    scheduler.dispose();

    expect(hold.claimDispatch()).toBe(false);
    expect(hold.snapshot().state).toBe('cancelled');
    expect(next.snapshot().state).toBe('cancelled');
    expect(scheduler.snapshot()).toEqual({ active: 0, queued: 0 });
    hold.releaseIfUnbound();
  } finally {
    scheduler.dispose();
  }
});

test('hold model lane rejects an off-lane target and ordinary admission waits', () => {
  const scheduler = new BackgroundTaskConcurrency({
    ...CONFIG,
    modelConcurrency: { 'openai/a': 1, 'openai/b': 1 },
  });
  try {
    const original = scheduler.acquire({ model: 'openai/a' });
    original.bind('native');
    const occupying = scheduler.acquire({ model: 'openai/b' });
    const before = scheduler.list();
    expect(
      scheduler.tryHoldReservation(original.id, 'native', 'openai/b#fast'),
    ).toBeUndefined();
    expect(scheduler.list()).toEqual(before);
    const fallback = scheduler.acquire({
      model: 'openai/b',
      previousSessionID: 'native',
    });
    expect(fallback.snapshot().state).toBe('queued');
    occupying.release();
    expect(fallback.snapshot().state).toBe('starting');
  } finally {
    scheduler.dispose();
  }
});

const LANES = ['model', 'provider'] as const;

test.each(LANES)('hold model lane shares a cap-one %s slot', (tier) => {
  const model = 'openai/a';
  const target = tier === 'model' ? model : 'openai/b';
  const scheduler = new BackgroundTaskConcurrency({
    ...CONFIG,
    providerConcurrency: { openai: 1 },
    modelConcurrency: tier === 'model' ? { [model]: 1 } : {},
  });
  try {
    const original = scheduler.acquire({ model });
    original.bind('native');
    const ref = `${target}#fast`;
    const hold = scheduler.tryHoldReservation(original.id, 'native', ref);
    expect(hold?.claimDispatch()).toBe(true);
    const next = scheduler.acquire({ model: target });
    expect(scheduler.snapshot()).toEqual({ active: 1, queued: 1 });
    original.release();
    expect(next.snapshot().state).toBe('queued');
    hold?.releaseIfUnbound();
    expect(next.snapshot().state).toBe('starting');
  } finally {
    scheduler.dispose();
  }
});
