import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import type { Replay } from '../scripts/build-replay.ts';

const directory = new URL('../web/public/replays/', import.meta.url);
const files = readdirSync(directory).filter(name => name.endsWith('.json'));

test('replay files cover the three public scenarios', () => {
  assert.deepEqual(files.sort(), ['address-handoff.json', 'refund-invoice.json', 'refund-review.json']);
});

for (const name of files) {
  test(`replay ${name} is redacted and steps forward through one run`, () => {
    const text = readFileSync(new URL(name, directory), 'utf8');
    const replay = JSON.parse(text) as Replay;
    assert.ok(replay.frames.length >= 3, 'at least three frames to step through');
    const runIds = new Set(replay.frames.map(frame => frame.view.run_id));
    assert.equal(runIds.size, 1);
    replay.frames.forEach((frame, index) => {
      if (index) assert.ok(frame.view.events.length > replay.frames[index - 1].view.events.length, 'each frame adds events');
    });
    assert.equal(replay.frames.at(-1)!.view.busy, false);
    // Phone numbers outside hex runs (hashes and ids contain digit runs).
    assert.deepEqual(text.match(/(?<![0-9a-f])1[3-9]\d{9}(?![0-9a-f])/g) ?? [], []);
    assert.doesNotMatch(text, /raw_text|"(?:score|scores|rubric|judge|blind|actor_key)"/);
  });
}
