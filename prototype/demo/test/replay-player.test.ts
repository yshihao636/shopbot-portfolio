import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { REPLAYS, replayFromUrl, step } from '../web/replay.ts';

test('replay catalog lists the three scenarios in display order and each file exists', () => {
  assert.deepEqual(REPLAYS.map(item => item.id), ['refund-review', 'address-handoff', 'refund-invoice']);
  for (const item of REPLAYS) assert.ok(existsSync(new URL(`../web/public/replays/${item.id}.json`, import.meta.url)), item.id);
});

test('step moves one frame and stops at both ends', () => {
  assert.equal(step(0, -1, 5), 0);
  assert.equal(step(0, 1, 5), 1);
  assert.equal(step(4, 1, 5), 4);
  assert.equal(step(3, -1, 5), 2);
});

test('replayFromUrl accepts only catalog ids', () => {
  assert.equal(replayFromUrl('?replay=refund-invoice'), 'refund-invoice');
  assert.equal(replayFromUrl('?replay=../../etc'), null);
  assert.equal(replayFromUrl(''), null);
});
