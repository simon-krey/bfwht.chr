import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const { lstatSync, readdirSync, readlinkSync, statSync } = NodeFS;
const { dirname, isAbsolute, join, parse, relative, resolve, sep } = NodePath;

/**
 * @typedef {"upstream-profile" | "upstream-state" | "upstream-database" | "upstream-alias" | "not-directory" | "symlink-loop" | "unverifiable"} ProfileIsolationCode
 */

/** Database files plus their SQLite sidecars. */
const DATABASE_FILE = /\.(?:sqlite3?|db)(?:-(?:wal|shm|journal))?$/i;

/** v0.1.16 keeps its databases in these state directories below the T3 home. */
const UPSTREAM_STATE_DIRS = ["userdata", "dev"];

/** Maximum symlink hops while canonicalizing one path. */
const MAX_SYMLINKS = 40;

export class ProfileIsolationError extends Error {
  /**
   * @param {string} message
   * @param {ProfileIsolationCode} code
   * @param {string} path
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, code, path, options = {}) {
    super(message, options);
    this.name = "ProfileIsolationError";
    this.code = code;
    this.path = path;
  }
}

/**
 * Resolve the isolated profile without opening databases or writing files.
 * @param {string | undefined} [requestedHome] `BFWHT_HOME` when omitted.
 * @param {string} [userHome]
 */
export function resolveProfileHomeSync(
  requestedHome = process.env.BFWHT_HOME,
  userHome = NodeOS.homedir(),
) {
  const configured = typeof requestedHome === "string" ? requestedHome : process.env.BFWHT_HOME;
  const raw =
    typeof configured === "string" && configured.trim() !== ""
      ? expandHome(configured.trim(), userHome)
      : join(userHome, ".bfwht.chr");
  const upstream = join(userHome, ".t3");

  const requestedCanonical = canonicalPath(raw);
  const upstreamCanonical = canonicalPath(upstream);

  if (isSameOrInside(requestedCanonical, upstreamCanonical)) {
    throw new ProfileIsolationError(
      `Profile home ${requestedCanonical} is the upstream T3 profile ${upstreamCanonical} or inside it. Choose a separate BFWHT_HOME.`,
      "upstream-profile",
      requestedCanonical,
    );
  }
  if (isSameOrInside(upstreamCanonical, requestedCanonical)) {
    throw new ProfileIsolationError(
      `Profile home ${requestedCanonical} contains the upstream T3 profile ${upstreamCanonical}. Choose a dedicated BFWHT_HOME.`,
      "upstream-profile",
      requestedCanonical,
    );
  }

  const upstreamHomeIdentity = pathIdentity(upstreamCanonical);
  const requestedHomeIdentity = pathIdentity(requestedCanonical);
  if (requestedHomeIdentity !== undefined && !statSync(requestedCanonical).isDirectory()) {
    throw new ProfileIsolationError(
      `Profile home ${requestedCanonical} is not a directory.`,
      "not-directory",
      requestedCanonical,
    );
  }
  if (
    upstreamHomeIdentity !== undefined &&
    requestedHomeIdentity !== undefined &&
    upstreamHomeIdentity === requestedHomeIdentity
  ) {
    throw new ProfileIsolationError(
      `Profile home ${requestedCanonical} is the upstream T3 profile ${upstreamCanonical} through a filesystem alias. Choose a separate BFWHT_HOME.`,
      "upstream-profile",
      requestedCanonical,
    );
  }

  const upstreamStateIdentities = new Set();
  for (const stateName of UPSTREAM_STATE_DIRS) {
    const identity = pathIdentity(join(upstreamCanonical, stateName));
    if (identity !== undefined) upstreamStateIdentities.add(identity);
  }

  for (const stateName of UPSTREAM_STATE_DIRS) {
    const requestedState = canonicalPath(join(requestedCanonical, stateName));
    if (isSameOrInside(requestedState, upstreamCanonical)) {
      throw new ProfileIsolationError(
        `Profile state directory ${requestedState} is inside the upstream T3 profile ${upstreamCanonical}. Choose a separate BFWHT_HOME.`,
        "upstream-state",
        requestedState,
      );
    }
    const requestedStateIdentity = pathIdentity(requestedState);
    if (
      requestedStateIdentity !== undefined &&
      upstreamStateIdentities.has(requestedStateIdentity)
    ) {
      throw new ProfileIsolationError(
        `Profile state directory ${requestedState} is the upstream T3 state directory through a filesystem alias. Choose a separate BFWHT_HOME.`,
        "upstream-state",
        requestedState,
      );
    }
  }

  const upstreamDatabases = upstreamDatabaseIdentities(upstreamCanonical);
  assertNoUpstreamAliases(requestedCanonical, upstreamCanonical, upstreamDatabases);

  return requestedCanonical;
}

/**
 * @param {string} raw
 * @param {string} userHome
 */
function expandHome(raw, userHome) {
  if (raw === "~") return userHome;
  // Keep the rest unnormalized so `..` after a symlink is resolved in order.
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return userHome + raw.slice(1);
  return raw;
}

/**
 * Resolve every symlink on the way to `input`, including symlinks whose target
 * does not exist yet. `fs.realpath` stops at the first missing component.
 *
 * @param {string} input
 * @returns {string}
 */
function canonicalPath(input) {
  const absolute = resolve(input);
  const root = parse(absolute).root;
  /** @type {string[]} */
  const queue = absolute
    .slice(root.length)
    .split(sep)
    .filter((part) => part !== "" && part !== ".");

  let output = root;
  let symlinks = 0;

  while (queue.length > 0) {
    const part = queue.shift();
    if (part === "..") {
      output = dirname(output);
      continue;
    }

    const next = join(output, part);
    let info;
    try {
      info = lstatSync(next);
    } catch (error) {
      if (isMissing(error)) {
        // Missing components cannot contain symlinks; normalize the rest lexically.
        return join(next, ...queue);
      }
      throw new ProfileIsolationError(
        `Cannot inspect ${next} while resolving the profile home.`,
        "unverifiable",
        next,
        { cause: error },
      );
    }

    if (info.isSymbolicLink()) {
      if (++symlinks > MAX_SYMLINKS) {
        throw new ProfileIsolationError(
          `Too many symbolic links while resolving ${absolute}.`,
          "symlink-loop",
          absolute,
        );
      }
      const target = readlinkSync(next);
      const targetAbsolute = isAbsolute(target) ? target : output + sep + target;
      const targetRoot = parse(targetAbsolute).root;
      output = targetRoot;
      queue.unshift(
        ...targetAbsolute
          .slice(targetRoot.length)
          .split(sep)
          .filter((targetPart) => targetPart !== "" && targetPart !== "."),
      );
      continue;
    }

    output = next;
  }

  return output;
}

/**
 * @param {string} child
 * @param {string} parent
 */
function isSameOrInside(child, parent) {
  const normalizedChild = normalizeForComparison(child);
  const normalizedParent = normalizeForComparison(parent);
  if (normalizedChild === normalizedParent) return true;
  const rest = relative(normalizedParent, normalizedChild);
  return rest !== "" && rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}

/** Windows paths compare case-insensitively. */
function normalizeForComparison(value) {
  return sep === NodePath.win32.sep ? resolve(value).toLowerCase() : resolve(value);
}

/**
 * @param {string} path
 * @returns {string | undefined}
 */
function pathIdentity(path) {
  try {
    const info = statSync(path, { bigint: true });
    return `${info.dev}:${info.ino}`;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw new ProfileIsolationError(
      `Cannot inspect ${path} while resolving the profile home.`,
      "unverifiable",
      path,
      { cause: error },
    );
  }
}

/**
 * @param {string} upstreamHome
 * @returns {Set<string>}
 */
function upstreamDatabaseIdentities(upstreamHome) {
  const identities = new Set();
  for (const stateName of UPSTREAM_STATE_DIRS) {
    const stateDir = join(upstreamHome, stateName);
    let entries;
    try {
      entries = readdirSync(stateDir, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) continue;
      throw new ProfileIsolationError(
        `Cannot inspect upstream state directory ${stateDir}.`,
        "unverifiable",
        stateDir,
        { cause: error },
      );
    }

    for (const entry of entries) {
      if (!DATABASE_FILE.test(entry.name)) continue;
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      const identity = pathIdentity(join(stateDir, entry.name));
      if (identity !== undefined) identities.add(identity);
    }
  }
  // shortcut: upstream databases are discovered in v0.1.16's userdata/dev only.
  // Extend this walk if upstream starts keeping databases elsewhere.
  return identities;
}

/**
 * @param {string} requestedHome
 * @param {string} upstreamHome
 * @param {Set<string>} upstreamDatabases
 */
function assertNoUpstreamAliases(requestedHome, upstreamHome, upstreamDatabases) {
  let info;
  try {
    info = lstatSync(requestedHome);
  } catch (error) {
    if (isMissing(error)) return;
    throw new ProfileIsolationError(
      `Cannot inspect profile home ${requestedHome}.`,
      "unverifiable",
      requestedHome,
      { cause: error },
    );
  }
  if (!info.isDirectory()) {
    throw new ProfileIsolationError(
      `Profile home ${requestedHome} exists but is not a directory.`,
      "not-directory",
      requestedHome,
    );
  }

  /** @type {string[]} */
  const pending = [requestedHome];
  for (const stateName of UPSTREAM_STATE_DIRS) {
    const stateRoot = canonicalPath(join(requestedHome, stateName));
    if (!pending.includes(stateRoot)) pending.push(stateRoot);
  }
  const visited = new Set();
  while (pending.length > 0) {
    const directory = pending.pop();
    if (visited.has(directory)) continue;
    visited.add(directory);
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) continue;
      throw new ProfileIsolationError(
        `Cannot inspect profile directory ${directory}.`,
        "unverifiable",
        directory,
        { cause: error },
      );
    }

    for (const entry of entries) {
      const entryPath = join(directory, entry.name);

      if (entry.isSymbolicLink()) {
        const target = canonicalPath(entryPath);
        if (isSameOrInside(target, upstreamHome)) {
          throw new ProfileIsolationError(
            `Profile entry ${entryPath} is a symlink into the upstream T3 profile ${upstreamHome}.`,
            "upstream-alias",
            entryPath,
          );
        }
        if (DATABASE_FILE.test(entry.name)) {
          const identity = pathIdentity(entryPath);
          if (identity !== undefined && upstreamDatabases.has(identity)) {
            throw new ProfileIsolationError(
              `Profile database ${entryPath} is the same file as an upstream T3 database.`,
              "upstream-database",
              entryPath,
            );
          }
        }
        continue;
      }

      if (entry.isDirectory()) {
        pending.push(entryPath);
        continue;
      }

      if (entry.isFile() && DATABASE_FILE.test(entry.name)) {
        const identity = pathIdentity(entryPath);
        if (identity !== undefined && upstreamDatabases.has(identity)) {
          throw new ProfileIsolationError(
            `Profile database ${entryPath} is the same file as an upstream T3 database.`,
            "upstream-database",
            entryPath,
          );
        }
      }
    }
  }
}

/** @param {unknown} error */
function isMissing(error) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/** @param {string} [requestedHome] @param {string} [userHome] */
export async function resolveProfileHome(requestedHome, userHome) {
  return resolveProfileHomeSync(requestedHome, userHome);
}
