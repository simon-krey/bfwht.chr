import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { importProfile, ProfileImportError } from "./import-profile.mjs";

const importProfilePath = fileURLToPath(new URL("./import-profile.mjs", import.meta.url));
const NOW = new Date("2026-01-01T00:00:00.000Z");

const SCHEMA = `
CREATE TABLE projection_projects (
  project_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  workspace_root TEXT NOT NULL,
  default_model TEXT,
  scripts_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE TABLE projection_threads (
  thread_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  model TEXT NOT NULL,
  branch TEXT,
  worktree_path TEXT,
  latest_turn_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE TABLE projection_thread_messages (
  message_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  turn_id TEXT,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  is_streaming INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  attachments_json TEXT
);
CREATE TABLE orchestration_v2_projection_threads (
  thread_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  default_provider TEXT NOT NULL,
  runtime_mode TEXT NOT NULL,
  interaction_mode TEXT NOT NULL,
  active_provider_thread_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  deleted_at TEXT,
  payload_json TEXT NOT NULL
);
CREATE TABLE orchestration_v2_projection_messages (
  message_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  run_id TEXT,
  node_id TEXT,
  role TEXT NOT NULL,
  streaming INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE orchestration_v2_projection_turn_items (
  turn_item_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  run_id TEXT,
  node_id TEXT,
  provider_thread_id TEXT,
  provider_turn_id TEXT,
  parent_item_id TEXT,
  ordinal INTEGER NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE auth_sessions (
  session_id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  role TEXT NOT NULL,
  method TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE TABLE auth_pairing_links (
  id TEXT PRIMARY KEY,
  credential TEXT NOT NULL UNIQUE,
  method TEXT NOT NULL,
  role TEXT NOT NULL,
  subject TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  revoked_at TEXT
);
CREATE TABLE auth_connect_devices (
  proof_key_thumbprint TEXT PRIMARY KEY,
  client_json TEXT,
  approved_at TEXT NOT NULL
);
CREATE TABLE peer_environment_links (
  environment_id TEXT PRIMARY KEY,
  secret_name TEXT NOT NULL,
  label TEXT NOT NULL,
  urls_json TEXT NOT NULL,
  access TEXT NOT NULL,
  linked_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_reached_at TEXT,
  last_error TEXT
);
CREATE TABLE scheduled_tasks (
  task_id TEXT PRIMARY KEY,
  webhook_token TEXT,
  webhook_secret TEXT
);
CREATE TABLE scheduled_task_webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  method TEXT NOT NULL,
  query TEXT NOT NULL,
  headers_json TEXT NOT NULL,
  body TEXT NOT NULL,
  body_bytes INTEGER NOT NULL,
  body_truncated INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  signature_verified INTEGER NOT NULL,
  missing_fields_json TEXT NOT NULL,
  rendered_prompt TEXT,
  error TEXT
);
CREATE TABLE workflow_hooks (
  hook_id TEXT PRIMARY KEY,
  token TEXT NOT NULL
);
CREATE TABLE workflow_waits (
  run_id TEXT NOT NULL,
  name TEXT NOT NULL,
  workflow TEXT NOT NULL,
  token TEXT NOT NULL,
  key TEXT,
  schema_json TEXT NOT NULL,
  request_json TEXT,
  deadline TEXT,
  opened_at TEXT NOT NULL,
  signalled_at TEXT,
  watch_json TEXT,
  woke_json TEXT,
  PRIMARY KEY (run_id, name)
);
CREATE TABLE effect_sql_migrations (
  migration_id INTEGER PRIMARY KEY,
  name TEXT NOT NULL
);
`;

/** @param {import("node:test").TestContext} t */
async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), "bfwht-import-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** @param {string} id @param {string} name */
function fileAttachment(id, name) {
  return { type: "file", id, name, mimeType: "text/plain", sizeBytes: 5 };
}

/**
 * @param {string} root
 * @param {{ keepWriter?: boolean }} [options]
 */
async function setupSource(root, options = {}) {
  const sourceHome = join(root, "source");
  const stateDir = join(sourceHome, "userdata");
  const attachmentsDir = join(stateDir, "attachments");
  await mkdir(attachmentsDir, { recursive: true });
  await mkdir(join(stateDir, "secrets"), { recursive: true });
  new DatabaseSync(join(stateDir, "server-owner.sqlite")).close();

  const dbPath = join(stateDir, "statev2.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(SCHEMA);
  const now = "2026-01-01T00:00:00.000Z";

  db.prepare(
    "INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("p1", "Project", sourceHome, "{}", now, now);
  db.prepare(
    "INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "t1",
    "p1",
    "First thread",
    "codex",
    "local",
    "default",
    null,
    now,
    now,
    null,
    null,
    JSON.stringify({
      id: "t1",
      guestShare: {
        messages: [{ status: "pending", attachments: [fileAttachment("t1-guest-1", "guest.txt")] }],
      },
    }),
  );
  db.prepare(
    "INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "t2",
    "p1",
    "Second thread",
    "claude",
    "local",
    "default",
    null,
    now,
    now,
    null,
    null,
    JSON.stringify({ id: "t2" }),
  );

  db.prepare(
    "INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "m1",
    "t1",
    null,
    null,
    "user",
    0,
    now,
    now,
    JSON.stringify({
      id: "m1",
      threadId: "t1",
      role: "user",
      text: "hello",
      attachments: [
        fileAttachment("t1-file-1", "note.txt"),
        fileAttachment("t1-missing-1", "missing.txt"),
        fileAttachment("t1-link-1", "link.txt"),
      ],
    }),
  );
  db.prepare(
    "INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "m2",
    "t2",
    null,
    null,
    "user",
    0,
    now,
    now,
    JSON.stringify({ id: "m2", threadId: "t2", role: "user", text: "second", attachments: [] }),
  );

  db.prepare(
    "INSERT INTO projection_thread_messages (message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at, attachments_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "lm1",
    "t1",
    null,
    "user",
    "legacy",
    0,
    now,
    now,
    JSON.stringify([fileAttachment("t1-legacy-1", "legacy.bin")]),
  );

  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id, ordinal, type, status, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "ti1",
    "t1",
    null,
    null,
    null,
    null,
    null,
    1,
    "user_input_request",
    "completed",
    now,
    JSON.stringify({
      id: "ti1",
      questionAnswer: {
        attachmentsByQuestionId: { q1: [fileAttachment("t1-answer-1", "answer.txt")] },
      },
    }),
  );

  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id, ordinal, type, status, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "ti2",
    "t1",
    null,
    null,
    null,
    null,
    null,
    2,
    "dynamic_tool",
    "completed",
    now,
    JSON.stringify({
      id: "ti2",
      toolName: "html_render",
      output: { htmlRender: { attachmentId: "t1-render-1", title: "render" } },
    }),
  );

  db.prepare(
    "INSERT INTO auth_sessions (session_id, subject, role, method, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("SESSION-TOKEN", "user", "owner", "password", now, now);
  db.prepare(
    "INSERT INTO auth_pairing_links (id, credential, method, role, subject, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("pair1", "PAIR-TOKEN", "code", "owner", "user", now, now);
  db.prepare(
    "INSERT INTO auth_connect_devices (proof_key_thumbprint, client_json, approved_at) VALUES (?, ?, ?)",
  ).run("DEVICE-KEY", "{}", now);
  db.prepare(
    "INSERT INTO peer_environment_links (environment_id, secret_name, label, urls_json, access, linked_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("env1", "PEER-SECRET", "Peer", "[]", "read", now, now);
  db.prepare(
    "INSERT INTO scheduled_tasks (task_id, webhook_token, webhook_secret) VALUES (?, ?, ?)",
  ).run("task1", "WEBHOOK-TOKEN", "WEBHOOK-SECRET");
  db.prepare(
    "INSERT INTO scheduled_task_webhook_deliveries (delivery_id, task_id, received_at, method, query, headers_json, body, body_bytes, body_truncated, outcome, signature_verified, missing_fields_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "delivery1",
    "task1",
    now,
    "POST",
    "",
    JSON.stringify({ authorization: "Bearer LEAK-TOKEN" }),
    "LEAK-BODY",
    9,
    0,
    "ok",
    1,
    "[]",
  );
  db.prepare("INSERT INTO workflow_hooks (hook_id, token) VALUES (?, ?)").run(
    "hook1",
    "HOOK-TOKEN",
  );
  db.prepare(
    "INSERT INTO workflow_waits (run_id, name, workflow, token, schema_json, opened_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("run1", "wait1", "wf", "WAIT-TOKEN", "{}", now);
  db.prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)").run(
    135,
    "ScheduledTaskGateScript",
  );

  await writeFile(join(attachmentsDir, "t1-file-1.txt"), "hello");
  await writeFile(join(attachmentsDir, "t1-legacy-1.bin"), "legacy");
  await writeFile(join(attachmentsDir, "t1-answer-1.txt"), "answer");
  await writeFile(join(attachmentsDir, "t1-guest-1.txt"), "guest");
  await writeFile(join(attachmentsDir, "t1-render-1.html"), "<p>render</p>");
  await writeFile(join(attachmentsDir, "unused.txt"), "unused");
  await writeFile(join(root, "outside.txt"), "outside");
  await symlink(join(root, "outside.txt"), join(attachmentsDir, "t1-link-1.txt"));
  await writeFile(join(stateDir, "secrets", "secret.bin"), "SECRET-FILE-VALUE");
  await writeFile(
    join(stateDir, "settings.json"),
    `${JSON.stringify(
      {
        defaultTheme: "dark",
        defaultAppearance: "dark",
        promptSuggestionsEnabled: false,
        keepAwakeWhileAgentsWork: false,
        cloudSpeechCredentials: { openai: "SETTINGS-SECRET" },
        providerInstances: { codex: { driver: "codex", config: { token: "PROVIDER-SECRET" } } },
        worktreesDirectory: "/old/worktrees",
        observability: { otlpTracesUrl: "https://user:OBS-SECRET@example.test" },
        mcpServers: { linear: { env: { TOKEN: "MCP-SECRET" } } },
        deviceHosts: [{ host: "example", token: "DEVICE-SECRET" }],
        sourceControlHosts: { github: { token: "SC-SECRET" } },
        secretProviders: { one: { kind: "x", config: { apiKey: "SECRETPROVIDER" } } },
      },
      null,
      2,
    )}\n`,
  );

  if (options.keepWriter === true) {
    return { sourceHome, stateDir, attachmentsDir, dbPath, db };
  }
  db.close();
  return { sourceHome, stateDir, attachmentsDir, dbPath };
}

/** @param {string} path */
async function sha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * @param {string} root
 * @param {{ ignore?: string[] }} [options]
 */
async function snapshotTree(root, options = {}) {
  const ignored = new Set(options.ignore ?? []);
  const entries = [];
  /** @param {string} directory */
  async function walk(directory) {
    const children = await readdir(directory, { withFileTypes: true });
    children.sort((left, right) => left.name.localeCompare(right.name));
    for (const child of children) {
      const path = join(directory, child.name);
      const key = relative(root, path);
      if (ignored.has(key)) continue;
      const info = await lstat(path);
      if (child.isSymbolicLink()) {
        entries.push({ path: key, type: "symlink", target: await readlink(path) });
      } else if (child.isDirectory()) {
        entries.push({ path: key, type: "directory" });
        await walk(path);
      } else {
        entries.push({
          path: key,
          type: "file",
          size: String(info.size),
          hash: await sha256(path),
        });
      }
    }
  }
  await walk(root);
  return entries;
}

/**
 * @param {string} stateDir
 */
async function snapshotDatabase(stateDir) {
  const entries = [];
  for (const name of ["statev2.sqlite", "statev2.sqlite-wal"]) {
    try {
      const info = await lstat(join(stateDir, name));
      entries.push({
        name,
        size: String(info.size),
        hash: await sha256(join(stateDir, name)),
      });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return entries;
}

/** @param {string} target */
async function openTarget(target) {
  return new DatabaseSync(join(target, "userdata", "statev2.sqlite"), { readOnly: true });
}

/** @param {string} target @param {string} name */
async function targetFile(target, name) {
  return readFile(join(target, "userdata", name), "utf8");
}

/**
 * @param {Promise<unknown>} promise
 * @param {string} code
 */
async function assertImportError(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof ProfileImportError, `expected ProfileImportError, got ${error}`);
    assert.equal(error.code, code);
    assert.equal(typeof error.message, "string");
    assert.ok(error.message.length > 0);
    return true;
  });
}

test("imports a stopped profile through SQLite backup and scrubs secrets", async (t) => {
  const root = await tempRoot(t);
  const source = await setupSource(root);
  const target = join(root, "target");
  const sourceBefore = await snapshotTree(source.sourceHome);

  const result = await importProfile({
    sourceHome: source.sourceHome,
    targetHome: target,
    userHome: root,
    now: NOW,
  });

  assert.equal(result.integrity, "ok");
  assert.equal(result.threads.total, 2);
  assert.equal(result.threads.sampled, 2);
  assert.equal(result.messages.total, 2);
  assert.equal(result.attachments.referenced, 7);
  assert.equal(result.attachments.copied, 5);
  assert.deepEqual(
    result.attachments.missing.map((entry) => entry.id),
    ["t1-missing-1"],
  );
  assert.deepEqual(
    result.attachments.unsafe.map((entry) => entry.id),
    ["t1-link-1"],
  );
  assert.deepEqual(result.attachments.sampled.sort(), [
    "t1-answer-1",
    "t1-file-1",
    "t1-guest-1",
    "t1-legacy-1",
    "t1-render-1",
  ]);
  assert.equal(result.source.schemaMigration.id, 135);
  assert.ok(result.oldProfileReferences.some((entry) => entry.table === "projection_projects"));
  assert.ok(result.settings.copiedKeys.includes("defaultTheme"));
  assert.ok(result.settings.omittedKeys.includes("cloudSpeechCredentials"));

  assert.deepEqual((await readdir(target)).sort(), ["userdata"]);
  assert.deepEqual((await readdir(join(target, "userdata"))).sort(), [
    "attachments",
    "bfwht-import.json",
    "settings.json",
    "statev2.sqlite",
  ]);
  assert.deepEqual((await readdir(join(target, "userdata", "attachments"))).sort(), [
    "t1-answer-1.txt",
    "t1-file-1.txt",
    "t1-guest-1.txt",
    "t1-legacy-1.bin",
    "t1-render-1.html",
  ]);

  const db = await openTarget(target);
  try {
    assert.deepEqual(
      db
        .prepare(
          "SELECT thread_id, title FROM orchestration_v2_projection_threads ORDER BY thread_id",
        )
        .all()
        .map((row) => ({ thread_id: row.thread_id, title: row.title })),
      [
        { thread_id: "t1", title: "First thread" },
        { thread_id: "t2", title: "Second thread" },
      ],
    );
    for (const table of [
      "auth_sessions",
      "auth_pairing_links",
      "auth_connect_devices",
      "peer_environment_links",
      "scheduled_task_webhook_deliveries",
    ]) {
      assert.equal(Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count), 0);
    }
    assert.equal(db.prepare("SELECT webhook_token, webhook_secret FROM scheduled_tasks").get().webhook_token, null);
    assert.equal(db.prepare("SELECT token FROM workflow_hooks").get().token, "");
    assert.equal(db.prepare("SELECT token FROM workflow_waits").get().token, "");
  } finally {
    db.close();
  }

  const settings = JSON.parse(await targetFile(target, "settings.json"));
  assert.equal(settings.defaultTheme, "dark");
  assert.equal(settings.defaultAppearance, "dark");
  assert.equal(settings.promptSuggestionsEnabled, false);
  assert.equal(settings.cloudSpeechCredentials, undefined);
  assert.equal(settings.providerInstances, undefined);
  assert.equal(settings.worktreesDirectory, undefined);
  assert.equal(settings.mcpServers, undefined);
  assert.equal(settings.secretProviders, undefined);

  const evidence = JSON.parse(await targetFile(target, "bfwht-import.json"));
  assert.equal(evidence.schema, 1);
  assert.equal(evidence.upstream.tag, "v0.1.16");
  assert.equal(evidence.source.profile, source.sourceHome);
  assert.equal(evidence.attachments.missing[0].id, "t1-missing-1");
  assert.equal(evidence.attachments.unsafe[0].id, "t1-link-1");

  const databaseBytes = await readFile(join(target, "userdata", "statev2.sqlite"));
  for (const secret of [
    "SESSION-TOKEN",
    "PAIR-TOKEN",
    "DEVICE-KEY",
    "PEER-SECRET",
    "WEBHOOK-TOKEN",
    "WEBHOOK-SECRET",
    "LEAK-TOKEN",
    "LEAK-BODY",
    "HOOK-TOKEN",
    "WAIT-TOKEN",
    "SETTINGS-SECRET",
    "PROVIDER-SECRET",
    "OBS-SECRET",
    "MCP-SECRET",
    "DEVICE-SECRET",
    "SC-SECRET",
    "SECRETPROVIDER",
    "SECRET-FILE-VALUE",
  ]) {
    assert.equal(databaseBytes.includes(Buffer.from(secret)), false, `database contains ${secret}`);
  }
  await assert.rejects(lstat(join(target, "userdata", "secrets")), { code: "ENOENT" });
  await assert.rejects(lstat(join(target, "userdata", "server-owner.sqlite")), { code: "ENOENT" });

  assert.deepEqual(await snapshotTree(source.sourceHome), sourceBefore);
});

test("uses SQLite backup so uncheckpointed WAL rows are imported", async (t) => {
  const root = await tempRoot(t);
  const source = await setupSource(root, { keepWriter: true });
  t.after(() => source.db.close());
  source.db.prepare(
    "INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "t3",
    "p1",
    "WAL thread",
    "codex",
    "local",
    "default",
    null,
    "2026-01-01T00:00:01.000Z",
    "2026-01-01T00:00:01.000Z",
    null,
    null,
    JSON.stringify({ id: "t3" }),
  );
  const target = join(root, "target");
  const sourceBefore = await snapshotDatabase(source.stateDir);

  const result = await importProfile({
    sourceHome: source.sourceHome,
    targetHome: target,
    userHome: root,
    now: NOW,
  });

  assert.ok(result.threads.total >= 3);
  assert.deepEqual(await snapshotDatabase(source.stateDir), sourceBefore);
  const db = await openTarget(target);
  try {
    assert.equal(
      db.prepare("SELECT title FROM orchestration_v2_projection_threads WHERE thread_id = 't3'").get().title,
      "WAL thread",
    );
  } finally {
    db.close();
  }
});

test("refuses a source profile while its upstream ownership lock is held", async (t) => {
  const root = await tempRoot(t);
  const source = await setupSource(root);
  const target = join(root, "target");
  const lock = new DatabaseSync(join(source.stateDir, "server-owner.sqlite"));
  lock.exec("BEGIN EXCLUSIVE;");
  t.after(() => lock.close());

  await assertImportError(
    importProfile({ sourceHome: source.sourceHome, targetHome: target, userHome: root }),
    "source-owned",
  );
  await assert.rejects(lstat(target), { code: "ENOENT" });
  assert.equal((await readdir(root)).some((name) => name.startsWith(".bfwht-import-")), false);
});

test("fails closed when the ownership lock cannot be verified", async (t) => {
  const root = await tempRoot(t);
  const source = await setupSource(root);
  const target = join(root, "target");
  await writeFile(join(source.stateDir, "server-owner.sqlite"), "not a sqlite database");

  await assertImportError(
    importProfile({ sourceHome: source.sourceHome, targetHome: target, userHome: root }),
    "source-unverifiable",
  );
  await assert.rejects(lstat(target), { code: "ENOENT" });
});

test("refuses a non-empty target and leaves it unchanged", async (t) => {
  const root = await tempRoot(t);
  const source = await setupSource(root);
  const target = join(root, "target");
  await mkdir(target);
  await writeFile(join(target, "keep.txt"), "keep");
  const sourceBefore = await snapshotTree(source.sourceHome);

  await assertImportError(
    importProfile({ sourceHome: source.sourceHome, targetHome: target, userHome: root }),
    "target-exists",
  );
  assert.deepEqual(await readdir(target), ["keep.txt"]);
  assert.equal(await readFile(join(target, "keep.txt"), "utf8"), "keep");
  assert.deepEqual(await snapshotTree(source.sourceHome), sourceBefore);
});

test("refuses an existing empty target without replacing its identity", async (t) => {
  const root = await tempRoot(t);
  const source = await setupSource(root);
  const target = join(root, "target");
  await mkdir(target);

  const before = await lstat(target);
  await assertImportError(importProfile({
    sourceHome: source.sourceHome,
    targetHome: target,
    userHome: root,
    now: NOW,
  }), "target-exists");
  assert.equal((await lstat(target)).ino, before.ino);
  assert.deepEqual(await readdir(target), []);
});

test("refuses a target inside the source profile", async (t) => {
  const root = await tempRoot(t);
  const source = await setupSource(root);
  const target = join(source.sourceHome, "import-target");
  await mkdir(target);

  await assertImportError(
    importProfile({ sourceHome: source.sourceHome, targetHome: target, userHome: root }),
    "target-overlaps-source",
  );
  assert.deepEqual(await readdir(target), []);
});

test("refuses a target that is a file", async (t) => {
  const root = await tempRoot(t);
  const source = await setupSource(root);
  const target = join(root, "target");
  await writeFile(target, "not a directory");

  await assertImportError(
    importProfile({ sourceHome: source.sourceHome, targetHome: target, userHome: root }),
    "target-not-directory",
  );
});

test("refuses an ambiguous source and accepts an explicit state directory", async (t) => {
  const root = await tempRoot(t);
  const source = await setupSource(root);
  await mkdir(join(source.sourceHome, "dev"));
  await writeFile(join(source.sourceHome, "dev", "statev2.sqlite"), "");
  const target = join(root, "target");

  await assertImportError(
    importProfile({ sourceHome: source.sourceHome, targetHome: target, userHome: root }),
    "ambiguous-source",
  );
  await assert.rejects(lstat(target), { code: "ENOENT" });

  const result = await importProfile({
    sourceHome: source.sourceHome,
    targetHome: target,
    userHome: root,
    sourceStateDir: "userdata",
    now: NOW,
  });
  assert.equal(result.source.stateDir, source.stateDir);
  await lstat(join(target, "userdata", "statev2.sqlite"));
});

test("refuses a WAL without its shared-memory file", async (t) => {
  const root = await tempRoot(t);
  const source = await setupSource(root);
  const target = join(root, "target");
  await writeFile(join(source.stateDir, "statev2.sqlite-wal"), "");

  await assertImportError(
    importProfile({ sourceHome: source.sourceHome, targetHome: target, userHome: root }),
    "source-wal-without-shm",
  );
  await assert.rejects(lstat(target), { code: "ENOENT" });
});

test("reports invalid settings without failing the import", async (t) => {
  const root = await tempRoot(t);
  const source = await setupSource(root);
  await writeFile(join(source.stateDir, "settings.json"), "{not json");
  const target = join(root, "target");

  const result = await importProfile({
    sourceHome: source.sourceHome,
    targetHome: target,
    userHome: root,
    now: NOW,
  });

  assert.ok(result.warnings.some((warning) => warning.code === "settings-invalid"));
  await assert.rejects(lstat(join(target, "userdata", "settings.json")), { code: "ENOENT" });
});

test("CLI imports with --source and --target", async (t) => {
  const root = await tempRoot(t);
  const source = await setupSource(root);
  const target = join(root, "target");

  const stdout = execFileSync(
    process.execPath,
    [importProfilePath, "--source", source.sourceHome, "--target", target, "--json"],
    { encoding: "utf8" },
  );
  const result = JSON.parse(stdout);
  assert.equal(result.integrity, "ok");
  assert.equal(result.target.home, target);
  await lstat(join(target, "userdata", "statev2.sqlite"));
});
