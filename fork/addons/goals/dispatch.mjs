import { randomUUID } from 'node:crypto';
import { requireGoal } from './schema.mjs';
import { checkScope } from './spec.mjs';

const nextSteps = {
  deadline: 'Review evidence and explicitly extend the deadline.',
  budget: 'Review evidence and explicitly increase the exhausted limit.',
  user_pause: 'Resume explicitly when ready.',
  human_required: 'Confirm the remaining human criteria.',
  verifier_unavailable: 'Provide an approved, supported verifier for the remaining criteria.',
  native_goal: 'Pause the native goal before using managed continuations.',
  usage_limit: 'Review the provider limit and resume explicitly.',
  thread_unavailable: 'Restore thread access and resume explicitly.',
  workspace_changed: 'Rebind the goal to the current workspace and review its evidence.',
  uncertain_start: 'Reconcile the previous run before resuming.',
  provider_unavailable: 'Restore the provider connection and resume explicitly.',
  agent_blocked: 'Review the remaining criteria and provide the missing input.',
};

const result = (goal, reservation = null, stopping = []) => ({ goal, reservation, stopping, eventId: goal.eventId });

export function createDispatch({ now, get, all, run, tx, load, snapshot, canVerify }) {
  const activeJobs = `status IN ('reserved','starting','running','stopping')`;
  const inFlight = (goalId) => get(`SELECT id FROM bfwht_goal_dispatch WHERE goalId=? AND ${activeJobs}`, goalId);
  const jobById = (id) => get('SELECT * FROM bfwht_goal_dispatch WHERE id=?', id);
  const jobByTurn = (goalId, turnId) => get('SELECT * FROM bfwht_goal_dispatch WHERE goalId=? AND turnId=?', goalId, turnId);

  function block(goal, reason, status = 'blocked') {
    requireGoal(status === 'abandoned' || Object.hasOwn(nextSteps, reason), 'invalid-block-reason');
    const eventId = status === 'blocked' ? `${goal.id}:blocked:${goal.generation + 1}` : null;
    const nextStatus = status === 'blocked' && goal.status === 'proposed' ? 'proposed' : status;
    run(`UPDATE bfwht_goal SET status=?,reason=?,nextStep=?,eventId=?,generation=generation+1,updatedAt=? WHERE id=?`,
      nextStatus, reason, nextSteps[reason] ?? null, eventId, now(), goal.id);
    run("UPDATE bfwht_goal_dispatch SET status='cancelled' WHERE goalId=? AND status='reserved'", goal.id);
    run("UPDATE bfwht_goal_dispatch SET status='stopping' WHERE goalId=? AND status IN ('starting','running')", goal.id);
    return result(snapshot(load(goal.id)), null,
      all("SELECT * FROM bfwht_goal_dispatch WHERE goalId=? AND status='stopping'", goal.id));
  }

  function changeState(actor, id, reason, abandon = false) {
    return tx(() => {
      const goal = load(id);
      checkScope(actor, goal, reason === 'agent_blocked' ? ['owner', 'agent'] : ['owner']);
      requireGoal(['proposed', 'active', 'blocked'].includes(goal.status), 'invalid-state');
      if (!abandon && goal.reason === reason) {
        return result(snapshot(goal), null,
          all("SELECT * FROM bfwht_goal_dispatch WHERE goalId=? AND status='stopping'", id));
      }
      return block(goal, reason, abandon ? 'abandoned' : 'blocked');
    });
  }

  function startTurn(goal, turnId, runId) {
    requireGoal(typeof turnId === 'string' && turnId.length > 0 && turnId.length <= 256, 'invalid-turn');
    requireGoal(!inFlight(goal.id), 'continuation-in-flight');
    run('UPDATE bfwht_goal SET turns=turns+1, updatedAt=? WHERE id=?', now(), goal.id);
    run(`INSERT INTO bfwht_goal_dispatch(id,goalId,triggerId,generation,status,leaseUntil,turnId,runId)
      VALUES(?,?,?,?,'running',?,?,?)`, randomUUID(), goal.id, `manual:${turnId}`, goal.generation, goal.deadline, turnId, runId ?? null);
    return load(goal.id);
  }

  function beginTurn(actor, id, turnId, runId) {
    return tx(() => {
      let goal = load(id);
      checkScope(actor, goal, ['owner']);
      if (goal.status !== 'active') return snapshot(goal);
      if (goal.deadline <= now()) return block(goal, 'deadline').goal;
      if (jobByTurn(id, turnId)) return snapshot(goal);
      if (goal.turns >= goal.turnLimit) return block(goal, 'budget').goal;
      goal = startTurn(goal, turnId, runId);
      return snapshot(goal);
    });
  }

  function finishTurn(actor, id, turnId, unavailable = null) {
    return tx(() => {
      const goal = load(id);
      checkScope(actor, goal, ['owner']);
      const existing = jobByTurn(id, turnId);
      if (existing?.status === 'stopping') run("UPDATE bfwht_goal_dispatch SET status='cancelled' WHERE id=?", existing.id);
      if (goal.status !== 'active') return result(snapshot(goal));
      if (goal.deadline <= now()) return block(goal, 'deadline');
      if (existing?.status !== 'running' || existing.generation !== goal.generation) return result(snapshot(goal));
      run("UPDATE bfwht_goal_dispatch SET status='done' WHERE goalId=? AND turnId=?", id, turnId);
      const view = snapshot(goal);
      if (view.items.length && view.items.every(({ passed }) => passed)) {
        const timestamp = now();
        run("UPDATE bfwht_goal SET status='achieved',achievedAt=?,updatedAt=? WHERE id=?", timestamp, timestamp, id);
        return result(snapshot(load(id)));
      }
      if (unavailable) return block(goal, unavailable);
      const missing = view.items.filter(({ passed }) => !passed);
      if (missing.every(({ mode }) => mode === 'human')) return block(goal, 'human_required');
      if (missing.some((item) => item.mode !== 'human' && !canVerify(item))) return block(goal, 'verifier_unavailable');
      if (goal.turns >= goal.turnLimit || goal.nudges >= goal.nudgeLimit) return block(goal, 'budget');
      const reservationId = randomUUID();
      run(`INSERT INTO bfwht_goal_dispatch(id,goalId,triggerId,generation,status,leaseUntil)
        VALUES(?,?,?,?,'reserved',?)`, reservationId, id, `nudge:${turnId}`, goal.generation, goal.deadline);
      run('UPDATE bfwht_goal SET turns=turns+1,nudges=nudges+1,updatedAt=? WHERE id=?', now(), id);
      return result(snapshot(load(id)), jobById(reservationId));
    });
  }

  function claim(id, unavailable = null) {
    return tx(() => {
      const job = jobById(id);
      if (job?.status !== 'reserved') return null;
      const goal = load(job.goalId);
      if (goal.status !== 'active' || goal.generation !== job.generation) return null;
      if (job.leaseUntil <= now() || unavailable) {
        block(goal, job.leaseUntil <= now() ? 'deadline' : unavailable);
        return null;
      }
      run("UPDATE bfwht_goal_dispatch SET status='starting' WHERE id=?", id);
      return { ...job, status: 'starting', goal: snapshot(goal) };
    });
  }

  function started(id, turnId, runId) {
    return tx(() => {
      const job = jobById(id);
      if (!job || !['starting', 'stopping'].includes(job.status)) return false;
      const goal = load(job.goalId);
      if (job.status === 'starting' && goal.status === 'active' && goal.deadline <= now()) block(goal, 'deadline');
      const current = jobById(id);
      const accepted = current.status === 'starting' && goal.status === 'active' && goal.generation === job.generation;
      run('UPDATE bfwht_goal_dispatch SET status=?,turnId=?,runId=? WHERE id=?',
        accepted ? 'running' : 'stopping', turnId, runId, id);
      return accepted;
    });
  }

  function stopUnknown(jobId) {
    return tx(() => {
      const job = jobById(jobId);
      if (!job || !['running', 'starting'].includes(job.status)) return null;
      return block(load(job.goalId), 'uncertain_start');
    });
  }

  function acknowledgeStopped(jobId) {
    run("UPDATE bfwht_goal_dispatch SET status='cancelled' WHERE id=? AND status='stopping'", jobId);
  }

  function expire() {
    return tx(() => all("SELECT * FROM bfwht_goal WHERE status='active' AND deadline<=?", now())
      .map((goal) => block(goal, 'deadline')));
  }

  return { inFlight, block, api: {
    beginTurn, finishTurn, claim, started, stopUnknown, acknowledgeStopped, expire,
    pause: (actor, id) => changeState(actor, id, 'user_pause'),
    requestBlock: (actor, id) => changeState(actor, id, 'agent_blocked'),
    abandon: (actor, id) => changeState(actor, id, null, true),
    pendingDispatches: () => all(`SELECT * FROM bfwht_goal_dispatch WHERE ${activeJobs} ORDER BY id`),
  } };
}
