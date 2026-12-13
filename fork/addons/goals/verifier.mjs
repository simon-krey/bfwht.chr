import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { validPath } from './spec.mjs';

const maxArtifactSize = 8n * 1024n * 1024n;
const unavailable = { passed: false, basis: 'artifact-unavailable' };

function boundRoot(binding) {
  if (!binding || !isAbsolute(binding.path) || binding.path === dirname(binding.path) ||
      realpathSync(binding.path) !== binding.path) return false;
  const info = lstatSync(binding.path, { bigint: true });
  return info.isDirectory() && info.dev === binding.dev && info.ino === binding.ino;
}

function fileRevision(binding, info) {
  if (!info.isFile() || info.nlink !== 1n || info.ino === 0n || info.size > maxArtifactSize) return null;
  return `${binding.dev}:${binding.ino}:${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

function currentRevision(binding, path) {
  if (!boundRoot(binding) || realpathSync(path) !== path) return null;
  return fileRevision(binding, lstatSync(path, { bigint: true }));
}

export function createGoalVerifier({ workspaceForGoal }) {
  const canVerify = (item) => item.mode === 'artifact' && process.platform === 'linux';

  function current(item, goal) {
    if (!canVerify(item) || !validPath(item.spec.path)) return null;
    try {
      const binding = workspaceForGoal(goal);
      return binding ? currentRevision(binding, join(binding.path, item.spec.path)) : null;
    } catch {
      return null;
    }
  }

  function verify(item, goal, signal) {
    signal?.throwIfAborted();
    if (!canVerify(item) || !validPath(item.spec.path)) return unavailable;
    let descriptor;
    try {
      const binding = workspaceForGoal(goal);
      if (!binding) return unavailable;
      const path = join(binding.path, item.spec.path);
      const basis = currentRevision(binding, path);
      if (basis === null) return unavailable;
      descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = fstatSync(descriptor, { bigint: true });
      if (fileRevision(binding, info) !== basis || currentRevision(binding, path) !== basis) return unavailable;
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(64 * 1024);
      let bytes = 0;
      let chunk;
      while ((chunk = readSync(descriptor, buffer, 0, buffer.length, null)) > 0) {
        bytes += chunk;
        if (bytes > Number(info.size)) return unavailable;
        hash.update(buffer.subarray(0, chunk));
      }
      if (bytes !== Number(info.size) || fileRevision(binding, fstatSync(descriptor, { bigint: true })) !== basis ||
          currentRevision(binding, path) !== basis) return unavailable;
      const actualHash = hash.digest('hex');
      return { basis, passed: (item.spec.sha256 === undefined || item.spec.sha256 === actualHash) &&
        (item.spec.size === undefined || item.spec.size === bytes) };
    } catch {
      return unavailable;
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
    }
  }

  return { canVerify, current, verify };
}
