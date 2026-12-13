import { requireGoal } from './schema.mjs';

export const defaultBudget = { durationMs: 30 * 60_000, turnLimit: 8, nudgeLimit: 3 };

function boundedText(value, length) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= length && !value.includes('\0');
}

export function validPath(value) {
  return boundedText(value, 1024) && !/[\\:\p{Cc}]/u.test(value) &&
    value.split('/').every((part) => part && !['.', '..', '.git'].includes(part.toLowerCase()));
}

function parseItem({ mode, text, spec }) {
  requireGoal(boundedText(text, 1000), 'invalid-criterion');
  switch (mode) {
    case 'human':
      return { mode, text, spec: null };
    case 'artifact': {
      const { path, sha256, size } = spec ?? {};
      requireGoal(validPath(path) && (sha256 === undefined || /^[a-f0-9]{64}$/u.test(sha256)) &&
        (size === undefined || (Number.isSafeInteger(size) && size >= 0)), 'invalid-artifact');
      return { mode, text, spec: { path, sha256, size } };
    }
    case 'command': {
      const { argv, exitCode, resultPath } = spec ?? {};
      requireGoal(Array.isArray(argv) && argv.length > 0 && argv.length <= 32 &&
        argv.every((argument) => boundedText(argument, 4096)) &&
        Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255 &&
        (resultPath === undefined || validPath(resultPath)), 'invalid-command');
      return { mode, text, spec: { argv, exitCode, resultPath } };
    }
    default:
      requireGoal(false, 'invalid-criterion');
  }
}

export function parseProposal({ title, items, budget }, fallback = defaultBudget) {
  requireGoal(boundedText(title, 200) && Array.isArray(items) && items.length > 0 && items.length <= 32, 'invalid-goal');
  return { title, items: items.map(parseItem), budget: parseBudget(budget, fallback) };
}

export function parseBudget(budget = {}, fallback = defaultBudget) {
  requireGoal(Object.keys(budget).every((key) => Object.hasOwn(defaultBudget, key)), 'unsupported-budget');
  const parsed = Object.fromEntries(Object.keys(defaultBudget).map((key) => [key, budget[key] ?? fallback[key]]));
  requireGoal(Number.isSafeInteger(parsed.durationMs) && parsed.durationMs > 0 && parsed.durationMs <= 86_400_000 &&
    Number.isInteger(parsed.turnLimit) && parsed.turnLimit > 0 && parsed.turnLimit <= 100 &&
    Number.isInteger(parsed.nudgeLimit) && parsed.nudgeLimit >= 0 && parsed.nudgeLimit <= 20, 'invalid-budget');
  return parsed;
}

export function checkScope(actor, goal, roles = ['owner', 'agent', 'subagent']) {
  requireGoal(roles.includes(actor.role) && actor.threadId === goal.threadId &&
    actor.workspaceId === goal.workspaceId, 'forbidden');
}
