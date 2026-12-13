import { constants as C, promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, relative, sep } from 'node:path';

import {
  MAX_MANIFEST_BYTES,
  classifyHost,
  disabledCapabilities,
  filesystemName,
  validateRootPath,
} from './policy.mjs';

const O = (name) => C[name] ?? 0;
const DIR_FLAGS = O('O_RDONLY') | O('O_DIRECTORY') | O('O_NOFOLLOW') | O('O_CLOEXEC');
const FILE_READ_FLAGS =
  O('O_RDONLY') | O('O_NOFOLLOW') | O('O_CLOEXEC') | O('O_NONBLOCK');
const FILE_CREATE_FLAGS =
  O('O_WRONLY') | O('O_CREAT') | O('O_EXCL') | O('O_NOFOLLOW') | O('O_CLOEXEC');
const PROC_FD = '/proc/self/fd';

const ERROR_CODES = new Map([
  ['EEXIST', 'conflict'],
  ['ENOENT', 'not-found'],
  ['ENOTDIR', 'not-directory'],
  ['EISDIR', 'not-regular-file'],
  ['ELOOP', 'symlink'],
  ['EXDEV', 'cross-device'],
  ['EACCES', 'denied'],
  ['EPERM', 'denied'],
  ['ENOSPC', 'no-space'],
  ['EDQUOT', 'no-space'],
  ['ENAMETOOLONG', 'invalid-path'],
  ['EMLINK', 'conflict'],
  ['ENOTEMPTY', 'conflict'],
  ['EBUSY', 'busy'],
  ['EROFS', 'read-only'],
]);

/**
 * @param {unknown} error
 * @returns {{ ok: false, code: string, errno: string }}
 */
export function mapFsError(error) {
  const errno = typeof error === 'object' && error !== null && typeof error.code === 'string'
    ? error.code
    : 'UNKNOWN';
  return { ok: false, code: ERROR_CODES.get(errno) ?? 'io-error', errno };
}

/** @param {number} fd @param {string} name */
export function at(fd, name) {
  return `${PROC_FD}/${fd}/${name}`;
}

/** @param {number} fd */
function atDirectory(fd) {
  return `${PROC_FD}/${fd}`;
}

/** @param {string} parent @param {string} child */
export function isInside(parent, child) {
  const path = relative(parent, child);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}

/**
 * Read-only capability inspection. It opens and closes its own handles; the
 * service reopens and re-verifies them before any mutation.
 *
 * @param {{
 *   rootPath?: string,
 *   trashPath?: string,
 *   platform?: string,
 *   transport?: string,
 *   procFdPath?: string,
 *   _access?: Function,
 *   _statfs?: Function,
 * }} options
 */
export async function inspectHost(options = {}) {
  const platform = options.platform ?? process.platform;
  const host = classifyHost({ platform, transport: options.transport });
  if (!host.supported) {
    return { supported: false, reason: host.reason, operations: disabledCapabilities() };
  }

  const rootCheck = validateRootPath(options.rootPath);
  if (!rootCheck.ok) {
    return { supported: false, reason: rootCheck.code, operations: disabledCapabilities() };
  }
  const rootPath = rootCheck.path;

  const procFdPath = options.procFdPath ?? PROC_FD;
  const access = options._access ?? fs.access;
  try {
    await access(procFdPath, C.R_OK | C.X_OK);
    const procStat = await fs.lstat(procFdPath);
    if (!procStat.isDirectory()) {
      return { supported: false, reason: 'proc-unavailable', operations: disabledCapabilities() };
    }
  } catch {
    return { supported: false, reason: 'proc-unavailable', operations: disabledCapabilities() };
  }

  let rootLstat;
  try {
    rootLstat = await fs.lstat(rootPath);
  } catch (error) {
    const mapped = mapFsError(error);
    return {
      supported: false,
      reason: mapped.code === 'not-found' ? 'root-missing' : 'root-invalid',
      operations: disabledCapabilities(),
    };
  }
  if (rootLstat.isSymbolicLink()) {
    return { supported: false, reason: 'root-symlink', operations: disabledCapabilities() };
  }
  if (!rootLstat.isDirectory()) {
    return { supported: false, reason: 'root-not-directory', operations: disabledCapabilities() };
  }

  let realRoot;
  try {
    realRoot = await fs.realpath(rootPath);
  } catch {
    return { supported: false, reason: 'root-invalid', operations: disabledCapabilities() };
  }
  if (realRoot !== rootPath) {
    return { supported: false, reason: 'root-not-canonical', operations: disabledCapabilities() };
  }

  let rootHandle;
  try {
    rootHandle = await fs.open(rootPath, DIR_FLAGS);
  } catch {
    return { supported: false, reason: 'root-open', operations: disabledCapabilities() };
  }

  try {
    const rootStat = await rootHandle.stat();
    if (
      !rootStat.isDirectory() ||
      String(rootStat.dev) !== String(rootLstat.dev) ||
      String(rootStat.ino) !== String(rootLstat.ino)
    ) {
      return { supported: false, reason: 'root-identity', operations: disabledCapabilities() };
    }

    const statfs = options._statfs ?? fs.statfs;
    if (typeof statfs !== 'function') {
      return { supported: false, reason: 'filesystem', operations: disabledCapabilities() };
    }
    let fsStat;
    try {
      fsStat = await statfs(atDirectory(rootHandle.fd));
    } catch {
      return { supported: false, reason: 'filesystem', operations: disabledCapabilities() };
    }
    const fsType = filesystemName(Number(fsStat.type));
    if (fsType === null) {
      return { supported: false, reason: 'filesystem', operations: disabledCapabilities() };
    }

    /** @type {{ available: boolean, reason: string, path?: string, dev?: string, ino?: string, fsType?: string }} */
    const trash = { available: false, reason: 'trash-not-configured' };
    if (options.trashPath !== undefined) {
      const trashCheck = validateRootPath(options.trashPath);
      if (!trashCheck.ok) {
        trash.reason = 'trash-invalid';
      } else if (isInside(rootPath, trashCheck.path) || isInside(trashCheck.path, rootPath)) {
        trash.reason = 'trash-overlap';
      } else {
        try {
          const trashLstat = await fs.lstat(trashCheck.path);
          if (trashLstat.isSymbolicLink()) {
            trash.reason = 'trash-symlink';
          } else if (!trashLstat.isDirectory()) {
            trash.reason = 'trash-not-directory';
          } else if ((await fs.realpath(trashCheck.path)) !== trashCheck.path) {
            trash.reason = 'trash-not-canonical';
          } else {
            const trashHandle = await fs.open(trashCheck.path, DIR_FLAGS);
            try {
              const trashStat = await trashHandle.stat();
              if (
                String(trashStat.dev) !== String(rootStat.dev)
              ) {
                trash.reason = 'trash-cross-device';
              } else if (String(trashStat.ino) !== String(trashLstat.ino)) {
                trash.reason = 'trash-identity';
              } else {
                let trashFs;
                try {
                  trashFs = await statfs(atDirectory(trashHandle.fd));
                } catch {
                  trash.reason = 'trash-filesystem';
                }
                if (trashFs === undefined) {
                  trash.reason = 'trash-filesystem';
                } else if (filesystemName(Number(trashFs.type)) === null) {
                  trash.reason = 'trash-filesystem';
                } else {
                  trash.available = true;
                  trash.reason = '';
                  trash.path = trashCheck.path;
                  trash.dev = String(trashStat.dev);
                  trash.ino = String(trashStat.ino);
                  trash.fsType = filesystemName(Number(trashFs.type)) ?? fsType;
                }
              }
            } finally {
              await trashHandle.close().catch(() => {});
            }
          }
        } catch (error) {
          const mapped = mapFsError(error);
          trash.reason = mapped.code === 'not-found' ? 'trash-missing' : 'trash-invalid';
        }
      }
    }

    const operations = {
      createFile: true,
      createFolder: true,
      renameFile: true,
      renameFolder: false,
      trashFile: trash.available,
      trashFolder: false,
      restoreFile: trash.available,
      restoreFolder: false,
    };

    return {
      supported: true,
      platform,
      transport: 'local',
      root: {
        path: rootPath,
        dev: String(rootStat.dev),
        ino: String(rootStat.ino),
        fsType,
      },
      trash,
      operations,
    };
  } catch (error) {
    const mapped = mapFsError(error);
    return { supported: false, reason: mapped.code, operations: disabledCapabilities() };
  } finally {
    await rootHandle.close().catch(() => {});
  }
}

/**
 * Reopen a directory and prove it is still the inspected object.
 *
 * @param {string} path
 * @param {{ dev: string, ino: string }} expected
 */
export async function openVerifiedDirectory(path, expected) {
  let handle;
  try {
    handle = await fs.open(path, DIR_FLAGS);
  } catch (error) {
    return mapFsError(error);
  }
  try {
    const stat = await handle.stat();
    if (
      !stat.isDirectory() ||
      String(stat.dev) !== expected.dev ||
      String(stat.ino) !== expected.ino
    ) {
      await handle.close().catch(() => {});
      return { ok: false, code: 'identity-changed', errno: 'EIDENTITY' };
    }
    return { ok: true, handle, stat };
  } catch (error) {
    await handle.close().catch(() => {});
    return mapFsError(error);
  }
}

/**
 * Open every parent segment with O_NOFOLLOW | O_DIRECTORY. The returned handle
 * is the final parent; it pins the directory inode even if the path is moved.
 *
 * @param {import('node:fs/promises').FileHandle} rootHandle
 * @param {string[]} segments
 */
export async function openParent(rootHandle, segments) {
  let current = rootHandle;
  const owned = [];
  try {
    for (const segment of segments.slice(0, -1)) {
      const named = await fs.lstat(at(current.fd, segment));
      if (named.isSymbolicLink()) {
        throw Object.assign(new Error('symlinked parent'), { code: 'ELOOP' });
      }
      if (!named.isDirectory()) {
        throw Object.assign(new Error('parent is not a directory'), { code: 'ENOTDIR' });
      }
      const next = await fs.open(at(current.fd, segment), DIR_FLAGS);
      owned.push(next);
      current = next;
    }
    return {
      handle: current,
      async close() {
        for (const handle of owned.reverse()) await handle.close().catch(() => {});
      },
    };
  } catch (error) {
    for (const handle of owned.reverse()) await handle.close().catch(() => {});
    throw error;
  }
}

/**
 * @param {import('node:fs/promises').FileHandle} parent
 * @param {string} name
 */
export async function openRegularFileAt(parent, name) {
  const handle = await fs.open(at(parent.fd, name), FILE_READ_FLAGS);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      await handle.close().catch(() => {});
      return { ok: false, code: 'not-regular-file', errno: 'ENOTFILE' };
    }
    return { ok: true, handle, stat };
  } catch (error) {
    await handle.close().catch(() => {});
    return mapFsError(error);
  }
}

/** @param {import('node:fs/promises').FileHandle} parent @param {string} name */
export function lstatAt(parent, name) {
  return fs.lstat(at(parent.fd, name));
}

/** @param {import('node:fs/promises').FileHandle} parent @param {string} name */
export function unlinkAt(parent, name) {
  return fs.unlink(at(parent.fd, name));
}

/** @param {import('node:fs/promises').FileHandle} fromParent @param {string} fromName */
export function linkAt(fromParent, fromName, toParent, toName) {
  return fs.link(at(fromParent.fd, fromName), at(toParent.fd, toName));
}

/** @param {import('node:fs/promises').FileHandle} parent @param {string} name */
export function mkdirAt(parent, name, mode = 0o700) {
  return fs.mkdir(at(parent.fd, name), { mode });
}

/** @param {import('node:fs/promises').FileHandle} parent @param {string} name */
export function rmdirAt(parent, name) {
  return fs.rmdir(at(parent.fd, name));
}

/** @param {import('node:fs/promises').FileHandle} parent @param {string} name */
export function readdirAt(parent, name = '') {
  return fs.readdir(name === '' ? atDirectory(parent.fd) : at(parent.fd, name));
}

/**
 * @param {import('node:fs/promises').FileHandle} parent
 * @param {string} name
 * @param {Buffer} data
 * @param {number} mode
 */
export async function writeExclusiveAt(parent, name, data, mode = 0o600) {
  const handle = await fs.open(at(parent.fd, name), FILE_CREATE_FLAGS, mode);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * @param {import('node:fs/promises').FileHandle} parent
 * @param {string} name
 * @param {number} maxBytes
 */
export async function readFileAt(parent, name, maxBytes = MAX_MANIFEST_BYTES) {
  const handle = await fs.open(at(parent.fd, name), FILE_READ_FLAGS);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { ok: false, code: 'not-regular-file', errno: 'ENOTFILE' };
    if (stat.size > maxBytes) return { ok: false, code: 'too-large', errno: 'EFBIG' };
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let offset = 0;
    while (offset <= maxBytes) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        maxBytes + 1 - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) return { ok: false, code: 'too-large', errno: 'EFBIG' };
    return { ok: true, data: buffer.subarray(0, offset) };
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Replace a file we own inside an exclusive token directory. This is used only
 * for the trash manifest, never for user files.
 *
 * @param {import('node:fs/promises').FileHandle} parent
 * @param {string} name
 * @param {string} temporaryName
 * @param {Buffer} data
 */
export async function replaceFileAt(parent, name, temporaryName, data) {
  await unlinkAt(parent, temporaryName).catch(() => {});
  await writeExclusiveAt(parent, temporaryName, data, 0o600);
  try {
    await fs.rename(at(parent.fd, temporaryName), at(parent.fd, name));
  } catch (error) {
    await unlinkAt(parent, temporaryName).catch(() => {});
    throw error;
  }
}

/** Best-effort durability; a failed directory fsync does not undo a safe move. */
export async function syncHandle(handle) {
  try {
    await handle.sync();
  } catch (error) {
    if (!['EINVAL', 'ENOTSUP', 'EBADF', 'EROFS', 'EPERM'].includes(error?.code)) throw error;
  }
}

/**
 * Hash a regular file up to a bound. Larger files return null; restore then
 * relies on the pinned device/inode/size identity.
 *
 * @param {import('node:fs/promises').FileHandle} handle
 * @param {number} maxBytes
 */
export async function hashHandle(handle, maxBytes) {
  const stat = await handle.stat();
  if (!stat.isFile() || stat.size > maxBytes) return null;
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  while (position < stat.size) {
    const { bytesRead } = await handle.read(
      buffer,
      0,
      Math.min(buffer.length, stat.size - position),
      position,
    );
    if (bytesRead === 0) return null;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest('hex');
}

/**
 * A path is reachable only if the expected inode is still at the path. A moved
 * parent leaves the fd usable but makes the path unreachable.
 *
 * @param {string} rootPath
 * @param {string} parentRelative
 * @param {{ dev: number, ino: number }} expected
 */
export async function parentReachable(rootPath, parentRelative, expected) {
  const absolute = parentRelative === '' ? rootPath : `${rootPath}/${parentRelative}`;
  try {
    const stat = await fs.lstat(absolute);
    return stat.dev === expected.dev && stat.ino === expected.ino;
  } catch {
    return false;
  }
}

export { atDirectory, DIR_FLAGS, FILE_CREATE_FLAGS, FILE_READ_FLAGS, PROC_FD };
