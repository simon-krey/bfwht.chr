import assert from 'node:assert/strict';
import test from 'node:test';
import { projectGallery } from './gallery.mjs';

const then = '2026-10-01T10:00:00.000Z';
const now = '2026-10-01T11:00:00.000Z';
const later = '2026-10-01T12:00:00.000Z';
const image = { type: 'image', id: 'a-image', name: 'chart.png', mimeType: 'image/png', sizeBytes: 128 };
const file = {
  type: 'file', id: 'Z-file', name: 'report.html', mimeType: 'text/html', sizeBytes: 12,
  source: { _tag: 'pasted-text' },
};
const missing = { ...file, id: 'A-missing-file', name: 'missing.pdf', mimeType: 'application/pdf' };
const active = { deletedAt: null, archivedAt: null };

function message(threadId, id, createdAt, attachments, extra = {}) {
  return {
    id, threadId, runId: null, nodeId: null, role: 'user', text: '', attachments,
    streaming: false, createdAt, updatedAt: createdAt, ...extra,
  };
}

function thread(id, projectId, messages, state = active) {
  return { thread: { ...active, ...state, id, projectId }, messages };
}

function freeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

const snapshot = freeze({
  projects: [
    { ...active, projectId: 'main' },
    { ...active, projectId: 'elsewhere' },
    { ...active, projectId: 'deleted-project', deletedAt: then },
    { ...active, projectId: 'archived-project', archivedAt: then },
  ],
  threads: [
    thread('beta', 'main', [message('beta', 'another-copy', now, [image], { role: 'assistant' })]),
    thread('alpha', 'main', [
      message('alpha', 'old-copy', then, [{ ...image, name: 'old-chart.png' }, missing]),
      message('alpha', 'tied-copy', now, [{ ...image, name: 'tied-chart.png' }]),
      message('alpha', 'current', now, [image, image, file], {
        text: '[ignored](https://example.test/other.png) /tmp/private.png', updatedAt: later,
      }),
      message('not-authorized', 'foreign-owner', later, [{ ...image, id: 'inherited-image' }]),
      message('alpha', 'other-formats', later, [
        { ...image, type: 'future-attachment', id: 'unknown-attachment' },
      ], { text: '![ignored](https://example.test/another.png)' }),
    ]),
    ...[
      ['foreign-thread', 'elsewhere', active],
      ['deleted-thread', 'main', { deletedAt: then }],
      ['archived-thread', 'main', { archivedAt: then }],
      ['unlisted-project-thread', 'unlisted-project', active],
      ['deleted-project-thread', 'deleted-project', active],
      ['archived-project-thread', 'archived-project', active],
    ].map(([threadId, projectId, state]) =>
      thread(threadId, projectId, [message(threadId, 'hidden', later, [{ ...image, id: threadId }])], state)),
  ],
});

const projectScope = { kind: 'project', id: 'main' };

test('projects authorized active threads before counting or slicing, deduping only within each thread', () => {
  const first = projectGallery(snapshot, { scope: projectScope, limit: 1 });
  assert.equal(first.total, 4);
  assert.deepEqual(first.items, [{
    attachmentId: 'Z-file', threadId: 'alpha', messageId: 'current', createdAt: now,
    type: 'file', name: 'report.html', mimeType: 'text/html', sizeBytes: 12,
  }]);

  const page = projectGallery(snapshot, { scope: projectScope, limit: 10 });
  assert.deepEqual(page.items.map(({ attachmentId, threadId, messageId, name }) =>
    [attachmentId, threadId, messageId, name]), [
    ['Z-file', 'alpha', 'current', 'report.html'],
    ['a-image', 'alpha', 'current', 'chart.png'],
    ['a-image', 'beta', 'another-copy', 'chart.png'],
    ['A-missing-file', 'alpha', 'old-copy', 'missing.pdf'],
  ]);
  assert.equal(page.nextCursor, null);
});

test('continues strictly after each cursor even when input order changes, with a scope-wide total', () => {
  const reversed = {
    ...snapshot,
    threads: [...snapshot.threads].reverse().map(({ thread, messages }) =>
      ({ thread, messages: [...messages].reverse() })),
  };
  const first = projectGallery(snapshot, { scope: projectScope, limit: 2 });
  assert.deepEqual(projectGallery(reversed, { scope: projectScope, limit: 2 }), first);

  const second = projectGallery(reversed, { scope: projectScope, limit: 1, after: first.nextCursor });
  assert.deepEqual(second.items.map(({ threadId, attachmentId }) => [threadId, attachmentId]),
    [['beta', 'a-image']]);
  assert.equal(second.total, 4);
  const third = projectGallery(snapshot, { scope: projectScope, limit: 1, after: second.nextCursor });
  assert.deepEqual(third.items.map(({ attachmentId }) => attachmentId), ['A-missing-file']);
  assert.equal(third.total, 4);
  assert.equal(third.nextCursor, null);
});

test('does not need a cursor row to exist in the current snapshot', () => {
  const first = projectGallery(snapshot, { scope: projectScope, limit: 1 });
  const withoutAnchor = {
    ...snapshot,
    threads: snapshot.threads.map(({ thread, messages }) => ({
      thread,
      messages: messages.map((entry) => ({
        ...entry,
        attachments: entry.attachments.filter(({ id }) => id !== 'Z-file'),
      })),
    })),
  };
  const page = projectGallery(withoutAnchor, { scope: projectScope, limit: 10, after: first.nextCursor });
  assert.deepEqual(page.items.map(({ attachmentId }) => attachmentId), ['a-image', 'a-image', 'A-missing-file']);
  assert.equal(page.total, 3);
});

test('uses server-owned membership for thread scopes and returns the same empty result for absent or inactive scopes', () => {
  const available = projectGallery(snapshot, { scope: { kind: 'thread', id: 'beta' }, limit: 10 });
  assert.equal(available.total, 1);
  assert.deepEqual(available.items.map(({ threadId, messageId }) => [threadId, messageId]),
    [['beta', 'another-copy']]);

  for (const scope of [
    { kind: 'project', id: 'unlisted-project' },
    { kind: 'project', id: 'archived-project' },
    { kind: 'project', id: 'deleted-project' },
    { kind: 'thread', id: 'unlisted-project-thread' },
    { kind: 'thread', id: 'deleted-thread' },
    { kind: 'thread', id: 'archived-thread' },
    { kind: 'thread', id: 'not-authorized' },
  ]) {
    assert.deepEqual(projectGallery(snapshot, { scope, limit: 1 }), { items: [], total: 0, nextCursor: null });
  }
});

test('rejects invalid limits and malformed or cross-scope cursors', () => {
  const { nextCursor } = projectGallery(snapshot, { scope: projectScope, limit: 1 });
  assert.throws(() => projectGallery(snapshot, {
    scope: { kind: 'thread', id: 'alpha' }, limit: 1, after: nextCursor,
  }), TypeError);
  assert.throws(() => projectGallery(snapshot, {
    scope: projectScope, limit: 1, after: { ...nextCursor, createdAt: '2026-02-30T12:00:00.000Z' },
  }), TypeError);
  for (const limit of [0, -1, 1.5, 101, Infinity]) {
    assert.throws(() => projectGallery(snapshot, { scope: projectScope, limit }), RangeError);
  }
});
