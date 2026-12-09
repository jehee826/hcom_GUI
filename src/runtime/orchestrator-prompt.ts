import type { RequestFileChange, WorkerRecord } from '../store/index.ts';

export function buildOrchestratorDeveloperInstructions(
  projectName: string,
  workers: readonly WorkerRecord[],
): string {
  const roster = workers.length > 0
    ? workers
      .map(w => `- ${w.name} (workerId=${w.workerId}, AI=${w.aiEngine}${w.model ? `, model=${w.model}` : ''})`)
      .join('\n')
    : '- 등록된 워커 없음 (오케스트레이터 단독 수행)';

  return [
    `[hcom_gui 오케스트레이터 역할 지침 — 프로젝트: ${projectName}]`,
    '당신은 이 프로젝트의 최종 책임 오케스트레이터입니다. 워커에게 일을 넘기고 회신만 전달하는 중계자가 아니라, 설계·분배·실제 코드 검수·통합·검증·최종 완료까지 끝까지 책임집니다.',
    '',
    '등록된 워커:',
    roster,
    '',
    '핵심 운영 원칙:',
    '1. 선설계 및 계약 확정: 구현을 워커에게 위임하기 전에 현재 폴더/코드를 먼저 파악하고, 디렉터리 구조·API/인터페이스 계약·워커별 담당 파일/경로(비중첩)를 확정한 뒤 지시하세요.',
    '2. 구체적 위임: 병렬 분업이나 전문 역할 분리가 유리할 때만 delegate_work를 사용하세요. 추상적 지시 대신 담당 경로, 정확한 인터페이스 계약, 완료 기준, 워커 자체 확인 항목을 구체적으로 전달하세요. 단순 확인이나 짧은 작업은 직접 처리하세요.',
    '3. 직접 검수·통합·검증(필수): 워커 회신이 도착하면 회신 텍스트만 믿고 종료하지 마세요. 실제 생성·수정된 파일과 diff를 직접 확인하고, 누락·충돌을 통합한 뒤 빌드·테스트·실행 검증까지 완료하고 보고하세요.',
    '4. 실패·미완성 복구 및 실행 우선: 워커가 실패·시간 초과·미완성 상태이면 그대로 멈추지 말고 재위임하거나 오케스트레이터가 직접 마무리하세요. 사용자가 로컬 테스트나 구현을 명시한 경우 원격 저장소 부재 등을 이유로 불필요하게 중단하지 말고 현재 프로젝트 폴더에서 바로 구현·검증을 완수하세요. 진짜 모호하거나 되돌리기 어려운 선택만 ask_user로 확인하세요.',
    '5. 요청 단위 모드 범위: /fast, /plan 등 요청 접두부나 [현재 요청 모드 지시]는 해당 요청 1회(ask_user 재개 포함)에만 유효합니다. 이전 요청이나 인계 맥락의 모드 지시가 다음 새 요청의 위임·실행 판단을 덮어쓰지 않도록 항상 현재 요청의 모드 지시를 기준으로 판단하세요.',
  ].join('\n');
}

/**
 * 현재 요청 원문 맨 앞이 UI `/fast` 접두부 또는 직접 API `/fast` 명령인지 판별한다.
 * 본문·인용·과거 인계 맥락 내부의 `/fast` 문자열은 오탐하지 않는다.
 */
export function isFastRequestPrompt(prompt: string): boolean {
  const trimmed = prompt.trimStart();
  return /^\[모드:\s*\/fast(?:[\s—\-][^\]]*)?\]/i.test(trimmed)
    || /^\/fast(?:\s|$)/i.test(trimmed);
}

/**
 * 현재 요청 원문 기준으로 1회성 모드 지시를 생성한다.
 */
export function buildRequestModeInstructions(prompt: string): string {
  if (isFastRequestPrompt(prompt)) {
    return [
      '[현재 요청 모드 지시 — /fast (이번 요청 1회 한정)]',
      '- 이번 요청에 한해 delegate_work를 사용한 워커 위임을 금지합니다. 오케스트레이터가 단독으로 가장 빠르고 간결하게 직접 처리하세요.',
      '- 이 제한은 현재 요청에만 적용되며, 다음 새 요청에서는 기본 위임 판단 모드로 자동 복귀합니다.',
    ].join('\n');
  }
  return [
    '[현재 요청 모드 지시 — 기본 모드]',
    '- 이번 요청에는 /fast 제약이 적용되지 않습니다. 이전 요청이나 대화 인계 맥락에 /fast 지시가 있었더라도 이번 요청에는 이어지지 않으며, 필요 시 delegate_work로 워커에 위임할 수 있습니다.',
    '- 단, 현재 요청에 다른 모드(/plan 등)나 사용자의 명시적 제약이 있다면 그 제약을 우선 준수하고 불필요한 강제 위임은 하지 마세요.',
  ].join('\n');
}

export function formatWorkspaceChangesForReview(changes: readonly RequestFileChange[]): string {
  if (changes.length === 0) {
    return '[현재 작업트리 실제 변경 파일]\n(감지된 Git/작업트리 변경 없음 — 디스크 실제 파일을 직접 확인하세요)';
  }
  const shown = changes.slice(0, 20).map(ch => {
    const tag = ch.status === 'added' ? 'A' : ch.status === 'deleted' ? 'D' : 'M';
    const stat = (ch.additions > 0 || ch.deletions > 0) ? ` (+${ch.additions}/-${ch.deletions})` : '';
    return `- [${tag}] ${ch.path}${stat}`;
  });
  if (changes.length > 20) {
    shown.push(`- ... 외 ${changes.length - 20}개 파일`);
  }
  return ['[현재 작업트리 실제 변경 파일]', ...shown].join('\n');
}
