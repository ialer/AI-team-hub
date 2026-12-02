/**
 * Images in a wake payload.
 *
 * The bug this covers: an agent was asked "what is wrong in this screenshot"
 * and received the question with no screenshot, because buildWakePayload only
 * ever sent text. The picture existed in messages.jsonl the whole time.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { Hub } from './hub.mjs';

const ROSTER = [{ id: 'pic', name: 'Pic', enabled: true, mode: 'connector' }];

function makeHub(tail = []) {
  return new Hub({
    config: {
      defaultRoom: 'team',
      contextWindow: 5,
      wakeTimeout: 180,
      agents: [],
    },
    log: { line() {} },
    messages: {
      items: [],
      tail: () => tail,
      append: (m) => ({ id: m.id ?? 1, ...m }),
      rooms: () => ['team'],
    },
    registry: {
      get: (id) => ROSTER.find((a) => a.id === id) || { id, name: id, enabled: true, mode: 'connector' },
      publicView: () => ({}),
      list: () => ROSTER,
      sessionFor: () => null,
    },
    sse: { broadcast() {} },
    wakeQueue: { push() {}, clear() {} },
    dialogs: { get: () => null, set() {} },
  });
}

const IMG = {
  url: '/api/file/ab/abcdef.png',
  key: 'ab/abcdef.png',
  mime: 'image/png',
  w: 800,
  h: 600,
  alt: 'screenshot.png',
};

test('the wake payload carries the images on the message', () => {
  const hub = makeHub();
  const payload = hub.buildWakePayload(
    { id: 'pic' },
    { id: 7, room: 'team', from: 'human', text: '@pic 这张图哪里不对', images: [IMG] },
  );
  assert.equal(payload.images.length, 1);
  assert.equal(payload.images[0].url, IMG.url);
  assert.equal(payload.images[0].w, 800);
});

test('a message without images still yields an array, not undefined', () => {
  const hub = makeHub();
  const payload = hub.buildWakePayload(
    { id: 'pic' },
    { id: 8, room: 'team', from: 'human', text: '@pic 在吗' },
  );
  assert.ok(Array.isArray(payload.images));
  assert.equal(payload.images.length, 0);
});

test('older turns carry a count, not the full url list', () => {
  const hub = makeHub([
    { id: 5, from: 'human', text: '看这张', ts: 1, images: [IMG, { ...IMG, url: '/api/file/cd/cdef.png' }] },
    { id: 6, from: 'human', text: '还有这张', ts: 2 },
  ]);
  const payload = hub.buildWakePayload(
    { id: 'pic' },
    { id: 9, room: 'team', from: 'human', text: '@pic 接着上面的' },
  );
  const [withImage, without] = payload.context;
  assert.equal(withImage.imageCount, 2);
  assert.equal(withImage.images, undefined, 'context must not repeat the urls');
  assert.equal(without.imageCount, undefined, 'no key when there is nothing to count');
});
