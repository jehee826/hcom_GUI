import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { SessionOptions, ToolOutput, TurnResult } from '../src/codex/index.ts';
import { captureWorkingTreeStatsAsync, computeWorkingTreeDelta, readFileDiffPreviewAsync } from '../src/projects/git.ts';
import { formatCodexItemProgress, formatWorkerHcomEvent } from '../src/runtime/progress-format.ts';
import { ProjectStore } from '../src/store/index.ts';
import type {
  ActiveParticipant,
  HcomEvent,
  Participant,
  ProjectScope,
  Receipt,
  StoppedParticipant,
  TerminalState,
  WorkerBinding,
  WorkerLaunch,
} from '../src/hcom/index.ts';
import { defaultGitInspector, type GitInspector } from '../src/projects/git.ts';
import { ProjectManager, type CodexClient, type HcomClient } from '../src/runtime/index.ts';
import { startGuiServer } from '../src/server/index.ts';

test('최근 이력 페이지네이션, 비동기 진단 캐시, SSE delta 및 기존 사용자 지침의 자동 첨부 제거가 동작한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-gui-perf-delta-'));
  const dataDir = join(root, 'data');
  const repoDir = join(root, 'proj-a');
  mkdirSync(repoDir, { recursive: true });

  const capturedInputs: Array<{ text?: string; toolOutput?: ToolOutput }> = [];
  let listWorkersJson = '';
  let diagCalls = 0;

  const fakeGit: GitInspector = {
    resolveProject(folderPath) { return defaultGitInspector.resolveProject(folderPath); },
    readSnapshot() { return { branchStatus: 'main', commitStatus: 'abc1234' }; },
  };

  const listeners = new Set<(event: HcomEvent) => void>();
  let nextEventId = 1;
  const emitHcom = (ev: HcomEvent) => { for (const l of listeners) l(ev); };

  const createCodex = async (options: SessionOptions): Promise<CodexClient> => ({
    async startThread() { return 'thread-perf-1'; },
    async resumeThread(id) { return id; },
    async runTurn(input): Promise<TurnResult> {
      capturedInputs.push(input);
      if ('text' in input && input.text.includes('위임해')) {
        const listRes = await options.onToolCall?.({ tool: 'list_workers', callId: 'lw-1', arguments: {} });
        listWorkersJson = listRes?.contentItems?.[0]?.text ?? '';
        const workers = JSON.parse(listWorkersJson) as Array<{ workerId: string }>;
        await options.onToolCall?.({
          tool: 'delegate_work',
          callId: 'dw-1',
          arguments: { workerId: workers[0]!.workerId, task: '간단 점검' },
        });
        return { threadId: 'thread-perf-1', turnId: 'turn-1', status: 'needs_final_answer' };
      }
      return { threadId: 'thread-perf-1', turnId: `turn-${capturedInputs.length}`, status: 'completed', finalText: '완료 응답' };
    },
    async close() {},
  });

  const createHcom = (scope: ProjectScope): HcomClient => ({
    scope: Object.freeze({ ...scope }),
    async initialize() {},
    async startCodex(threadId) { return { projectId: scope.projectId, name: 'cdx', sessionId: threadId, tool: 'adhoc', status: 'active' }; },
    async stopCodex() {},
    async launchWorker() { return Object.freeze({ name: 'varo', batchId: 'b1', readiness: 'ready' as const }); },
    async resumeWorker(w) { return Object.freeze({ name: w.name, batchId: 'b2', readiness: 'ready' as const }); },
    async probeWorker(name) { return { projectId: scope.projectId, name, sessionId: 'conv-varo', status: 'listening', tool: 'antigravity', directory: scope.cwd, hooksBound: true, processBound: true, evidence: 'hcom-managed-binding' }; },
    async verifyResumedWorker(w) { return w; },
    async stopWorker() {},
    async stopWorkerByName() {},
    async stopLaunch() {},
    async listParticipants(): Promise<ActiveParticipant[]> {
      return [{ projectId: scope.projectId, name: 'varo', baseName: 'varo', tool: 'antigravity', status: 'listening', sessionId: 'conv-varo', directory: scope.cwd, hooksBound: true, processBound: true }];
    },
    async getStoppedWorker(): Promise<StoppedParticipant | undefined> {
      return { projectId: scope.projectId, name: 'varo', tool: 'antigravity', sessionId: 'conv-varo', directory: scope.cwd };
    },
    async settleWorker() { return true; },
    async readTerminal(): Promise<TerminalState> { return { ready: true, promptEmpty: true, inputText: '', lines: ['>'] }; },
    async send(sender, target, text): Promise<Receipt> {
      const eventId = nextEventId++;
      emitHcom({ projectId: scope.projectId, id: eventId, type: 'message', data: { from: sender.name, sender_kind: 'instance', intent: 'request', delivered_to: [target.name], text } });
      setTimeout(() => {
        emitHcom({
          projectId: scope.projectId,
          id: nextEventId++,
          type: 'message',
          instance: target.name,
          data: { from: target.name, sender_kind: 'instance', scope: 'mentions', intent: 'inform', reply_to: String(eventId), delivered_to: [sender.name], text: '결과: 점검 완료' },
        });
      }, 15);
      return { eventId, deliveredTo: [target.name] };
    },
    follow(_afterId, onEvent) {
      listeners.add(onEvent);
      return async () => { listeners.delete(onEvent); };
    },
  });

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'fake',
    git: fakeGit,
    pollIntervalMs: 20,
    replyTimeoutMs: 5000,
    createCodex,
    createHcom,
  });

  const srv = await startGuiServer({
    manager,
    appVersion: '1.0.0',
    getDiagnostics: async (refresh) => {
      diagCalls++;
      return {
        codex: { ok: true, path: 'codex', version: refresh ? 'v2' : 'v1' },
        hcom: { ok: true, path: 'hcom', version: '0.7.31' },
        agy: { ok: true, path: 'agy', version: '1.5.18' },
      };
    },
  });
  const headers = { 'x-hcom-token': srv.token, 'content-type': 'application/json' };

  try {
    // 1. 비동기 진단 엔드포인트 refresh 파라미터 전달 확인
    const d1 = await (await fetch(`${srv.baseUrl}/api/diagnostics`, { headers })).json() as { codex: { version: string } };
    const d2 = await (await fetch(`${srv.baseUrl}/api/diagnostics?refresh=1`, { headers })).json() as { codex: { version: string } };
    assert.equal(d1.codex.version, 'v1');
    assert.equal(d2.codex.version, 'v2');
    assert.equal(diagCalls, 2);

    // 2. 구버전에서 저장한 지침이 있어도 새 요청과 API 응답에 노출하지 않는다.
    const { snapshot } = await (await fetch(`${srv.baseUrl}/api/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ folderPath: repoDir, name: 'Perf Proj' }),
    })).json() as { snapshot: { project: { projectId: string }; codex: Record<string, unknown> } };
    const projectId = snapshot.project.projectId;
    assert.equal('customInstructions' in snapshot.codex, false);
    const legacyDb = new DatabaseSync(join(dataDir, 'state.sqlite'));
    try {
      legacyDb.prepare('UPDATE codex_sessions SET custom_instructions = ? WHERE project_id = ?')
        .run('간결하게 핵심만 답해줘.', projectId);
    } finally {
      legacyDb.close();
    }

    // SSE 이벤트 구독해 delta 포함 여부 확인
    const enrichedEvents: Array<{ kind: string; hasDelta: boolean }> = [];
    const unsub = manager.subscribeEvents(ev => {
      enrichedEvents.push({ kind: ev.kind, hasDelta: Boolean(ev.delta) });
    });

    await manager.submitRequest(projectId, 'r-1', '첫 번째 요청');
    assert.ok(capturedInputs[0]?.text?.endsWith('첫 번째 요청'));
    assert.doesNotMatch(capturedInputs[0]?.text ?? '', /간결하게 핵심만 답해줘/);

    // 3. 폐지된 설정은 거부하고 일반 AI 설정과 SSE delta는 유지한다.
    const patchRes = await fetch(`${srv.baseUrl}/api/projects/${projectId}/codex/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ customInstructions: '새 지침', aiEngine: 'agy' }),
    });
    assert.equal(patchRes.status, 400);
    assert.match((await patchRes.json() as { error: string }).error, /더 이상 지원하지 않습니다/);
    assert.equal(manager.getProjectSnapshot(projectId).codex.aiEngine, 'codex');
    const modelRes = await fetch(`${srv.baseUrl}/api/projects/${projectId}/codex/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ model: 'test-model' }),
    });
    assert.equal(modelRes.status, 200);
    const patched = await modelRes.json() as { codex: Record<string, unknown> };
    assert.equal(patched.codex.model, 'test-model');
    assert.equal('customInstructions' in patched.codex, false);
    assert.ok(enrichedEvents.some(e => e.kind === 'codex.settings_updated' && e.hasDelta));

    await manager.submitRequest(projectId, 'r-2', '두 번째 요청');
    assert.ok(capturedInputs[1]?.text?.endsWith('두 번째 요청'));
    assert.doesNotMatch(capturedInputs[1]?.text ?? '', /간결하게 핵심만 답해줘/);

    // 4. 위임 시 list_workers 경량화 및 buildReviewTurnInput 반복 검수 지침 제거 확인
    await manager.submitRequest(projectId, 'r-3', '워커에게 위임해줘');
    const parsedWorkers = JSON.parse(listWorkersJson) as Array<Record<string, unknown>>;
    assert.equal(parsedWorkers[0]!.tool, 'agy');
    assert.equal('engine' in parsedWorkers[0]!, false);
    assert.equal('model' in parsedWorkers[0]!, false);

    const reviewInput = capturedInputs.find(inp => Boolean(inp.toolOutput));
    assert.ok(reviewInput?.toolOutput?.output.includes('점검 완료'));
    assert.equal(reviewInput?.toolOutput?.output.includes('[검수 지침]'), false);

    // 5. 최근 이력 페이지네이션 (?limit=2 -> 최신 2건 + hasMoreRequests=true, /requests로 이전 1건 조회)
    const page1 = await (await fetch(`${srv.baseUrl}/api/projects/${projectId}?limit=2`, { headers })).json() as {
      requests: Array<{ requestId: string; createdAt: string }>;
      hasMoreRequests: boolean;
      totalRequests: number;
    };
    assert.equal(page1.requests.length, 2);
    assert.equal(page1.totalRequests, 3);
    assert.equal(page1.hasMoreRequests, true);
    assert.deepEqual(page1.requests.map(r => r.requestId), ['r-2', 'r-3']);

    const oldest = page1.requests[0]!;
    const page2 = await (await fetch(
      `${srv.baseUrl}/api/projects/${projectId}/requests?limit=2&beforeCreatedAt=${encodeURIComponent(oldest.createdAt)}&beforeRequestId=${encodeURIComponent(oldest.requestId)}`,
      { headers },
    )).json() as { requests: Array<{ requestId: string }>; hasMoreRequests: boolean };
    assert.deepEqual(page2.requests.map(r => r.requestId), ['r-1']);
    assert.equal(page2.hasMoreRequests, false);

    unsub();
  } finally {
    await srv.close();
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('경량 최적화: 비동기 Git diff·워킹트리 통계, SQLite 이벤트 상한 정리 및 진행 포맷터 모듈이 동작한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-gui-opt-'));
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });
  try {
    // 1. 비동기 Git 워킹트리 통계 및 Diff 미리보기
    execFileSync('git', ['init', '-b', 'develop'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir, stdio: 'ignore' });
    writeFileSync(join(repoDir, 'a.txt'), 'line1\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const before = await captureWorkingTreeStatsAsync(repoDir);
    assert.ok(before !== null);
    writeFileSync(join(repoDir, 'a.txt'), 'line1\nline2\n', 'utf8');
    writeFileSync(join(repoDir, 'b.txt'), 'new file\n', 'utf8');
    const after = await captureWorkingTreeStatsAsync(repoDir);
    const delta = computeWorkingTreeDelta(before, after);
    assert.ok(delta.some(d => d.path === 'a.txt' && d.additions === 1));
    assert.ok(delta.some(d => d.path === 'b.txt' && d.status === 'added'));

    const diff = await readFileDiffPreviewAsync(repoDir, 'a.txt');
    assert.match(diff.diff, /\+line2/);

    // 2. SQLite project_events 프로젝트당 상한 자동 정리
    const store = new ProjectStore(join(root, 'state.sqlite'), { maxProjectEvents: 5 });
    try {
      const reg = store.registerProject({
        name: 'OptProj',
        rootPath: repoDir,
        gitCommonDir: join(repoDir, '.git'),
        gitCommonDirKey: join(repoDir, '.git').toLowerCase(),
        hcomDir: join(root, 'hcom'),
        branchStatus: 'develop',
        commitStatus: 'init',
        projectId: 'p-opt',
      });
      for (let i = 1; i <= 12; i++) {
        store.appendEvent(reg.project.projectId, 'test.tick', { i });
      }
      store.pruneProjectEvents(reg.project.projectId);
      const remaining = store.listEvents(reg.project.projectId, 0);
      assert.equal(remaining.length, 5);
      assert.equal(remaining[0]!.payload.i, 8);
      assert.equal(remaining[4]!.payload.i, 12);
    } finally {
      store.close();
    }

    // 3. 분리된 순수 포맷터 모듈 검증
    const skillEv = formatWorkerHcomEvent({
      projectId: 'p-opt',
      id: 1,
      type: 'status',
      instance: 'w1',
      data: { status: 'active', context: 'tool:read_file', detail: 'skills/release-workflow/SKILL.md' },
    }, 'wid-1');
    assert.equal(skillEv?.kind, 'explore');
    assert.equal(skillEv?.workerId, 'wid-1');
    assert.match(skillEv?.summary ?? '', /SKILL\.md 확인 중/);

    const mcpEntry = formatCodexItemProgress('item/started', {
      type: 'mcpToolCall',
      server: 'github_personal',
      tool: 'create_pull_request',
    }, '2026-12-08T00:00:00Z');
    assert.equal(mcpEntry?.kind, 'mcp');
    assert.equal(mcpEntry?.summary, 'MCP · github_personal / create_pull_request');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
