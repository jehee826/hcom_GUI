/** 서버 오류의 구조를 보존하되 사용자에게 내부 JSON을 노출하지 않는다. */
export function codexErrorMessage(value: unknown): string {
  if (value instanceof Error) value = value.message;
  const raw = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  let parsed: unknown = value;
  if (typeof value === 'string') { try { parsed = JSON.parse(value); } catch {} }
  const record = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  if (isConnectionError(value)) return '네트워크 연결이 끊겼습니다. 연결이 돌아오면 같은 대화에서 이어서 요청해 주세요. 실행 중이던 작업은 자동으로 다시 실행하지 않았습니다.';
  return typeof record.message === 'string' ? record.message : raw;
}

export function isConnectionError(value: unknown): boolean {
  if (value instanceof Error) value = value.message;
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return /httpConnectionFailed|responseStreamConnectionFailed|responseStreamDisconnected|error sending request|connection (?:failed|reset|closed)|network (?:error|unreachable)|ECONNRESET|ENETUNREACH|EAI_AGAIN|os error (?:10051|10054|11001)/i.test(text);
}
