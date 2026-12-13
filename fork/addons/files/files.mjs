import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';

import {
  MAX_CREATE_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_TRASH_LIST,
  disabledCapabilities,
  validateRelativePath,
  validateTrashToken,
} from './policy.mjs';
import {
  DIR_FLAGS,
  FILE_CREATE_FLAGS,
  at,
  hashHandle,
  inspectHost,
  linkAt,
  lstatAt,
  mapFsError,
  mkdirAt,
  openParent,
  openRegularFileAt,
  openVerifiedDirectory,
  parentReachable,
  readFileAt,
  readdirAt,
  replaceFileAt,
  rmdirAt,
  syncHandle,
  unlinkAt,
  writeExclusiveAt,
} from './host.mjs';

const HASH_LIMIT = 8 * 1024 * 1024;
const MANIFEST = 'manifest.json';
const MANIFEST_TMP = 'manifest.json.tmp';
const PAYLOAD = 'payload';

const fail = (code, extra = {}) => ({ ok: false, code, ...extra });
const ok = (extra = {}) => ({ ok: true, ...extra });

/**
 * A core that never mutates. It is returned for every unsupported host,
 * transport, root, or filesystem combination.
 *
 * @param {string} reason
 */
function unsupportedCore(reason) {
  const result = () => fail('unsupported', { reason });
  return {
    supported: false,
    reason,
    capabilities: () => ({ ...disabledCapabilities(), trash: false }),
    createFile: async () => result(),
    createFolder: async () => result(),
    renameFile: async () => result(),
    renameFolder: async () => result(),
    trashFile: async () => result(),
    trashFolder: async () => result(),
    restoreFile: async () => result(),
    restoreFolder: async () => result(),
    listTrash: async () => result(),
    close: async () => {},
  };
}

/**
 * @param {{
 *   version?: unknown,
 *   token?: unknown,
 *   kind?: unknown,
 *   state?: unknown,
 *   path?: unknown,
 *   dev?: unknown,
 *   ino?: unknown,
 *   size?: unknown,
 *   mode?: unknown,
 *   mtimeMs?: unknown,
 *   sha256?: unknown,
 *   createdAt?: unknown,
 *   trashedAt?: unknown,
 *   restoredAt?: unknown,
 * }} raw
 * @param {string} token
 */
function validateManifest(raw, token) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.version !== 1 || raw.token !== token || raw.kind !== 'file') return null;
  if (!['prepared', 'trashed', 'restored'].includes(raw.state)) return null;
  const path = validateRelativePath(raw.path);
  if (!path.ok) return null;
  if (typeof raw.dev !== 'string' || !/^\d{1,20}$/u.test(raw.dev)) return null;
  if (typeof raw.ino !== 'string' || !/^\d{1,20}$/u.test(raw.ino)) return null;
  if (!Number.isSafeInteger(raw.size) || raw.size < 0) return null;
  if (!Number.isSafeInteger(raw.mode) || raw.mode < 0 || raw.mode > 0o7777) return null;
  if (typeof raw.mtimeMs !== 'number' || !Number.isFinite(raw.mtimeMs)) return null;
  if (
    raw.sha256 !== null &&
    (typeof raw.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(raw.sha256))
  ) {
    return null;
  }
  if (typeof raw.createdAt !== 'string' || !Number.isFinite(Date.parse(raw.createdAt))) return null;
  if (
    raw.state !== 'prepared' &&
    (typeof raw.trashedAt !== 'string' || !Number.isFinite(Date.parse(raw.trashedAt)))
  ) {
    return null;
  }
  if (
    raw.state === 'restored' &&
    (typeof raw.restoredAt !== 'string' || !Number.isFinite(Date.parse(raw.restoredAt)))
  ) {
    return null;
  }
  return { ...raw, path: path.path };
}

class FilesCore {
  constructor({ inspection, rootHandle, rootStat, trash, options }) {
    this.supported = true;
    this.reason = null;
    this.rootHandle = rootHandle;
    this.rootStat = rootStat;
    this.rootPath = inspection.root.path;
    this.trashHandle = trash?.handle ?? null;
    this.trashStat = trash?.stat ?? null;
    this.trashPath = trash?.path ?? null;
    this.trashReason = trash ? null : inspection.trash.reason;
    this.operations = inspection.operations;
    this.hooks = options._testHooks ?? null;
    this.now = options._now ?? (() => Date.now());
    this.randomBytes = options._randomBytes ?? randomBytes;
    this.closed = false;
  }

  capabilities() {
    return { ...this.operations, trash: this.trashHandle !== null };
  }

  _guard() {
    return this.closed ? fail('closed') : null;
  }

  async _hook(name, payload) {
    if (this.hooks?.[name]) await this.hooks[name](payload);
  }

  async _newToken() {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const bytes = Buffer.from(this.randomBytes(16));
      if (bytes.length !== 16) throw Object.assign(new Error('bad random source'), { code: 'EINVAL' });
      const token = bytes.toString('hex');
      if (!validateTrashToken(token)) throw Object.assign(new Error('bad token'), { code: 'EINVAL' });
      try {
        await mkdirAt(this.trashHandle, token);
        return token;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
    }
    throw Object.assign(new Error('trash token collision'), { code: 'EEXIST' });
  }

  async _removeToken(token) {
    let handle;
    try {
      handle = await fs.open(at(this.trashHandle.fd, token), DIR_FLAGS);
    } catch {
      await rmdirAt(this.trashHandle, token).catch(() => {});
      return;
    }
    try {
      await unlinkAt(handle, PAYLOAD).catch(() => {});
      await unlinkAt(handle, MANIFEST_TMP).catch(() => {});
      await unlinkAt(handle, MANIFEST).catch(() => {});
    } finally {
      await handle.close().catch(() => {});
    }
    await rmdirAt(this.trashHandle, token).catch(() => {});
  }

  async _parentIdentity(parent, parentRelative) {
    const stat = await parent.handle.stat();
    if (!(await parentReachable(this.rootPath, parentRelative, stat))) {
      return fail('identity-changed');
    }
    return ok({ stat });
  }

  async _trashReachable() {
    return parentReachable(this.trashPath, '', this.trashStat);
  }

  async createFile(input = {}) {
    const guard = this._guard();
    if (guard) return guard;
    const { path, content = null } = input ?? {};
    const target = validateRelativePath(path);
    if (!target.ok) return target;

    let data = Buffer.alloc(0);
    if (content !== null && content !== undefined) {
      if (typeof content === 'string') data = Buffer.from(content, 'utf8');
      else if (Buffer.isBuffer(content)) data = Buffer.from(content);
      else if (content instanceof Uint8Array) data = Buffer.from(content);
      else return fail('invalid-content');
      if (data.length > MAX_CREATE_BYTES) return fail('content-too-large');
    }

    const parentRelative = target.segments.slice(0, -1).join('/');
    const name = target.segments.at(-1);
    let parent;
    try {
      parent = await openParent(this.rootHandle, target.segments);
    } catch (error) {
      return mapFsError(error);
    }

    try {
      const identity = await this._parentIdentity(parent, parentRelative);
      if (!identity.ok) return identity;
      await this._hook('afterParentOpened', {
        op: 'createFile',
        rootPath: this.rootPath,
        parentRelative,
        path: target.path,
      });

      let handle;
      try {
        handle = await fs.open(at(parent.handle.fd, name), FILE_CREATE_FLAGS, 0o600);
      } catch (error) {
        return mapFsError(error);
      }

      try {
        if (data.length > 0) await handle.writeFile(data);
        await handle.sync();
      } catch (error) {
        await handle.close().catch(() => {});
        const removed = await unlinkAt(parent.handle, name).then(() => true, () => false);
        await syncHandle(parent.handle).catch(() => {});
        return removed ? mapFsError(error) : fail('partial', { preserved: 'created' });
      }
      await handle.close().catch(() => {});
      await syncHandle(parent.handle).catch(() => {});

      if (!(await parentReachable(this.rootPath, parentRelative, identity.stat))) {
        const removed = await unlinkAt(parent.handle, name).then(() => true, () => false);
        return removed ? fail('identity-changed') : fail('partial', { preserved: 'created' });
      }
      return ok({ path: target.path, bytes: data.length });
    } finally {
      await parent.close();
    }
  }

  async createFolder(input = {}) {
    const guard = this._guard();
    if (guard) return guard;
    const { path } = input ?? {};
    const target = validateRelativePath(path);
    if (!target.ok) return target;

    const parentRelative = target.segments.slice(0, -1).join('/');
    const name = target.segments.at(-1);
    let parent;
    try {
      parent = await openParent(this.rootHandle, target.segments);
    } catch (error) {
      return mapFsError(error);
    }

    try {
      const identity = await this._parentIdentity(parent, parentRelative);
      if (!identity.ok) return identity;
      await this._hook('afterParentOpened', {
        op: 'createFolder',
        rootPath: this.rootPath,
        parentRelative,
        path: target.path,
      });

      try {
        await mkdirAt(parent.handle, name);
      } catch (error) {
        return mapFsError(error);
      }
      await syncHandle(parent.handle).catch(() => {});

      if (!(await parentReachable(this.rootPath, parentRelative, identity.stat))) {
        const removed = await rmdirAt(parent.handle, name).then(() => true, () => false);
        return removed ? fail('identity-changed') : fail('partial', { preserved: 'created' });
      }
      return ok({ path: target.path });
    } finally {
      await parent.close();
    }
  }

  async renameFile(input = {}) {
    const guard = this._guard();
    if (guard) return guard;
    const { from, to } = input ?? {};
    const source = validateRelativePath(from);
    if (!source.ok) return source;
    const destination = validateRelativePath(to);
    if (!destination.ok) return destination;
    if (source.path === destination.path) return fail('no-op');

    const fromParentRelative = source.segments.slice(0, -1).join('/');
    const toParentRelative = destination.segments.slice(0, -1).join('/');
    const fromName = source.segments.at(-1);
    const toName = destination.segments.at(-1);

    let sourceParent;
    let targetParent;
    let ownsTarget = false;
    try {
      sourceParent = await openParent(this.rootHandle, source.segments);
      if (fromParentRelative === toParentRelative) {
        targetParent = sourceParent;
      } else {
        targetParent = await openParent(this.rootHandle, destination.segments);
        ownsTarget = true;
      }
    } catch (error) {
      if (sourceParent) await sourceParent.close();
      return mapFsError(error);
    }

    try {
      let sourceStat;
      let targetStat;
      try {
        sourceStat = await sourceParent.handle.stat();
        targetStat = await targetParent.handle.stat();
      } catch (error) {
        return mapFsError(error);
      }
      if (
        !(await parentReachable(this.rootPath, fromParentRelative, sourceStat)) ||
        !(await parentReachable(this.rootPath, toParentRelative, targetStat))
      ) {
        return fail('identity-changed');
      }
      if (sourceStat.dev !== targetStat.dev) return fail('cross-device');

      let named;
      try {
        named = await lstatAt(sourceParent.handle, fromName);
      } catch (error) {
        return mapFsError(error);
      }
      if (named.isSymbolicLink()) return fail('symlink');
      if (named.isDirectory()) return fail('unsupported', { reason: 'rename-folder' });
      if (!named.isFile()) return fail('not-regular-file');

      let opened;
      try {
        opened = await openRegularFileAt(sourceParent.handle, fromName);
      } catch (error) {
        return mapFsError(error);
      }
      if (!opened.ok) return opened;
      try {
        if (named.dev !== opened.stat.dev || named.ino !== opened.stat.ino) {
          return fail('identity-changed');
        }

        await this._hook('beforeLink', {
          op: 'renameFile',
          rootPath: this.rootPath,
          from: source.path,
          to: destination.path,
        });

        try {
          await linkAt(sourceParent.handle, fromName, targetParent.handle, toName);
        } catch (error) {
          return mapFsError(error);
        }

        let linked;
        try {
          linked = await lstatAt(targetParent.handle, toName);
        } catch (error) {
          const removed = await unlinkAt(targetParent.handle, toName).then(() => true, () => false);
          return removed ? mapFsError(error) : fail('partial', { preserved: 'target' });
        }
        if (
          !linked.isFile() ||
          linked.dev !== opened.stat.dev ||
          linked.ino !== opened.stat.ino
        ) {
          const removed = await unlinkAt(targetParent.handle, toName).then(() => true, () => false);
          return removed ? fail('identity-changed') : fail('partial', { preserved: 'target' });
        }

        await this._hook('afterLink', {
          op: 'renameFile',
          rootPath: this.rootPath,
          from: source.path,
          to: destination.path,
        });

        if (
          !(await parentReachable(this.rootPath, fromParentRelative, sourceStat)) ||
          !(await parentReachable(this.rootPath, toParentRelative, targetStat))
        ) {
          const removed = await unlinkAt(targetParent.handle, toName).then(() => true, () => false);
          return removed ? fail('identity-changed') : fail('partial', { preserved: 'target' });
        }

        await this._hook('beforeSourceUnlink', {
          op: 'renameFile',
          rootPath: this.rootPath,
          from: source.path,
          to: destination.path,
        });

        let targetCurrent;
        try {
          targetCurrent = await lstatAt(targetParent.handle, toName);
        } catch {
          targetCurrent = null;
        }
        if (
          !targetCurrent ||
          !targetCurrent.isFile() ||
          targetCurrent.dev !== opened.stat.dev ||
          targetCurrent.ino !== opened.stat.ino
        ) {
          // The source link is still present; never unlink it when the target
          // link vanished or was replaced.
          return fail('identity-changed', { preserved: 'source' });
        }

        let current;
        try {
          current = await lstatAt(sourceParent.handle, fromName);
        } catch {
          current = null;
        }
        if (
          !current ||
          current.isSymbolicLink() ||
          !current.isFile() ||
          current.dev !== opened.stat.dev ||
          current.ino !== opened.stat.ino
        ) {
          // The target link still holds the original inode. Do not unlink it:
          // an external actor changed the source name, and keeping the target
          // is the only outcome that deletes no data.
          return fail('identity-changed', { preserved: 'target' });
        }

        try {
          await unlinkAt(sourceParent.handle, fromName);
        } catch (error) {
          const removed = await unlinkAt(targetParent.handle, toName).then(() => true, () => false);
          return removed ? mapFsError(error) : fail('partial', { preserved: 'target' });
        }
        await syncHandle(sourceParent.handle).catch(() => {});
        if (ownsTarget) await syncHandle(targetParent.handle).catch(() => {});

        if (!(await parentReachable(this.rootPath, toParentRelative, targetStat))) {
          const sourceReachable = await parentReachable(
            this.rootPath,
            fromParentRelative,
            sourceStat,
          );
          if (sourceReachable) {
            const restored = await linkAt(
              targetParent.handle,
              toName,
              sourceParent.handle,
              fromName,
            )
              .then(() => unlinkAt(targetParent.handle, toName))
              .then(() => true, () => false);
            if (restored) return fail('identity-changed');
          }
          return fail('partial', { preserved: 'target' });
        }

        return ok({ from: source.path, to: destination.path, bytes: opened.stat.size });
      } finally {
        await opened.handle.close().catch(() => {});
      }
    } finally {
      if (ownsTarget) await targetParent.close();
      await sourceParent.close();
    }
  }

  async renameFolder() {
    const guard = this._guard();
    if (guard) return guard;
    return fail('unsupported', { reason: 'rename-folder' });
  }

  async trashFolder() {
    const guard = this._guard();
    if (guard) return guard;
    return fail('unsupported', { reason: 'trash-folder' });
  }

  async restoreFolder() {
    const guard = this._guard();
    if (guard) return guard;
    return fail('unsupported', { reason: 'restore-folder' });
  }

  async trashFile(input = {}) {
    const guard = this._guard();
    if (guard) return guard;
    if (!this.trashHandle || !this.trashStat) {
      return fail('unsupported', { reason: this.trashReason ?? 'trash-unavailable' });
    }
    if (!(await this._trashReachable())) return fail('identity-changed');
    const { path } = input ?? {};
    const target = validateRelativePath(path);
    if (!target.ok) return target;

    const parentRelative = target.segments.slice(0, -1).join('/');
    const name = target.segments.at(-1);
    let parent;
    try {
      parent = await openParent(this.rootHandle, target.segments);
    } catch (error) {
      return mapFsError(error);
    }

    try {
      const identity = await this._parentIdentity(parent, parentRelative);
      if (!identity.ok) return identity;
      if (identity.stat.dev !== this.trashStat.dev) return fail('cross-device');

      let named;
      try {
        named = await lstatAt(parent.handle, name);
      } catch (error) {
        return mapFsError(error);
      }
      if (named.isSymbolicLink()) return fail('symlink');
      if (named.isDirectory()) return fail('unsupported', { reason: 'trash-folder' });
      if (!named.isFile()) return fail('not-regular-file');

      let opened;
      try {
        opened = await openRegularFileAt(parent.handle, name);
      } catch (error) {
        return mapFsError(error);
      }
      if (!opened.ok) return opened;
      try {
        if (named.dev !== opened.stat.dev || named.ino !== opened.stat.ino) {
          return fail('identity-changed');
        }

        const sha256 = await hashHandle(opened.handle, HASH_LIMIT).catch(() => null);
        let token;
        try {
          token = await this._newToken();
        } catch (error) {
          return mapFsError(error);
        }

        let tokenHandle;
        try {
          tokenHandle = await fs.open(at(this.trashHandle.fd, token), DIR_FLAGS);
        } catch (error) {
          await this._removeToken(token);
          return mapFsError(error);
        }

        const createdAt = new Date(this.now()).toISOString();
        const manifest = {
          version: 1,
          token,
          kind: 'file',
          path: target.path,
          state: 'prepared',
          dev: String(opened.stat.dev),
          ino: String(opened.stat.ino),
          size: opened.stat.size,
          mode: opened.stat.mode & 0o7777,
          mtimeMs: opened.stat.mtimeMs,
          sha256,
          createdAt,
          trashedAt: null,
        };

        try {
          await writeExclusiveAt(
            tokenHandle,
            MANIFEST,
            Buffer.from(JSON.stringify(manifest), 'utf8'),
            0o600,
          );
          await linkAt(parent.handle, name, tokenHandle, PAYLOAD);
        } catch (error) {
          await tokenHandle.close().catch(() => {});
          await this._removeToken(token);
          return mapFsError(error);
        }

        await this._hook('afterTrashLink', {
          op: 'trashFile',
          rootPath: this.rootPath,
          trashPath: this.trashPath,
          path: target.path,
          token,
        });

        let payloadCurrent;
        try {
          payloadCurrent = await lstatAt(tokenHandle, PAYLOAD);
        } catch {
          payloadCurrent = null;
        }
        if (
          !payloadCurrent ||
          !payloadCurrent.isFile() ||
          payloadCurrent.dev !== opened.stat.dev ||
          payloadCurrent.ino !== opened.stat.ino
        ) {
          await tokenHandle.close().catch(() => {});
          if (!payloadCurrent) await this._removeToken(token);
          return fail('identity-changed');
        }

        try {
          await unlinkAt(parent.handle, name);
        } catch (error) {
          await tokenHandle.close().catch(() => {});
          await this._removeToken(token);
          return mapFsError(error);
        }

        if (!(await parentReachable(this.rootPath, parentRelative, identity.stat))) {
          const restored = await linkAt(tokenHandle, PAYLOAD, parent.handle, name)
            .then(() => unlinkAt(tokenHandle, PAYLOAD))
            .then(() => true, () => false);
          await tokenHandle.close().catch(() => {});
          if (restored) {
            await this._removeToken(token);
            return fail('identity-changed');
          }
          return fail('partial', { token, preserved: 'trash' });
        }

        const committed = {
          ...manifest,
          state: 'trashed',
          trashedAt: new Date(this.now()).toISOString(),
        };
        try {
          await replaceFileAt(
            tokenHandle,
            MANIFEST,
            MANIFEST_TMP,
            Buffer.from(JSON.stringify(committed), 'utf8'),
          );
        } catch (error) {
          const restored = await linkAt(tokenHandle, PAYLOAD, parent.handle, name)
            .then(() => unlinkAt(tokenHandle, PAYLOAD))
            .then(() => true, () => false);
          await tokenHandle.close().catch(() => {});
          if (restored) {
            await this._removeToken(token);
            return mapFsError(error);
          }
          return fail('partial', { token, preserved: 'trash' });
        }

        await tokenHandle.close().catch(() => {});
        await syncHandle(parent.handle).catch(() => {});
        await syncHandle(this.trashHandle).catch(() => {});
        return ok({ token, path: target.path });
      } finally {
        await opened.handle.close().catch(() => {});
      }
    } finally {
      await parent.close();
    }
  }

  async restoreFile(input = {}) {
    const guard = this._guard();
    if (guard) return guard;
    if (!this.trashHandle || !this.trashStat) {
      return fail('unsupported', { reason: this.trashReason ?? 'trash-unavailable' });
    }
    if (!(await this._trashReachable())) return fail('identity-changed');
    const { token } = input ?? {};
    if (!validateTrashToken(token)) return fail('invalid-token');

    let tokenHandle;
    try {
      tokenHandle = await fs.open(at(this.trashHandle.fd, token), DIR_FLAGS);
    } catch (error) {
      return mapFsError(error);
    }

    try {
      let read;
      try {
        read = await readFileAt(tokenHandle, MANIFEST, MAX_MANIFEST_BYTES);
      } catch (error) {
        return mapFsError(error);
      }
      if (!read.ok) return read;

      let manifest;
      try {
        manifest = validateManifest(JSON.parse(read.data.toString('utf8')), token);
      } catch {
        return fail('invalid-manifest');
      }
      if (!manifest) return fail('invalid-manifest');
      if (manifest.state === 'restored') return fail('already-restored');
      if (manifest.state !== 'trashed') return fail('incomplete');

      const destination = validateRelativePath(manifest.path);
      if (!destination.ok) return fail('invalid-manifest');
      const parentRelative = destination.segments.slice(0, -1).join('/');
      const name = destination.segments.at(-1);

      let payload;
      try {
        payload = await openRegularFileAt(tokenHandle, PAYLOAD);
      } catch (error) {
        return mapFsError(error);
      }
      if (!payload.ok) return payload;
      try {
        if (
          String(payload.stat.dev) !== manifest.dev ||
          String(payload.stat.ino) !== manifest.ino ||
          payload.stat.size !== manifest.size ||
          payload.stat.mtimeMs !== manifest.mtimeMs
        ) {
          return fail('identity-changed');
        }
        if (manifest.sha256 !== null) {
          const hash = await hashHandle(payload.handle, HASH_LIMIT).catch(() => null);
          if (hash !== manifest.sha256) return fail('identity-changed');
        }

        let parent;
        try {
          parent = await openParent(this.rootHandle, destination.segments);
        } catch (error) {
          return mapFsError(error);
        }
        try {
          const identity = await this._parentIdentity(parent, parentRelative);
          if (!identity.ok) return identity;
          if (identity.stat.dev !== this.trashStat.dev) return fail('cross-device');

          try {
            await linkAt(tokenHandle, PAYLOAD, parent.handle, name);
          } catch (error) {
            return mapFsError(error);
          }

          let linked;
          try {
            linked = await lstatAt(parent.handle, name);
          } catch (error) {
            const removed = await unlinkAt(parent.handle, name).then(() => true, () => false);
            return removed ? mapFsError(error) : fail('partial', { preserved: 'trash' });
          }
          if (
            !linked.isFile() ||
            linked.dev !== payload.stat.dev ||
            linked.ino !== payload.stat.ino
          ) {
            const removed = await unlinkAt(parent.handle, name).then(() => true, () => false);
            return removed ? fail('identity-changed') : fail('partial', { preserved: 'trash' });
          }
          if (!(await parentReachable(this.rootPath, parentRelative, identity.stat))) {
            const removed = await unlinkAt(parent.handle, name).then(() => true, () => false);
            return removed ? fail('identity-changed') : fail('partial', { preserved: 'trash' });
          }

          let targetCurrent;
          try {
            targetCurrent = await lstatAt(parent.handle, name);
          } catch {
            targetCurrent = null;
          }
          if (
            !targetCurrent ||
            !targetCurrent.isFile() ||
            targetCurrent.dev !== payload.stat.dev ||
            targetCurrent.ino !== payload.stat.ino
          ) {
            // Keep the payload; never remove it when the restored name
            // vanished or was replaced.
            return fail('identity-changed', { preserved: 'trash' });
          }

          try {
            await unlinkAt(tokenHandle, PAYLOAD);
          } catch (error) {
            const removed = await unlinkAt(parent.handle, name).then(() => true, () => false);
            return removed ? mapFsError(error) : fail('partial', { preserved: 'trash' });
          }
          await syncHandle(parent.handle).catch(() => {});
          await syncHandle(tokenHandle).catch(() => {});

          const updated = {
            ...manifest,
            state: 'restored',
            restoredAt: new Date(this.now()).toISOString(),
          };
          const manifestUpdated = await replaceFileAt(
            tokenHandle,
            MANIFEST,
            MANIFEST_TMP,
            Buffer.from(JSON.stringify(updated), 'utf8'),
          )
            .then(() => true, () => false);

          return ok({ token, path: destination.path, manifestUpdated });
        } finally {
          await parent.close();
        }
      } finally {
        await payload.handle.close().catch(() => {});
      }
    } finally {
      await tokenHandle.close().catch(() => {});
    }
  }

  async listTrash(input = {}) {
    const guard = this._guard();
    if (guard) return guard;
    if (!this.trashHandle) return fail('unsupported', { reason: this.trashReason ?? 'trash-unavailable' });
    if (!(await this._trashReachable())) return fail('identity-changed');
    const { limit = 100 } = input ?? {};
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_TRASH_LIST) {
      return fail('invalid-limit');
    }

    let names;
    try {
      names = await readdirAt(this.trashHandle, '');
    } catch (error) {
      return mapFsError(error);
    }

    const tokens = names.filter((name) => validateTrashToken(name)).sort();
    const items = [];
    for (const token of tokens.slice(0, limit)) {
      const item = { token, state: 'invalid' };
      let handle;
      try {
        handle = await fs.open(at(this.trashHandle.fd, token), DIR_FLAGS);
      } catch {
        items.push(item);
        continue;
      }
      try {
        const read = await readFileAt(handle, MANIFEST, MAX_MANIFEST_BYTES);
        if (read.ok) {
          try {
            const manifest = validateManifest(JSON.parse(read.data.toString('utf8')), token);
            if (manifest) {
              item.state = manifest.state;
              item.path = manifest.path;
              item.size = manifest.size;
              item.trashedAt = manifest.trashedAt;
            }
          } catch {
            // Keep the entry as invalid; never expose an unvalidated path.
          }
        }
      } finally {
        await handle.close().catch(() => {});
      }
      items.push(item);
    }

    return ok({
      items,
      total: tokens.length,
      nextCursor: tokens.length > limit ? tokens[limit] : null,
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.trashHandle) await this.trashHandle.close().catch(() => {});
    await this.rootHandle.close().catch(() => {});
  }
}

/**
 * Build the local Linux M5 core. The caller must pass server-resolved,
 * canonical roots; this function never reads a client working directory.
 *
 * @param {{
 *   rootPath: string,
 *   trashPath?: string,
 *   transport: 'local',
 *   platform?: string,
 *   _testHooks?: Record<string, Function>,
 *   _now?: () => number,
 *   _randomBytes?: (size: number) => Buffer,
 *   _statfs?: Function,
 *   _access?: Function,
 * }} options
 */
export async function createFilesCore(options = {}) {
  let inspection;
  try {
    inspection = await inspectHost(options);
  } catch {
    return unsupportedCore('inspection-failed');
  }
  if (!inspection.supported) return unsupportedCore(inspection.reason);

  const root = await openVerifiedDirectory(inspection.root.path, inspection.root);
  if (!root.ok) return unsupportedCore(root.code);

  let trash = null;
  if (inspection.trash.available) {
    const opened = await openVerifiedDirectory(inspection.trash.path, inspection.trash);
    if (opened.ok) {
      trash = {
        handle: opened.handle,
        stat: opened.stat,
        path: inspection.trash.path,
      };
    } else {
      inspection.trash = { available: false, reason: opened.code };
      inspection.operations.trashFile = false;
      inspection.operations.restoreFile = false;
    }
  }

  return new FilesCore({
    inspection,
    rootHandle: root.handle,
    rootStat: root.stat,
    trash,
    options,
  });
}
