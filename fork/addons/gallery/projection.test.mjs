import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { projectGallery } from "./gallery.mjs";
import { galleryProjectionQuery, gallerySnapshot } from "./projection.mjs";

const at = (second) => `2026-12-01T00:00:0${second}.000Z`;
const image = (id, name = `${id}.png`) => ({
  type: "image", id, name, mimeType: "image/png", sizeBytes: 16,
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "bfwht-gallery-test-"));
  const path = join(dir, "state.sqlite");
  let reader;
  let bytes;
  t.after(() => {
    try {
      reader?.close();
      if (bytes) assert.deepEqual(readFileSync(path), bytes);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const writer = new DatabaseSync(path);
  writer.exec(`
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, archived_at TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY, thread_id TEXT, created_at TEXT, payload_json TEXT
    );
    INSERT INTO projection_projects VALUES ('project', NULL, NULL), ('other', NULL, NULL),
      ('empty', NULL, NULL), ('archived-project', 'archived', NULL), ('deleted-project', NULL, 'deleted');
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('one', 'project', NULL, NULL, '{}'), ('two', 'project', NULL, NULL, '{}'),
      ('outside', 'other', NULL, NULL, '{"projectId":"project"}'),
      ('archived', 'project', 'archived', NULL, '{}'), ('deleted', 'project', NULL, 'deleted', '{}'),
      ('inactive', 'archived-project', NULL, NULL, '{}'),
      ('gone', 'deleted-project', NULL, NULL, '{}'), ('orphan', 'nonexistent', NULL, NULL, '{}');
  `);
  const message = writer.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?)");
  const seed = (id, threadId, second, attachments, extra = {}) =>
    message.run(id, threadId, at(second), JSON.stringify({ attachments, ...extra }));
  seed("m1", "one", 1, [image("a", "older.png"), image("z")]);
  seed("m2", "one", 2, [image("a"), image("b")]);
  seed("m3", "two", 2, [image("a")], { threadId: "outside", text: "file:///outside" });
  seed("m4", "outside", 9, [image("outside")], { threadId: "one" });
  seed("m5", "archived", 9, [image("archived")]);
  seed("m6", "deleted", 9, [image("deleted")]);
  seed("m7", "inactive", 9, [image("inactive")]);
  seed("m8", "orphan", 9, [image("orphan")]);
  seed("m9", "gone", 9, [image("gone")]);
  message.run("broken", "one", at(9), "{");
  writer.close();
  bytes = readFileSync(path);
  reader = new DatabaseSync(path, { readOnly: true });
  return (scope, reference = null) => {
    const [sql, params] = galleryProjectionQuery(scope, reference?.threadId ?? null);
    return gallerySnapshot(reader.prepare(sql).all(...params), JSON.parse, reference?.attachmentId);
  };
}

test("physical rows scope the count, deduplicate per thread and page across timestamp ties", (t) => {
  const read = fixture(t);
  const scope = { kind: "project", id: "project" };
  const snapshot = read(scope);
  assert.ok(snapshot);
  const first = projectGallery(snapshot, { scope, limit: 2 });
  const second = projectGallery(read(scope), { scope, limit: 2, after: first.nextCursor });
  assert.equal(first.total, 4);
  assert.equal(second.total, 4);
  assert.deepEqual([...first.items, ...second.items].map(({ threadId, attachmentId, name }) =>
    [threadId, attachmentId, name]), [
    ["one", "a", "a.png"], ["two", "a", "a.png"], ["one", "b", "b.png"], ["one", "z", "z.png"],
  ]);
  assert.equal(second.nextCursor, null);
  const thread = { kind: "thread", id: "two" };
  assert.equal(projectGallery(read(thread), { scope: thread, limit: 2 }).total, 1);
});

test("exact-reference reads do not bridge projects and inactive resources remain indistinguishable", (t) => {
  const read = fixture(t);
  const scope = { kind: "project", id: "project" };
  assert.equal(read(scope, { threadId: "outside", attachmentId: "outside" }), null);
  const missing = read(scope, { threadId: "two", attachmentId: "b" });
  assert.equal(projectGallery(missing, { scope, limit: 1 }).total, 0);
  for (const id of ["archived", "deleted", "inactive", "gone", "orphan", "missing", "' OR 1=1 --"]) {
    assert.equal(read({ kind: "thread", id }), null);
  }
  const empty = { kind: "project", id: "empty" };
  assert.deepEqual(projectGallery(read(empty), { scope: empty, limit: 1 }), {
    items: [], total: 0, nextCursor: null,
  });
});
