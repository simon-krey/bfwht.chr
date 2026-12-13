import assert from 'node:assert/strict';
import { test } from 'node:test';
import { promises as fs } from 'node:fs';
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFilesCore } from './files.mjs';
import {
  MAX_CREATE_BYTES,
  classifyHost,
  filesystemName,
  validateRelativePath,
  validateRootPath,
  validateTrashToken,
} from './policy.mjs';

async function exists(path) {
  return fs.lstat(path).then(() => true, () => false);
}

async function withTemp(fn) {
  const base = await mkdtemp(join(tmpdir(), 'bfwht-files-'));
  const root = join(base, 'workspace');
  const trash = join(base, 'trash');
  await mkdir(root, { mode: 0o700 });
  await mkdir(trash, { mode: 0o700 });
  try {
    await fn({ base, root, trash });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

async function withCore(fn, options = {}) {
  await withTemp(async ({ base, root, trash }) => {
    const extra = typeof options === 'function' ? options({ base, root, trash }) : options;
    const core = await createFilesCore({
      rootPath: root,
      trashPath: trash,
      transport: 'local',
      platform: 'linux',
      ...extra,
    });
    try {
      assert.equal(core.supported, true, core.reason);
      await fn({ core, base, root, trash });
    } finally {
      await core.close();
    }
  });
}

test('accepts only unambiguous relative names', () => {
  for (const path of [
    'a',
    'a/b',
    'report draft.html',
    'über/文件.txt',
    '.gitignore',
    'a.git/b',
    'a-b_c.d',
  ]) {
    const result = validateRelativePath(path);
    assert.equal(result.ok, true, path);
    assert.equal(result.path, path);
  }

  for (const path of [
    '',
    '/absolute',
    '//server/share',
    '\\\\server\\share',
    'C:/windows',
    'a\\b',
    'a/../b',
    'a/./b',
    'a//b',
    'a/',
    './a',
    '../a',
    '.git/config',
    'a/.GIT/config',
    'con',
    'aux.txt',
    'a/b.',
    'a/b ',
    'a\u0000b',
    'a\nb',
    'x'.repeat(256),
    'a/'.repeat(3000),
    null,
    42,
  ]) {
    assert.equal(validateRelativePath(path).ok, false, String(path));
  }
});

test('root shapes are absolute, canonical, and never /', () => {
  assert.equal(validateRootPath('/tmp/workspace').ok, true);
  for (const path of [
    '',
    '/',
    'relative/path',
    '/tmp/workspace/',
    '/tmp/../tmp/workspace',
    '/tmp//workspace',
    '//tmp/workspace',
    '/tmp/workspace\u0000',
    'C:\\workspace',
    '/tmp/workspace\\x',
    null,
  ]) {
    assert.equal(validateRootPath(path).ok, false, String(path));
  }
});

test('trash tokens are fixed-width lowercase hex', () => {
  assert.equal(validateTrashToken('a'.repeat(32)), true);
  for (const token of ['', 'A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), '../x', null]) {
    assert.equal(validateTrashToken(token), false, String(token));
  }
});

test('host classification fails closed for remote and non-Linux', () => {
  assert.deepEqual(classifyHost({ platform: 'linux', transport: 'local' }), { supported: true });
  assert.deepEqual(classifyHost({ platform: 'linux', transport: 'remote' }), {
    supported: false,
    reason: 'remote',
  });
  assert.deepEqual(classifyHost({ platform: 'linux' }), {
    supported: false,
    reason: 'transport-unspecified',
  });
  assert.deepEqual(classifyHost({ platform: 'darwin', transport: 'local' }), {
    supported: false,
    reason: 'platform',
  });
  assert.deepEqual(classifyHost({ platform: 'win32', transport: 'remote' }), {
    supported: false,
    reason: 'remote',
  });
});

test('only known local filesystems are allowed', () => {
  assert.equal(filesystemName(0xef53), 'ext');
  assert.equal(filesystemName(0x01021994), 'tmpfs');
  assert.equal(filesystemName(0x794c7630), 'overlayfs');
  assert.equal(filesystemName(0x6969), null);
  assert.equal(filesystemName(0x65735546), null);
  assert.equal(filesystemName(0x4d44), null);
});

test('remote and non-Linux cores never touch the filesystem', async () => {
  for (const options of [
    { rootPath: '/definitely/not/here', transport: 'remote', platform: 'linux' },
    { rootPath: '/definitely/not/here', transport: 'local', platform: 'darwin' },
    { rootPath: '/definitely/not/here', platform: 'linux' },
  ]) {
    const core = await createFilesCore(options);
    assert.equal(core.supported, false);
    assert.equal(core.capabilities().createFile, false);
    assert.equal((await core.createFile({ path: 'x' })).code, 'unsupported');
    await core.close();
  }
});

test('unsupported filesystem and root shapes are rejected entirely', async () => {
  await withTemp(async ({ base, root, trash }) => {
    const nfs = await createFilesCore({
      rootPath: root,
      trashPath: trash,
      transport: 'local',
      platform: 'linux',
      _statfs: async () => ({ type: 0x6969 }),
    });
    assert.equal(nfs.supported, false);
    assert.equal(nfs.reason, 'filesystem');
    await nfs.close();

    const noProc = await createFilesCore({
      rootPath: root,
      trashPath: trash,
      transport: 'local',
      platform: 'linux',
      _access: async () => {
        throw Object.assign(new Error('no proc'), { code: 'ENOENT' });
      },
    });
    assert.equal(noProc.supported, false);
    assert.equal(noProc.reason, 'proc-unavailable');
    await noProc.close();

    const slash = await createFilesCore({
      rootPath: '/',
      transport: 'local',
      platform: 'linux',
    });
    assert.equal(slash.supported, false);
    assert.equal(slash.reason, 'invalid-root');
    await slash.close();

    const link = join(base, 'root-link');
    await symlink(root, link);
    const symlinked = await createFilesCore({
      rootPath: link,
      trashPath: trash,
      transport: 'local',
      platform: 'linux',
    });
    assert.equal(symlinked.supported, false);
    assert.equal(symlinked.reason, 'root-symlink');
    await symlinked.close();

    const alias = join(base, 'alias');
    await symlink(base, alias);
    const nonCanonical = await createFilesCore({
      rootPath: join(alias, 'workspace'),
      trashPath: trash,
      transport: 'local',
      platform: 'linux',
    });
    assert.equal(nonCanonical.supported, false);
    assert.equal(nonCanonical.reason, 'root-not-canonical');
    await nonCanonical.close();
  });
});

test('trash overlap or missing trash degrades only trash operations', async () => {
  await withTemp(async ({ base, root }) => {
    const inner = join(root, 'trash');
    await mkdir(inner);
    const overlap = await createFilesCore({
      rootPath: root,
      trashPath: inner,
      transport: 'local',
      platform: 'linux',
    });
    try {
      assert.equal(overlap.supported, true);
      assert.equal(overlap.capabilities().trashFile, false);
      assert.equal((await overlap.trashFile({ path: 'x' })).code, 'unsupported');
      assert.equal((await overlap.createFile({ path: 'ok.txt', content: 'ok' })).ok, true);
    } finally {
      await overlap.close();
    }

    const missing = await createFilesCore({
      rootPath: root,
      trashPath: join(base, 'missing'),
      transport: 'local',
      platform: 'linux',
    });
    try {
      assert.equal(missing.supported, true);
      assert.equal(missing.capabilities().trashFile, false);
      assert.equal((await missing.createFile({ path: 'still.txt', content: 'ok' })).ok, true);
    } finally {
      await missing.close();
    }

    const trashLink = join(base, 'trash-link');
    await symlink(join(base, 'trash'), trashLink);
    const linked = await createFilesCore({
      rootPath: root,
      trashPath: trashLink,
      transport: 'local',
      platform: 'linux',
    });
    try {
      assert.equal(linked.supported, true);
      assert.equal(linked.capabilities().trashFile, false);
      const result = await linked.trashFile({ path: 'still.txt' });
      assert.equal(result.code, 'unsupported');
      assert.equal(result.reason, 'trash-symlink');
      assert.equal(await exists(join(root, 'still.txt')), true);
    } finally {
      await linked.close();
    }
  });
});

test('exclusive create and folder creation never overwrite', async () => {
  await withCore(async ({ core, root }) => {
    const created = await core.createFile({ path: 'notes.txt', content: 'hello' });
    assert.deepEqual(created, { ok: true, path: 'notes.txt', bytes: 5 });
    assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), 'hello');
    assert.equal((await fs.lstat(join(root, 'notes.txt'))).mode & 0o777, 0o600);

    const conflict = await core.createFile({ path: 'notes.txt', content: 'other' });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, 'conflict');
    assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), 'hello');

    const folder = await core.createFolder({ path: 'folder' });
    assert.equal(folder.ok, true);
    assert.equal((await fs.lstat(join(root, 'folder'))).mode & 0o777, 0o700);
    const folderConflict = await core.createFolder({ path: 'folder' });
    assert.equal(folderConflict.code, 'conflict');

    const empty = await core.createFile({ path: 'empty.bin' });
    assert.equal(empty.ok, true);
    assert.equal((await fs.lstat(join(root, 'empty.bin'))).size, 0);

    assert.equal((await core.createFile({ path: 'missing/x' })).code, 'not-found');
    assert.equal((await core.createFile({ path: '../x' })).code, 'invalid-path');
    assert.equal(
      (await core.createFile({ path: 'big', content: 'x'.repeat(MAX_CREATE_BYTES + 1) })).code,
      'content-too-large',
    );
    assert.equal((await core.createFile({ path: 'bad', content: 42 })).code, 'invalid-content');
    assert.equal(await exists(join(root, 'big')), false);
  });
});

test('symlinked parents and sentinels are untouched', async () => {
  await withTemp(async ({ base, root, trash }) => {
    const core = await createFilesCore({
      rootPath: root,
      trashPath: trash,
      transport: 'local',
      platform: 'linux',
    });
    try {
      const sentinel = join(base, 'sentinel.txt');
      await writeFile(sentinel, 'safe');
      await symlink(base, join(root, 'outside'));

      const throughLink = await core.createFile({
        path: 'outside/escape.txt',
        content: 'must not land',
      });
      assert.equal(throughLink.ok, false);
      assert.equal(throughLink.code, 'symlink');
      assert.equal(await readFile(sentinel, 'utf8'), 'safe');
      assert.equal(await exists(join(base, 'escape.txt')), false);

      await symlink(sentinel, join(root, 'sentinel-link'));
      const overLink = await core.createFile({ path: 'sentinel-link', content: 'nope' });
      assert.equal(overLink.code, 'conflict');
      assert.equal(await readFile(sentinel, 'utf8'), 'safe');
    } finally {
      await core.close();
    }
  });
});

test('concurrent exclusive creates produce exactly one winner', async () => {
  await withCore(async ({ core, root }) => {
    const results = await Promise.all([
      core.createFile({ path: 'race.txt', content: 'first' }),
      core.createFile({ path: 'race.txt', content: 'second' }),
    ]);
    assert.equal(results.filter((result) => result.ok).length, 1);
    assert.equal(results.filter((result) => result.code === 'conflict').length, 1);
    assert.ok(['first', 'second'].includes(await readFile(join(root, 'race.txt'), 'utf8')));
  });
});

test('a moved parent is detected and a new file is rolled back', async () => {
  let swapped = false;
  await withCore(
    async ({ core, root }) => {
      await mkdir(join(root, 'folder'));
      const result = await core.createFile({ path: 'folder/new.txt', content: 'x' });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'identity-changed');
      assert.deepEqual(await fs.readdir(join(root, 'folder-moved')), []);
      assert.deepEqual(await fs.readdir(join(root, 'folder')), []);
    },
    ({ root }) => ({
      _testHooks: {
        afterParentOpened: async ({ parentRelative }) => {
          if (swapped || parentRelative !== 'folder') return;
          swapped = true;
          await rename(join(root, 'folder'), join(root, 'folder-moved'));
          await mkdir(join(root, 'folder'));
        },
      },
    }),
  );
});

test('file rename is a no-replace hard-link move that preserves the inode', async () => {
  await withCore(async ({ core, root }) => {
    await writeFile(join(root, 'a.txt'), 'alpha');
    const before = await fs.lstat(join(root, 'a.txt'));
    const moved = await core.renameFile({ from: 'a.txt', to: 'b.txt' });
    assert.deepEqual(moved, { ok: true, from: 'a.txt', to: 'b.txt', bytes: 5 });
    assert.equal(await exists(join(root, 'a.txt')), false);
    assert.equal(await readFile(join(root, 'b.txt'), 'utf8'), 'alpha');
    assert.equal((await fs.lstat(join(root, 'b.txt'))).ino, before.ino);

    await writeFile(join(root, 'target.txt'), 'target');
    const conflict = await core.renameFile({ from: 'b.txt', to: 'target.txt' });
    assert.equal(conflict.code, 'conflict');
    assert.equal(await readFile(join(root, 'b.txt'), 'utf8'), 'alpha');
    assert.equal(await readFile(join(root, 'target.txt'), 'utf8'), 'target');

    assert.equal((await core.renameFile({ from: 'b.txt', to: 'b.txt' })).code, 'no-op');
    assert.equal((await core.renameFile({ from: 'b.txt', to: 'missing/b.txt' })).code, 'not-found');
  });
});

test('rename rejects symlinks, directories, and non-regular files', async () => {
  await withCore(async ({ core, root }) => {
    await writeFile(join(root, 'a.txt'), 'alpha');
    await symlink(join(root, 'a.txt'), join(root, 'source-link'));
    assert.equal((await core.renameFile({ from: 'source-link', to: 'x' })).code, 'symlink');

    await symlink(join(root, 'a.txt'), join(root, 'target-link'));
    const target = await core.renameFile({ from: 'a.txt', to: 'target-link' });
    assert.equal(target.code, 'conflict');
    assert.equal((await fs.lstat(join(root, 'target-link'))).isSymbolicLink(), true);
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'alpha');

    await mkdir(join(root, 'folder'));
    const directory = await core.renameFile({ from: 'folder', to: 'folder2' });
    assert.equal(directory.ok, false);
    assert.equal(directory.code, 'unsupported');
    assert.equal(directory.reason, 'rename-folder');
    assert.equal(await exists(join(root, 'folder')), true);
    assert.equal(await exists(join(root, 'folder2')), false);
  });
});

test('a moved target parent aborts the rename without touching the source', async () => {
  let swapped = false;
  await withCore(
    async ({ core, root }) => {
      await writeFile(join(root, 'a.txt'), 'alpha');
      await mkdir(join(root, 'folder'));
      const result = await core.renameFile({ from: 'a.txt', to: 'folder/b.txt' });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'identity-changed');
      assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'alpha');
      assert.deepEqual(await fs.readdir(join(root, 'folder-moved')), []);
      assert.deepEqual(await fs.readdir(join(root, 'folder')), []);
    },
    ({ root }) => ({
      _testHooks: {
        beforeLink: async () => {
          if (swapped) return;
          swapped = true;
          await rename(join(root, 'folder'), join(root, 'folder-moved'));
          await mkdir(join(root, 'folder'));
        },
      },
    }),
  );
});

test('a source replaced before unlink keeps the original at the target', async () => {
  let swapped = false;
  await withCore(
    async ({ core, root }) => {
      await writeFile(join(root, 'a.txt'), 'alpha');
      const result = await core.renameFile({ from: 'a.txt', to: 'b.txt' });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'identity-changed');
      assert.equal(result.preserved, 'target');
      assert.equal(await readFile(join(root, 'b.txt'), 'utf8'), 'alpha');
      assert.equal(await readFile(join(root, 'a-original.txt'), 'utf8'), 'alpha');
      assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'impostor');
    },
    ({ root }) => ({
      _testHooks: {
        beforeSourceUnlink: async () => {
          if (swapped) return;
          swapped = true;
          await rename(join(root, 'a.txt'), join(root, 'a-original.txt'));
          await writeFile(join(root, 'a.txt'), 'impostor');
        },
      },
    }),
  );
});

test('a replaced target aborts before the source is unlinked', async () => {
  let swapped = false;
  await withCore(
    async ({ core, root }) => {
      await writeFile(join(root, 'a.txt'), 'alpha');
      const result = await core.renameFile({ from: 'a.txt', to: 'b.txt' });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'identity-changed');
      assert.equal(result.preserved, 'source');
      assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'alpha');
      assert.equal(await readFile(join(root, 'b.txt'), 'utf8'), 'impostor');
    },
    ({ root }) => ({
      _testHooks: {
        beforeSourceUnlink: async () => {
          if (swapped) return;
          swapped = true;
          await fs.unlink(join(root, 'b.txt'));
          await writeFile(join(root, 'b.txt'), 'impostor');
        },
      },
    }),
  );
});

test('trash is recoverable and lists only validated entries', async () => {
  await withCore(async ({ core, root, trash }) => {
    await writeFile(join(root, 'a.txt'), 'alpha');
    const trashed = await core.trashFile({ path: 'a.txt' });
    assert.equal(trashed.ok, true);
    assert.match(trashed.token, /^[a-f0-9]{32}$/u);
    assert.equal(await exists(join(root, 'a.txt')), false);

    const listed = await core.listTrash();
    assert.equal(listed.ok, true);
    assert.equal(listed.total, 1);
    assert.deepEqual(
      { token: listed.items[0].token, state: listed.items[0].state, path: listed.items[0].path },
      { token: trashed.token, state: 'trashed', path: 'a.txt' },
    );

    const restored = await core.restoreFile({ token: trashed.token });
    assert.equal(restored.ok, true);
    assert.equal(restored.path, 'a.txt');
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'alpha');

    const again = await core.restoreFile({ token: trashed.token });
    assert.equal(again.ok, false);
    assert.equal(again.code, 'already-restored');

    const manifest = JSON.parse(
      await readFile(join(trash, trashed.token, 'manifest.json'), 'utf8'),
    );
    assert.equal(manifest.state, 'restored');
    assert.equal(manifest.path, 'a.txt');
  });
});

test('restore conflicts leave the target and the payload intact', async () => {
  await withCore(async ({ core, root, trash }) => {
    await writeFile(join(root, 'a.txt'), 'alpha');
    const trashed = await core.trashFile({ path: 'a.txt' });
    await writeFile(join(root, 'a.txt'), 'new target');

    const result = await core.restoreFile({ token: trashed.token });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'conflict');
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'new target');
    assert.equal(await readFile(join(trash, trashed.token, 'payload'), 'utf8'), 'alpha');
  });
});

test('tampered payload and manifest fail closed', async () => {
  await withCore(async ({ core, base, root, trash }) => {
    await writeFile(join(root, 'a.txt'), 'alpha');
    const trashed = await core.trashFile({ path: 'a.txt' });
    await writeFile(join(trash, trashed.token, 'payload'), 'bravo');

    const tampered = await core.restoreFile({ token: trashed.token });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.code, 'identity-changed');
    assert.equal(await exists(join(root, 'a.txt')), false);

    const manifestPath = join(trash, trashed.token, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.path = '../escape.txt';
    await writeFile(manifestPath, JSON.stringify(manifest));
    const sentinel = join(base, 'escape.txt');
    await writeFile(sentinel, 'safe');

    const escaped = await core.restoreFile({ token: trashed.token });
    assert.equal(escaped.ok, false);
    assert.equal(escaped.code, 'invalid-manifest');
    assert.equal(await readFile(sentinel, 'utf8'), 'safe');
  });
});

test('prepared trash entries are not restorable', async () => {
  await withCore(async ({ core, root, trash }) => {
    await writeFile(join(root, 'a.txt'), 'alpha');
    const trashed = await core.trashFile({ path: 'a.txt' });
    const manifestPath = join(trash, trashed.token, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.state = 'prepared';
    manifest.trashedAt = null;
    await writeFile(manifestPath, JSON.stringify(manifest));

    const result = await core.restoreFile({ token: trashed.token });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'incomplete');
    assert.equal(await exists(join(root, 'a.txt')), false);
  });
});

test('trash rejects directories, invalid tokens, and bad limits', async () => {
  await withCore(async ({ core, root }) => {
    await mkdir(join(root, 'folder'));
    const directory = await core.trashFile({ path: 'folder' });
    assert.equal(directory.code, 'unsupported');
    assert.equal(directory.reason, 'trash-folder');
    assert.equal(await exists(join(root, 'folder')), true);

    assert.equal((await core.renameFolder()).reason, 'rename-folder');
    assert.equal((await core.trashFolder()).reason, 'trash-folder');
    assert.equal((await core.restoreFolder()).reason, 'restore-folder');
    assert.equal((await core.restoreFile({ token: '../x' })).code, 'invalid-token');
    assert.equal((await core.restoreFile({ token: 'a'.repeat(32) })).code, 'not-found');
    assert.equal((await core.listTrash({ limit: 0 })).code, 'invalid-limit');
  });
});

test('listTrash marks unreadable manifests invalid without exposing a path', async () => {
  await withCore(async ({ core, trash }) => {
    const token = 'a'.repeat(32);
    await mkdir(join(trash, token));
    await writeFile(join(trash, token, 'manifest.json'), '{not json');
    const result = await core.listTrash();
    assert.equal(result.ok, true);
    assert.equal(result.total, 1);
    assert.deepEqual(result.items[0], { token, state: 'invalid' });
  });
});

test('restore refuses a missing or symlinked payload', async () => {
  await withCore(async ({ core, root, trash }) => {
    await writeFile(join(root, 'a.txt'), 'alpha');
    const trashed = await core.trashFile({ path: 'a.txt' });
    await fs.unlink(join(trash, trashed.token, 'payload'));
    assert.equal((await core.restoreFile({ token: trashed.token })).code, 'not-found');

    await symlink('/etc/passwd', join(trash, trashed.token, 'payload'));
    assert.equal((await core.restoreFile({ token: trashed.token })).code, 'symlink');
    assert.equal(await exists(join(root, 'a.txt')), false);
  });
});

test('permission failures are reported and leave no file', async (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    return t.skip('running as root');
  }
  await withCore(async ({ core, root }) => {
    const locked = join(root, 'locked');
    await mkdir(locked, { mode: 0o500 });
    try {
      const result = await core.createFile({ path: 'locked/x', content: 'x' });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'denied');
      assert.equal(await exists(join(locked, 'x')), false);
    } finally {
      await fs.chmod(locked, 0o700);
    }
  });
});

test('cross-device trash is unsupported and the source stays intact', async (t) => {
  let shmBase;
  try {
    shmBase = await mkdtemp(join('/dev/shm', 'bfwht-files-'));
  } catch {
    return t.skip('no writable /dev/shm');
  }
  const base = await mkdtemp(join(tmpdir(), 'bfwht-files-'));
  const root = join(base, 'workspace');
  const trash = join(shmBase, 'trash');
  await mkdir(root, { mode: 0o700 });
  await mkdir(trash, { mode: 0o700 });
  try {
    const rootStat = await fs.lstat(root);
    const trashStat = await fs.lstat(trash);
    if (rootStat.dev === trashStat.dev) return t.skip('same device');

    const core = await createFilesCore({
      rootPath: root,
      trashPath: trash,
      transport: 'local',
      platform: 'linux',
    });
    try {
      assert.equal(core.supported, true);
      assert.equal(core.capabilities().trashFile, false);
      await writeFile(join(root, 'a.txt'), 'alpha');
      const result = await core.trashFile({ path: 'a.txt' });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'unsupported');
      assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'alpha');
    } finally {
      await core.close();
    }
  } finally {
    await rm(base, { recursive: true, force: true });
    await rm(shmBase, { recursive: true, force: true });
  }
});

test('a moved source parent during trash restores the payload and fails closed', async () => {
  let swapped = false;
  await withCore(
    async ({ core, root }) => {
      await mkdir(join(root, 'folder'));
      await writeFile(join(root, 'folder/a.txt'), 'alpha');
      const result = await core.trashFile({ path: 'folder/a.txt' });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'identity-changed');
      assert.equal(await readFile(join(root, 'folder-moved/a.txt'), 'utf8'), 'alpha');
      assert.deepEqual(await fs.readdir(join(root, 'folder')), []);
    },
    ({ root }) => ({
      _testHooks: {
        afterTrashLink: async () => {
          if (swapped) return;
          swapped = true;
          await rename(join(root, 'folder'), join(root, 'folder-moved'));
          await mkdir(join(root, 'folder'));
        },
      },
    }),
  );
});

test('closed cores reject further operations', async () => {
  await withCore(async ({ core }) => {
    await core.close();
    assert.equal((await core.createFile({ path: 'x' })).code, 'closed');
    assert.equal((await core.createFolder({ path: 'x' })).code, 'closed');
    await core.close();
  });
});
