import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createGoalStore } from './goals.mjs';
import { createGoalRunner } from './runner.mjs';
import { createGoalVerifier } from './verifier.mjs';

const owner = { threadId: 'owner-thread', workspaceId: 'project/worktree', role: 'owner' };
const agent = { ...owner, role: 'agent' };
const child = { ...owner, role: 'subagent' };
const human = { mode: 'human', text: 'Looks correct' };
const artifact = { mode: 'artifact', text: 'Report exists', spec: { path: 'report.txt' } };
const verifier = { verify: async () => ({ passed: false, basis: 'unchanged' }), current: () => 'unchanged' };

function fixture(context, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'bfwht-goal-'));
  const path = join(directory, 'statev2.sqlite');
  let time = 100;
  const connections = [];
  const open = () => {
    const database = new DatabaseSync(path);
    connections.push(database);
    return { database, store: createGoalStore(database, { now: () => time, ...options }) };
  };
  context.after(() => {
    for (const database of connections) database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { ...open(), open, elapse: (milliseconds) => { time += milliseconds; } };
}

function propose(store, items = [human], budget) {
  return store.propose(agent, { title: 'Release the fork', items, budget });
}

function approve(store, items, budget) {
  const goal = propose(store, items, budget);
  return store.confirm(owner, goal.id, goal.revision);
}

test('only the owner authorizes criteria, and DB state survives another connection', (context) => {
  const { store, open } = fixture(context);
  const proposed = propose(store);
  assert.equal(proposed.status, 'proposed');
  assert.throws(() => store.confirm(agent, proposed.id, 1), { code: 'forbidden' });
  assert.throws(() => propose(store), { code: 'goal-exists' });
  assert.throws(() => store.recordHuman(agent, proposed.id, proposed.items[0].id, 1), { code: 'forbidden' });
  const active = store.confirm(owner, proposed.id, 1);
  assert.equal(active.status, 'active');
  store.recordHuman(owner, active.id, active.items[0].id, 1);
  assert.throws(() => store.abandon(child, active.id), { code: 'forbidden' });
  const { store: restored } = open();
  assert.equal(restored.read(child, active.id).items[0].evidence[0].kind, 'human');
  assert.throws(() => restored.read({ ...owner, threadId: 'another-thread' }, active.id), { code: 'forbidden' });
  restored.beginTurn(owner, active.id, 'first');
  assert.equal(restored.finishTurn(owner, active.id, 'first').goal.status, 'achieved');
  assert.throws(() => restored.resume(owner, active.id), { code: 'invalid-state' });
});

test('changed specifications invalidate their old evidence without deleting it', (context) => {
  const { store } = fixture(context);
  const active = approve(store);
  const itemId = active.items[0].id;
  store.recordHuman(owner, active.id, itemId, 1);
  const revised = store.revise(owner, active.id, 1, { title: 'Updated', items: [{ ...human, text: 'Review again' }] });
  assert.equal(revised.items[0].revision, 2);
  assert.deepEqual(revised.items[0].evidence.map(({ current }) => current), [false]);
  assert.throws(() => store.recordHuman(owner, active.id, itemId, 1), { code: 'revision-conflict' });
  assert.throws(() => store.confirm(owner, active.id, 1), { code: 'revision-conflict' });
  store.confirm(owner, active.id, 2);
  store.beginTurn(owner, active.id, 'first');
  assert.equal(store.finishTurn(owner, active.id, 'first').goal.reason, 'human_required');
});

test('evidence fails closed if an artifact or test basis changes', async (context) => {
  let version = 'commit-1';
  let passes = false;
  const { store } = fixture(context, { verifier: {
    verify: async (item) => ({ passed: item.mode === 'artifact' || passes, basis: version }),
    current: () => version,
  } });
  const goal = approve(store, [
    { mode: 'artifact', text: 'Report', spec: { path: 'report.txt', sha256: 'a'.repeat(64) } },
    { mode: 'command', text: 'Tests pass', spec: { argv: ['node', '--test'], exitCode: 0 } },
  ]);
  await store.check(agent, goal.id, goal.items[0].id);
  await store.check(agent, goal.id, goal.items[1].id);
  assert.equal(store.read(owner, goal.id).items[1].evidence[0].passed, false);
  passes = true;
  await store.check(agent, goal.id, goal.items[1].id);
  version = 'commit-2';
  store.beginTurn(owner, goal.id, 'first');
  assert.notEqual(store.finishTurn(owner, goal.id, 'first').goal.status, 'achieved');
  assert.deepEqual(store.read(owner, goal.id).items.map(({ passed }) => passed), [false, false]);
});

test('real artifact evidence requires the approved bytes and current workspace identity', async (context) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'bfwht-goal-artifact-')));
  const path = join(workspace, 'report.txt');
  const oldPath = join(workspace, 'old.txt');
  context.after(() => rmSync(workspace, { recursive: true, force: true }));
  const { dev, ino } = statSync(workspace, { bigint: true });
  const actualVerifier = createGoalVerifier({ workspaceForGoal: () => ({ path: workspace, dev, ino }) });
  const { store, open } = fixture(context, { verifier: actualVerifier });
  const sha256 = createHash('sha256').update('verified').digest('hex');
  const goal = approve(store, [{ ...artifact, spec: { ...artifact.spec, size: 8, sha256 } }]);
  const itemId = goal.items[0].id;

  writeFileSync(path, 'unproven');
  assert.equal((await store.check(agent, goal.id, itemId)).items[0].passed, false);
  writeFileSync(path, 'verified');
  assert.equal((await store.check(agent, goal.id, itemId)).items[0].passed, true);
  const restored = open().store;
  assert.equal(restored.read(owner, goal.id).items[0].passed, true);

  renameSync(path, oldPath);
  writeFileSync(path, 'verified');
  assert.equal(restored.read(owner, goal.id).items[0].passed, false);
  rmSync(path);
  symlinkSync(oldPath, path);
  assert.equal((await restored.check(agent, goal.id, itemId)).items[0].passed, false);
  restored.beginTurn(owner, goal.id, 'finished');
  assert.notEqual(restored.finishTurn(owner, goal.id, 'finished').goal.status, 'achieved');
});

test('a command without a trusted sandbox verifier blocks instead of nudging', async (context) => {
  const actualVerifier = createGoalVerifier({ workspaceForGoal: () => null });
  const { store } = fixture(context, { verifier: actualVerifier });
  const goal = approve(store, [
    { mode: 'command', text: 'Approved test', spec: { argv: ['node', '--test'], exitCode: 0 } },
  ]);
  await assert.rejects(store.check(agent, goal.id, goal.items[0].id), { code: 'verifier-unavailable' });
  store.beginTurn(owner, goal.id, 'finished');
  const result = store.finishTurn(owner, goal.id, 'finished');
  assert.equal(result.goal.reason, 'verifier_unavailable');
  assert.equal(result.reservation, null);
});

test('duplicate turn endings do not reserve twice; no fourth nudge', (context) => {
  const { store } = fixture(context, { verifier });
  const goal = approve(store, [artifact]);
  let turnId = 'opening';
  for (let index = 0; index < 3; index++) {
    assert.equal(store.beginTurn(owner, goal.id, turnId).status, 'active');
    const { reservation, goal: pending } = store.finishTurn(owner, goal.id, turnId);
    assert.equal(pending.nudges, index + 1);
    assert.equal(store.finishTurn(owner, goal.id, turnId).reservation, null);
    assert.equal(store.claim(reservation.id).id, reservation.id);
    assert.equal(store.claim(reservation.id), null);
    turnId = `nudge-${index}`;
    assert.equal(store.started(reservation.id, turnId, `run-${index}`), true);
  }
  const blocked = store.finishTurn(owner, goal.id, turnId);
  assert.equal(blocked.goal.status, 'blocked');
  assert.equal(blocked.goal.reason, 'budget');
  assert.equal(blocked.goal.turns, 4);
  assert.equal(typeof blocked.eventId, 'string');
  assert.equal(store.finishTurn(owner, goal.id, turnId).eventId, blocked.eventId);
  assert.throws(() => store.resume(owner, goal.id), { code: 'budget' });
});

test('interruption during provider start fences the generation and cancels late runs', async (context) => {
  const { store } = fixture(context, { verifier });
  const goal = approve(store, [artifact]);
  const interrupts = [];
  let release;
  let startSignal;
  const entered = Promise.withResolvers();
  const provider = {
    getAvailability: () => null,
    start: (_job, signal) => {
      startSignal = signal;
      entered.resolve();
      return new Promise((resolve) => { release = resolve; });
    },
    interrupt: async (runId) => { interrupts.push(runId); },
  };
  const runner = createGoalRunner(store, provider);
  store.beginTurn(owner, goal.id, 'first');
  const finishing = runner.finish(owner, goal.id, 'first');
  await entered.promise;
  await runner.pause(owner, goal.id);
  assert.equal(startSignal.aborted, true);
  release({ runId: 'late-run', turnId: 'late-turn' });
  await finishing;
  assert.deepEqual(interrupts, ['late-run']);
  assert.equal(store.read(owner, goal.id).reason, 'user_pause');
  assert.equal(store.finishTurn(owner, goal.id, 'late-turn').reservation, null);
});

test('uncertain restart and an in-flight deadline block instead of redispatching', async (context) => {
  const { store, open, elapse } = fixture(context, { verifier });
  const goal = approve(store, [artifact]);
  store.beginTurn(owner, goal.id, 'start');
  const pending = store.finishTurn(owner, goal.id, 'start');
  store.claim(pending.reservation.id);
  const { store: restarted } = open();
  assert.deepEqual(restarted.pendingDispatches().map(({ status }) => status), ['starting']);
  const runner = createGoalRunner(restarted, {
    getAvailability: () => null,
    start: () => assert.fail('unknown provider start must not be replayed'),
    interrupt: async () => {},
  });
  await runner.recover();
  assert.equal(restarted.read(owner, goal.id).reason, 'uncertain_start');
  assert.throws(() => restarted.resume(owner, goal.id), { code: 'invalid-state' });
  const reconciler = createGoalRunner(restarted, { reconcile: async () => 'stopped' });
  await reconciler.recover();
  const resumed = restarted.resume(owner, goal.id);
  assert.equal(resumed.nudges, 1);
  elapse(30 * 60_000);
  await runner.expire();
  assert.equal(restarted.read(owner, goal.id).reason, 'deadline');
});

test('newer schema version is refused without writing any goal tables', (context) => {
  const database = new DatabaseSync(':memory:');
  context.after(() => database.close());
  database.exec(`CREATE TABLE bfwht_schema(component TEXT PRIMARY KEY, version INTEGER);
    INSERT INTO bfwht_schema VALUES ('goals', 99)`);
  assert.throws(() => createGoalStore(database), { code: 'schema-too-new' });
  assert.equal(database.prepare("SELECT count(*) AS total FROM sqlite_schema WHERE name LIKE 'bfwht_goal%'").get().total, 0);
});

test('pause aborts evidence collection and drops the stale result', async (context) => {
  const entered = Promise.withResolvers();
  const result = Promise.withResolvers();
  const { store } = fixture(context, { verifier: {
    current: () => 'current-worktree',
    verify: async (_item, _goal, signal) => {
      entered.resolve(signal);
      return result.promise;
    },
  } });
  const active = approve(store, [artifact]);
  const runner = createGoalRunner(store, {});
  const checking = runner.check(agent, active.id, active.items[0].id);
  const signal = await entered.promise;
  await runner.pause(owner, active.id);
  assert.equal(signal.aborted, true);
  result.resolve({ passed: true, basis: 'current-worktree' });
  await assert.rejects(checking, { code: 'revision-conflict' });
  assert.deepEqual(store.read(owner, active.id).items[0].evidence, []);
});

test('provider conflict and usage reset never start a second scheduler', async (context) => {
  const { store } = fixture(context, { verifier });
  const goal = approve(store, [artifact]);
  let unavailable = 'native_goal';
  let starts = 0;
  const runner = createGoalRunner(store, {
    getAvailability: () => unavailable,
    start: async () => ({ turnId: `turn-${++starts}`, runId: `run-${starts}` }),
  });
  store.beginTurn(owner, goal.id, 'opening');
  assert.equal((await runner.finish(owner, goal.id, 'opening')).reason, 'native_goal');
  unavailable = 'usage_limit';
  store.resume(owner, goal.id);
  store.beginTurn(owner, goal.id, 'next');
  assert.equal((await runner.finish(owner, goal.id, 'next')).reason, 'usage_limit');
  unavailable = null;
  await runner.recover();
  assert.equal(starts, 0);
  assert.equal((await runner.finish(owner, goal.id, 'next')).status, 'blocked');
  store.resume(owner, goal.id);
  store.beginTurn(owner, goal.id, 'explicit');
  await runner.finish(owner, goal.id, 'explicit');
  assert.equal(starts, 1);
});

test('a late unregistered terminal cannot reserve a continuation after resume', async (context) => {
  const { store } = fixture(context, { verifier });
  const goal = approve(store, [artifact]);
  let sends = 0;
  const runner = createGoalRunner(store, {
    getAvailability: () => null,
    start: async () => ({ turnId: `turn-${++sends}`, runId: `run-${sends}` }),
  });
  await runner.pause(owner, goal.id);
  store.resume(owner, goal.id);
  const unchanged = await runner.finish(owner, goal.id, 'stale-terminal');
  assert.equal(unchanged.turns, 0);
  assert.equal(unchanged.nudges, 0);
  assert.equal(sends, 0);
  store.beginTurn(owner, goal.id, 'registered');
  await runner.finish(owner, goal.id, 'registered');
  assert.equal(sends, 1);
});

test('blocking a revised proposal does not let resume bypass approval', (context) => {
  const { store } = fixture(context);
  const approved = approve(store);
  const revised = store.revise(owner, approved.id, approved.revision, { title: 'Revised', items: [artifact] });
  store.requestBlock(agent, revised.id);
  assert.throws(() => store.resume(owner, revised.id), { code: 'invalid-state' });
  assert.throws(() => store.confirm(owner, revised.id, approved.revision), { code: 'revision-conflict' });
  const confirmed = store.confirm(owner, revised.id, revised.revision);
  assert.equal(confirmed.status, 'active');
  assert.equal(confirmed.reason, null);
  assert.equal(confirmed.deadline, approved.deadline);
});

test('retrying pause interrupts the same attempt if the first interrupt failed', async (context) => {
  const { store } = fixture(context, { verifier });
  const goal = approve(store, [artifact]);
  const attempts = [];
  const runner = createGoalRunner(store, {
    interrupt: async (runId) => {
      attempts.push(runId);
      if (attempts.length === 1) throw new Error('provider disconnected');
    },
  });
  store.beginTurn(owner, goal.id, 'active-turn', 'active-run');
  await assert.rejects(runner.pause(owner, goal.id), /provider disconnected/u);
  const blocked = store.read(owner, goal.id);
  assert.throws(() => store.resume(owner, goal.id), { code: 'invalid-state' });
  await runner.pause(owner, goal.id);
  assert.deepEqual(attempts, ['active-run', 'active-run']);
  assert.equal(store.read(owner, goal.id).eventId, blocked.eventId);
  assert.equal(store.resume(owner, goal.id).status, 'active');
});
