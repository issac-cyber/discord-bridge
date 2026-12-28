// failureMessage：run 無文字結束時選回覆（2026-12-27 權限拒絕事故）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { failureMessage } from '../lib/conversation-core.mjs';

test('permission auto-reject stderr → 回真因並列出被拒路徑', () => {
  const err = '! permission requested: external_directory (/home/user/secret-data/*); auto-rejecting\n! permission requested: external_directory (/home/user/.config/agent/memory/*); auto-rejecting';
  const msg = failureMessage(err);
  assert.ok(msg.includes('權限'), msg);
  assert.ok(msg.includes('/home/user/secret-data/*'), msg);
  assert.ok(!msg.includes('session 未動'), msg);
});

test('rejected permission（無 external_directory 行）也走真因分支', () => {
  const msg = failureMessage('The user rejected permission to use this specific tool call.');
  assert.ok(msg.includes('權限'), msg);
});

test('其他錯誤 → 原本的全用訊息', () => {
  const msg = failureMessage('exit 1');
  assert.equal(msg, '（卡了一下，session 未動）你再說一次？真要重來就打 !new');
});

test('空錯誤 → 原本的全用訊息', () => {
  assert.equal(failureMessage(''), '（卡了一下，session 未動）你再說一次？真要重來就打 !new');
  assert.equal(failureMessage(null), '（卡了一下，session 未動）你再說一次？真要重來就打 !new');
});