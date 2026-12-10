import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AgyOrchestratorOptions } from '../src/agy/index.ts';
import type { SessionOptions, ToolOutput, TurnResult } from '../src/codex/index.ts';
import type { ProjectScope } from '../src/hcom/index.ts';
import { ProjectManager, type CodexClient, type HcomClient } from '../src/runtime/index.ts';

function makeUnusedHcom(scope: ProjectScope, counters: { launch: number; send: number }): HcomClient {
  return {
    scope,
    async initialize() {},
    async startCodex(t) { return { projectId: scope.projectId, name: 'orch', sessionId: t, tool: 'adhoc', status: 'listening' }; },
    async stopCodex() {},
    async launchWorker() { counters.launch++; throw new Error('native agy 모드에서는 hcom.launchWorker가 호출되면 안 됩니다.'); },
    async resumeWorker() { counters.launch++; throw new Error('native agy 모드에서는 hcom.resumeWorker가 호출되면 안 됩니다.'); },
    async probeWorker() { throw new Error('unused'); },
    async verifyResumedWorker(w) { return w; },
    async stopWorker() {},
    async stopWorkerByName() {},
    async stopLaunch() {},
    async listParticipants() { return []; },
    async getStoppedWorker() { return undefined; },
    async settleWorker() { return true; },
    async readTerminal() { return { ready: true, promptEmpty: true, inputText: '', lines: [] }; },
    async send() { counters.send++; throw new Error('native agy 모드에서는 hcom.send가 호출되면 안 됩니다.'); },
    follow() { return async () => {}; },
  };
}

test('워커 직접 대화의 사용량 소진은 해당 워커에만 기록하고 메인 세션 오류는 보존한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-worker-quota-'));
  const folder = join(root, 'project');
  mkdirSync(folder);
  const error = 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"short_error":"Individual quota reached"}';
  const manager = new ProjectManager({
    dataDir: join(root, 'data'), codexCommand: 'unused', agyWorkerMode: 'native',
    createHcom: scope => makeUnusedHcom(scope, { launch: 0, send: 0 }),
    createAgyOrchestrator: async () => ({
      isAlive: () => true,
      async startThread() { return 'agy-pending-quota'; },
      async resumeThread(id) { return id; },
      async runTurn() { return { threadId: 'agy-pending-quota', turnId: 'quota', status: 'failed', reason: error }; },
      async close() {},
    }),
  });
  try {
    const snapshot = manager.registerProject(folder);
    const projectId = snapshot.project.projectId;
    manager.store.updateCodexSession(projectId, { lastError: '기존 메인 오류' });
    const workerId = snapshot.workers[0]!.workerId;
    const { request } = await manager.sendDirectWorkerMessage(projectId, workerId, 'quota-direct', 'hello');
    assert.equal(request.status, 'failed');
    assert.equal(request.mode, 'direct_worker');
    assert.equal(request.targetWorkerId, workerId);
    assert.equal(request.error, error);
    assert.equal(manager.store.getWorker(projectId, workerId)?.lastError, error);
    assert.equal(manager.store.getWorker(projectId, workerId)?.status, 'error');
    assert.equal(manager.store.getCodexSession(projectId)?.lastError, '기존 메인 오류');
  } finally {
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('native agy 워커는 hcom PTY 없이 stream-json으로 직접 대화·병렬 위임·세션 재개·종료를 수행한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-native-agy-worker-'));
  const dataDir = join(root, 'data');
  const projDir = join(root, 'proj');
  mkdirSync(projDir, { recursive: true });

  const hcomCounters = { launch: 0, send: 0 };
  let agySeq = 0;
  let closedAgyCount = 0;
  const resumedConvIds: string[] = [];

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    agyWorkerMode: 'native',
    createHcom: scope => makeUnusedHcom(scope, hcomCounters),
    createAgyOrchestrator: async (opts: AgyOrchestratorOptions): Promise<CodexClient> => {
      const id = ++agySeq;
      let convId = `agy-conv-${id}`;
      let alive = true;
      return {
        isAlive: () => alive,
        async startThread() { return `agy-pending-${id}`; },
        async resumeThread(existingId: string) {
          convId = existingId;
          resumedConvIds.push(existingId);
          return existingId;
        },
        async runTurn(input: { text: string } | { toolOutput: ToolOutput }): Promise<TurnResult> {
          const text = 'text' in input ? input.text : input.toolOutput.output;
          opts.onProgress?.({
            method: 'item/started',
            params: { item: { type: 'commandExecution', command: 'echo hello' } },
          });
          return {
            threadId: convId,
            turnId: `turn-${id}`,
            status: 'completed',
            finalText: `native-agy-reply:${text.slice(0, 40)}`,
          };
        },
        async close() {
          if (alive) {
            alive = false;
            closedAgyCount++;
          }
        },
      };
    },
    createCodex: async (opts: SessionOptions): Promise<CodexClient> => ({
      isAlive: () => true,
      async startThread() { return 'th-orch'; },
      async resumeThread(id) { return id; },
      async runTurn(input: { text: string } | { toolOutput: ToolOutput }): Promise<TurnResult> {
        if ('text' in input) {
          const listRes = await opts.onToolCall!({ callId: 'c0', tool: 'list_workers', arguments: {} });
          const workers = JSON.parse(listRes.contentItems[0]!.text) as Array<{ workerId: string; name: string }>;
          await Promise.all(workers.map((w, idx) => opts.onToolCall!({
            callId: `c-${idx + 1}`,
            tool: 'delegate_work',
            arguments: { workerId: w.workerId, task: `${w.name} 작업 수행` },
          })));
          return { threadId: 'th-orch', turnId: 't1', status: 'completed' };
        }
        return { threadId: 'th-orch', turnId: 't2', status: 'completed', finalText: `통합 완료:\n${input.toolOutput.output}` };
      },
      async close() {},
    }),
  });

  try {
    const snap = manager.registerProject(projDir, { name: 'NativeAgyProj', defaultWorkerName: 'UI/UX' });
    const pid = snap.project.projectId;
    const w1 = snap.workers[0]!;
    const w2 = await manager.addWorker(pid, { name: '백엔드', requestKey: 'be-1', aiEngine: 'agy', start: false });

    // 1. 직접 대화: hcom PTY 호출 0회, conversationId 저장 + 진행 로그 기록
    const direct1 = await manager.sendDirectWorkerMessage(pid, w1.workerId, 'req-d1', '안녕하세요 워커');
    assert.equal(direct1.request.status, 'completed');
    assert.equal(direct1.request.finalText, 'native-agy-reply:안녕하세요 워커');
    assert.equal(hcomCounters.launch, 0);
    assert.equal(hcomCounters.send, 0);

    const w1After = manager.store.getWorker(pid, w1.workerId)!;
    assert.equal(w1After.conversationId, 'agy-conv-1');
    const logs = await manager.getWorkerLogs(pid, w1.workerId);
    assert.ok(logs.progress.some(p => p.kind === 'command_start' || p.kind === 'command_done'));

    // 2. 워커 정지 후 재개 시 저장된 conversationId로 resumeThread 호출
    await manager.stopWorker(pid, w1.workerId);
    assert.equal(closedAgyCount, 1);

    // 3. 오케스트레이터 병렬 위임 (UI/UX + 백엔드 2개 동시 실행)
    const orchReq = await manager.submitRequest(pid, 'req-orch-1', '둘 다 작업해줘');
    assert.equal(orchReq.status, 'completed');
    assert.match(orchReq.finalText ?? '', /native-agy-reply:UI\/UX 작업 수행/);
    assert.match(orchReq.finalText ?? '', /native-agy-reply:백엔드 작업 수행/);
    assert.ok(resumedConvIds.includes('agy-conv-1'));
    assert.equal(hcomCounters.launch, 0);
    assert.equal(hcomCounters.send, 0);
  } finally {
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});
