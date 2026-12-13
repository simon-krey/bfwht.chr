export function createGoalRunner(store, provider) {
  const starting = new Map();
  const checks = new Map();
  const stopping = new Map();

  async function interrupt(jobId, runId) {
    if (!stopping.has(jobId)) {
      const interrupted = Promise.resolve().then(() => provider.interrupt(runId)).then(() => {
        store.acknowledgeStopped(jobId);
      }).finally(() => { stopping.delete(jobId); });
      stopping.set(jobId, interrupted);
    }
    await stopping.get(jobId);
  }

  async function stop(change) {
    if (!change || change.goal.status === 'active') return;
    for (const controller of checks.get(change.goal.id) ?? []) controller.abort();
    await Promise.all(change.stopping.map(async (job) => {
      starting.get(job.id)?.abort();
      if (job.runId) await interrupt(job.id, job.runId);
    }));
  }

  async function dispatch(reservation, goal) {
    const job = store.claim(reservation.id, provider.getAvailability(goal));
    if (!job) return;
    const controller = new AbortController();
    starting.set(job.id, controller);
    try {
      const started = await provider.start(job, controller.signal);
      if (!started?.runId || !started.turnId) throw new Error('Provider did not identify its run');
      if (!store.started(job.id, started.turnId, started.runId)) await interrupt(job.id, started.runId);
    } catch (error) {
      await stop(store.stopUnknown(job.id));
      throw error;
    } finally {
      starting.delete(job.id);
    }
  }

  async function finish(actor, id, turnId) {
    const goal = store.read(actor, id);
    const change = store.finishTurn(actor, id, turnId, provider.getAvailability(goal));
    await stop(change);
    if (change.reservation) await dispatch(change.reservation, change.goal);
    return store.read(actor, id);
  }

  async function check(actor, id, itemId, options = {}) {
    const controller = new AbortController();
    const active = checks.get(id) ?? new Set();
    active.add(controller);
    checks.set(id, active);
    try {
      const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
      return await store.check(actor, id, itemId, { ...options, signal });
    } finally {
      active.delete(controller);
      if (!active.size) checks.delete(id);
    }
  }

  async function expire() {
    await Promise.all(store.expire().map(stop));
  }

  async function recover() {
    await expire();
    for (const job of store.pendingDispatches()) {
      if (job.status === 'reserved') {
        const owner = provider.ownerForReserved?.(job.goalId);
        if (owner) await dispatch(job, store.read(owner, job.goalId));
        continue;
      }
      const observation = await provider.reconcile?.(job);
      if (job.status === 'running' && observation === 'bound') continue;
      await stop(store.stopUnknown(job.id));
      if (observation === 'stopped') store.acknowledgeStopped(job.id);
      else if (job.status === 'stopping' && job.runId) await interrupt(job.id, job.runId);
    }
  }

  function watchDeadlines(onError, intervalMs = 1000) {
    const timer = setInterval(() => { void expire().catch(onError); }, intervalMs);
    timer.unref();
    return () => clearInterval(timer);
  }

  return {
    finish, check, expire, recover, watchDeadlines,
    pause: async (actor, id) => stop(store.pause(actor, id)),
    abandon: async (actor, id) => stop(store.abandon(actor, id)),
    requestBlock: async (actor, id) => stop(store.requestBlock(actor, id)),
  };
}
