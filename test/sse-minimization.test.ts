import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import type { AgyOrchestratorOptions } from '../src/agy/index.ts';
import type { SessionOptions, ToolOutput, TurnResult } from '../src/codex/index.ts';
import type { HcomEvent, Participant, ProjectScope } from '../src/hcom/index.ts';
import { ProjectManager, type CodexClient, type HcomClient } from '../src/runtime/index.ts';
import { startGuiServer } from '../src/server/index.ts';
import type { ProgressLogEntry } from '../src/store/index.ts';

function makeUnusedHcom(scope: ProjectScope): HcomClient {
  return {
    scope: Object.freeze({ ...scope }),
    async initialize() {},
    async startCodex(t: string): Promise<Participant> {
      return { projectId: scope.projectId, name: 'orch', sessionId: t, tool: 'adhoc', status: 'listening' };
    },
    async stopCodex() {},
    async launchWorker() { throw new Error('unused'); },
    async resumeWorker() { throw new Error('unused'); },
    async probeWorker() { throw new Error('unused'); },
    async verifyResumedWorker(w) { return w; },
    async stopWorker() {},
    async stopWorkerByName() {},
    async stopLaunch() {},
    async listParticipants() { return []; },
    async getStoppedWorker() { return undefined; },
    async settleWorker() { return true; },
    async readTerminal() { return { ready: true, promptEmpty: true, inputText: '', lines: [] }; },
    async send() { throw new Error('unused'); },
    follow(_afterId: number, _onEvent: (e: HcomEvent) => void) { return async () => {}; },
  };
}

interface ParsedSseEvent {
  id: number;
  event: string;
  data: Record<string, unknown>;
}

function startSseReader(url: string, headers: Record<string, string>): {
  events: ParsedSseEvent[];
  waitFor: (predicate: (events: ParsedSseEvent[]) => boolean, timeoutMs?: number) => Promise<ParsedSseEvent[]>;
  opened: Promise<void>;
  close: () => void;
} {
  const controller = new AbortController();
  const events: ParsedSseEvent[] = [];
  const waiters = new Set<() => void>();
  const notify = () => { for (const fn of waiters) fn(); };

  let resolveOpened!: () => void;
  let rejectOpened!: (err: unknown) => void;
  const opened = new Promise<void>((resolve, reject) => {
    resolveOpened = resolve;
    rejectOpened = reject;
  });

  void (async () => {
    try {
      const res = await fetch(url, { headers, signal: controller.signal });
      if (res.status !== 200 || !res.body) {
        rejectOpened(new Error(`SSE HTTP ${res.status}`));
        return;
      }
      resolveOpened();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split('\n\n');
          buffer = blocks.pop() ?? '';
          for (const block of blocks) {
            if (!block.trim() || block.startsWith(':')) continue;
            let id = 0;
            let event = 'message';
            let dataLine = '';
            for (const line of block.split('\n')) {
              if (line.startsWith('id: ')) id = Number(line.slice(4));
              else if (line.startsWith('event: ')) event = line.slice(7);
              else if (line.startsWith('data: ')) dataLine = line.slice(6);
            }
            if (dataLine) {
              events.push({ id, event, data: JSON.parse(dataLine) as Record<string, unknown> });
              notify();
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
    } catch (err) {
      if (!controller.signal.aborted) rejectOpened(err);
    }
  })();

  return {
    events,
    opened,
    close: () => controller.abort(),
    waitFor(predicate, timeoutMs = 5000) {
      if (predicate(events)) return Promise.resolve([...events]);
      return new Promise<ParsedSseEvent[]>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`SSE waitFor timeout after ${timeoutMs}ms (received: ${events.map(e => e.event).join(', ')})`));
        }, timeoutMs);
        const check = () => {
          if (!predicate(events)) return;
          clearTimeout(timer);
          waiters.delete(check);
          resolve([...events]);
        };
        waiters.add(check);
      });
    },
  };
}

const isHighFreqWorkerProgress = (ev: ParsedSseEvent): boolean => {
  if (ev.event !== 'request.progress' && ev.event !== 'worker.progress') return false;
  const entry = ev.data.entry as { source?: string; kind?: string } | undefined;
  return entry?.source === 'worker'
    && (entry.kind === 'reasoning' || entry.kind === 'answer_streaming' || entry.kind === 'command_output');
};

test('최소화 창 SSE는 worker 고빈도 출력 조각만 억제하고 상태·일반 진행·usage·다른 창·서버 기록은 유지한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-sse-min-'));
  const projDir = join(root, 'proj');
  mkdirSync(projDir, { recursive: true });

  let failNextWorkerTurn = false;
  let workerTokenSeq = 0;

  const manager = new ProjectManager({
    dataDir: join(root, 'data'),
    codexCommand: 'fake-codex',
    agyWorkerMode: 'native',
    pollIntervalMs: 10,
    replyTimeoutMs: 5000,
    createHcom: makeUnusedHcom,
    createCodex: async (options: SessionOptions): Promise<CodexClient> => {
      let threadId = 'codex-t1';
      let turn = 0;
      return {
        isAlive: () => true,
        async startThread() { return threadId; },
        async resumeThread(id: string) { threadId = id; return id; },
        async runTurn(input: { text: string } | { toolOutput: ToolOutput }): Promise<TurnResult> {
          const turnId = `${threadId}-${++turn}`;
          if ('toolOutput' in input) {
            return { threadId, turnId, status: 'completed', finalText: `orch:${input.toolOutput.output}` };
          }
          options.onProgress?.({
            method: 'item/reasoning/summaryTextDelta',
            params: { delta: '오케스트레이터 추론 유지' },
          });
          options.onProgress?.({
            method: 'item/agentMessage/delta',
            params: { delta: '오케스트레이터 답변 스트림 유지' },
          });
          options.onProgress?.({
            method: 'thread/tokenUsage/updated',
            params: { tokenUsage: { total: { totalTokens: 100 + turn } } },
          });
          if (options.onToolCall) {
            const listed = await options.onToolCall({ tool: 'list_workers', callId: `lw-${turn}`, arguments: {} });
            const workers = JSON.parse(listed.contentItems[0]!.text) as Array<{ workerId: string }>;
            await options.onToolCall({
              tool: 'delegate_work',
              callId: `dw-${turn}`,
              arguments: { workerId: workers[0]!.workerId, task: input.text },
            });
          }
          return { threadId, turnId, status: 'completed', finalText: '완료' };
        },
        async close() {},
      };
    },
    createAgyOrchestrator: async (opts: AgyOrchestratorOptions): Promise<CodexClient> => {
      let turn = 0;
      return {
        isAlive: () => true,
        async startThread() { return 'agy-conv-1'; },
        async resumeThread(id: string) { return id; },
        async runTurn(): Promise<TurnResult> {
          turn += 1;
          opts.onProgress?.({
            method: 'item/started',
            params: { item: { type: 'commandExecution', command: `echo step-${turn}` } },
          });
          await new Promise(r => setTimeout(r, 95));
          opts.onProgress?.({
            method: 'item/reasoning/summaryTextDelta',
            params: { delta: `워커 추론 조각 ${turn}` },
          });
          await new Promise(r => setTimeout(r, 95));
          opts.onProgress?.({
            method: 'item/commandExecution/outputDelta',
            params: { delta: `워커 명령 출력 ${turn}` },
          });
          await new Promise(r => setTimeout(r, 95));
          opts.onProgress?.({
            method: 'item/agentMessage/delta',
            params: { delta: `워커 답변 조각 ${turn}` },
          });
          workerTokenSeq += 50;
          opts.onProgress?.({
            method: 'thread/tokenUsage/updated',
            params: { tokenUsage: { total: { totalTokens: workerTokenSeq } } },
          });
          if (failNextWorkerTurn) {
            failNextWorkerTurn = false;
            return { threadId: 'agy-conv-1', turnId: `agy-turn-${turn}`, status: 'failed', reason: '워커 실패 테스트' };
          }
          return { threadId: 'agy-conv-1', turnId: `agy-turn-${turn}`, status: 'completed', finalText: `워커 결과 ${turn}` };
        },
        async close() {},
      };
    },
  });

  const srv = await startGuiServer({ manager, appVersion: '1.5.0' });
  const authHeaders = { 'x-hcom-token': srv.token, 'content-type': 'application/json' };
  let winHidden: ReturnType<typeof startSseReader> | undefined;
  let winVisible: ReturnType<typeof startSseReader> | undefined;

  try {
    const reg = await fetch(`${srv.baseUrl}/api/projects`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ folderPath: projDir, name: 'SSE-Min' }),
    });
    assert.equal(reg.status, 201);
    const snap = (await reg.json()) as { snapshot: { project: { projectId: string }; workers: Array<{ workerId: string }> } };
    const projectId = snap.snapshot.project.projectId;
    const workerId = snap.snapshot.workers[0]!.workerId;

    // 잘못된 visibility 요청은 400
    const badVis = await fetch(`${srv.baseUrl}/api/projects/${projectId}/events/visibility`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ streamId: '', hidden: 'invalid' }),
    });
    assert.equal(badVis.status, 400);

    winHidden = startSseReader(
      `${srv.baseUrl}/api/projects/${projectId}/events?afterSeq=0&streamId=win-hidden&minimized=1`,
      authHeaders,
    );
    winVisible = startSseReader(
      `${srv.baseUrl}/api/projects/${projectId}/events?afterSeq=0&streamId=win-visible&minimized=0`,
      authHeaders,
    );
    await Promise.all([winHidden.opened, winVisible.opened]);

    // 1. 창 A 최소화 상태에서 요청 실행
    const r1 = await fetch(`${srv.baseUrl}/api/projects/${projectId}/requests`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ requestId: 'req-min-1', prompt: 'turn 1' }),
    });
    assert.equal(r1.status, 202);

    const req1Done = (events: ParsedSseEvent[]) =>
      events.some(e => e.event === 'request.finished' && (e.data.payload as { requestId?: string }).requestId === 'req-min-1');
    const [hidden1, visible1] = await Promise.all([
      winHidden.waitFor(req1Done),
      winVisible.waitFor(req1Done),
    ]);

    // visible 창은 worker 고빈도 request.progress & worker.progress 수신
    assert.ok(visible1.some(e => e.event === 'request.progress' && isHighFreqWorkerProgress(e)), 'visible 창은 worker 고빈도 request.progress 수신');
    assert.ok(visible1.some(e => e.event === 'worker.progress' && isHighFreqWorkerProgress(e)), 'visible 창은 worker 고빈도 worker.progress 수신');

    // hidden 창은 worker 고빈도 조각 0건
    assert.equal(hidden1.filter(isHighFreqWorkerProgress).length, 0, '최소화 창은 worker 고빈도 조각을 받지 않아야 합니다');

    // hidden 창에서도 작업 상태·완료·usage.updated·codex 스트림·워커 일반 진행(command_start/message)은 유지
    assert.ok(hidden1.some(e => e.event === 'request.accepted'));
    assert.ok(hidden1.some(e => e.event === 'request.worker_working'));
    assert.ok(hidden1.some(e => e.event === 'request.finished'));
    assert.ok(hidden1.some(e => e.event === 'usage.updated' && e.data.tokenUsage));
    assert.ok(hidden1.some(e =>
      e.event === 'request.progress'
      && (e.data.entry as { source?: string; kind?: string })?.source === 'codex'
      && (e.data.entry as { kind?: string })?.kind === 'reasoning'));
    assert.ok(hidden1.some(e =>
      e.event === 'worker.progress'
      && (e.data.entry as { source?: string; kind?: string })?.source === 'worker'
      && (e.data.entry as { kind?: string })?.kind === 'command_start'));
    assert.ok(hidden1.some(e =>
      e.event === 'worker.progress'
      && (e.data.entry as { source?: string; kind?: string })?.source === 'worker'
      && (e.data.entry as { kind?: string })?.kind === 'message'));

    // 서버 기록(REST 스냅샷 및 워커 로그)은 최소화 여부와 무관하게 모두 유지
    const detailRes = await (await fetch(`${srv.baseUrl}/api/projects/${projectId}`, { headers: authHeaders })).json() as {
      progressByRequest: Record<string, ProgressLogEntry[]>;
      latestSeq: number;
    };
    const recEntries = detailRes.progressByRequest['req-min-1'] ?? [];
    assert.ok(recEntries.some(e => e.source === 'worker' && e.kind === 'reasoning'));
    assert.ok(recEntries.some(e => e.source === 'worker' && e.kind === 'answer_streaming'));
    assert.ok(recEntries.some(e => e.source === 'worker' && e.kind === 'command_output'));

    const logsRes = await (await fetch(`${srv.baseUrl}/api/projects/${projectId}/workers/${workerId}/logs?last=20`, { headers: authHeaders })).json() as {
      progress: ProgressLogEntry[];
    };
    assert.ok(logsRes.progress.some(e => e.source === 'worker' && e.kind === 'reasoning'));
    assert.ok(logsRes.progress.some(e => e.source === 'worker' && e.kind === 'answer_streaming'));

    // 2. 기존 SSE 연결·커서를 유지한 채 창 A 복원(hidden: false) → 즉시 고빈도 조각 수신 재개
    const hiddenEventCountBeforeRestore = winHidden.events.length;
    const visFalse = await fetch(`${srv.baseUrl}/api/projects/${projectId}/events/visibility`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ streamId: 'win-hidden', hidden: false, revision: 2 }),
    });
    assert.equal(visFalse.status, 200);
    assert.deepEqual(await visFalse.json(), { ok: true, active: true, hidden: false });
    const lateHidden = await fetch(`${srv.baseUrl}/api/projects/${projectId}/events/visibility`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ streamId: 'win-hidden', hidden: true, revision: 1 }),
    });
    assert.equal(lateHidden.status, 200);

    const r2 = await fetch(`${srv.baseUrl}/api/projects/${projectId}/requests`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ requestId: 'req-min-2', prompt: 'turn 2' }),
    });
    assert.equal(r2.status, 202);
    await winHidden.waitFor(events =>
      events.slice(hiddenEventCountBeforeRestore).some(e => e.event === 'request.finished' && (e.data.payload as { requestId?: string }).requestId === 'req-min-2'));
    const restoredSlice = winHidden.events.slice(hiddenEventCountBeforeRestore);
    assert.ok(restoredSlice.some(e => e.event === 'request.progress' && isHighFreqWorkerProgress(e)), '복원 후 기존 SSE에서 worker 고빈도 request.progress 재개');
    assert.ok(restoredSlice.some(e => e.event === 'worker.progress' && isHighFreqWorkerProgress(e)), '복원 후 기존 SSE에서 worker 고빈도 worker.progress 재개');

    // 3. 다시 최소화(hidden: true) 후 실패 턴 실행 → 고빈도 억제 + 실패 상태 유지 + 기존 Last-Event-ID 커서 보존 확인
    const hiddenCountBeforeFail = winHidden.events.length;
    const lastDurableBeforeFail = [...winHidden.events].reverse().find(e => e.id > 0)!.id;
    const visTrue = await fetch(`${srv.baseUrl}/api/projects/${projectId}/events/visibility`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ streamId: 'win-hidden', hidden: true, revision: 3 }),
    });
    assert.equal(visTrue.status, 200);
    failNextWorkerTurn = true;
    const r3 = await fetch(`${srv.baseUrl}/api/projects/${projectId}/workers/${workerId}/messages`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ requestId: 'req-min-fail', prompt: 'fail turn' }),
    });
    assert.equal(r3.status, 202);
    await winHidden.waitFor(events =>
      events.slice(hiddenCountBeforeFail).some(e => e.event === 'request.failed' && (e.data.payload as { requestId?: string }).requestId === 'req-min-fail'));
    const failSlice = winHidden.events.slice(hiddenCountBeforeFail);
    assert.equal(failSlice.filter(isHighFreqWorkerProgress).length, 0);
    assert.ok(failSlice.some(e => e.event === 'request.failed'));

    // 커서 기반 재연결 시 이전 이벤트 중복 없이 이후 이벤트만 재생
    const replayed = startSseReader(
      `${srv.baseUrl}/api/projects/${projectId}/events?streamId=win-cursor&minimized=1`,
      { ...authHeaders, 'last-event-id': String(lastDurableBeforeFail) },
    );
    try {
      await replayed.opened;
      const replayedEvents = await replayed.waitFor(evs => evs.some(e => e.event === 'request.failed'));
      const durable = replayedEvents.filter(e => e.id > 0);
      assert.ok(durable.every(e => e.id > lastDurableBeforeFail));
    } finally {
      replayed.close();
    }
  } finally {
    winHidden?.close();
    winVisible?.close();
    await srv.close();
    await manager.shutdownAll().catch(() => {});
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function loadAppVisibilityModule() {
  const source = readFileSync('src/web/app.ts', 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('function isStreamProgressKind(');
  const end = source.indexOf('function isSameProgressEntry(');
  const mergeEnd = source.indexOf('// 포트 간 공유되는 인증 쿠키를 쓰지 않고');
  const syncStart = source.indexOf('async function syncSseVisibility(');
  const connectEnd = source.indexOf('/* ============================================================================\n * API Actions');
  const refreshStart = source.indexOf('async function refreshActiveProject(');
  const refreshEnd = source.indexOf('async function handleLoadOlderRequests(');
  const selectStart = source.indexOf('async function selectProject(');
  const selectEnd = source.indexOf('async function loadModels(');
  assert.ok(start > 0 && end > start && mergeEnd > end && syncStart > mergeEnd && connectEnd > syncStart && refreshStart > connectEnd && refreshEnd > refreshStart && selectStart > refreshEnd && selectEnd > selectStart);

  const fetchStart = source.indexOf('async function fetchWorkerLogs(');
  const fetchEnd = source.indexOf('function patchWorkerLiveSlot(');
  assert.ok(fetchStart > 0 && fetchEnd > fetchStart);

  const visibilityStart = source.indexOf('document.addEventListener(\'visibilitychange\'');
  const visibilityEnd = source.indexOf('const toggleLeft = () => {', visibilityStart);
  assert.ok(visibilityStart > 0 && visibilityEnd > visibilityStart);

  const snippet = [
    source.slice(fetchStart, fetchEnd),
    source.slice(start, mergeEnd),
    source.slice(syncStart, connectEnd),
    source.slice(refreshStart, refreshEnd),
    source.slice(selectStart, selectEnd),
    source.slice(visibilityStart, visibilityEnd),
  ].join('\n\n');
  const js = stripTypeScriptTypes(snippet, { mode: 'transform' });

  const docListeners = new Map<string, Array<() => void>>();
  let hidden = false;
  const calls: Array<{ type: string; path: string; body?: string }> = [];
  let latestFetchLogPayload: { progress: ProgressLogEntry[]; transcript: unknown[]; terminal: unknown } = {
    progress: [],
    transcript: [],
    terminal: null,
  };
  let latestProjectPayload = (projectId: string) => ({
    snapshot: {
      project: { projectId, name: projectId, rootPath: 'C:\\p', gitCommonDir: 'C:\\p\\.git', gitCommonDirKey: 'k', hcomDir: 'h', sectionId: null, createdAt: '', updatedAt: '' },
      codex: { projectId, cwd: 'C:\\p', aiEngine: 'codex', threadId: 't1', model: null, reasoningEffort: null, permissionMode: 'workspace-write', status: 'ready', lastError: null, updatedAt: '' },
      workers: [{ workerId: 'w1', projectId, name: 'w1', aiEngine: 'agy', model: null, reasoningEffort: null, permissionMode: 'read-only', status: 'working', hcomName: 'w1', lastError: null, updatedAt: '' }],
    },
    requests: [],
    delegations: [],
    progressByRequest: {} as Record<string, ProgressLogEntry[]>,
    latestSeq: 5,
    hasMoreRequests: false,
    totalRequests: 0,
  });

  const fakeSseSources: Array<{
    url: string;
    closed: boolean;
    listeners: Map<string, Array<(e: { data: string }) => void>>;
    onopen: (() => void) | null;
    onerror: (() => void) | null;
    emit: (type: string, data: unknown) => void;
  }> = [];

  const state: Record<string, unknown> = {
    config: { baseUrl: 'http://127.0.0.1:1', token: 'tok', version: '1.5.0', dataDir: '' },
    projects: [],
    selectedProjectId: null,
    composerTarget: 'codex',
    activeDetail: null,
    eventSource: null,
    unreadCompletedProjects: new Set<string>(),
    expandedWorkers: new Set<string>(),
    expandedInlineWorkerLogs: new Set<string>(),
    workerLogs: new Map(),
    workerLatestProgress: new Map(),
    dirtyWhileHidden: false,
    dirtyRequestThinking: new Set<string>(),
    dirtyRequestGroups: new Set<string>(),
    dirtyWorkerSlots: new Set<string>(),
    refreshInFlight: false,
    refreshQueuedProjectId: null,
    activeRefreshSeq: 0,
    projectSelectionSeq: 0,
    activeSseMeta: null,
    visibilitySyncSeq: 0,
    pendingRestoreWorkerSyncProjectId: null,
    activeRefreshCapture: null,
    workerLogSeq: new Map(),
    workerLogCaptures: new Map(),
  };

  let projectHttpGate: (() => void) | null = null;
  let holdNextProjectGet = false;

  const context: Record<string, unknown> = {
    state,
    PAGE_LIMIT: 30,
    projectSseDisconnected: false,
    crypto: globalThis.crypto,
    document: {
      get hidden() { return hidden; },
      addEventListener(type: string, fn: () => void) {
        const list = docListeners.get(type) ?? [];
        list.push(fn);
        docListeners.set(type, list);
      },
    },
    closePopover() {},
    closeComposerAutocomplete() {},
    hideLedTooltip() {},
    showNotice() {},
    attachmentComposer: { render() {} },
    scrollConversationToBottom() {},
    closeSse() {
      state.activeSseMeta = null;
      const cur = state.eventSource as { close?: () => void } | null;
      cur?.close?.();
      state.eventSource = null;
    },
    createHeaderEventSource(urlOrFn: string | (() => string)) {
      const url = typeof urlOrFn === 'function' ? urlOrFn() : urlOrFn;
      const listeners = new Map<string, Array<(e: { data: string }) => void>>();
      const src = {
        url,
        closed: false,
        listeners,
        onopen: null as (() => void) | null,
        onerror: null as (() => void) | null,
        addEventListener(type: string, fn: (e: { data: string }) => void) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        close() { src.closed = true; },
        emit(type: string, data: unknown) {
          for (const fn of listeners.get(type) ?? []) {
            fn({ data: JSON.stringify(data) });
          }
        },
      };
      fakeSseSources.push(src);
      queueMicrotask(() => { if (!src.closed) src.onopen?.(); });
      return src;
    },
    patchWorkerLiveSlot() {},
    patchWorkerLogSlot() {},
    patchRequestGroup() {},
    renderAll() { calls.push({ type: 'renderAll', path: '' }); },
    renderUsage() {},
    renderSessionActivity() {},
    schedulePartialRender() {},
    scheduleProjectRefresh(pid: string) { calls.push({ type: 'scheduleProjectRefresh', path: pid }); },
    applyEventDelta(_pid: string, _delta: unknown) { return true; },
    async refreshProjectsList() {},
    async api(path: string, init?: { method?: string; body?: string }) {
      calls.push({ type: init?.method ?? 'GET', path, body: init?.body });
      if (path.endsWith('/events/visibility') || path.endsWith('/select')) {
        return { ok: true };
      }
      if (path.includes('/workers/') && path.endsWith('/logs?last=8')) {
        return latestFetchLogPayload;
      }
      const match = /^\/api\/projects\/([^?]+)/.exec(path);
      const pid = decodeURIComponent(match![1]!);
      if (holdNextProjectGet) {
        holdNextProjectGet = false;
        await new Promise<void>(resolve => { projectHttpGate = resolve; });
      }
      return latestProjectPayload(pid);
    },
  };

  vm.runInNewContext(js, context);
  return {
    state,
    calls,
    fakeSseSources,
    mergeSnapshotAndLiveProgress: context.mergeSnapshotAndLiveProgress as (
      snapshot: readonly ProgressLogEntry[],
      captured: readonly ProgressLogEntry[] | undefined,
      maxEntries: number,
      mode: 'request' | 'worker',
    ) => ProgressLogEntry[],
    handleWindowRestored: context.handleWindowRestored as () => Promise<void>,
    selectProject: context.selectProject as (projectId: string) => Promise<void>,
    setHidden(next: boolean) { hidden = next; },
    emitVisibilityChange(next: boolean) {
      hidden = next;
      for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    },
    setProjectPayload(fn: typeof latestProjectPayload) { latestProjectPayload = fn; },
    setWorkerLogPayload(p: typeof latestFetchLogPayload) { latestFetchLogPayload = p; },
    holdNextProjectGetOnce() { holdNextProjectGet = true; },
    releaseHeldProjectGet() { projectHttpGate?.(); projectHttpGate = null; },
  };
}

test('app.ts 복원 동기화는 기존 SSE 커서를 유지하고 REST+SSE 경합에서 누락·중복을 방지하며 연속 hidden/visible을 안전하게 처리한다', async () => {
  const mod = loadAppVisibilityModule();

  // 1. mergeSnapshotAndLiveProgress 단위 검증: 중복 제거·최신 델타 보존·역행 방지
  const snapEntry: ProgressLogEntry = { ts: '2026-12-14T10:00:02.000Z', source: 'worker', workerId: 'w1', kind: 'answer_streaming', summary: '둘', detail: '하나둘' };
  const olderLive: ProgressLogEntry = { ts: '2026-12-14T10:00:01.000Z', source: 'worker', workerId: 'w1', kind: 'answer_streaming', summary: '하나', detail: '하나' };
  const newerLive: ProgressLogEntry = { ts: '2026-12-14T10:00:03.000Z', source: 'worker', workerId: 'w1', kind: 'answer_streaming', summary: '셋', detail: '하나둘셋' };
  assert.deepEqual(JSON.parse(JSON.stringify(mod.mergeSnapshotAndLiveProgress([snapEntry], [olderLive, snapEntry], 200, 'request'))), [snapEntry]);
  assert.deepEqual(JSON.parse(JSON.stringify(mod.mergeSnapshotAndLiveProgress([snapEntry], [newerLive], 200, 'request'))), [newerLive]);
  assert.deepEqual(JSON.parse(JSON.stringify(mod.mergeSnapshotAndLiveProgress([snapEntry], [snapEntry, newerLive], 120, 'worker'))), [snapEntry, newerLive]);

  // 2. 프로젝트 A 선택 후 hidden -> visible 복원 시 기존 SSE 유지, visibility 선전송 후 REST 스냅샷+워커 로그 1회 동기화, 비행 중 SSE 병합
  await mod.selectProject('proj-a');
  assert.equal(mod.fakeSseSources.length, 1);
  const sseA = mod.fakeSseSources[0]!;
  assert.match(sseA.url, /minimized=0/);

  mod.calls.length = 0;
  mod.emitVisibilityChange(true);
  await Promise.resolve();

  // 연속 hidden -> visible -> hidden 중 중간 복원은 중단되고 최종 visible에서만 동기화
  mod.setHidden(false);
  const p1 = mod.handleWindowRestored();
  mod.emitVisibilityChange(true);
  await p1;
  assert.equal(mod.calls.some(c => c.type === 'GET'), false, '중간에 다시 hidden되면 REST 스냅샷을 요청하지 않는다');

  // 최종 visible 복원: REST 스냅샷 대기 중 도착한 더 최신 SSE 진행분이 롤백·중복 없이 병합되어야 함
  mod.setProjectPayload(pid => ({
    snapshot: {
      project: { projectId: pid, name: pid, rootPath: 'C:\\p', gitCommonDir: 'C:\\p\\.git', gitCommonDirKey: 'k', hcomDir: 'h', sectionId: null, createdAt: '', updatedAt: '' },
      codex: { projectId: pid, cwd: 'C:\\p', aiEngine: 'codex', threadId: 't1', model: null, reasoningEffort: null, permissionMode: 'workspace-write', status: 'ready', lastError: null, updatedAt: '' },
      workers: [{ workerId: 'w1', projectId: pid, name: 'w1', aiEngine: 'agy', model: null, reasoningEffort: null, permissionMode: 'read-only', status: 'working', hcomName: 'w1', lastError: null, updatedAt: '' }],
    },
    requests: [],
    delegations: [],
    progressByRequest: {
      'req-1': [{ ts: '2026-12-14T10:00:01.000Z', source: 'worker', workerId: 'w1', kind: 'reasoning', summary: '스냅샷 추론', detail: '스냅샷 추론' }],
    },
    latestSeq: 5,
    hasMoreRequests: false,
    totalRequests: 0,
  }));
  mod.setWorkerLogPayload({
    progress: [{ ts: '2026-12-14T10:00:01.000Z', source: 'worker', workerId: 'w1', kind: 'reasoning', summary: '워커 로그 스냅샷', detail: '워커 로그 스냅샷' }],
    transcript: [],
    terminal: null,
  });

  mod.calls.length = 0;
  mod.holdNextProjectGetOnce();
  mod.setHidden(false);
  const restorePromise = mod.handleWindowRestored();
  // visibility POST 완료 후 GET 대기 중 최신 SSE 도착 시뮬레이션
  await new Promise(r => setTimeout(r, 10));
  sseA.emit('request.progress', {
    projectId: 'proj-a',
    requestId: 'req-1',
    entry: { ts: '2026-12-14T10:00:05.000Z', source: 'worker', workerId: 'w1', kind: 'reasoning', summary: '최신 SSE 추론', detail: '최신 SSE 추론' },
  });
  mod.releaseHeldProjectGet();
  await restorePromise;

  assert.equal(sseA.closed, false, '복원 시 기존 SSE 연결과 커서를 닫지 않고 유지해야 합니다');
  assert.equal(mod.fakeSseSources.length, 1, '복원 시 새 SSE 연결을 열지 않아야 합니다');
  const getProjectIdx = mod.calls.findIndex(c => c.type === 'GET' && c.path.startsWith('/api/projects/proj-a?'));
  const visPostIdx = mod.calls.findIndex(c => c.type === 'POST' && c.path === '/api/projects/proj-a/events/visibility');
  const workerLogIdx = mod.calls.findIndex(c => c.type === 'GET' && c.path.includes('/workers/w1/logs'));
  assert.ok(visPostIdx >= 0 && getProjectIdx > visPostIdx && workerLogIdx > getProjectIdx, 'visibility=false → REST 스냅샷 → 워커 로그 순서 1회 동기화');
  const mergedReqProgress = (mod.state.activeDetail as { progressByRequest: Record<string, ProgressLogEntry[]> }).progressByRequest['req-1']!;
  assert.equal(mergedReqProgress.length, 1);
  assert.equal(mergedReqProgress[0]!.summary, '최신 SSE 추론');

  // 3. 프로젝트 전환 시 기존 SSE 교체 및 새 프로젝트 워커 로그 동기화
  mod.calls.length = 0;
  await mod.selectProject('proj-b');
  assert.equal(sseA.closed, true);
  assert.equal(mod.fakeSseSources.length, 2);
  assert.ok(mod.calls.some(c => c.type === 'GET' && c.path.includes('/api/projects/proj-b/workers/w1/logs')));
});
