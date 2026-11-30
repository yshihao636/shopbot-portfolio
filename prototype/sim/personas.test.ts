import assert from 'node:assert/strict';
import { test } from 'node:test';
import { actorBrief, loadPersonas, PERSONAS_V1 } from './personas.ts';

test('冻结的 personas-v1 可以加载：4 份设定，编号唯一', () => {
  const file = loadPersonas(PERSONAS_V1);
  assert.equal(file.version, 'personas-v1');
  assert.deepEqual(file.personas.map(item => item.id), ['P1', 'P2', 'P3', 'P4']);
  assert.match(file.sha256, /^[0-9a-f]{64}$/);
});

test('给演员的说明只含面向用户的部分，不含设计意图与来源', () => {
  const persona = loadPersonas(PERSONAS_V1).personas[0];
  const brief = actorBrief(persona);
  for (const part of [persona.goal, ...persona.known, ...persona.reveal_on_ask, ...persona.rules, persona.end_when]) assert.ok(brief.includes(part));
  for (const hidden of [persona.design_intent, persona.seed.summary, 'dialogue_id', 'I16', '7473', 'mock', 'F71']) assert.ok(!brief.includes(String(hidden)), hidden);
});

test('字段缺失或编号重复时拒绝加载', () => {
  assert.throws(() => loadPersonas(PERSONAS_V1, text => text.replace('"goal"', '"goal_x"')), /INVALID_PERSONA/);
  assert.throws(() => loadPersonas(PERSONAS_V1, text => text.replace('"id": "P2"', '"id": "P1"')), /DUPLICATE_PERSONA/);
});
