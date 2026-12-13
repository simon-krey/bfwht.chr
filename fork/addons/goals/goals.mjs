import { randomUUID } from 'node:crypto';
import { goalTransaction, initializeGoalSchema, requireGoal } from './schema.mjs';
import { checkScope, parseBudget, parseProposal } from './spec.mjs';
import { createDispatch } from './dispatch.mjs';

export function createGoalStore(database, { now = Date.now, verifier } = {}) {
  initializeGoalSchema(database);
  const get = (sql, ...args) => database.prepare(sql).get(...args);
  const all = (sql, ...args) => database.prepare(sql).all(...args);
  const run = (sql, ...args) => database.prepare(sql).run(...args);
  const tx = (work) => goalTransaction(database, work);
  const canVerify = (item) => Boolean(verifier && (verifier.canVerify?.(item) ?? true));

  function load(id) {
    const goal = get('SELECT * FROM bfwht_goal WHERE id = ?', id);
    requireGoal(goal, 'goal-not-found');
    return goal;
  }

  function read(actor, id) {
    const goal = load(id);
    checkScope(actor, goal);
    return snapshot(goal);
  }

  function snapshot(goal) {
    const items = all('SELECT * FROM bfwht_goal_item WHERE goalId = ? AND retired = 0 ORDER BY position', goal.id)
      .map((row) => {
        const item = { ...row, spec: JSON.parse(row.spec) };
        const evidence = all('SELECT * FROM bfwht_goal_evidence WHERE itemId = ? ORDER BY id', item.id)
          .map((record) => ({ ...record, passed: Boolean(record.passed), current: record.revision === item.revision }));
        const last = evidence.findLast((record) => record.current);
        const passed = Boolean(last?.passed && (item.mode === 'human' ||
          (last.basis !== null && last.basis === verifier?.current(item, goal))));
        return { ...item, evidence, passed };
      });
    return { ...goal, items };
  }

  function writeItems(goalId, items) {
    const before = all('SELECT * FROM bfwht_goal_item WHERE goalId = ? AND retired = 0 ORDER BY position', goalId);
    for (const [position, item] of items.entries()) {
      const current = before[position];
      const spec = JSON.stringify(item.spec);
      if (!current) {
        run('INSERT INTO bfwht_goal_item(id, goalId, position, mode, text, spec) VALUES(?,?,?,?,?,?)',
          randomUUID(), goalId, position, item.mode, item.text, spec);
      } else if (current.mode !== item.mode || current.text !== item.text || current.spec !== spec) {
        run('UPDATE bfwht_goal_item SET mode=?, text=?, spec=?, revision=revision+1 WHERE id=?',
          item.mode, item.text, spec, current.id);
      }
    }
    run('UPDATE bfwht_goal_item SET retired=1, revision=revision+1 WHERE goalId=? AND retired=0 AND position>=?',
      goalId, items.length);
  }

  function propose(actor, request) {
    requireGoal(['owner', 'agent'].includes(actor.role) && actor.threadId && actor.workspaceId, 'forbidden');
    const { title, items, budget } = parseProposal(request);
    return tx(() => {
      requireGoal(!get("SELECT id FROM bfwht_goal WHERE threadId=? AND status IN ('proposed','active','blocked')", actor.threadId), 'goal-exists');
      const id = randomUUID();
      const timestamp = now();
      run(`INSERT INTO bfwht_goal(id,threadId,workspaceId,title,status,createdAt,updatedAt,durationMs,turnLimit,nudgeLimit)
        VALUES(?,?,?,?,'proposed',?,?,?,?,?)`,
      id, actor.threadId, actor.workspaceId, title, timestamp, timestamp, budget.durationMs, budget.turnLimit, budget.nudgeLimit);
      writeItems(id, items);
      return snapshot(load(id));
    });
  }

  function revise(actor, id, revision, request) {
    return tx(() => {
      const goal = load(id);
      checkScope(actor, goal, ['owner']);
      requireGoal(goal.revision === revision, 'revision-conflict');
      requireGoal(['proposed', 'active', 'blocked'].includes(goal.status) && !dispatch.inFlight(id), 'invalid-state');
      const { title, items, budget } = parseProposal(request, goal);
      requireGoal(!goal.deadline || (budget.durationMs === goal.durationMs && budget.turnLimit === goal.turnLimit &&
        budget.nudgeLimit === goal.nudgeLimit), 'budget-change-requires-resume');
      run(`UPDATE bfwht_goal SET title=?, status='proposed', revision=revision+1, generation=generation+1,
        reason=NULL, nextStep=NULL, eventId=NULL, updatedAt=?, durationMs=?, turnLimit=?, nudgeLimit=? WHERE id=?`,
      title, now(), budget.durationMs, budget.turnLimit, budget.nudgeLimit, id);
      writeItems(id, items);
      return snapshot(load(id));
    });
  }

  function confirm(actor, id, revision) {
    return tx(() => {
      const goal = load(id);
      checkScope(actor, goal, ['owner']);
      requireGoal(goal.revision === revision, 'revision-conflict');
      requireGoal(goal.status === 'proposed', 'invalid-state');
      const timestamp = now();
      run("UPDATE bfwht_goal SET status='active', deadline=coalesce(deadline,?), reason=NULL, nextStep=NULL, eventId=NULL, updatedAt=? WHERE id=?",
        timestamp + goal.durationMs, timestamp, id);
      const active = load(id);
      if (active.deadline <= timestamp) return dispatch.block(active, 'deadline').goal;
      return snapshot(active);
    });
  }

  function itemAt(goal, id) {
    const row = get('SELECT * FROM bfwht_goal_item WHERE goalId=? AND id=? AND retired=0', goal.id, id);
    requireGoal(row, 'item-not-found');
    return { ...row, spec: JSON.parse(row.spec) };
  }

  function addEvidence(item, { identity, passed, basis, turnId }) {
    run(`INSERT INTO bfwht_goal_evidence(itemId,revision,verifier,kind,passed,basis,turnId,createdAt)
      VALUES(?,?,?,?,?,?,?,?)`, item.id, item.revision, identity, item.mode, Number(passed), basis ?? null, turnId ?? null, now());
  }

  function recordHuman(actor, id, itemId, revision) {
    return tx(() => {
      const goal = load(id);
      checkScope(actor, goal, ['owner']);
      const item = itemAt(goal, itemId);
      requireGoal(item.revision === revision, 'revision-conflict');
      requireGoal(['active', 'blocked'].includes(goal.status) && item.mode === 'human', 'invalid-state');
      addEvidence(item, { identity: actor.identity ?? 'authenticated-owner', passed: true });
      return snapshot(goal);
    });
  }

  async function check(actor, id, itemId, { signal, turnId } = {}) {
    const goal = load(id);
    checkScope(actor, goal, ['owner', 'agent']);
    const item = itemAt(goal, itemId);
    requireGoal(goal.status === 'active' && goal.deadline > now(), 'invalid-state');
    requireGoal(item.mode !== 'human' && canVerify(item), 'verifier-unavailable');
    const result = await verifier.verify(item, goal, signal);
    return tx(() => {
      const latest = load(id);
      requireGoal(!signal?.aborted && latest.status === 'active' && latest.deadline > now() &&
        latest.generation === goal.generation && latest.revision === goal.revision, 'revision-conflict');
      requireGoal(typeof result.basis === 'string' && result.basis.length > 0 && result.basis.length <= 256, 'invalid-verifier-result');
      const current = verifier.current(item, latest);
      addEvidence(item, { identity: 'server-verifier', passed: result.passed === true && current === result.basis, basis: result.basis, turnId });
      return snapshot(latest);
    });
  }

  function resume(actor, id, increase) {
    return tx(() => {
      const goal = load(id);
      checkScope(actor, goal, ['owner']);
      requireGoal(goal.status === 'blocked' && goal.deadline !== null && !dispatch.inFlight(id), 'invalid-state');
      const budget = parseBudget(increase, goal);
      const deadline = goal.deadline + budget.durationMs - goal.durationMs;
      requireGoal(budget.turnLimit > goal.turns && budget.nudgeLimit > goal.nudges && deadline > now(), 'budget');
      requireGoal(budget.turnLimit >= goal.turnLimit && budget.nudgeLimit >= goal.nudgeLimit && budget.durationMs >= goal.durationMs, 'budget');
      run(`UPDATE bfwht_goal SET status='active', generation=generation+1, reason=NULL, nextStep=NULL, eventId=NULL,
        updatedAt=?, deadline=?, durationMs=?, turnLimit=?, nudgeLimit=? WHERE id=?`,
      now(), deadline, budget.durationMs, budget.turnLimit, budget.nudgeLimit, id);
      return snapshot(load(id));
    });
  }

  const dispatch = createDispatch({ now, get, all, run, tx, load, snapshot, canVerify });
  return { propose, revise, confirm, read, recordHuman, check, resume, ...dispatch.api };
}
