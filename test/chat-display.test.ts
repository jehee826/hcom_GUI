import assert from 'node:assert/strict';
import test from 'node:test';
import { chatTimeline, hasCompletedAnswer } from '../src/web/chat-display.ts';
import { usageLimit, structuredUsageLimit } from '../src/web/usage-limit.ts';

const record = (requestId: string, status: string, createdAt: number, updatedAt = createdAt) => ({ requestId, status, createdAt, updatedAt });
const order = (records: Parameters<typeof chatTimeline>[0]) => chatTimeline(records).map(event => event.requestId + ':' + event.part);
test('최종 답변이 완료된 경우에만 진행 안내를 작업 로그로 접는다', () => {
  assert.equal(hasCompletedAnswer({ status: 'completed', finalText: '최종 답변' }), true);
  for (const status of ['codex_running', 'waiting_user', 'failed', 'needs_verification']) {
    assert.equal(hasCompletedAnswer({ status, finalText: '진행 중 안내' }), false);
  }
  assert.equal(hasCompletedAnswer({ status: 'completed', finalText: '  ' }), false);
});
test('진행 안내는 받은 자리에 남고 새 요청과 이후 결과는 수신 순서로 표시한다', () => {
  const first = record('a', 'codex_running', 1);
  const second = record('b', 'accepted', 2);
  const third = record('c', 'accepted', 3);
  const withCommentary = { ...first, commentary: [1.5, 2.5] };
  assert.deepEqual(order([withCommentary, second, third]), ['a:user', 'a:commentary', 'b:user', 'a:commentary', 'c:user', 'a:assistant']);
  assert.deepEqual(order(structuredClone([withCommentary, second, third])), order([withCommentary, second, third]));
  first.status = 'completed'; first.updatedAt = 4;
  assert.deepEqual(order([first, second, third]), ['a:user', 'b:user', 'c:user', 'a:assistant', 'b:assistant']);
  second.status = 'codex_running'; second.updatedAt = 4;
  assert.deepEqual(order([first, second, third]), ['a:user', 'b:user', 'c:user', 'a:assistant', 'b:assistant']);
  second.status = 'completed'; second.updatedAt = 5;
  third.status = 'completed'; third.updatedAt = 6;
  assert.deepEqual(order(structuredClone([first, second, third])), ['a:user', 'b:user', 'c:user', 'a:assistant', 'b:assistant', 'c:assistant']);
  assert.deepEqual(order([record('a', 'completed', 1, 2), record('b', 'completed', 3, 4)]), ['a:user', 'a:assistant', 'b:user', 'b:assistant']);
  assert.deepEqual(order([record('a', 'waiting_user', 1, 2), record('b', 'codex_running', 3, 4), record('c', 'accepted', 5)]),
    ['a:user', 'a:assistant', 'b:user', 'c:user', 'b:assistant']);
});

test('사용량 소진과 일시적인 요청 제한을 구분하고 정상 답변·다른 오류는 보존한다', () => {
  for (const error of [
    '{"error":{"code":429,"message":"Third-party model quota exhausted","status":"RESOURCE_EXHAUSTED"}}',
    '{"error":{"code":"insufficient_quota"}}', 'You have exceeded your quota',
    '{"error":{"type":"usage_limit_reached"}}', '사용량이 모두 소진되었습니다.',
  ]) assert.equal(usageLimit(error), 'quota', error);
  assert.equal(usageLimit('{"error":{"code":429,"message":"Too many requests"}}'), 'rate');
  assert.equal(usageLimit('Authentication failed, code 401'), null);
  assert.equal(structuredUsageLimit('Quota exceeded means the account has no credits.'), null);
  assert.equal(structuredUsageLimit('{"example":"quota exceeded"}'), null);
  assert.equal(structuredUsageLimit('{"error":{"message":"quota exhausted"}}'), 'quota');
  assert.equal(structuredUsageLimit('{"event":"result","result":{"status":"ERROR","response":"quota exhausted"}}'), 'quota');
});
test('실시간 안내문 시각이 요청 갱신보다 늦어도 작업 로그는 마지막 안내문 다음에 배치된다', () => {
  const entries = chatTimeline([{ requestId: 'running', status: 'codex_running', createdAt: 1, updatedAt: 2, commentary: [3, 5] }, { requestId: 'queued', status: 'accepted', createdAt: 4, updatedAt: 4 }]);
  assert.deepEqual(entries, [
    { requestId: 'running', part: 'user' }, { requestId: 'running', part: 'commentary', index: 0 },
    { requestId: 'queued', part: 'user' }, { requestId: 'running', part: 'commentary', index: 1 },
    { requestId: 'running', part: 'assistant' },
  ]);
});
