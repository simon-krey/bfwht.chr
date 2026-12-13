import { isAbsolute, normalize } from 'node:path';

/** @typedef {{ ok: true, path: string, segments: string[] } | { ok: false, code: string }} PathResult */

export const MAX_PATH_BYTES = 4096;
export const MAX_SEGMENT_BYTES = 255;
export const MAX_CREATE_BYTES = 1024 * 1024;
export const MAX_MANIFEST_BYTES = 16 * 1024;
export const MAX_TRASH_LIST = 1000;
export const TRASH_TOKEN_PATTERN = /^[a-f0-9]{32}$/u;

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const DRIVE_PREFIX = /^[a-z]:/iu;
const TRAILING_DOT_OR_SPACE = /[. ]$/u;

/**
 * Local filesystems on which this add-on can prove the primitives it needs:
 * directory file descriptors through /proc/self/fd, exclusive creation, and
 * hard links for no-replace file moves. Everything else fails closed.
 */
export const LOCAL_FILESYSTEM_TYPES = new Map([
  [0xef53, 'ext'],
  [0x58465342, 'xfs'],
  [0x9123683e, 'btrfs'],
  [0x01021994, 'tmpfs'],
  [0x794c7630, 'overlayfs'],
  [0x2fc12fc1, 'zfs'],
  [0xf2f52010, 'f2fs'],
  [0x3153464a, 'jfs'],
  [0x52654973, 'reiserfs'],
  [0xca451a4e, 'bcachefs'],
  [0x858458f6, 'ramfs'],
]);

export const OPERATION_NAMES = Object.freeze([
  'createFile',
  'createFolder',
  'renameFile',
  'renameFolder',
  'trashFile',
  'trashFolder',
  'restoreFile',
  'restoreFolder',
]);

/** @returns {Record<string, boolean>} */
export function disabledCapabilities() {
  return Object.fromEntries(OPERATION_NAMES.map((name) => [name, false]));
}

/**
 * Validate a client-supplied path that must stay relative to a trusted root.
 * The path is byte-exact; there is no trimming, Unicode folding, or platform
 * re-interpretation. Ambiguous names fail closed.
 *
 * @param {unknown} input
 * @returns {PathResult}
 */
export function validateRelativePath(input) {
  if (typeof input !== 'string' || input.length === 0) return { ok: false, code: 'invalid-path' };
  if (CONTROL_CHARACTERS.test(input)) return { ok: false, code: 'invalid-path' };
  if (input.startsWith('/') || input.startsWith('\\') || DRIVE_PREFIX.test(input)) {
    return { ok: false, code: 'invalid-path' };
  }
  if (input.includes('\\')) return { ok: false, code: 'invalid-path' };
  if (input.endsWith('/')) return { ok: false, code: 'invalid-path' };
  if (Buffer.byteLength(input, 'utf8') > MAX_PATH_BYTES) return { ok: false, code: 'invalid-path' };

  const segments = input.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      return { ok: false, code: 'invalid-path' };
    }
    if (Buffer.byteLength(segment, 'utf8') > MAX_SEGMENT_BYTES) {
      return { ok: false, code: 'invalid-path' };
    }
    if (segment.toLowerCase() === '.git') return { ok: false, code: 'invalid-path' };
    if (WINDOWS_RESERVED.test(segment)) return { ok: false, code: 'invalid-path' };
    if (TRAILING_DOT_OR_SPACE.test(segment)) return { ok: false, code: 'invalid-path' };
  }

  return { ok: true, path: segments.join('/'), segments };
}

/**
 * Validate a server-resolved absolute root path shape. This does not touch the
 * filesystem; the host layer additionally requires lstat/realpath identity.
 *
 * @param {unknown} input
 * @returns {{ ok: true, path: string } | { ok: false, code: string }}
 */
export function validateRootPath(input) {
  if (typeof input !== 'string' || input.length === 0) return { ok: false, code: 'invalid-root' };
  if (input.includes('\0') || input.includes('\\')) return { ok: false, code: 'invalid-root' };
  if (!isAbsolute(input)) return { ok: false, code: 'invalid-root' };
  if (input === '/' || input.startsWith('//') || input.endsWith('/')) {
    return { ok: false, code: 'invalid-root' };
  }
  if (normalize(input) !== input) return { ok: false, code: 'invalid-root' };
  if (Buffer.byteLength(input, 'utf8') > MAX_PATH_BYTES) return { ok: false, code: 'invalid-root' };
  if (CONTROL_CHARACTERS.test(input)) return { ok: false, code: 'invalid-root' };
  return { ok: true, path: input };
}

/** @param {unknown} input */
export function validateTrashToken(input) {
  return typeof input === 'string' && TRASH_TOKEN_PATTERN.test(input);
}

/**
 * The caller must state the transport. Remote workspaces stay read-only even
 * if the mounted filesystem happens to look local.
 *
 * @param {{ platform?: string, transport?: string }} input
 * @returns {{ supported: true } | { supported: false, reason: string }}
 */
export function classifyHost({ platform, transport }) {
  if (transport !== 'local') {
    return { supported: false, reason: transport === undefined ? 'transport-unspecified' : 'remote' };
  }
  if (platform !== 'linux') return { supported: false, reason: 'platform' };
  return { supported: true };
}

/** @param {number} type */
export function filesystemName(type) {
  return LOCAL_FILESYSTEM_TYPES.get(type) ?? null;
}
