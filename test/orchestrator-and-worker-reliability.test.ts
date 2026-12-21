import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CodexSession, type SessionOptions, type ToolOutput, type TurnResult } from '../src/codex/index.ts';
import type { ActiveParticipant, HcomEvent, Participant, ProjectScope, Receipt, TerminalState, WorkerBinding, WorkerLaunch } from '../src/hcom/index.ts';
import { ProjectManager, type CodexClient, type HcomClient } from '../src/runtime/index.ts';

function initTempGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore', windowsHide: true });
  writeFileSync(join(dir, 'README.md'), '# test\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore', windowsHide: true });
}

test('오케스트레이터 세션 생성 시 developerInstructions가 오케스트레이터에만 하달되고 검수 턴에 실제 변경 파일이 포함된다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-orch-inst-'));
  const dataDir = join(root, 'data');
  const repoDir = join(root, 'repo');
  initTempGitRepo(repoDir);

  let capturedSessionOptions: SessionOptions | undefined;
  let capturedReviewOutput = '';
  let capturedFirstPrompt = '';
  let eventSeq = 100;
  let onEventCb: ((ev: HcomEvent) => void) | undefined;
  const workerLaunchOpts: unknown[] = [];

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    pollIntervalMs: 30,
    createHcom: (scope: ProjectScope): HcomClient => {
      const live = new Set<string>();
      return {
        scope,
        async initialize() {},
        async startCodex(threadId: string): Promise<Participant> {
          return { projectId: scope.projectId, name: 'orch1', sessionId: threadId, tool: 'adhoc', status: 'listening' };
        },
        async stopCodex() {},
        async launchWorker(opts): Promise<WorkerLaunch> {
          workerLaunchOpts.push(opts);
          live.add('w1');
          return { name: 'w1', batchId: 'b1', readiness: 'ready' };
        },
        async resumeWorker(binding, opts): Promise<WorkerLaunch> {
          workerLaunchOpts.push(opts);
          live.add(binding.name);
          return { name: binding.name, batchId: 'b2', readiness: 'ready' };
        },
        async probeWorker(name, expectedCwd): Promise<WorkerBinding> {
          return {
            projectId: scope.projectId,
            name,
            sessionId: 'conv-w1',
            status: 'listening',
            tool: 'antigravity',
            directory: expectedCwd ?? scope.cwd,
            hooksBound: true,
            processBound: true,
            evidence: 'hcom-managed-binding',
          };
        },
        async verifyResumedWorker(worker) { return worker; },
        async stopWorker(worker) { live.delete(worker.name); },
        async stopWorkerByName(name) { live.delete(name); },
        async stopLaunch(launch) { live.delete(launch.name); },
        async listParticipants(): Promise<ActiveParticipant[]> {
          return [...live].map(name => ({
            projectId: scope.projectId,
            name,
            baseName: name,
            tool: 'antigravity',
            status: 'listening',
            sessionId: 'conv-w1',
            directory: scope.cwd,
            hooksBound: true,
            processBound: true,
          }));
        },
        async getStoppedWorker() { return undefined; },
        async settleWorker() { return true; },
        async readTerminal(): Promise<TerminalState> { return { ready: true, promptEmpty: true, inputText: '', lines: ['>'] }; },
        async send(sender, target): Promise<Receipt> {
          const id = ++eventSeq;
          // 워커가 실제 파일을 수정한 뒤 회신하는 상황을 시뮬레이션
          writeFileSync(join(repoDir, 'board.py'), 'print("ok")\n', 'utf8');
          setTimeout(() => {
            onEventCb?.({
              projectId: scope.projectId,
              id: ++eventSeq,
              type: 'message',
              instance: target.name,
              data: {
                from: target.name,
                sender_kind: 'instance',
                scope: 'mentions',
                delivered_to: [sender.name],
                reply_to: String(id),
                intent: 'inform',
                text: 'board.py 구현 완료',
              },
            });
          }, 20);
          return { eventId: id, deliveredTo: [target.name] };
        },
        follow(_afterId, onEvent) {
          onEventCb = onEvent;
          return async () => { onEventCb = undefined; };
        },
      };
    },
    createCodex: async (opts: SessionOptions): Promise<CodexClient> => {
      capturedSessionOptions = opts;
      return {
        isAlive: () => true,
        async startThread() { return 'th-orch-1'; },
        async resumeThread(id) { return id; },
        async runTurn(input: { text: string } | { toolOutput: ToolOutput }): Promise<TurnResult> {
          if ('text' in input) {
            capturedFirstPrompt = input.text;
            const listRes = await opts.onToolCall!({ callId: 'c1', tool: 'list_workers', arguments: {} });
            const workers = JSON.parse(listRes.contentItems[0]!.text) as Array<{ workerId: string }>;
            await opts.onToolCall!({
              callId: 'c2',
              tool: 'delegate_work',
              arguments: { workerId: workers[0]!.workerId, task: 'board.py 작성' },
            });
            return { threadId: 'th-orch-1', turnId: 't1', status: 'completed' };
          }
          capturedReviewOutput = input.toolOutput.output;
          return { threadId: 'th-orch-1', turnId: 't2', status: 'completed', finalText: '검수 및 통합 완료' };
        },
        async close() {},
      };
    },
  });

  try {
    const snap = manager.registerProject(repoDir, { name: 'OrchSpecProj' });
    const req = await manager.submitRequest(snap.project.projectId, 'req-orch-1', '간단 게시판 만들어줘');
    assert.equal(req.status, 'completed');
    assert.ok(capturedFirstPrompt.endsWith('간단 게시판 만들어줘'));
    assert.equal(req.prompt, '간단 게시판 만들어줘');
    assert.ok(capturedSessionOptions?.developerInstructions);
    assert.match(capturedSessionOptions.developerInstructions, /최종 책임 오케스트레이터/);
    assert.match(capturedSessionOptions.developerInstructions, /OrchSpecProj/);
    assert.match(capturedSessionOptions.developerInstructions, /직접 검수·통합·검증/);
    // 워커 런치 옵션에는 오케스트레이터 지침이 섞이지 않는다.
    assert.equal(JSON.stringify(workerLaunchOpts).includes('최종 책임 오케스트레이터'), false);
    // 검수 턴 입력에는 실제 작업트리 변경 파일(board.py)이 첨부된다.
    assert.match(capturedReviewOutput, /\[현재 작업트리 실제 변경 파일\]/);
    assert.match(capturedReviewOutput, /board\.py/);
  } finally {
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('CodexSession은 thread/start 및 thread/resume에 developerInstructions를 JSON-RPC로 전달한다', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hcom-codex-devinst-'));
  const scriptPath = join(dir, 'fake-codex-server.mjs');
  const logPath = join(dir, 'rpc-log.jsonl');
  writeFileSync(scriptPath, `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(m) + '\\n');
  if (m.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: m.id, result: { userAgent: 'fake' } }) + '\\n');
  } else if (m.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ id: m.id, result: { thread: { id: 'th-dev-1' } } }) + '\\n');
  } else if (m.method === 'thread/resume') {
    process.stdout.write(JSON.stringify({ id: m.id, result: { thread: { id: m.params.threadId } } }) + '\\n');
  }
});
`, 'utf8');

  try {
    const s1 = await CodexSession.connect({
      command: process.execPath,
      args: [scriptPath],
      cwd: dir,
      env: process.env,
      developerInstructions: 'ORCH_RULE_START',
    });
    const tid = await s1.startThread();
    assert.equal(tid, 'th-dev-1');
    await s1.close();

    const s2 = await CodexSession.connect({
      command: process.execPath,
      args: [scriptPath],
      cwd: dir,
      env: process.env,
      developerInstructions: 'ORCH_RULE_RESUME',
    });
    const resumed = await s2.resumeThread('th-dev-1');
    assert.equal(resumed, 'th-dev-1');
    await s2.close();

    const entries = readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { method: string; params?: Record<string, unknown> });
    const startReq = entries.find(e => e.method === 'thread/start');
    const resumeReq = entries.find(e => e.method === 'thread/resume');
    assert.equal(startReq?.params?.developerInstructions, 'ORCH_RULE_START');
    assert.equal(resumeReq?.params?.developerInstructions, 'ORCH_RULE_RESUME');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('전송 전 ready=false로 굳은 기존 워커는 대화 ID를 유지한 채 자동 재시작된 뒤 정상 회신한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-frozen-presend-'));
  const dataDir = join(root, 'data');
  const projDir = join(root, 'proj');
  mkdirSync(projDir, { recursive: true });

  let frozen = true;
  let resumeCalls = 0;
  let stopCalls = 0;
  let seq = 10;
  let onEventCb: ((ev: HcomEvent) => void) | undefined;
  const live = new Set<string>(['zori']);
  const stopped = new Map<string, { name: string; sessionId: string; tool: string; directory: string }>();

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    pollIntervalMs: 30,
    createHcom: (scope: ProjectScope): HcomClient => ({
      scope,
      async initialize() {},
      async startCodex(threadId) {
        return { projectId: scope.projectId, name: 'orch', sessionId: threadId, tool: 'adhoc', status: 'listening' };
      },
      async stopCodex() {},
      async launchWorker() {
        live.add('zori');
        return { name: 'zori', batchId: 'b1', readiness: 'ready' };
      },
      async resumeWorker(binding) {
        resumeCalls++;
        assert.equal(binding.sessionId, 'conv-zori-keep');
        frozen = false;
        live.add(binding.name);
        stopped.delete(binding.name);
        return { name: binding.name, batchId: 'b2', readiness: 'ready' };
      },
      async probeWorker(name, expectedCwd) {
        return {
          projectId: scope.projectId,
          name,
          sessionId: 'conv-zori-keep',
          status: 'listening',
          tool: 'antigravity',
          directory: expectedCwd ?? scope.cwd,
          hooksBound: true,
          processBound: true,
          evidence: 'hcom-managed-binding',
        };
      },
      async verifyResumedWorker(w) { return w; },
      async stopWorker(w) {
        stopCalls++;
        live.delete(w.name);
        stopped.set(w.name, { name: w.name, sessionId: w.sessionId, tool: w.tool, directory: w.directory });
      },
      async stopWorkerByName(name) {
        stopCalls++;
        live.delete(name);
        stopped.set(name, { name, sessionId: 'conv-zori-keep', tool: 'antigravity', directory: scope.cwd });
      },
      async stopLaunch(l) { live.delete(l.name); },
      async listParticipants(): Promise<ActiveParticipant[]> {
        return [...live].map(name => ({
          projectId: scope.projectId,
          name,
          baseName: name,
          tool: 'antigravity',
          status: 'listening',
          sessionId: 'conv-zori-keep',
          directory: scope.cwd,
          hooksBound: true,
          processBound: true,
        }));
      },
      async getStoppedWorker(name) {
        const s = stopped.get(name);
        return s ? { projectId: scope.projectId, ...s } : undefined;
      },
      async settleWorker() { return true; },
      async readTerminal(): Promise<TerminalState> {
        return frozen
          ? { ready: false, promptEmpty: null, inputText: null, lines: ['old stale output without prompt'] }
          : { ready: true, promptEmpty: true, inputText: '', lines: ['>'] };
      },
      async send(sender, target): Promise<Receipt> {
        const id = ++seq;
        assert.equal(frozen, false, '굳은 워커가 재시작된 뒤에만 전송되어야 합니다');
        setTimeout(() => {
          onEventCb?.({
            projectId: scope.projectId,
            id: ++seq,
            type: 'message',
            instance: target.name,
            data: {
              from: target.name,
              sender_kind: 'instance',
              scope: 'mentions',
              delivered_to: [sender.name],
              reply_to: String(id),
              intent: 'inform',
              text: '복구 후 정상 회신',
            },
          });
        }, 20);
        return { eventId: id, deliveredTo: [target.name] };
      },
      follow(_afterId, onEvent) {
        onEventCb = onEvent;
        return async () => { onEventCb = undefined; };
      },
    }),
    createCodex: async (): Promise<CodexClient> => ({
      isAlive: () => true,
      async startThread() { return 'th-1'; },
      async resumeThread(id) { return id; },
      async runTurn() { return { threadId: 'th-1', turnId: 't1', status: 'completed', finalText: 'ok' }; },
      async close() {},
    }),
  });

  try {
    const snap = manager.registerProject(projDir, { name: 'FrozenPreSendProj' });
    const pid = snap.project.projectId;
    const wid = snap.workers[0]!.workerId;
    // 이전 세션에서 이어진(reconciled) 워커 상태 시뮬레이션
    manager.store.updateWorker(pid, wid, {
      hcomName: 'zori',
      conversationId: 'conv-zori-keep',
      status: 'ready',
    });

    const { request } = await manager.sendDirectWorkerMessage(pid, wid, 'req-frozen-1', '작업 실행해줘');
    assert.equal(request.status, 'completed');
    assert.equal(request.finalText, '복구 후 정상 회신');
    assert.equal(stopCalls, 1);
    assert.equal(resumeCalls, 1);
    assert.equal(manager.store.getWorker(pid, wid)?.conversationId, 'conv-zori-keep');
  } finally {
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('전송 후 listening에 고착된 워커는 3분 대기 대신 자동 재시작·1회 재전송으로 복구된다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-frozen-postsend-'));
  const dataDir = join(root, 'data');
  const projDir = join(root, 'proj');
  mkdirSync(projDir, { recursive: true });

  let sendCount = 0;
  let resumeCalls = 0;
  let seq = 50;
  let onEventCb: ((ev: HcomEvent) => void) | undefined;
  const live = new Set<string>();
  const stopped = new Map<string, { name: string; sessionId: string; tool: string; directory: string }>();

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    replyTimeoutMs: 10_000,
    workerStallRecoveryMs: 140,
    pollIntervalMs: 30,
    createHcom: (scope: ProjectScope): HcomClient => ({
      scope,
      async initialize() {},
      async startCodex(threadId) {
        return { projectId: scope.projectId, name: 'orch', sessionId: threadId, tool: 'adhoc', status: 'listening' };
      },
      async stopCodex() {},
      async launchWorker() {
        live.add('w-stall');
        return { name: 'w-stall', batchId: 'b1', readiness: 'ready' };
      },
      async resumeWorker(binding) {
        resumeCalls++;
        live.add(binding.name);
        stopped.delete(binding.name);
        return { name: binding.name, batchId: 'b2', readiness: 'ready' };
      },
      async probeWorker(name, expectedCwd) {
        return {
          projectId: scope.projectId,
          name,
          sessionId: 'conv-stall-1',
          status: 'listening',
          tool: 'antigravity',
          directory: expectedCwd ?? scope.cwd,
          hooksBound: true,
          processBound: true,
          evidence: 'hcom-managed-binding',
        };
      },
      async verifyResumedWorker(w) { return w; },
      async stopWorker(w) {
        live.delete(w.name);
        stopped.set(w.name, { name: w.name, sessionId: w.sessionId, tool: w.tool, directory: w.directory });
      },
      async stopWorkerByName(name) {
        live.delete(name);
        stopped.set(name, { name, sessionId: 'conv-stall-1', tool: 'antigravity', directory: scope.cwd });
      },
      async stopLaunch(l) { live.delete(l.name); },
      async listParticipants(): Promise<ActiveParticipant[]> {
        return [...live].map(name => ({
          projectId: scope.projectId,
          name,
          baseName: name,
          tool: 'antigravity',
          status: 'listening',
          sessionId: 'conv-stall-1',
          directory: scope.cwd,
          hooksBound: true,
          processBound: true,
        }));
      },
      async getStoppedWorker(name) {
        const s = stopped.get(name);
        return s ? { projectId: scope.projectId, ...s } : undefined;
      },
      async settleWorker() { return true; },
      async readTerminal(): Promise<TerminalState> {
        return { ready: true, promptEmpty: true, inputText: '', lines: ['>'] };
      },
      async send(sender, target): Promise<Receipt> {
        sendCount++;
        const id = ++seq;
        // 1차 전송은 listening 고착(회신 없음), 자동 재시작 후 2차 전송에서 정상 회신
        if (sendCount >= 2) {
          setTimeout(() => {
            onEventCb?.({
              projectId: scope.projectId,
              id: ++seq,
              type: 'message',
              instance: target.name,
              data: {
                from: target.name,
                sender_kind: 'instance',
                scope: 'mentions',
                delivered_to: [sender.name],
                reply_to: String(id),
                intent: 'inform',
                text: '재전송 후 정상 완료',
              },
            });
          }, 20);
        }
        return { eventId: id, deliveredTo: [target.name] };
      },
      follow(_afterId, onEvent) {
        onEventCb = onEvent;
        return async () => { onEventCb = undefined; };
      },
    }),
    createCodex: async (): Promise<CodexClient> => ({
      isAlive: () => true,
      async startThread() { return 'th-1'; },
      async resumeThread(id) { return id; },
      async runTurn() { return { threadId: 'th-1', turnId: 't1', status: 'completed', finalText: 'ok' }; },
      async close() {},
    }),
  });

  try {
    const snap = manager.registerProject(projDir, { name: 'StallRecoveryProj' });
    const pid = snap.project.projectId;
    const wid = snap.workers[0]!.workerId;
    await manager.startWorker(pid, wid);

    const startedAt = Date.now();
    const { request } = await manager.sendDirectWorkerMessage(pid, wid, 'req-stall-1', '테스트 실행');
    const elapsedMs = Date.now() - startedAt;

    assert.equal(request.status, 'completed');
    assert.equal(request.finalText, '재전송 후 정상 완료');
    const delegation = manager.store.listDelegations(pid, 'req-stall-1')[0]!;
    assert.equal(delegation.requestEventId, delegation.replyEventId! - 1);
    assert.equal(sendCount, 2);
    assert.equal(resumeCalls, 1);
    assert.ok(elapsedMs < 3000, `빠르게 자동 복구되어야 합니다 (실제: ${elapsedMs}ms)`);
  } finally {
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('프로젝트 삭제 시 런타임 미활성 상태에서도 워커·오케스트레이터 hcom 세션과 격리 디렉터리가 모두 정리된다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-delete-cleanup-'));
  const dataDir = join(root, 'data');
  const projDir = join(root, 'user-project');
  mkdirSync(projDir, { recursive: true });
  writeFileSync(join(projDir, 'keep.txt'), 'user-file', 'utf8');

  const stoppedWorkers: string[] = [];
  const stoppedCodex: string[] = [];
  let strayParticipants: ActiveParticipant[] = [];

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    createHcom: (scope: ProjectScope): HcomClient => ({
      scope,
      async initialize() {},
      async startCodex(threadId) {
        return { projectId: scope.projectId, name: 'orch-live', sessionId: threadId, tool: 'adhoc', status: 'listening' };
      },
      async stopCodex(p) {
        stoppedCodex.push(p.name);
        strayParticipants = strayParticipants.filter(x => x.name !== p.name);
      },
      async launchWorker() { return { name: 'w1', batchId: 'b1', readiness: 'ready' }; },
      async resumeWorker(w) { return { name: w.name, batchId: 'b2', readiness: 'ready' }; },
      async probeWorker(name, expectedCwd) {
        return {
          projectId: scope.projectId,
          name,
          sessionId: `conv-${name}`,
          status: 'listening',
          tool: 'antigravity',
          directory: expectedCwd ?? scope.cwd,
          hooksBound: true,
          processBound: true,
          evidence: 'hcom-managed-binding',
        };
      },
      async verifyResumedWorker(w) { return w; },
      async stopWorker(w) {
        stoppedWorkers.push(w.name);
        strayParticipants = strayParticipants.filter(x => x.name !== w.name);
      },
      async stopWorkerByName(name) {
        stoppedWorkers.push(name);
        strayParticipants = strayParticipants.filter(x => x.name !== name);
      },
      async stopLaunch(l) { stoppedWorkers.push(l.name); },
      async listParticipants() { return [...strayParticipants]; },
      async getStoppedWorker() { return undefined; },
      async settleWorker() { return true; },
      async readTerminal() { return { ready: true, promptEmpty: true, inputText: '', lines: ['>'] }; },
      async send() { return { eventId: 1, deliveredTo: [] }; },
      follow() { return async () => {}; },
    }),
    createCodex: async (): Promise<CodexClient> => ({
      isAlive: () => true,
      async startThread() { return 'th-del'; },
      async resumeThread(id) { return id; },
      async runTurn() { return { threadId: 'th-del', turnId: 't1', status: 'completed', finalText: 'ok' }; },
      async close() {},
    }),
  });

  try {
    const snap = manager.registerProject(projDir, { name: 'DeleteMeProj' });
    const pid = snap.project.projectId;
    const wid = snap.workers[0]!.workerId;
    const hcomDir = snap.project.hcomDir;
    const isolatedProjectDir = join(dataDir, 'projects', pid);

    // 앱 재시작 직후(메모리 runtime 없음)에 기존 워커 + 오케스트레이터 + 잔류 참가자 + 격리 hcomDir이 남아 있는 상황 시뮬레이션
    mkdirSync(hcomDir, { recursive: true });
    writeFileSync(join(hcomDir, 'hcom.db'), 'fake-db', 'utf8');
    manager.store.updateWorker(pid, wid, { hcomName: 'zori', conversationId: 'conv-zori', status: 'ready' });
    manager.store.updateCodexSession(pid, { hcomName: 'orch-live', threadId: 'th-del', status: 'ready' });
    strayParticipants = [
      {
        projectId: pid, name: 'zori', baseName: 'zori', tool: 'antigravity', status: 'listening',
        sessionId: 'conv-zori', directory: projDir, hooksBound: true, processBound: true,
      },
      {
        projectId: pid, name: 'orphan-worker', baseName: 'orphan-worker', tool: 'antigravity', status: 'listening',
        sessionId: 'conv-orphan', directory: projDir, hooksBound: true, processBound: true,
      },
    ];

    const res = await manager.deleteProject(pid);
    assert.equal(res.deletedProjectId, pid);
    assert.ok(stoppedWorkers.includes('zori'));
    assert.ok(stoppedWorkers.includes('orphan-worker'));
    assert.ok(stoppedCodex.includes('orch-live'));
    assert.equal(strayParticipants.length, 0);
    assert.equal(manager.store.getProject(pid), undefined);
    // 격리 hcom 디렉터리는 삭제되고, 사용자 실제 프로젝트 폴더는 안전하게 보존되어야 한다.
    assert.equal(existsSync(isolatedProjectDir), false);
    assert.equal(existsSync(join(projDir, 'keep.txt')), true);
  } finally {
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('계정 한도 조회는 시작·60초 간격·수동 새로고침에서만 호출된다', () => {
  const appSrc = readFileSync(join(process.cwd(), 'src', 'web', 'app.ts'), 'utf8');
  assert.match(appSrc, /void loadUsage\(\);\s*window\.setInterval\(\(\) => \{ void loadUsage\(\); \}, 60_000\);/);
  assert.match(appSrc, /'refreshUsageBtn'\)\.addEventListener\('click', \(\) => \{ void loadUsage\(true\); \}\)/);
  assert.equal((appSrc.match(/\bloadUsage\(/g) ?? []).length, 4);
});
