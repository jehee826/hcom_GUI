export interface ChatTimelineRecord {
  requestId: string;
  status: string;
  createdAt: string | number;
  updatedAt: string | number;
  commentary?: readonly (string | number)[];
}
const TERMINAL = new Set(['completed', 'failed', 'timed_out', 'cancelled', 'needs_attention', 'needs_verification', 'error']);
const WAITING = new Set(['waiting_user', 'waiting_approval']);
const timestamp = (value: string | number): number => typeof value === 'number' ? value : Date.parse(value) || 0;

/** 최종 완료가 확인된 응답만 진행 안내를 접는다. */
export function hasCompletedAnswer(record: { status: string; finalText?: string | null }): boolean {
  return record.status === 'completed' && Boolean(record.finalText?.trim());
}

/** 요청 ID는 유지하고, 진행 중인 응답은 추가 사용자 메시지 다음에 배치한다. */
export function chatTimeline(records: readonly ChatTimelineRecord[]): Array<{ requestId: string; part: 'user' | 'assistant' | 'commentary'; index?: number }> {
  const ordered = [...records].sort((a, b) => timestamp(a.createdAt) - timestamp(b.createdAt));
  const running = ordered.find(record => record.status !== 'accepted' && !TERMINAL.has(record.status) && !WAITING.has(record.status));
  const pending = running ?? ordered.find(record => record.status === 'accepted');
  const latestUserTime = Math.max(0, ...records.map(record => timestamp(record.createdAt)));
  const latestResponseTime = Math.max(latestUserTime, ...records.flatMap(record => [timestamp(record.updatedAt), ...(record.commentary ?? []).map(timestamp)]));
  const entries: Array<{ requestId: string; part: 'user' | 'assistant' | 'commentary'; time: number; index?: number }> = [];
  for (const record of ordered) {
    entries.push({ requestId: record.requestId, part: 'user', time: timestamp(record.createdAt) });
    record.commentary?.forEach((time, index) => entries.push({ requestId: record.requestId, part: 'commentary', time: timestamp(time), index }));
    if (record === pending || TERMINAL.has(record.status) || WAITING.has(record.status)) {
      entries.push({
        requestId: record.requestId, part: 'assistant',
        time: record === pending ? latestResponseTime : timestamp(record.updatedAt),
      });
    }
  }
  const order = { user: 0, commentary: 1, assistant: 2 };
  entries.sort((a, b) => a.time - b.time || order[a.part] - order[b.part]);
  return entries.map(({ requestId, part, index }) => index === undefined ? { requestId, part } : { requestId, part, index });
}
