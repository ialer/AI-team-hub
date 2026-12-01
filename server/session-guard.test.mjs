/**
 * Session guard: the note appears once, on the shelf, and never breaks a reply.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { noteSessionLevel, _resetWarned } from './session-guard.mjs';

function ctx({ budget = 1000, warnAt = 0.7, write } = {}) {
  const written = [];
  const logs = [];
  return {
    written,
    logs,
    config: { sessionTokenBudget: budget, sessionWarnRatio: warnAt },
    log: { line: (m) => logs.push(m) },
    surfaces: {
      write: write || ((id, payload) => { written.push({ id, payload }); }),
    },
  };
}

test('a short conversation produces no note', () => {
  _resetWarned();
  const c = ctx();
  assert.equal(noteSessionLevel(c, 'a', 500), null);
  assert.equal(c.written.length, 0);
});

test('crossing the threshold puts one task on the shelf', () => {
  _resetWarned();
  const c = ctx();
  const r = noteSessionLevel(c, 'a', 800);
  assert.equal(r.ratio, 0.8);
  assert.equal(c.written.length, 1);
  const { id, payload } = c.written[0];
  assert.equal(id, 'tasks');
  assert.equal(payload.upsert.id, 'wrapup-a');
  assert.match(payload.upsert.title, /80%/);
  assert.equal(payload.upsert.owner, 'a');
});

test('a second call in the same process does not write again', () => {
  _resetWarned();
  const c = ctx();
  noteSessionLevel(c, 'a', 800);
  const r = noteSessionLevel(c, 'a', 900);
  assert.equal(r.warned, true);
  assert.equal(c.written.length, 1, 'still one note');
});

test('each agent gets its own note', () => {
  _resetWarned();
  const c = ctx();
  noteSessionLevel(c, 'a', 800);
  noteSessionLevel(c, 'b', 800);
  assert.equal(c.written.length, 2);
  assert.deepEqual(c.written.map((w) => w.payload.upsert.id), ['wrapup-a', 'wrapup-b']);
});

test('an unset budget or a zero reading produces nothing', () => {
  _resetWarned();
  assert.equal(noteSessionLevel(ctx({ budget: 0 }), 'a', 999), null);
  assert.equal(noteSessionLevel(ctx(), 'a', 0), null);
});

test('a shelf failure is logged and never thrown', () => {
  _resetWarned();
  const c = ctx({ write: () => { throw new Error('disk full'); } });
  const r = noteSessionLevel(c, 'a', 800);
  assert.equal(r.warned, true, 'the caller still learns the level was crossed');
  assert.ok(c.logs.some((l) => l.includes('failed')));
});
