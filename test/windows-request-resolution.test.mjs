import test from 'node:test';
import assert from 'node:assert/strict';
import { applyAppServerMessageToConversationState } from '../src/desktop/vendor/remodex/desktop-ipc-conversation-adapter.cjs';

test('resolving numeric request zero clears only that control and leaves concurrent approvals intact', () => {
  const conversations = new Map();
  const update = message => applyAppServerMessageToConversationState({ conversations, message, shouldOwnThread: () => true });
  const threadId = 'task';
  const ids = () => conversations.get(threadId).requests.map(r => r.id);
  update({ id: 0, method: 'item/tool/requestUserInput', params: { threadId } });
  update({ id: 1, method: 'item/commandExecution/requestApproval', params: { threadId } });
  assert.deepEqual(ids(), [0, 1]);
  update({ method: 'serverRequest/resolved', params: { threadId, requestId: 0 } });
  assert.deepEqual(ids(), [1]);
  update({ method: 'serverRequest/resolved', params: { threadId, request_id: 1 } });
  assert.deepEqual(ids(), []);
});
