import assert from 'node:assert/strict';
import test from 'node:test';
import { errorAction, quotaLabel, shouldStartInReplay, startNotice } from '../web/quota.ts';

test('quota label shows remaining rounds, or nothing in local mode', () => {
  assert.equal(quotaLabel({ remaining_today: 10, global_open: true }), '今天还可以体验 10 轮');
  assert.equal(quotaLabel({ remaining_today: 0, global_open: true }), '今日体验次数已用完');
  assert.equal(quotaLabel({ remaining_today: 4, global_open: false }), '今日全站体验名额已满');
  assert.equal(quotaLabel(null), '');
});

test('quota errors switch to replay with distinct messages; busy does not', () => {
  const own = errorAction('QUOTA_EXCEEDED');
  const global = errorAction('GLOBAL_QUOTA_EXCEEDED');
  assert.equal(own.replay, true);
  assert.equal(global.replay, true);
  assert.notEqual(own.message, global.message);
  assert.match(own.message, /明天零点恢复/);
  assert.deepEqual(errorAction('SERVER_BUSY'), { message: '当前体验人数较多，请稍后再试。', replay: false });
  assert.equal(errorAction('RUN_BUSY').replay, false);
});

test('permanent model rejection explains the failure without switching to replay', () => {
  const action = errorAction('MODEL_REQUEST_REJECTED');
  assert.match(action.message, /模型服务拒绝/);
  assert.equal(action.replay, false);
});

test('page opens in replay when nothing is left today', () => {
  assert.equal(shouldStartInReplay({ remaining_today: 0, global_open: true }), true);
  assert.equal(shouldStartInReplay({ remaining_today: 3, global_open: false }), true);
  assert.equal(shouldStartInReplay({ remaining_today: 3, global_open: true }), false);
  assert.equal(shouldStartInReplay(null), false);
});

test('opening notice names the reason and offers the replay', () => {
  assert.equal(startNotice({ remaining_today: 0, global_open: true }), '今日体验次数已用完，明天零点恢复（北京时间）。现在展示的是预先录制的对话回放。');
  assert.equal(startNotice({ remaining_today: 5, global_open: false }), '今天全站的实时体验名额已用完，明天零点恢复（北京时间）。现在展示的是预先录制的对话回放。');
});

test('static portfolio always starts in replay, even without quota information', () => {
  assert.equal(shouldStartInReplay(null, true), true);
  assert.equal(shouldStartInReplay({ remaining_today: 1, global_open: true }, true), true);
});
