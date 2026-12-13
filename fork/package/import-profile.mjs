import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import { ProfileIsolationError, resolveProfileHomeSync } from "./profile.mjs";

const { COPYFILE_EXCL } = NodeFS.constants;
const { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } =
  NodeFSP;
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = NodePath;
const { execFileSync } = NodeChildProcess;
const { createHash } = NodeCrypto;
const { backup, DatabaseSync } = NodeSqlite;
const { fileURLToPath, pathToFileURL } = NodeURL;

/** Bumped when the evidence file or import rules change. */
const IMPORT_SCHEMA = 1;

/** v0.1.16 writes statev2.sqlite below one of these directories. */
const SOURCE_STATE_DIRS = ["userdata", "dev"];

const EVIDENCE_FILE = "bfwht-import.json";
const DATABASE_FILE = "statev2.sqlite";

/**
 * Preferences that mean the same thing on another machine and carry no credentials,
 * device identities or absolute paths. Everything else stays behind.
 */
const PORTABLE_SETTINGS_KEYS = Object.freeze([
  "automaticGitFetchInterval",
  "autoResumeLimitedThreads",
  "backgroundActivity",
  "backgroundActivityProfile",
  "branchNameInstructions",
  "branchNamePrefix",
  "branchNamingMode",
  "compactIdleThreads",
  "defaultAppearance",
  "defaultAppearanceSetAt",
  "defaultAutoPull",
  "defaultModelSelection",
  "defaultProjectScripts",
  "defaultRuntimeMode",
  "defaultTheme",
  "defaultThemeSetAt",
  "defaultThreadEnvMode",
  "enableAgentBrowserAccess",
  "enablePreviewTunnel",
  "environmentIcon",
  "environmentName",
  "fallbackModelSelection",
  "favorites",
  "hiddenThreadTags",
  "hideTaggedThreads",
  "idleCompaction",
  "keepAwakeWhileAgentsWork",
  "newWorktreesStartFromOrigin",
  "projectAutoPullOverrides",
  "projectScriptOverrides",
  "projectSettingsOverrides",
  "promptSuggestionsEnabled",
  "providerHealthRefreshInterval",
  "pullRequestMergeMethod",
  "responseStreamingMode",
  "reviewGuideInstructions",
  "reviewGuidesEnabled",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleKeepPullRequests",
  "sidebarAutoSettleOnMerge",
  "snoozeLimitedThreads",
  "snoozePresets",
  "sourceControlWritingStyle",
  "speechAcceleration",
  "speechModelId",
  "speechModelUnloadTimeout",
  "speechPostProcessingModelSelection",
  "speechProjectCustomWords",
  "storageCleanup",
  "textGenerationModelSelection",
  "threadTitleInstructions",
  "usageHistoryRetentionDays",
  "usageModelAliases",
  "worktreeCleanup",
  "worktreeSubmodules",
]);
const PORTABLE_SETTINGS_KEY_SET = new Set(PORTABLE_SETTINGS_KEYS);

/** Tables that hold bearer credentials, pairing records or webhook secrets. */
const SECRET_TABLE_PREFIXES = ["auth_", "scheduled_task_webhook_"];
const SECRET_TABLES = new Set(["peer_environment_links"]);

/** Columns whose values are access tokens. */
const SECRET_COLUMNS = Object.freeze([
  { table: "scheduled_tasks", columns: ["webhook_token", "webhook_secret"], replacement: null },
  { table: "workflow_hooks", columns: ["token"], replacement: "" },
  { table: "workflow_waits", columns: ["token"], replacement: "" },
]);

/** Columns that can mention the old profile path. */
const PROFILE_REFERENCE_COLUMNS = Object.freeze([
  { table: "projection_projects", column: "workspace_root" },
  { table: "projection_threads", column: "worktree_path" },
  { table: "projection_thread_messages", column: "text" },
  { table: "orchestration_v2_projection_threads", column: "payload_json" },
  { table: "orchestration_v2_projection_messages", column: "payload_json" },
  { table: "orchestration_v2_projection_turn_items", column: "payload_json" },
  { table: "orchestration_v2_projection_runs", column: "payload_json" },
  { table: "orchestration_v2_projection_checkpoints", column: "payload_json" },
]);

export class ProfileImportError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ cause?: unknown, path?: string, details?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ProfileImportError";
    this.code = code;
    if (options.path !== undefined) this.path = options.path;
    if (options.details !== undefined) this.details = options.details;
  }
}

/** @param {{ sourceHome: string, targetHome: string, sourceStateDir?: string, userHome?: string, maxThreadSamples?: number, maxAttachmentSamples?: number, now?: Date | (() => Date) }} options */
export async function importProfile(options = {}) {
  const sourceHomeInput = options.sourceHome;
  const targetHomeInput = options.targetHome;
  if (typeof sourceHomeInput !== "string" || sourceHomeInput.trim() === "") {
    throw new ProfileImportError("invalid-options", "sourceHome is required.");
  }
  if (typeof targetHomeInput !== "string" || targetHomeInput.trim() === "") {
    throw new ProfileImportError("invalid-options", "targetHome is required.");
  }
  const maxThreadSamples = positiveInteger(options.maxThreadSamples ?? 5, "maxThreadSamples");
  const maxAttachmentSamples = positiveInteger(
    options.maxAttachmentSamples ?? 5,
    "maxAttachmentSamples",
  );
  const userHome =
    typeof options.userHome === "string" && options.userHome.trim() !== ""
      ? expandHome(options.userHome, NodeOS.homedir())
      : NodeOS.homedir();
  const importedAt = formatNow(options.now);

  const sourceHome = await canonicalExistingDirectory(
    expandHome(sourceHomeInput.trim(), userHome),
    "source",
  );

  let targetHome;
  try {
    targetHome = resolveProfileHomeSync(targetHomeInput.trim(), userHome);
  } catch (error) {
    if (error instanceof ProfileIsolationError && error.code === "not-directory") {
      throw new ProfileImportError(
        "target-not-directory",
        "The target profile must be a directory or absent.",
        { cause: error, path: error.path },
      );
    }
    throw new ProfileImportError(
      "target-not-isolated",
      error instanceof Error ? error.message : "The target profile is not isolated.",
      { cause: error, path: targetHomeInput },
    );
  }

  assertNoOverlap(sourceHome, targetHome);
  if (NodeOS.type() !== "Linux") {
    throw new ProfileImportError(
      "unsupported-platform",
      "Profile import requires Linux atomic no-replace installation.",
    );
  }
  await assertTargetAbsent(targetHome);

  const sourceStateDir = await resolveSourceStateDir(sourceHome, options.sourceStateDir);
  const sourceDatabase = join(sourceStateDir, DATABASE_FILE);
  const sourceDatabaseInfo = await lstatOrNull(sourceDatabase);
  if (sourceDatabaseInfo === null) {
    throw new ProfileImportError(
      "source-database-missing",
      `The source profile has no ${DATABASE_FILE}.`,
      { path: sourceDatabase },
    );
  }
  if (sourceDatabaseInfo.isSymbolicLink() || !sourceDatabaseInfo.isFile()) {
    throw new ProfileImportError(
      "source-database-not-regular",
      "The source database must be a regular file; symbolic links are not imported.",
      { path: sourceDatabase },
    );
  }

  const walPath = `${sourceDatabase}-wal`;
  const shmPath = `${sourceDatabase}-shm`;
  const walInfo = await lstatOrNull(walPath);
  const shmInfo = await lstatOrNull(shmPath);
  if (walInfo !== null && (walInfo.isSymbolicLink() || !walInfo.isFile())) {
    throw new ProfileImportError("source-unverifiable", "The source WAL is not a regular file.", {
      path: walPath,
    });
  }
  if (shmInfo !== null && (shmInfo.isSymbolicLink() || !shmInfo.isFile())) {
    throw new ProfileImportError(
      "source-unverifiable",
      "The source shared-memory file is not a regular file.",
      { path: shmPath },
    );
  }
  if (walInfo !== null && shmInfo === null) {
    throw new ProfileImportError(
      "source-wal-without-shm",
      "The source has a WAL without its shared-memory file. Stop T3 Code cleanly, then retry.",
      { path: walPath },
    );
  }
  const hasWal = walInfo !== null;

  const lock = await holdSourceOwnerLock(sourceStateDir);
  let staging;
  try {
    const sourceStatsBefore = await captureSourceStats(sourceDatabase);
    staging = await createStagingDirectory(targetHome);
    const stagingStateDir = join(staging, "userdata");
    const stagingDatabase = join(stagingStateDir, DATABASE_FILE);
    await mkdir(stagingStateDir, { recursive: true, mode: 0o700 });
    await chmod(stagingStateDir, 0o700);

    let sourceDb;
    let snapshot;
    try {
      sourceDb = new DatabaseSync(sourceDatabaseUrl(sourceDatabase, hasWal), {
        readOnly: true,
        timeout: 0,
      });
      sourceDb.exec("PRAGMA busy_timeout = 0;");
      try {
        snapshot = readSourceSnapshot(sourceDb, {
          sourceHome,
          sourceStateDir,
          maxThreadSamples,
        });
      } catch (error) {
        throw new ProfileImportError(
          "source-unverifiable",
          "Cannot read the source profile's threads or attachments.",
          { cause: error, path: sourceDatabase },
        );
      }
      await backup(sourceDb, stagingDatabase);
    } catch (error) {
      if (error instanceof ProfileImportError) throw error;
      if (isSqliteBusy(error)) {
        throw new ProfileImportError(
          "source-owned",
          "The source database is busy. Stop T3 Code, then retry.",
          { cause: error, path: sourceDatabase },
        );
      }
      throw new ProfileImportError(
        "backup-failed",
        "SQLite could not back up the source database.",
        { cause: error, path: sourceDatabase },
      );
    } finally {
      sourceDb?.close();
    }

    await assertSourceUnchanged(sourceDatabase, sourceStatsBefore);

    const scrub = await scrubStagingDatabase(stagingDatabase);
    await removeStagingSidecars(stagingDatabase);
    await chmod(stagingDatabase, 0o600);

    await verifyThreadSamples(stagingDatabase, snapshot);
    const attachments = await copyAttachments({
      sourceAttachmentsDir: join(sourceStateDir, "attachments"),
      stagingAttachmentsDir: join(stagingStateDir, "attachments"),
      references: snapshot.attachments.references,
      maxSamples: maxAttachmentSamples,
    });
    const settings = await copyPortableSettings(sourceStateDir, stagingStateDir);

    const warnings = [
      ...snapshot.warnings,
      ...attachments.warnings,
      ...settings.warnings,
      ...snapshot.oldProfileReferences.map((entry) => ({
        code: "old-profile-reference",
        message: `${entry.table}.${entry.column} mentions the source profile in ${entry.rows} row(s).`,
        ...entry,
      })),
    ];

    const manifest = await readForkManifest();
    const evidence = {
      schema: IMPORT_SCHEMA,
      importer: "bfwht.chr",
      importerVersion: manifest?.version ?? null,
      upstream: {
        tag: manifest?.upstream?.tag ?? null,
        commit: manifest?.upstream?.commit ?? null,
      },
      source: {
        profile: sourceHome,
        stateDir: sourceStateDir,
        database: sourceDatabase,
        schemaMigration: snapshot.schemaMigration,
      },
      importedAt,
      threads: {
        table: snapshot.threadTable,
        total: snapshot.counts.threads,
        sampled: snapshot.threadSamples.length,
      },
      messages: { total: snapshot.counts.messages },
      attachments: {
        referenced: snapshot.attachments.references.length,
        copied: attachments.copied.length,
        missing: attachments.missing,
        unsafe: attachments.unsafe,
        ambiguous: attachments.ambiguous,
        sampled: attachments.sampled,
      },
      settings: {
        copiedKeys: settings.copiedKeys,
        omittedKeys: settings.omittedKeys,
      },
      scrubbed: scrub.scrubbedTables,
      oldProfileReferences: snapshot.oldProfileReferences,
      warnings,
    };
    const evidencePath = join(stagingStateDir, EVIDENCE_FILE);
    await writeJsonFile(evidencePath, evidence);

    // Recheck immediately before the atomic install so a server that started while
    // attachments were copied cannot leave a target built from a moving source.
    await assertSourceUnchanged(sourceDatabase, sourceStatsBefore);
    await lock.verifyIdentity();
    await installStaging(staging, targetHome);

    return {
      source: {
        home: sourceHome,
        stateDir: sourceStateDir,
        database: sourceDatabase,
        schemaMigration: snapshot.schemaMigration,
      },
      target: {
        home: targetHome,
        stateDir: join(targetHome, "userdata"),
        database: join(targetHome, "userdata", DATABASE_FILE),
        evidence: join(targetHome, "userdata", EVIDENCE_FILE),
      },
      importedAt,
      integrity: scrub.integrity,
      threads: {
        table: snapshot.threadTable,
        total: snapshot.counts.threads,
        sampled: snapshot.threadSamples.length,
      },
      messages: { total: snapshot.counts.messages },
      attachments: {
        referenced: snapshot.attachments.references.length,
        copied: attachments.copied.length,
        missing: attachments.missing,
        unsafe: attachments.unsafe,
        ambiguous: attachments.ambiguous,
        sampled: attachments.sampled,
      },
      settings: {
        copiedKeys: settings.copiedKeys,
        omittedKeys: settings.omittedKeys,
      },
      oldProfileReferences: snapshot.oldProfileReferences,
      warnings,
    };
  } catch (error) {
    if (staging) await rm(staging, { recursive: true, force: true });
    throw error;
  } finally {
    lock.close();
  }
}

/** @param {unknown} value @param {string} name */
function positiveInteger(value, name) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new ProfileImportError("invalid-options", `${name} must be a positive integer.`);
  }
  return value;
}

/** @param {Date | (() => Date) | undefined} value */
function formatNow(value) {
  const date = typeof value === "function" ? value() : (value ?? new Date());
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new ProfileImportError("invalid-options", "now must be a valid Date.");
  }
  return date.toISOString();
}

/** @param {string} raw @param {string} userHome */
function expandHome(raw, userHome) {
  if (raw === "~") return userHome;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return userHome + raw.slice(1);
  return raw;
}

/**
 * @param {string} input
 * @param {"source" | "target"} role
 */
async function canonicalExistingDirectory(input, role) {
  let real;
  try {
    real = await realpath(input);
  } catch (error) {
    if (isMissing(error)) {
      throw new ProfileImportError(
        `${role}-missing`,
        `The ${role} profile ${resolve(input)} does not exist.`,
        { path: input },
      );
    }
    throw new ProfileImportError(
      `${role}-unverifiable`,
      `Cannot inspect the ${role} profile ${resolve(input)}.`,
      { cause: error, path: input },
    );
  }
  const info = await lstat(real);
  if (!info.isDirectory()) {
    throw new ProfileImportError(
      `${role}-not-directory`,
      `The ${role} profile ${real} is not a directory.`,
      { path: real },
    );
  }
  return real;
}

/** @param {string} source @param {string} target */
function assertNoOverlap(source, target) {
  if (isSameOrInside(target, source) || isSameOrInside(source, target)) {
    throw new ProfileImportError(
      "target-overlaps-source",
      "The target profile must not be the source profile, inside it, or contain it.",
      { path: target },
    );
  }
}

/** @param {string} target */
async function assertTargetAbsent(target) {
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if (isMissing(error)) return;
    throw new ProfileImportError("target-unverifiable", `Cannot inspect ${target}.`, {
      cause: error,
      path: target,
    });
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new ProfileImportError(
      "target-not-directory",
      "The target profile must be a directory or absent.",
      { path: target },
    );
  }
  throw new ProfileImportError(
    "target-exists",
    "The target path must not exist. Use a new path; no directory will be replaced.",
    { path: target },
  );
}

/**
 * @param {string} sourceHome
 * @param {string | undefined} requested
 */
async function resolveSourceStateDir(sourceHome, requested) {
  if (requested !== undefined) {
    if (typeof requested !== "string" || requested.trim() === "") {
      throw new ProfileImportError("invalid-options", "sourceStateDir must be a directory name.");
    }
    const candidate = isAbsolute(requested) ? resolve(requested) : join(sourceHome, requested);
    if (!isSameOrInside(candidate, sourceHome)) {
      throw new ProfileImportError(
        "source-state-outside",
        "The source state directory must stay inside the source profile.",
        { path: candidate },
      );
    }
    let real;
    try {
      real = await realpath(candidate);
    } catch (error) {
      if (isMissing(error)) {
        throw new ProfileImportError(
          "source-state-missing",
          `The source state directory is missing.`,
          {
            path: candidate,
          },
        );
      }
      throw new ProfileImportError(
        "source-unverifiable",
        `Cannot inspect the source state directory.`,
        {
          cause: error,
          path: candidate,
        },
      );
    }
    if (!isSameOrInside(real, sourceHome)) {
      throw new ProfileImportError(
        "source-state-outside",
        "The source state directory resolves outside the source profile.",
        { path: real },
      );
    }
    return real;
  }

  const found = [];
  for (const name of SOURCE_STATE_DIRS) {
    const directory = join(sourceHome, name);
    if ((await lstatOrNull(join(directory, DATABASE_FILE))) !== null) found.push(directory);
  }
  if (found.length === 0) {
    throw new ProfileImportError(
      "source-database-missing",
      `No ${SOURCE_STATE_DIRS.join(" or ")} profile with ${DATABASE_FILE} was found.`,
      { path: sourceHome },
    );
  }
  if (found.length > 1) {
    throw new ProfileImportError(
      "ambiguous-source",
      "Both userdata and dev contain a database. Pass sourceStateDir to choose one.",
      { path: sourceHome, details: { stateDirs: found } },
    );
  }
  return resolveSourceStateDir(sourceHome, found[0]);
}

/**
 * The pinned upstream holds an exclusive transaction on server-owner.sqlite while
 * a server runs. A rollback-journal reader holds a shared lock until import ends,
 * preventing the upstream owner from opening the profile in the meantime.
 *
 * @param {string} stateDir
 */
async function holdSourceOwnerLock(stateDir) {
  const lockPath = join(stateDir, "server-owner.sqlite");
  const info = await lstatOrNull(lockPath, { bigint: true });
  if (!info?.isFile() || info.nlink !== 1n) {
    throw new ProfileImportError(
      "source-unverifiable",
      "The upstream ownership lock must exist as a regular, unlinked-to file.",
      { path: lockPath },
    );
  }

  let db;
  try {
    db = new DatabaseSync(lockPath, { readOnly: true, timeout: 0 });
    db.exec("PRAGMA busy_timeout = 0; BEGIN;");
    db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get();
    if (db.prepare("PRAGMA journal_mode").get().journal_mode !== "delete") {
      throw new ProfileImportError(
        "source-unverifiable",
        "The source owner lock must use rollback journaling.",
        { path: lockPath },
      );
    }
    const verifyIdentity = async () => {
      const current = await lstatOrNull(lockPath, { bigint: true });
      if (
        !current?.isFile() ||
        current.dev !== info.dev ||
        current.ino !== info.ino ||
        current.nlink !== 1n
      ) {
        throw new ProfileImportError("source-unverifiable", "The ownership lock was replaced.", {
          path: lockPath,
        });
      }
    };
    await verifyIdentity();
    return { verifyIdentity, close: () => db.close() };
  } catch (error) {
    db?.close();
    if (isSqliteBusy(error)) {
      throw new ProfileImportError(
        "source-owned",
        "A T3 Code server still owns the source profile. Stop it, then retry.",
        { path: lockPath },
      );
    }
    throw new ProfileImportError(
      "source-unverifiable",
      "Cannot verify that no T3 Code server owns the source profile.",
      { cause: error, path: lockPath },
    );
  }
}

/** @param {string} database @param {boolean} hasWal */
function sourceDatabaseUrl(database, hasWal) {
  const url = pathToFileURL(database);
  // Without a WAL, an immutable read cannot create -wal/-shm beside the source.
  if (!hasWal) url.searchParams.set("immutable", "1");
  return url.href;
}

/** @param {string} database */
async function captureSourceStats(database) {
  return {
    database: await statOrNull(database),
    wal: await statOrNull(`${database}-wal`),
  };
}

/**
 * @param {string} database
 * @param {{ database: ReturnType<typeof statOrNull> extends Promise<infer T> ? T : never, wal: ReturnType<typeof statOrNull> extends Promise<infer T> ? T : never }} before
 */
async function assertSourceUnchanged(database, before) {
  const after = await captureSourceStats(database);
  if (!sameStat(before.database, after.database) || !sameStat(before.wal, after.wal)) {
    throw new ProfileImportError(
      "source-changed",
      "The source profile changed during the import. Stop both apps and retry.",
      { path: database },
    );
  }
}

/**
 * @param {DatabaseSync} db
 * @param {{ sourceHome: string, sourceStateDir: string, maxThreadSamples: number }} input
 */
function readSourceSnapshot(db, input) {
  const tables = listTables(db);
  const threadTable = tables.has("orchestration_v2_projection_threads")
    ? "orchestration_v2_projection_threads"
    : tables.has("projection_threads")
      ? "projection_threads"
      : null;
  const messageTable = tables.has("orchestration_v2_projection_messages")
    ? "orchestration_v2_projection_messages"
    : tables.has("projection_thread_messages")
      ? "projection_thread_messages"
      : null;

  const threadSamples =
    threadTable === null ? [] : readThreadSamples(db, threadTable, input.maxThreadSamples);
  const counts = {
    threads: countRows(db, threadTable),
    messages: countRows(db, messageTable),
  };
  const attachments = collectAttachmentReferences(db, tables);
  const schemaMigration = readSchemaMigration(db, tables);
  const oldProfileReferences = findOldProfileReferences(db, tables, [
    input.sourceHome,
    input.sourceStateDir,
  ]);

  return {
    threadTable,
    threadSamples,
    counts,
    attachments,
    schemaMigration,
    oldProfileReferences,
    warnings: attachments.warnings,
  };
}

/**
 * @param {DatabaseSync} db
 * @param {string} table
 * @param {number} limit
 */
function readThreadSamples(db, table, limit) {
  const columns = tableColumns(db, table);
  const where = columns.includes("deleted_at") ? "WHERE deleted_at IS NULL" : "";
  return db
    .prepare(
      `SELECT thread_id, project_id, title, updated_at FROM "${quoteIdentifier(table)}" ${where} ORDER BY updated_at DESC LIMIT ?`,
    )
    .all(limit);
}

/**
 * @param {DatabaseSync} db
 * @param {Set<string>} tables
 */
function collectAttachmentReferences(db, tables) {
  /** @type {Map<string, { id: string, type: unknown, name: unknown, mimeType: unknown, sizeBytes: unknown, contexts: Array<Record<string, unknown>> }>} */
  const references = new Map();
  const warnings = [];
  const add = (attachment, context, table) => {
    if (attachment === null || typeof attachment !== "object" || Array.isArray(attachment)) return;
    if (typeof attachment.id !== "string" || attachment.id.length === 0) {
      warnings.push({
        code: "invalid-attachment",
        message: `An attachment in ${table} has no usable id.`,
        table,
        context,
      });
      return;
    }
    let reference = references.get(attachment.id);
    if (reference === undefined) {
      reference = {
        id: attachment.id,
        type: attachment.type,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        contexts: [],
      };
      references.set(attachment.id, reference);
    }
    if (reference.contexts.length < 8) reference.contexts.push(context);
  };
  const addJson = (raw, context, table) => {
    if (typeof raw !== "string" || raw === "") return;
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      warnings.push({
        code: "invalid-attachment-json",
        message: `Cannot parse an attachment in ${table}.`,
        table,
        context,
      });
      return;
    }
    add(value, context, table);
  };

  if (tables.has("projection_thread_messages")) {
    const columns = tableColumns(db, "projection_thread_messages");
    if (columns.includes("attachments_json")) {
      const rows = db
        .prepare(
          `SELECT message_id, thread_id, attachments_json FROM projection_thread_messages
           WHERE attachments_json IS NOT NULL AND attachments_json <> '' AND attachments_json <> '[]'`,
        )
        .all();
      for (const row of rows) {
        let values;
        try {
          values = JSON.parse(row.attachments_json);
        } catch {
          warnings.push({
            code: "invalid-attachment-json",
            message: "Cannot parse projection_thread_messages.attachments_json.",
            table: "projection_thread_messages",
            context: { threadId: row.thread_id, messageId: row.message_id },
          });
          continue;
        }
        if (!Array.isArray(values)) continue;
        for (const value of values) {
          add(
            value,
            { threadId: row.thread_id, messageId: row.message_id },
            "projection_thread_messages",
          );
        }
      }
    }
  }

  if (tables.has("orchestration_v2_projection_messages")) {
    const rows = db
      .prepare(
        `SELECT message.message_id, message.thread_id, attachment.value AS attachment_json
         FROM orchestration_v2_projection_messages AS message,
              json_each(message.payload_json, '$.attachments') AS attachment
         WHERE json_type(message.payload_json, '$.attachments') = 'array'`,
      )
      .all();
    for (const row of rows) {
      addJson(
        row.attachment_json,
        { threadId: row.thread_id, messageId: row.message_id },
        "orchestration_v2_projection_messages",
      );
    }
  }

  if (tables.has("orchestration_v2_projection_turn_items")) {
    const rows = db
      .prepare(
        `SELECT item.turn_item_id, item.thread_id, attachment.value AS attachment_json
         FROM orchestration_v2_projection_turn_items AS item,
              json_each(item.payload_json, '$.attachments') AS attachment
         WHERE json_type(item.payload_json, '$.attachments') = 'array'`,
      )
      .all();
    for (const row of rows) {
      addJson(
        row.attachment_json,
        { threadId: row.thread_id, itemId: row.turn_item_id },
        "orchestration_v2_projection_turn_items",
      );
    }
    const answers = db
      .prepare(
        `SELECT item.turn_item_id, item.thread_id, attachment.value AS attachment_json
         FROM orchestration_v2_projection_turn_items AS item,
              json_each(item.payload_json, '$.questionAnswer.attachmentsByQuestionId') AS question,
              json_each(question.value) AS attachment
         WHERE json_type(item.payload_json, '$.questionAnswer.attachmentsByQuestionId') = 'object'`,
      )
      .all();
    for (const row of answers) {
      addJson(
        row.attachment_json,
        { threadId: row.thread_id, itemId: row.turn_item_id },
        "orchestration_v2_projection_turn_items",
      );
    }

    // Dynamic tool output can carry a file that is not listed in an attachments array:
    // rendered HTML, an MCP app, or a preview recording. Pinned upstream retains those
    // ids through these keys, so an import that skipped them would leave broken previews.
    const dynamicTools = db
      .prepare(
        `SELECT turn_item_id, thread_id, payload_json
         FROM orchestration_v2_projection_turn_items
         WHERE type = 'dynamic_tool'
           AND (payload_json LIKE '%htmlRender%'
             OR payload_json LIKE '%t3McpApp%'
             OR payload_json LIKE '%preview_recording_stop%')`,
      )
      .all();
    for (const row of dynamicTools) {
      let payload;
      try {
        payload = JSON.parse(row.payload_json);
      } catch {
        warnings.push({
          code: "invalid-tool-output-json",
          message: "Cannot parse a dynamic tool item payload.",
          table: "orchestration_v2_projection_turn_items",
          context: { threadId: row.thread_id, itemId: row.turn_item_id },
        });
        continue;
      }
      if (payload === null || typeof payload !== "object") continue;
      const parsedOutput = parseMaybeJson(payload.output);
      if (
        parsedOutput === null ||
        typeof parsedOutput !== "object" ||
        parsedOutput.isError === true
      ) {
        continue;
      }
      const context = { threadId: row.thread_id, itemId: row.turn_item_id };
      const outputs = [parsedOutput];
      if (parsedOutput.data !== null && typeof parsedOutput.data === "object") {
        outputs.push(parsedOutput.data);
      }
      for (const output of outputs) {
        const htmlRender = output.htmlRender;
        if (
          htmlRender !== null &&
          typeof htmlRender === "object" &&
          typeof htmlRender.attachmentId === "string"
        ) {
          add(
            { id: htmlRender.attachmentId, type: "file", name: htmlRender.title },
            context,
            "orchestration_v2_projection_turn_items",
          );
        }
        const mcpApp = output.t3McpApp;
        if (
          mcpApp !== null &&
          typeof mcpApp === "object" &&
          typeof mcpApp.attachmentId === "string"
        ) {
          add(
            { id: mcpApp.attachmentId, type: "file", name: mcpApp.server },
            context,
            "orchestration_v2_projection_turn_items",
          );
        }
      }
      if (
        typeof payload.toolName === "string" &&
        payload.toolName.includes("preview_recording_stop")
      ) {
        const recordingId = outputs.map((output) => output.id).find((id) => typeof id === "string");
        if (recordingId !== undefined) {
          add({ id: recordingId, type: "file" }, context, "orchestration_v2_projection_turn_items");
        }
      }
    }
  }

  if (tables.has("orchestration_v2_projection_threads")) {
    const rows = db
      .prepare(
        `SELECT thread.thread_id, attachment.value AS attachment_json
         FROM orchestration_v2_projection_threads AS thread,
              json_each(thread.payload_json, '$.guestShare.messages') AS message,
              json_each(message.value, '$.attachments') AS attachment
         WHERE json_type(thread.payload_json, '$.guestShare.messages') = 'array'
           AND json_type(message.value, '$.attachments') = 'array'`,
      )
      .all();
    for (const row of rows) {
      addJson(
        row.attachment_json,
        { threadId: row.thread_id, guestMessage: true },
        "orchestration_v2_projection_threads",
      );
    }
  }

  return { references: Array.from(references.values()), warnings };
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
function parseMaybeJson(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

/**
 * @param {DatabaseSync} db
 * @param {Set<string>} tables
 * @param {string[]} needles
 */
function findOldProfileReferences(db, tables, needles) {
  const unique = [...new Set(needles.filter((value) => value.length > 0))];
  if (unique.length === 0) return [];
  const found = [];
  for (const { table, column } of PROFILE_REFERENCE_COLUMNS) {
    if (!tables.has(table)) continue;
    if (!tableColumns(db, table).includes(column)) continue;
    const predicate = unique.map(() => `instr("${quoteIdentifier(column)}", ?) > 0`).join(" OR ");
    const row = db
      .prepare(`SELECT COUNT(*) AS rows FROM "${quoteIdentifier(table)}" WHERE ${predicate}`)
      .get(...unique);
    if (Number(row.rows) > 0) found.push({ table, column, rows: Number(row.rows) });
  }
  return found;
}

/**
 * @param {DatabaseSync} db
 * @param {Set<string>} tables
 */
function readSchemaMigration(db, tables) {
  if (!tables.has("effect_sql_migrations")) return null;
  try {
    const row = db
      .prepare("SELECT MAX(migration_id) AS id, COUNT(*) AS count FROM effect_sql_migrations")
      .get();
    return row === undefined || row.id === null
      ? null
      : { id: Number(row.id), count: Number(row.count) };
  } catch {
    return null;
  }
}

/** @param {DatabaseSync} db @param {string | null} table */
function countRows(db, table) {
  if (table === null) return 0;
  const columns = tableColumns(db, table);
  const where = columns.includes("deleted_at") ? "WHERE deleted_at IS NULL" : "";
  return Number(
    db.prepare(`SELECT COUNT(*) AS count FROM "${quoteIdentifier(table)}" ${where}`).get().count,
  );
}

/**
 * @param {string} database
 */
async function scrubStagingDatabase(database) {
  const db = new DatabaseSync(database);
  const scrubbedTables = {};
  let integrity;
  try {
    db.exec("PRAGMA busy_timeout = 0; PRAGMA foreign_keys = OFF; PRAGMA secure_delete = ON;");
    const tables = listTables(db);
    for (const table of tables) {
      if (
        !SECRET_TABLES.has(table) &&
        !SECRET_TABLE_PREFIXES.some((prefix) => table.startsWith(prefix))
      ) {
        continue;
      }
      const result = db.prepare(`DELETE FROM "${quoteIdentifier(table)}"`).run();
      scrubbedTables[table] = Number(result.changes);
    }
    for (const { table, columns, replacement } of SECRET_COLUMNS) {
      if (!tables.has(table)) continue;
      const present = new Set(tableColumns(db, table));
      for (const column of columns) {
        if (!present.has(column)) continue;
        db.prepare(`UPDATE "${quoteIdentifier(table)}" SET "${quoteIdentifier(column)}" = ?`).run(
          replacement,
        );
      }
    }
    // Rebuild the file so deleted credentials do not remain in free pages.
    db.exec("VACUUM;");
    integrity = runIntegrityCheck(db);
    const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    if (
      checkpoint !== undefined &&
      checkpoint.busy !== undefined &&
      (Number(checkpoint.busy) !== 0 || Number(checkpoint.log) !== 0)
    ) {
      throw new ProfileImportError(
        "staging-checkpoint-failed",
        "The staged database could not be checkpointed.",
        { path: database },
      );
    }
  } catch (error) {
    if (error instanceof ProfileImportError) throw error;
    throw new ProfileImportError("staging-failed", "Could not prepare the staged database.", {
      cause: error,
      path: database,
    });
  } finally {
    db.close();
  }
  return { integrity, scrubbedTables };
}

/** @param {DatabaseSync} db */
function runIntegrityCheck(db) {
  const rows = db.prepare("PRAGMA integrity_check").all();
  const results = rows.map((row) => Object.values(row)[0]);
  if (results.length !== 1 || results[0] !== "ok") {
    throw new ProfileImportError(
      "integrity-failed",
      "The staged database failed PRAGMA integrity_check.",
      { details: { results: results.slice(0, 20) } },
    );
  }
  return "ok";
}

/** @param {string} database */
async function removeStagingSidecars(database) {
  for (const suffix of ["-wal", "-shm"]) {
    const path = `${database}${suffix}`;
    const info = await lstatOrNull(path);
    if (info === null) continue;
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new ProfileImportError(
        "staging-sidecar-unexpected",
        "The staged database left an unexpected sidecar file.",
        { path },
      );
    }
    await rm(path, { force: true });
  }
}

/**
 * @param {string} database
 * @param {{ threadTable: string | null, threadSamples: Array<Record<string, unknown>> }} snapshot
 */
async function verifyThreadSamples(database, snapshot) {
  if (snapshot.threadTable === null || snapshot.threadSamples.length === 0) return;
  // The staged database is already checkpointed. An immutable read cannot create -wal/-shm
  // beside it, which keeps the directory exactly as scrubStagingDatabase left it.
  const db = new DatabaseSync(sourceDatabaseUrl(database, false), {
    readOnly: true,
    timeout: 0,
  });
  try {
    db.exec("PRAGMA busy_timeout = 0;");
    const table = snapshot.threadTable;
    const columns = new Set(tableColumns(db, table));
    for (const sample of snapshot.threadSamples) {
      if (!columns.has("thread_id")) {
        throw new ProfileImportError(
          "sample-mismatch",
          "The staged database lost the sampled thread table.",
          { details: { table } },
        );
      }
      const row = db
        .prepare(
          `SELECT thread_id, project_id, title, updated_at FROM "${quoteIdentifier(table)}" WHERE thread_id = ?`,
        )
        .get(sample.thread_id);
      if (
        row === undefined ||
        row.project_id !== sample.project_id ||
        row.title !== sample.title ||
        row.updated_at !== sample.updated_at
      ) {
        throw new ProfileImportError(
          "sample-mismatch",
          "A sampled thread differs between the source and the staged copy.",
          { details: { table, threadId: sample.thread_id } },
        );
      }
    }
  } finally {
    db.close();
  }
}

/** @param {{ sourceAttachmentsDir: string, stagingAttachmentsDir: string, references: Array<{ id: string, type: unknown, name: unknown, contexts: Array<Record<string, unknown>> }>, maxSamples: number }} input */
async function copyAttachments(input) {
  await mkdir(input.stagingAttachmentsDir, { recursive: true, mode: 0o700 });
  await chmod(input.stagingAttachmentsDir, 0o700);

  let entries = [];
  const sourceInfo = await lstatOrNull(input.sourceAttachmentsDir);
  if (sourceInfo !== null) {
    if (sourceInfo.isSymbolicLink() || !sourceInfo.isDirectory()) {
      throw new ProfileImportError(
        "attachments-unverifiable",
        "The source attachments directory is not a regular directory.",
        { path: input.sourceAttachmentsDir },
      );
    }
    try {
      entries = await readdir(input.sourceAttachmentsDir, { withFileTypes: true });
    } catch (error) {
      if (!isMissing(error)) {
        throw new ProfileImportError(
          "attachments-unverifiable",
          "Cannot inspect the source attachments directory.",
          { cause: error, path: input.sourceAttachmentsDir },
        );
      }
    }
  }

  const copied = [];
  const missing = [];
  const unsafe = [];
  const ambiguous = [];
  const warnings = [];

  for (const reference of input.references) {
    const context = reference.contexts[0] ?? {};
    if (!isSafeFileName(reference.id)) {
      unsafe.push({ id: reference.id, reason: "unsafe-id", ...context });
      continue;
    }
    const matches = entries.filter(
      (entry) => entry.name === reference.id || entry.name.startsWith(`${reference.id}.`),
    );
    if (matches.length === 0) {
      missing.push({
        id: reference.id,
        name: reference.name ?? null,
        type: reference.type ?? null,
        ...context,
      });
      continue;
    }
    const regular = matches.filter((entry) => entry.isFile());
    if (regular.length === 0) {
      unsafe.push({ id: reference.id, reason: "not-regular", ...context });
      continue;
    }
    if (regular.length > 1) {
      ambiguous.push({
        id: reference.id,
        names: regular.map((entry) => entry.name).sort(),
        ...context,
      });
      warnings.push({
        code: "ambiguous-attachment",
        message: `Attachment ${reference.id} has more than one file.`,
        id: reference.id,
      });
      continue;
    }

    const entry = regular[0];
    const sourcePath = join(input.sourceAttachmentsDir, entry.name);
    const destinationPath = join(input.stagingAttachmentsDir, entry.name);
    const info = await lstat(sourcePath);
    if (info.isSymbolicLink() || !info.isFile()) {
      unsafe.push({ id: reference.id, reason: "not-regular", ...context });
      continue;
    }
    const before = await statOrNull(sourcePath);
    await copyFile(sourcePath, destinationPath, COPYFILE_EXCL);
    await chmod(destinationPath, 0o600);
    const after = await statOrNull(sourcePath);
    if (!sameStat(before, after)) {
      throw new ProfileImportError(
        "source-changed",
        "An attachment changed while it was being copied. Nothing was installed.",
        { path: sourcePath },
      );
    }
    copied.push({
      id: reference.id,
      name: entry.name,
      bytes: Number(info.size),
      sourcePath,
      destinationPath,
    });
  }

  const sampled = copied.slice(0, input.maxSamples);
  for (const item of sampled) {
    const [sourceHash, destinationHash] = await Promise.all([
      sha256File(item.sourcePath),
      sha256File(item.destinationPath),
    ]);
    if (sourceHash !== destinationHash) {
      throw new ProfileImportError(
        "sample-mismatch",
        "A sampled attachment differs between the source and the staged copy.",
        { details: { id: item.id, name: item.name } },
      );
    }
  }

  return {
    copied,
    missing,
    unsafe,
    ambiguous,
    sampled: sampled.map((item) => item.id),
    warnings,
  };
}

/**
 * @param {string} sourceStateDir
 * @param {string} stagingStateDir
 */
async function copyPortableSettings(sourceStateDir, stagingStateDir) {
  const settingsPath = join(sourceStateDir, "settings.json");
  const info = await lstatOrNull(settingsPath);
  if (info === null) {
    return { copiedKeys: [], omittedKeys: [], warnings: [] };
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    return {
      copiedKeys: [],
      omittedKeys: [],
      warnings: [
        {
          code: "settings-not-regular",
          message: "The source settings file is not a regular file; it was not copied.",
          path: settingsPath,
        },
      ],
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(await readFile(settingsPath, "utf8"));
  } catch {
    return {
      copiedKeys: [],
      omittedKeys: [],
      warnings: [
        {
          code: "settings-invalid",
          message: "The source settings file is not valid JSON; it was not copied.",
          path: settingsPath,
        },
      ],
    };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      copiedKeys: [],
      omittedKeys: [],
      warnings: [
        {
          code: "settings-invalid",
          message: "The source settings file is not a JSON object; it was not copied.",
          path: settingsPath,
        },
      ],
    };
  }

  const portable = {};
  const copiedKeys = [];
  const omittedKeys = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (PORTABLE_SETTINGS_KEY_SET.has(key)) {
      portable[key] = value;
      copiedKeys.push(key);
    } else {
      omittedKeys.push(key);
    }
  }
  if (copiedKeys.length > 0) {
    await writeJsonFile(join(stagingStateDir, "settings.json"), portable);
  }
  return { copiedKeys, omittedKeys, warnings: [] };
}

/**
 * Install with a directory-relative, kernel-enforced no-replace rename.
 *
 * @param {string} staging
 * @param {string} target
 */
async function installStaging(staging, target) {
  const stagingParent = dirname(staging);
  const targetParent = dirname(target);
  if (resolve(stagingParent) !== resolve(targetParent)) {
    throw new ProfileImportError(
      "install-failed",
      "The staging directory must be on the target volume.",
    );
  }
  const [stagingInfo, parentInfo] = await Promise.all([
    stat(staging, { bigint: true }),
    stat(targetParent, { bigint: true }),
  ]);
  if (stagingInfo.dev !== parentInfo.dev) {
    throw new ProfileImportError(
      "install-failed",
      "The staging directory is on a different volume than the target.",
    );
  }

  const renameNoReplace = `
import ctypes, errno, os, sys
directory, source, target, device, inode = sys.argv[1:]
descriptor = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    info = os.fstat(descriptor)
    if (info.st_dev, info.st_ino) != (int(device), int(inode)):
        sys.exit(3)
    rename = ctypes.CDLL('libc.so.6', use_errno=True).renameat2
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    if rename(descriptor, os.fsencode(source), descriptor, os.fsencode(target), 1):
        sys.exit(4 if ctypes.get_errno() == errno.EEXIST else 3)
finally:
    os.close(descriptor)
`;
  try {
    execFileSync(
      "/usr/bin/python3",
      [
        "-I",
        "-c",
        renameNoReplace,
        targetParent,
        basename(staging),
        basename(target),
        String(parentInfo.dev),
        String(parentInfo.ino),
      ],
      { stdio: "ignore" },
    );
  } catch (error) {
    if (error.status === 4) {
      throw new ProfileImportError(
        "target-exists",
        "The target path appeared during the import. Nothing was replaced.",
        { cause: error, path: target },
      );
    }
    throw new ProfileImportError("install-failed", "Could not install the staged profile.", {
      cause: error,
      path: target,
    });
  }
}

/**
 * @param {string} targetHome
 */
async function createStagingDirectory(targetHome) {
  const parent = dirname(targetHome);
  try {
    await mkdir(parent, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new ProfileImportError("target-unverifiable", `Cannot create ${parent}.`, {
      cause: error,
      path: parent,
    });
  }
  const staging = await mkdtemp(join(parent, ".bfwht-import-"));
  await chmod(staging, 0o700);
  return staging;
}

/**
 * @param {string} path
 * @param {unknown} value
 */
async function writeJsonFile(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
}

/** @param {string} path */
async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** @param {DatabaseSync} db @returns {Set<string>} */
function listTables(db) {
  return new Set(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => row.name),
  );
}

/** @param {DatabaseSync} db @param {string} table @returns {string[]} */
function tableColumns(db, table) {
  return db
    .prepare(`PRAGMA table_info("${quoteIdentifier(table)}")`)
    .all()
    .map((row) => row.name);
}

/** @param {string} value */
function quoteIdentifier(value) {
  return value.replaceAll('"', '""');
}

/** @param {string} value */
function isSafeFileName(value) {
  return (
    value.length > 0 &&
    value === basename(value) &&
    value !== "." &&
    value !== ".." &&
    !value.includes("\0") &&
    !value.includes("/") &&
    !value.includes("\\")
  );
}

/** @param {string} child @param {string} parent */
function isSameOrInside(child, parent) {
  const normalizedChild = resolve(child);
  const normalizedParent = resolve(parent);
  if (normalizedChild === normalizedParent) return true;
  const rest = relative(normalizedParent, normalizedChild);
  return rest !== "" && rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}

/** @param {unknown} error */
function isMissing(error) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/** @param {unknown} error */
function isSqliteBusy(error) {
  if (typeof error !== "object" || error === null) return false;
  const errcode = "errcode" in error ? error.errcode : undefined;
  if (typeof errcode !== "number") return false;
  const primary = errcode & 0xff;
  return primary === 5 || primary === 6;
}

/** @param {string} path */
async function lstatOrNull(path, options) {
  try {
    return await lstat(path, options);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** @param {string} path */
async function statOrNull(path) {
  try {
    const info = await stat(path, { bigint: true });
    return {
      dev: String(info.dev),
      ino: String(info.ino),
      size: String(info.size),
      mtimeNs: String(info.mtimeNs),
    };
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** @param {Awaited<ReturnType<typeof statOrNull>>} left @param {Awaited<ReturnType<typeof statOrNull>>} right */
function sameStat(left, right) {
  if (left === null || right === null) return left === right;
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs
  );
}

/** @returns {Promise<{ version?: string, upstream?: { tag?: string, commit?: string } } | null>} */
async function readForkManifest() {
  for (const relativePath of ["./manifest.json", "../manifest.json"]) {
    try {
      const raw = await readFile(new URL(relativePath, import.meta.url), "utf8");
      const parsed = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object") return parsed;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  return null;
}

/** @param {string[]} argv */
function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--source" || argument === "-s") {
      options.sourceHome = argv[++index];
    } else if (argument === "--target" || argument === "-t") {
      options.targetHome = argv[++index];
    } else if (argument === "--state-dir") {
      options.sourceStateDir = argv[++index];
    } else if (argument === "--json") {
      options.json = true;
    } else if (argument === "--help" || argument === "-h") {
      options.help = true;
    } else {
      throw new ProfileImportError("invalid-options", `Unknown argument: ${argument}`);
    }
  }
  return options;
}

function usage() {
  return `Usage: bfwht import --source <upstream-home> --target <bfwht-home> [--state-dir userdata|dev] [--json]

Imports one stopped T3 Code profile into a new bfwht.chr profile on Linux.
SQLite backs up the source database and WAL without changing their contents.
No secrets, ownership locks or device pairings are copied.`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(`${usage()}\n`);
    } else {
      const result = await importProfile(options);
      if (options.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        process.stdout.write(
          `Imported ${result.threads.total} thread(s) and ${result.attachments.copied} attachment(s) into ${result.target.home}.\n` +
            `Missing attachments: ${result.attachments.missing.length}. Warnings: ${result.warnings.length}.\n` +
            `Evidence: ${result.target.evidence}\n`,
        );
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`bfwht import: ${message}\n`);
    process.exitCode = 1;
  }
}
