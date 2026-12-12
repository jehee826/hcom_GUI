import type { HcomEvent } from '../hcom/index.ts';
import type { ProgressLogEntry } from '../store/index.ts';

const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;
const TERMINAL_NOISE_RE = /^(?:[>❯›$%#]\s*|[-─━═│┃┌┐└┘╭╮╰╯├┤┬┴┼=_*·•\s]+|(?:esc|ctrl|shift|alt|tab|\?)\b.*(?:cancel|shortcuts|interrupt|mode|accept|send|menu|help).*|\d+%?\s*context\s*left.*|bypass permissions.*|accept edits.*|.*(?:Gemini|Claude|GPT)\b.*·\s*(?:low|medium|high|default|minimal|xhigh)\b.*|.*\(Google AI Pro\).*|.*[▄▀█░▒▓]{2,}.*|<hcom>\[.*)$/i;
const TERMINAL_SPINNER_RE = /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒●○◉•·*✻✶✳✢✽]\s*/;

/** 워커 터미널 출력 줄 목록에서 프롬프트·테두리·단축키 안내를 제외하고 가장 최근 유의미한 활동 한 줄을 추출한다. */
export function extractTerminalActivityLine(lines: readonly string[]): string | null {
  let fallback: string | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const cleaned = lines[i]!
      .replace(ANSI_ESCAPE_RE, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned || cleaned.length < 2) continue;
    if (TERMINAL_NOISE_RE.test(cleaned)) continue;
    const stripped = cleaned.replace(TERMINAL_SPINNER_RE, '').trim();
    if (!stripped || stripped.length < 2 || TERMINAL_NOISE_RE.test(stripped)) continue;
    // 스피너나 진행형 문구가 붙은 줄을 최우선으로 선택한다.
    if (TERMINAL_SPINNER_RE.test(cleaned) || /\.\.\.$|…$|중$|ing\b/i.test(stripped)) {
      return stripped.slice(0, 120);
    }
    if (!fallback) fallback = stripped.slice(0, 120);
  }
  return fallback;
}

export function shortPathLabel(raw: string): string {
  const cleaned = raw.trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/');
  if (!cleaned) return '';
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length <= 2) return cleaned;
  return parts.slice(-2).join('/');
}

export function normalizeEventTimestamp(rawTs?: string): string {
  if (!rawTs) return new Date().toISOString();
  const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(rawTs) ? `${rawTs}Z` : rawTs;
  return Number.isNaN(Date.parse(normalized)) ? new Date().toISOString() : normalized;
}

/** hcom 워커 상태 이벤트를 Codex Desktop 스타일의 구조화 진행 로그로 변환한다. */
export function formatWorkerHcomEvent(event: HcomEvent, workerId?: string): ProgressLogEntry | null {
  if (event.type !== 'status') return null;
  const rawStatus = typeof event.data.status === 'string' ? event.data.status : '';
  const context = typeof event.data.context === 'string' ? event.data.context.trim() : '';
  const detail = typeof event.data.detail === 'string' ? event.data.detail.trim() : '';
  const preview = detail.replace(/\s+/g, ' ').trim().slice(0, 140);
  const ts = normalizeEventTimestamp(event.ts);
  const base = { ts, source: 'worker' as const, eventId: event.id, ...(workerId ? { workerId } : {}) };

  if (context.startsWith('tool:') || context === 'tool') {
    const toolName = context.startsWith('tool:') ? (context.slice('tool:'.length).trim() || 'tool') : 'tool';
    if (/^(run_command|bash|shell|exec|command|terminal)$/i.test(toolName)) {
      return {
        ...base,
        kind: 'command',
        summary: preview ? `$ ${preview}` : '명령 실행 중',
        ...(detail ? { detail } : {}),
      };
    }
    if (/^(write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|delete_file|apply_patch|patch_file)$/i.test(toolName)) {
      const targetLabel = shortPathLabel(preview);
      return {
        ...base,
        kind: 'file_change',
        summary: targetLabel ? `${targetLabel} 수정 중` : '파일 수정 중',
        ...(detail ? { detail } : {}),
      };
    }
    if (/^(read_file|view_file|view_file_outline|view_code_item|list_dir)$/i.test(toolName)) {
      const targetLabel = shortPathLabel(preview);
      const isSkill = /skill\.md$/i.test(targetLabel);
      return {
        ...base,
        kind: 'explore',
        summary: targetLabel ? (isSkill ? `${targetLabel} 확인 중` : `${targetLabel} 읽는 중`) : '파일 읽는 중',
        ...(detail ? { detail } : {}),
      };
    }
    if (/^(grep_search|find_by_name|glob|search|ripgrep)$/i.test(toolName)) {
      return {
        ...base,
        kind: 'explore',
        summary: preview ? `코드 검색 · ${preview}` : '코드 검색 중',
        ...(detail ? { detail } : {}),
      };
    }
    if (/^(?:mcp[:_]|call_mcp_tool)/i.test(toolName)) {
      const cleanTool = toolName.replace(/^mcp[:_]+/i, '');
      return {
        ...base,
        kind: 'mcp',
        summary: preview ? `MCP · ${cleanTool} (${preview})` : `MCP · ${cleanTool}`,
        ...(detail ? { detail } : {}),
      };
    }
    return {
      ...base,
      kind: 'tool',
      summary: preview ? `${toolName} · ${preview}` : `${toolName} 실행 중`,
      ...(detail ? { detail } : {}),
    };
  }

  if (rawStatus === 'blocked') {
    return {
      ...base,
      kind: 'approval',
      summary: preview ? `승인 대기 · ${preview}` : '명령 승인 대기 중',
      ...(detail ? { detail } : {}),
    };
  }

  if (
    rawStatus === 'active'
    && preview
    && !/^(?:pty:|deliver:|start$|listening$|ready$|idle$)/i.test(context)
  ) {
    return {
      ...base,
      kind: 'activity',
      summary: preview,
      detail,
    };
  }

  return null;
}

/** Codex/Antigravity 오케스트레이터 item 이벤트를 Codex Desktop 스타일의 구조화 진행 로그로 변환한다. */
export function formatCodexItemProgress(
  method: 'item/started' | 'item/completed',
  item: Record<string, unknown>,
  ts: string,
): ProgressLogEntry | null {
  const itemType = typeof item.type === 'string' ? item.type : '';
  if (itemType === 'contextCompaction') {
    return { ts, source: 'codex', kind: 'compaction', summary: method === 'item/started' ? '컨텍스트 압축 중…' : '컨텍스트 압축 완료' };
  }
  if (itemType === 'reasoning') {
    if (method !== 'item/completed') return null;
    const summaryArr = Array.isArray(item.summary) ? item.summary.filter((s): s is string => typeof s === 'string') : [];
    const text = summaryArr.join('\n').trim() || (typeof item.text === 'string' ? item.text.trim() : '');
    if (!text) return null;
    return {
      ts,
      source: 'codex',
      kind: 'reasoning_done',
      summary: text.split('\n')[0]!.trim().slice(0, 140),
      detail: text,
    };
  }

  if (itemType === 'agentMessage' && item.phase === 'commentary') {
    if (method !== 'item/completed' || typeof item.text !== 'string' || !item.text.trim()) return null;
    const text = item.text.trim();
    return {
      ts,
      source: 'codex',
      kind: 'commentary',
      summary: text.split('\n')[0]!.trim().slice(0, 140),
      detail: text,
    };
  }

  if (itemType === 'commandExecution') {
    const cmd = typeof item.command === 'string' ? item.command.trim() : '';
    const out = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput.slice(0, 1500) : '';
    if (!cmd && !out) return null;
    return {
      ts,
      source: 'codex',
      kind: method === 'item/started' ? 'command_start' : 'command_done',
      summary: cmd ? `$ ${cmd.slice(0, 118)}` : '(shell)',
      detail: out ? `$ ${cmd}\n${out}` : `$ ${cmd}`,
    };
  }

  if (itemType === 'fileChange') {
    const changes = item.changes;
    const paths = Array.isArray(changes)
      ? changes.map(c => (c && typeof c === 'object' && typeof (c as Record<string, unknown>).path === 'string' ? (c as Record<string, unknown>).path as string : '')).filter(Boolean)
      : (typeof changes === 'string' && changes.trim() ? [changes.trim()] : []);
    const firstPath = paths[0] ?? '';
    const summary = paths.length > 1
      ? `${shortPathLabel(firstPath)} 외 ${paths.length - 1}개 수정`
      : (firstPath ? `${shortPathLabel(firstPath)} 수정` : '파일 수정');
    return {
      ts,
      source: 'codex',
      kind: 'file_change',
      summary: summary.slice(0, 120),
      detail: firstPath || JSON.stringify(changes ?? item).slice(0, 1200),
    };
  }

  if (itemType === 'mcpToolCall') {
    const server = typeof item.server === 'string' ? item.server.trim() : '';
    const toolName = typeof item.tool === 'string' ? item.tool : (typeof item.name === 'string' ? item.name : 'mcp');
    return {
      ts,
      source: 'codex',
      kind: 'mcp',
      summary: server ? `MCP · ${server} / ${toolName}` : `MCP · ${toolName}`,
    };
  }

  if (itemType === 'dynamicToolCall') {
    const toolName = typeof item.tool === 'string' ? item.tool : (typeof item.name === 'string' ? item.name : itemType);
    if (toolName === 'delegate_work') {
      return { ts, source: 'codex', kind: 'delegation', summary: '워커에게 작업 위임' };
    }
    if (toolName === 'list_workers') {
      return { ts, source: 'codex', kind: 'explore', summary: '워커 상태 확인' };
    }
    if (toolName === 'ask_user') {
      return { ts, source: 'codex', kind: 'status', summary: '사용자 답변 요청' };
    }
    if (/^(read_file|view_file|grep_search|find_by_name|list_dir|glob|search)/i.test(toolName)) {
      return { ts, source: 'codex', kind: 'explore', summary: `${toolName} 탐색 중` };
    }
    return { ts, source: 'codex', kind: 'tool', summary: toolName };
  }

  return null;
}
