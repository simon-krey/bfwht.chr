# M5 safe file core (disabled, not registered)

`files.mjs` is a local-Linux-only mutation core for exclusive create, folder
create, no-replace file rename, and recoverable file trash. It is deliberately
not wired into `fork/manifest.json`: there is no RPC scope, authenticated
workspace binding, confirmation token, editor coordination, or UI yet. The
capability must stay off until those gates exist.

## Trusted roots

The caller must pass absolute, canonical paths resolved by the server from the
authenticated session, project, and worktree. The core never reads
`process.cwd()` and never accepts a client working directory. It rejects
relative roots, `..`, trailing separators, `/`, backslashes, control
characters, non-canonical `realpath` results, and symlinked roots. Trash must be
a separate server-managed directory on the same device as the workspace; a
trash inside the workspace or containing the workspace is rejected.

## Supported host matrix

| Condition | Result |
| --- | --- |
| `platform === "linux"` and `transport === "local"` and `/proc/self/fd` works | supported |
| Remote, unspecified transport, non-Linux | unsupported core; every mutation returns `unsupported` |
| Root or trash on a filesystem outside the local allowlist (NFS, CIFS, SMB, FUSE/virtiofs, FAT/exFAT/NTFS, 9p, …) | unsupported core |
| Missing or symlinked root, non-canonical root, failed root identity recheck | unsupported core |
| Trash missing, overlapping, symlinked, or on another device | create/rename stay available; trash/restore return `unsupported` with the specific reason |

The filesystem allowlist is `ext`, `xfs`, `btrfs`, `tmpfs`, `overlayfs`, `zfs`,
`f2fs`, `jfs`, `reiserfs`, `bcachefs`, and `ramfs`. Unknown filesystems fail
closed.

## Primitives

* **Handle-relative paths.** Every parent segment is opened with
  `O_DIRECTORY | O_NOFOLLOW`; the final component is addressed through
  `/proc/self/fd/<parent-fd>/<name>`. A renamed parent cannot redirect the
  operation to another inode. Each parent is also rechecked against its
  expected device/inode before and after the operation; a moved or replaced
  parent rolls the mutation back and returns `identity-changed`.
* **Exclusive create.** `O_CREAT | O_EXCL | O_NOFOLLOW` for files and `mkdir`
  for folders. Existing files, folders, and symlinks return `conflict`; nothing
  is overwritten.
* **No-replace file move.** `link(source, target)` fails atomically with
  `EEXIST` when the target exists, then `unlink(source)` removes the source
  name. This never overwrites and preserves the inode, mode, mtime, and
  content. It is a same-device operation; `EXDEV` is reported as
  `cross-device`. It is **not** a single atomic `rename(2)`:
  * a crash between `link` and `unlink` can leave both names (no data loss),
  * observers can briefly see both names,
  * ctime changes, as with a normal rename,
  * filesystems without hard links are excluded by the allowlist.
* **Directory rename/trash is not offered.** Node exposes neither `renameat2`
  nor `RENAME_NOREPLACE`; checking for an absent target and then calling
  `rename` would race and could replace a directory. The core returns
  `unsupported` with `rename-folder`, `trash-folder`, or `restore-folder`
  instead of faking it.
* **Recoverable trash.** A trash entry is an exclusive `0700` token directory
  containing `manifest.json` and a hard-linked `payload`. The manifest records
  the validated original relative path, device/inode as decimal strings, size,
  mode, mtime, optional SHA-256 (files up to 8 MiB), and the state
  `prepared` → `trashed` → `restored`. Restore verifies the payload identity
  and hash/mtime/size, then hard-links it back to the original path and removes
  the payload. A conflict, missing payload, changed identity, or invalid
  manifest leaves the target and payload untouched. `prepared` entries are
  reported but not restorable; there is no permanent-delete fallback.
* **No cross-device copy fallback.** A workspace and its trash must share a
  device. Restore also rechecks the device of the destination parent.

## API

```js
const core = await createFilesCore({
  rootPath,      // server-resolved canonical absolute path
  trashPath,     // optional, server-resolved, same device, outside root
  transport: 'local',
  platform: 'linux',
});
if (!core.supported) {
  // Do not register the add-on. core.reason explains why.
}
core.capabilities();
await core.createFile({ path: 'notes.txt', content: 'hello' }); // 1 MiB cap
await core.createFolder({ path: 'folder' });
await core.renameFile({ from: 'a.txt', to: 'b.txt' });
const { token } = await core.trashFile({ path: 'a.txt' });
await core.listTrash({ limit: 100 });
await core.restoreFile({ token });
await core.close();
```

Paths are relative to `rootPath`, byte-exact, and validated segment by segment:
no absolute paths, `..`, `.`, empty segments, `.git` segments, Windows reserved
names, drive/UNC forms, backslashes, control characters, trailing dot/space, or
over-long components. Results are `{ ok: true, ... }` or
`{ ok: false, code, reason?, errno? }`; errors never contain absolute paths.

## Remaining integration gates

Do not add a registry entry or enable the capability until all of these exist:

1. Server RPC scope bound to the authenticated environment, project, and
   worktree; derive `rootPath`/`trashPath` from server records, never from a
   request `cwd`.
2. A short-lived confirmation bound to the checked object version for trash,
   and re-confirmation when the object identity changes between preview and
   execution.
3. Coordination with dirty editors/autosave before mutation, and tree/editor
   path updates after success.
4. A platform gate that runs the negative matrix on each released host. Remote
   stays read-only; no new listener.
5. Recovery/cleanup policy for `prepared` and orphaned trash entries, and a
   reviewed permanent-delete flow if one is ever offered.

No `registry.proposed.json` or `fork/manifest.json` entry is provided because
those gates are not met. A future registry mapping would place these modules
under a server-only add-on directory and add only the reviewed RPC/UI mounts.

## Limits and threat model

The trash directory is server-controlled and mode `0700`. Manifest validation
prevents path escape and unvalidated payloads, but a hostile process running as
the same OS user could still rewrite its own trash. This core does not protect
against same-user tampering; it protects against path traversal, symlink
redirection, accidental overwrite, cross-device copies, and ambiguous host
combinations. Files over 8 MiB are verified by device/inode/size/mtime rather
than content hash.

## Tests

```sh
node --test fork/addons/files/files.test.mjs
```

The suite covers path/root policy, host/filesystem refusal, exclusive create
and folder creation, concurrent create races, symlink parents and sentinels,
no-replace rename, directory refusal, moved-parent rollback, source- and
target-replacement handling, trash/restore, conflicts, tampered
manifests/payloads, prepared entries, invalid tokens/limits, cross-device
trash, permission denial, and close behavior. It ran green on Linux with Node
20.19.2 (28 tests). The CI pin uses Node 26; the module only uses stable
`node:fs/promises`, `node:crypto`, and `node:path` APIs available in both.
