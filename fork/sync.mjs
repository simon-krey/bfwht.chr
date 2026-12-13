import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(join(root, 'fork/manifest.json'), 'utf8'));

function allowedPath(path) {
  return /^[\w.@-]+(?:\/[\w.@-]+)*$/u.test(path) &&
    !path.toLowerCase().split('/').some((part) => ['.', '..', '.git'].includes(part)) &&
    !path.toLowerCase().startsWith('apps/server/src/persistence/migrations/');
}

export function applyHook(content, hook, id) {
  const marker = `Fork add-on(${id})`;
  if ([hook.anchor, hook.line].some((line) => /[\r\n]/u.test(line)) ||
      !hook.anchor.trim() || !([`// ${marker}`, `<!-- ${marker} -->`, `{/* ${marker} */}`]
        .some((comment) => hook.line.endsWith(comment)) ||
        (/\.tsx?$/u.test(hook.path) && hook.line.includes(`/* ${marker} */`)) ||
        (hook.path.endsWith('.html') && hook.line.includes(`data-fork="${marker}"`))) ||
      content.includes(hook.line) || !['before', 'after', 'replace'].includes(hook.position)) {
    throw new Error(`Invalid or already applied ${marker}: ${hook.path}`);
  }
  const lines = content.split('\n');
  const index = lines.indexOf(hook.anchor);
  if (index === -1 || lines.lastIndexOf(hook.anchor) !== index) {
    throw new Error(`Missing or ambiguous anchor for ${marker}: ${hook.path}`);
  }
  lines.splice(index + Number(hook.position === 'after'), Number(hook.position === 'replace'), hook.line);
  return lines.join('\n');
}

async function safePath(directory, path) {
  if (!allowedPath(path)) throw new Error(`Invalid overlay path: ${path}`);
  let parent = directory;
  for (const part of path.split('/').slice(0, -1)) {
    parent = join(parent, part);
    const stat = await lstat(parent).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (stat && !stat.isDirectory()) throw new Error(`Invalid overlay parent: ${path}`);
  }
  return join(directory, path);
}

async function installOverlay(destination) {
  for (const [id, addon] of Object.entries(manifest.addons)) {
    if (!addon.enabled) continue;
    for (const [path, source] of Object.entries(addon.files)) {
      const target = await safePath(destination, path);
      const origin = await safePath(root, source);
      if (!(await lstat(origin)).isFile()) throw new Error(`Invalid overlay source: ${source}`);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(origin, target, constants.COPYFILE_EXCL);
    }
    for (const hook of addon.hooks) {
      const path = await safePath(destination, hook.path);
      if (!(await lstat(path)).isFile()) throw new Error(`Invalid hook target: ${hook.path}`);
      await writeFile(path, applyHook(await readFile(path, 'utf8'), hook, id));
    }
  }
}

async function materialize(destination) {
  const tag = execFileSync('git', ['rev-parse', `${manifest.upstream.tag}^{commit}`], {
    cwd: root, encoding: 'utf8',
  }).trim();
  if (tag !== manifest.upstream.commit) throw new Error('Upstream tag does not match the pinned commit');

  await mkdir(destination, { mode: 0o700 });
  try {
    const scratch = await mkdtemp(join(tmpdir(), 'bfwht-archive-'));
    try {
      const archive = join(scratch, 'upstream.tar');
      execFileSync('git', ['archive', '--output', archive, tag], { cwd: root });
      execFileSync('tar', ['-xf', archive, '-C', destination]);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    await installOverlay(destination);
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

async function snapshot(directory, base = directory, entries = new Map()) {
  for (const name of (await readdir(directory)).sort()) {
    const path = join(directory, name);
    const mode = await lstat(path);
    const key = relative(base, path);
    if (mode.isDirectory()) {
      entries.set(key, 'directory');
      await snapshot(path, base, entries);
    } else if (mode.isSymbolicLink()) {
      entries.set(key, `link:${await readlink(path)}`);
    } else if (mode.isFile()) {
      const hash = createHash('sha256').update(await readFile(path)).digest('hex');
      entries.set(key, `file:${mode.mode & 0o111}:${hash}`);
    } else {
      throw new Error(`Unsupported file type: ${key}`);
    }
  }
  return entries;
}

async function verify(destination) {
  const scratch = await mkdtemp(join(tmpdir(), 'bfwht-verify-'));
  try {
    const reference = join(scratch, 'reference');
    await materialize(reference);
    const expected = await snapshot(reference);
    const actual = await snapshot(destination);
    const changes = [...new Set([...expected.keys(), ...actual.keys()])]
      .filter((path) => expected.get(path) !== actual.get(path));
    if (changes.length) throw new Error(`Candidate differs from the registry:\n${changes.join('\n')}`);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, destination] = process.argv.slice(2);
  if (!destination || !['prepare', 'verify'].includes(command)) {
    throw new Error('Usage: node fork/sync.mjs <prepare|verify> <directory>');
  }
  await (command === 'prepare' ? materialize : verify)(resolve(destination));
}
