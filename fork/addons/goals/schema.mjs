export class GoalError extends Error {
  constructor(code) {
    super(code);
    this.name = 'GoalError';
    this.code = code;
  }
}

export function requireGoal(condition, code) {
  if (!condition) throw new GoalError(code);
}

export function goalTransaction(database, work) {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

export function initializeGoalSchema(database) {
  requireGoal(database.prepare('PRAGMA foreign_keys').get().foreign_keys === 1, 'foreign-keys-required');
  goalTransaction(database, () => {
    database.exec(`CREATE TABLE IF NOT EXISTS bfwht_schema(
      component TEXT PRIMARY KEY, version INTEGER NOT NULL
    ) STRICT`);
    const version = database.prepare("SELECT version FROM bfwht_schema WHERE component = 'goals'").get();
    if (version) {
      requireGoal(version.version === 1, 'schema-too-new');
      return;
    }
    database.exec(`
      CREATE TABLE IF NOT EXISTS bfwht_goal (
        id TEXT PRIMARY KEY, threadId TEXT NOT NULL, workspaceId TEXT NOT NULL,
        title TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('proposed','active','blocked','achieved','abandoned')),
        revision INTEGER NOT NULL DEFAULT 1, generation INTEGER NOT NULL DEFAULT 1,
        reason TEXT, nextStep TEXT, eventId TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        achievedAt INTEGER, deadline INTEGER, durationMs INTEGER NOT NULL,
        turnLimit INTEGER NOT NULL, nudgeLimit INTEGER NOT NULL,
        turns INTEGER NOT NULL DEFAULT 0, nudges INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS bfwht_goal_open ON bfwht_goal(threadId)
        WHERE status IN ('proposed', 'active', 'blocked');
      CREATE INDEX IF NOT EXISTS bfwht_goal_due ON bfwht_goal(status, deadline);
      CREATE TABLE IF NOT EXISTS bfwht_goal_item (
        id TEXT PRIMARY KEY, goalId TEXT NOT NULL REFERENCES bfwht_goal(id), position INTEGER NOT NULL,
        text TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('command','artifact','human')),
        spec TEXT NOT NULL CHECK(json_valid(spec)), revision INTEGER NOT NULL DEFAULT 1,
        retired INTEGER NOT NULL DEFAULT 0 CHECK(retired IN (0,1))
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS bfwht_goal_item_position ON bfwht_goal_item(goalId, position)
        WHERE retired = 0;
      CREATE TABLE IF NOT EXISTS bfwht_goal_evidence (
        id INTEGER PRIMARY KEY, itemId TEXT NOT NULL REFERENCES bfwht_goal_item(id), revision INTEGER NOT NULL,
        verifier TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('command','artifact','human')),
        passed INTEGER NOT NULL CHECK(passed IN (0,1)), basis TEXT, turnId TEXT, createdAt INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS bfwht_goal_evidence_revision ON bfwht_goal_evidence(itemId, revision, createdAt);
      CREATE TABLE IF NOT EXISTS bfwht_goal_dispatch (
        id TEXT PRIMARY KEY, goalId TEXT NOT NULL REFERENCES bfwht_goal(id), triggerId TEXT NOT NULL,
        generation INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('reserved','starting','running','stopping','done','cancelled')),
        leaseUntil INTEGER NOT NULL, turnId TEXT, runId TEXT,
        UNIQUE(goalId, triggerId, generation), UNIQUE(goalId, turnId)
      ) STRICT;
      INSERT INTO bfwht_schema(component, version) VALUES ('goals', 1);
    `);
  });
}
