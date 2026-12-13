import assert from 'node:assert/strict';
import test from 'node:test';
import { applyHook } from './sync.mjs';

const hook = {
  path: 'apps/server/src/entry.ts',
  position: 'before',
  anchor: 'start();',
  line: 'mount(); // Fork add-on(core)',
};

test('one marked hook preserves unrelated lines', () => {
  assert.equal(applyHook('const setup = 1;\nstart();\n', hook, 'core'),
    'const setup = 1;\nmount(); // Fork add-on(core)\nstart();\n');
});

test('a shifted, duplicated or already modified hook fails closed', () => {
  for (const content of [' start();', 'start();\nstart();', `${hook.line}\nstart();`]) {
    assert.throws(() => applyHook(content, hook, 'core'));
  }
});

test('a second line or a different add-on marker is refused', () => {
  for (const line of ['first();\n' + hook.line, 'mount(); // Fork add-on(unregistered)']) {
    assert.throws(() => applyHook('start();', { ...hook, line }, 'core'));
  }
});
