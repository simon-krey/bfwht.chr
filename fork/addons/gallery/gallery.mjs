function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareRows(left, right) {
  return (
    compareText(right.createdAt, left.createdAt) ||
    compareText(left.attachmentId, right.attachmentId) ||
    compareText(left.threadId, right.threadId)
  );
}

function active(record) {
  return record.deletedAt === null && record.archivedAt === null;
}

function nonemptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function canonicalTimestamp(value) {
  if (typeof value !== "string" || value.length !== 24) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

export function projectGallery(snapshot, { scope, limit, after = null }) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError("Gallery limit must be an integer from 1 to 100");
  }
  if (!scope || !["project", "thread"].includes(scope.kind) || !nonemptyString(scope.id)) {
    throw new TypeError("Invalid Gallery scope");
  }
  if (
    after !== null &&
    (after.scopeKind !== scope.kind ||
      after.scopeId !== scope.id ||
      !canonicalTimestamp(after.createdAt) ||
      !nonemptyString(after.attachmentId) ||
      !nonemptyString(after.threadId) ||
      (scope.kind === "thread" && after.threadId !== scope.id))
  ) {
    throw new TypeError("Invalid Gallery cursor for this scope");
  }

  const projectIds = new Set(snapshot.projects.filter(active).map(({ projectId }) => projectId));
  const rowsByReference = new Map();
  for (const { thread, messages } of snapshot.threads) {
    if (!active(thread) || !projectIds.has(thread.projectId)) continue;
    if (scope.id !== (scope.kind === "project" ? thread.projectId : thread.id)) continue;

    for (const message of messages) {
      if (message.threadId !== thread.id) continue;

      for (const { id, type, name, mimeType, sizeBytes } of message.attachments) {
        if (type !== "image" && type !== "file") continue;

        const key = JSON.stringify([thread.id, id]);
        const row = {
          attachmentId: id,
          threadId: thread.id,
          messageId: message.id,
          createdAt: message.createdAt,
          type,
          name,
          mimeType,
          sizeBytes,
        };
        const previous = rowsByReference.get(key);
        if (
          !previous ||
          (compareRows(row, previous) || compareText(row.messageId, previous.messageId)) < 0
        ) {
          rowsByReference.set(key, row);
        }
      }
    }
  }

  const rows = [...rowsByReference.values()].sort(compareRows);
  const start = after === null ? 0 : rows.findIndex((row) => compareRows(row, after) > 0);
  const items = start < 0 ? [] : rows.slice(start, start + limit);
  const last = items.at(-1);
  const nextCursor =
    last && start + items.length < rows.length
      ? {
          scopeKind: scope.kind,
          scopeId: scope.id,
          createdAt: last.createdAt,
          attachmentId: last.attachmentId,
          threadId: last.threadId,
        }
      : null;

  return { items, total: rows.length, nextCursor };
}
