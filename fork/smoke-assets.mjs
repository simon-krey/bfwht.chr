import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { smokeBrowser } from "./smoke-browser.mjs";

const downloadRoute = "/api/bfwht/workspace-download";
const galleryRoute = "/api/bfwht/gallery";
const stamp = "2026-01-02T03:04:05.000Z";

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function attachment(thread, index, present) {
  const suffix = String(index).padStart(12, "0");
  return {
    id: `${thread}-00000000-0000-4000-8000-${suffix}-html`,
    type: "file",
    name: `${present ? "document" : "missing"}-${index}.html`,
    mimeType: "text/html",
    sizeBytes: 16,
  };
}

async function seed(profile, scratch) {
  const workspace = join(scratch, "workspace-fixture");
  const worktree = join(scratch, "worktree-fixture");
  const outside = join(scratch, "other-project-fixture");
  const attachmentsDir = join(profile, "userdata", "attachments");
  await Promise.all([workspace, worktree, outside, attachmentsDir].map((path) => mkdir(path, { recursive: true })));
  const files = {
    "readme.md": Buffer.from("# Original\r\n"),
    "source.ts": Buffer.from("export const value = 42;\n"),
    "report.csv": Buffer.from("label,total\r\nrows,1\r\n"),
    "file.html": Buffer.from("<!doctype html><title>Non-executing fixture</title>"),
    "unknown.xzz": Buffer.from([0, 255, 0, 128, 10]),
    "empty": Buffer.alloc(0),
    "large.bin": Buffer.alloc(8 * 1024 * 1024, 207),
  };
  await Promise.all(Object.entries(files).map(([name, bytes]) => writeFile(join(workspace, name), bytes)));
  await writeFile(join(worktree, "readme.md"), "worktree, not the base workspace");
  await writeFile(join(outside, "sentinel.txt"), "separate workspace fixture");
  if (process.platform !== "win32") await symlink(outside, join(workspace, "linked"));

  const threadA = "gallery-thread-a";
  const threadB = "gallery-thread-b";
  const foreignThread = "gallery-thread-foreign";
  const known = attachment(threadA, 100, true);
  const missing = attachment(threadB, 101, false);
  const knownBytes = Buffer.from("<p>fixture!</p>\n");
  await writeFile(join(attachmentsDir, `${known.id}.html`), knownBytes);
  const db = new DatabaseSync(join(profile, "userdata", "statev2.sqlite"), { timeout: 5000 });
  try {
    const project = db.prepare(`INSERT INTO projection_projects
      (project_id, title, has_custom_title, workspace_root, scripts_json, created_at, updated_at, archived_at)
      VALUES (?, ?, 1, ?, '[]', ?, ?, ?)`);
    project.run("gallery-project", "Fixture", workspace, stamp, stamp, null);
    project.run("other-project", "Separate fixture", outside, stamp, stamp, null);
    project.run("archived-project", "Archived fixture", workspace, stamp, stamp, stamp);
    const thread = db.prepare(`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
       created_at, updated_at, payload_json) VALUES (?, ?, ?, 'codex', 'full-access', 'default', ?, ?, ?)`);
    function addThread(id, projectId, worktreePath = null) {
      const payload = {
        id, projectId, title: id, worktreePath,
        createdBy: "user", creationSource: "web",
        providerInstanceId: "codex", modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access", interactionMode: "default",
        branch: null, activeProviderThreadId: null, forkedFrom: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
        createdAt: stamp, updatedAt: stamp, archivedAt: null, deletedAt: null,
      };
      thread.run(id, projectId, id, stamp, stamp, JSON.stringify(payload));
    }
    addThread(threadA, "gallery-project", worktree);
    addThread(threadB, "gallery-project");
    addThread(foreignThread, "other-project");
    const message = db.prepare(`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (?, ?, ?, 0, ?, ?, ?)`);
    function add(id, threadId, role, items) {
      const payload = {
        id, threadId, role, text: "Fixture attachment",
        createdBy: role === "user" ? "user" : "agent", creationSource: "web",
        runId: null, nodeId: null, attachments: items, streaming: false,
        createdAt: stamp, updatedAt: stamp,
      };
      message.run(id, threadId, role, stamp, stamp, JSON.stringify(payload));
    }
    add("message-a", threadA, "user", [known, ...Array.from({ length: 25 }, (_, index) => attachment(threadA, index, false))]);
    add("message-a-repeat", threadA, "assistant", [known]);
    add("message-b", threadB, "assistant", [missing]);
    add("message-foreign", foreignThread, "user", [attachment(foreignThread, 0, false)]);
  } finally {
    db.close();
  }
  return { workspace, files, known, knownBytes, missing, threadA, threadB, foreignThread };
}

function fixturesClient(origin, cookie) {
  return (path, body) => fetch(`${origin}${path}`, {
    headers: { ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json", origin } : {}) },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000),
  });
}

async function bootstrap(origin, credential) {
  const response = await fixturesClient(origin)("/api/auth/browser-session", { credential });
  assert.equal(response.status, 200, "browser-session exchange");
  const cookie = response.headers.getSetCookie().find((header) => !header.includes("Max-Age=0"))?.split(";")[0];
  assert.ok(cookie, "browser credential creates a cookie");
  return fixturesClient(origin, cookie);
}

export async function smokeAssets({ candidate, origin, credential, profile, scratch, addons }) {
  const owner = await bootstrap(origin, credential);
  const status = async (request, path, expected) => assert.equal((await request(path)).status, expected, path.split("?")[0]);
  const absentCapability = async (path) => {
    const response = await owner(path);
    assert.ok(response.status === 404 || (
      response.status === 200 && response.headers.get("content-type")?.includes("text/html")
    ), `No capability JSON at ${path}`);
    await response.body?.cancel();
  };
  if (!addons.download.enabled) await absentCapability(`${downloadRoute}/capabilities`);
  if (!addons.gallery.enabled) await absentCapability(`${galleryRoute}?capabilities=1`);
  if (!addons.download.enabled && !addons.gallery.enabled) {
    console.log("Core-only HTTP smoke passed: authenticated session and absent optional routes.");
    return;
  }
  const anonymous = fixturesClient(origin);
  const pairingCredential = async (scopes) => {
    const response = await owner("/api/auth/pairing-token", scopes ? { scopes } : {});
    assert.equal(response.status, 200, "issue a fixture pairing credential");
    return (await response.json()).credential;
  };
  const issuePair = async (scopes) => bootstrap(origin, await pairingCredential(scopes));
  const restricted = await issuePair(["orchestration:read"]);
  const { workspace, files, known, knownBytes, missing, threadA, threadB, foreignThread } = await seed(profile, scratch);
  if (addons.download.enabled) {
    const capability = `${downloadRoute}/capabilities`;
    await status(anonymous, capability, 403);
    await status(restricted, capability, 403);
    assert.deepEqual(await (await owner(capability)).json(), { workspaceDownload: 1 });
    const issue = (path, project = "gallery-project", thread) => `${downloadRoute}/issue?${new URLSearchParams({ project, path, ...(thread ? { thread } : {}) })}`;
    const grant = async (...args) => {
      const response = await owner(issue(...args));
      assert.equal(response.status, 200, `grant for ${args[0]}`);
      return (await response.json()).relativeUrl;
    };
    for (const [file, bytes] of Object.entries(files)) {
      const response = await owner(await grant(file));
      assert.equal(response.status, 200, file);
      assert.match(response.headers.get("content-disposition"), /^attachment;/u);
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      assert.equal(digest(Buffer.from(await response.arrayBuffer())), digest(bytes), file);
    }
    const worktreeRead = await owner(await grant("readme.md", "gallery-project", threadA));
    assert.equal(await worktreeRead.text(), "worktree, not the base workspace");
    await status(owner, issue("readme.md", "gallery-project", foreignThread), 404);
    await status(owner, issue("readme.md", "archived-project"), 404);
    await status(owner, issue("readme.md", "absent-project"), 404);
    await status(owner, issue("missing.txt"), 404);
    if (process.platform !== "win32") await status(owner, issue("linked/sentinel.txt"), 404);
    const bound = await grant("readme.md");
    const secondSession = await issuePair(["filesystem:read", "environment:maintain"]);
    await status(secondSession, capability, 200);
    await status(secondSession, bound, 404);
    await rename(join(workspace, "readme.md"), join(workspace, "old.md"));
    await writeFile(join(workspace, "readme.md"), files["readme.md"]);
    await status(owner, bound, 404);
    const reader = (await owner(await grant("large.bin"))).body.getReader();
    assert.ok((await reader.read()).value?.length > 0);
    await reader.cancel();
    await status(owner, capability, 200);
    console.log("Workspace download HTTP smoke passed: exact bytes, confinement, session binding and cancellation.");
  }
  if (addons.gallery.enabled) {
    const query = (kind, id, params = {}) => `${galleryRoute}?${new URLSearchParams({ kind, id, ...params })}`;
    const project = (params) => query("project", "gallery-project", params);
    const capability = `${galleryRoute}?capabilities=1`;
    await status(anonymous, capability, 404);
    await status(restricted, capability, 404);
    assert.deepEqual(await (await owner(capability)).json(), { galleryRead: 1, galleryMedia: 1 });
    const first = await (await owner(project())).json();
    assert.equal(first.total, 27);
    assert.equal(first.items.length, 24);
    const second = await (await owner(project({ after: JSON.stringify(first.nextCursor) }))).json();
    const items = [...first.items, ...second.items];
    assert.equal(second.nextCursor, null);
    assert.equal(new Set(items.map((item) => item.attachmentId)).size, 27);
    assert.equal(items.find((item) => item.attachmentId === known.id).available, true);
    assert.equal(items.find((item) => item.attachmentId === missing.id).available, false);
    assert.deepEqual(new Set(items.map((item) => item.threadId)), new Set([threadA, threadB]));
    await status(owner, query("thread", threadA, { after: JSON.stringify(first.nextCursor) }), 400);
    assert.equal((await (await owner(query("thread", threadB))).json()).total, 1);
    await status(owner, query("project", "archived-project"), 404);
    const media = project({ thread: threadA, attachment: known.id, preview: "1" });
    await status(restricted, media, 404);
    const response = await owner(media);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-disposition"), /^attachment;/u);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), knownBytes);
    await status(owner, project({ thread: threadB, attachment: missing.id }), 404);
    await status(owner, query("project", "other-project", { thread: threadA, attachment: known.id }), 404);
    console.log("Gallery HTTP smoke passed: scoped pages, session authorization and original attachment bytes.");
  }
  if (process.env.BFWHT_SMOKE_CHROMIUM && addons.download.enabled && addons.gallery.enabled) {
    await smokeBrowser({ candidate, origin, credential: await pairingCredential(), scratch, known, knownBytes, threadId: threadA, htmlBytes: files["file.html"] });
  }
}
