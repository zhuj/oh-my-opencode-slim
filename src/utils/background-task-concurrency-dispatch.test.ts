import { expect, test } from 'bun:test';
import { BackgroundTaskConcurrency } from './background-task-concurrency';

const CONFIG = {
  defaultConcurrency: 1,
  providerConcurrency: {},
  modelConcurrency: {},
};
const MODES = ['ordinary', 'activated'] as const;

function startAncestors(scheduler: BackgroundTaskConcurrency) {
  const ancestor = scheduler.acquire({ parentSessionID: 'root' });
  ancestor.bind('ancestor');
  const parent = scheduler.acquire({
    parentSessionID: 'ancestor',
    shareCapacity: true,
  });
  parent.bind('parent');
  return { ancestor, parent };
}

function promoteGrandchild(
  scheduler: BackgroundTaskConcurrency,
  mode: (typeof MODES)[number],
) {
  if (mode === 'activated') scheduler.pauseAdmissions('parent');
  const ticket = scheduler.acquire({
    parentSessionID: 'parent',
    shareCapacity: true,
  });
  if (mode === 'activated') {
    expect(ticket.deferActivation(() => {})).toBe(true);
    scheduler.resumeAdmissions('parent');
    expect(ticket.claimActivation()).toBe(true);
  }
  expect(ticket.snapshot().state).toBe('starting');
  return ticket;
}

test.each(MODES)(
  '%s dispatch can still share a live grandparent slot',
  (mode) => {
    const scheduler = new BackgroundTaskConcurrency(CONFIG);
    try {
      const { ancestor } = startAncestors(scheduler);
      const ticket = promoteGrandchild(scheduler, mode);

      expect(ticket.claimDispatch()).toBe(true);

      const next = scheduler.acquire({ parentSessionID: 'foreign' });
      ticket.bind('grandchild');
      expect(ticket.claimDispatch()).toBe(false);
      ticket.release();
      expect(next.snapshot().state).toBe('queued');
      ancestor.settle('completed');
      expect(next.snapshot().state).toBe('starting');
    } finally {
      scheduler.dispose();
    }
  },
);

test.each(MODES)('%s dispatch charges the freed grandparent slot', (mode) => {
  const scheduler = new BackgroundTaskConcurrency(CONFIG);
  try {
    const { ancestor, parent } = startAncestors(scheduler);
    const ticket = promoteGrandchild(scheduler, mode);
    ancestor.settle('completed');
    expect(parent.snapshot().state).toBe('running');

    expect(ticket.claimDispatch()).toBe(true);

    const next = scheduler.acquire({ parentSessionID: 'foreign' });
    expect(next.snapshot().state).toBe('queued');
    ticket.release();
    expect(next.snapshot().state).toBe('starting');
  } finally {
    scheduler.dispose();
  }
});

test.each(MODES)(
  '%s dispatch retires when the grandparent slot was taken',
  async (mode) => {
    const scheduler = new BackgroundTaskConcurrency(CONFIG);
    try {
      const { ancestor, parent } = startAncestors(scheduler);
      const ticket = promoteGrandchild(scheduler, mode);
      const occupying = scheduler.acquire({ parentSessionID: 'foreign' });
      ancestor.settle('completed');
      await occupying.ready;
      expect(parent.snapshot().state).toBe('running');

      expect(ticket.claimDispatch()).toBe(false);

      expect(ticket.snapshot().state).toBe('cancelled');
      expect(ticket.claimDispatch()).toBe(false);
      ticket.releaseIfUnbound();
      const next = scheduler.acquire({ parentSessionID: 'foreign' });
      expect(next.snapshot().state).toBe('queued');
      occupying.release();
      expect(next.snapshot().state).toBe('starting');
      expect(scheduler.snapshot()).toEqual({ active: 1, queued: 0 });
    } finally {
      scheduler.dispose();
    }
  },
);

test('dispatch cannot claim a ready activation or revive its cancelled ticket', () => {
  const scheduler = new BackgroundTaskConcurrency(CONFIG);
  try {
    startAncestors(scheduler);
    scheduler.pauseAdmissions('parent');
    const ticket = scheduler.acquire({
      parentSessionID: 'parent',
      shareCapacity: true,
    });
    const revoked: string[] = [];
    expect(ticket.deferActivation((state) => revoked.push(state))).toBe(true);
    expect(ticket.claimDispatch()).toBe(false);
    scheduler.resumeAdmissions('parent');

    expect(ticket.claimDispatch()).toBe(false);
    expect(scheduler.isActivationPending(ticket.id)).toBe(true);
    expect(revoked).toEqual([]);
    ticket.cancel();
    expect(ticket.claimActivation()).toBe(false);
    expect(ticket.claimDispatch()).toBe(false);
    expect(revoked).toEqual(['cancelled']);
  } finally {
    scheduler.dispose();
  }
});

test('dispatch cannot claim a starting ticket before readiness is resolved', async () => {
  let observe = () => {};
  const scheduler = new BackgroundTaskConcurrency(CONFIG, {
    onQueueChange: () => observe(),
  });
  try {
    const occupying = scheduler.acquire({});
    const ticket = scheduler.acquire({});
    const duringPromotion: boolean[] = [];
    observe = () => {
      if (ticket.snapshot().state === 'starting')
        duringPromotion.push(ticket.claimDispatch());
    };

    occupying.release();
    await ticket.ready;

    expect(duringPromotion).toEqual([false]);
    expect(ticket.claimDispatch()).toBe(true);
  } finally {
    scheduler.dispose();
  }
});

test('dispatch preserves capacity already charged by activation', () => {
  const scheduler = new BackgroundTaskConcurrency(CONFIG);
  try {
    const { ancestor } = startAncestors(scheduler);
    scheduler.pauseAdmissions('parent');
    const ticket = scheduler.acquire({
      parentSessionID: 'parent',
      shareCapacity: true,
    });
    expect(ticket.deferActivation(() => {})).toBe(true);
    scheduler.resumeAdmissions('parent');
    ancestor.settle('completed');
    expect(ticket.claimActivation()).toBe(true);

    expect(ticket.claimDispatch()).toBe(true);

    const next = scheduler.acquire({});
    expect(next.snapshot().state).toBe('queued');
    ticket.release();
    expect(next.snapshot().state).toBe('starting');
  } finally {
    scheduler.dispose();
  }
});

test('dispatch preserves explicit bypass while capacity is full and admission paused', () => {
  const scheduler = new BackgroundTaskConcurrency(CONFIG);
  try {
    const occupying = scheduler.acquire({ parentSessionID: 'foreign' });
    scheduler.pauseAdmissions('parent');
    const request = { parentSessionID: 'parent', shareCapacity: true };
    const foreground = scheduler.acquire({ ...request, background: false });
    const bypass = scheduler.acquire({ ...request, bypassCapacity: true });

    expect(foreground.claimDispatch()).toBe(true);
    expect(bypass.claimDispatch()).toBe(true);

    foreground.release();
    bypass.release();
    const next = scheduler.acquire({ parentSessionID: 'foreign' });
    expect(next.snapshot().state).toBe('queued');
    occupying.release();
    expect(next.snapshot().state).toBe('starting');
  } finally {
    scheduler.dispose();
  }
});
