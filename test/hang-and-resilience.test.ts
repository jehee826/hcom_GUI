import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CodexSession } from '../src/codex/index.ts';
import type { ActiveParticipant, HcomEvent, Participant, ProjectScope, Receipt, WorkerBinding, WorkerLaunch } from '../src/hcom/index.ts';
import { ProjectManager, type HcomClient } from '../src/runtime/index.ts';
import { startGuiServer } from '../src/server/index.ts';

interface ControllableHcom {
  client: HcomClient;
  emit: (event: Omit<HcomEvent, 'projectId'>) => void;
  failFollow: (error: Error) => void;
  getFollowCount: () => number;
  getStartCodexCount: () => number;
  setLiveWorkers: (names: string[]) => void;
  setFailSendCount: (n: number) => void;
}

function createControllableHcom(scope: ProjectScope, opts?: { slowLaunchMs?: number }): ControllableHcom {
  let seq = 10;
  let followCount = 0;
  let startCodexCount = 0;
  let failSendRemaining = 0;
  let liveWorkerNames = new Set<string>();
  const stoppedWorkers = new Map<string, { name: string; sessionId: string; tool: string; directory: string }>();
  let currentOnEvent: ((ev: HcomEvent) => void) | undefined;
  let currentOnError: ((err: Error) => void) | undefined;

  const client: HcomClient = {
    scope,
    async initialize() {},
    async startCodex(threadId: string): Promise<Participant> {
      startCodexCount++;
      return { projectId: scope.projectId, name: `orch${startCodexCount}`, sessionId: threadId, tool: 'adhoc', status: 'listening' };
    },
    async stopCodex() {},
    async launchWorker(): Promise<WorkerLaunch> {
      if (opts?.slowLaunchMs) await new Promise(r => setTimeout(r, opts.slowLaunchMs));
      const name = 'w1';
      liveWorkerNames.add(name);
      return { name, batchId: 'b1', readiness: 'ready' };
    },
    async resumeWorker(binding: WorkerBinding): Promise<WorkerLaunch> {
      if (opts?.slowLaunchMs) await new Promise(r => setTimeout(r, opts.slowLaunchMs));
      liveWorkerNames.add(binding.name);
      return { name: binding.name, batchId: 'b2', readiness: 'ready' };
    },
    async probeWorker(name: string, expectedCwd?: string): Promise<WorkerBinding> {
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
    async verifyResumedWorker(worker: WorkerBinding) { return worker; },
    async stopWorker(worker: WorkerBinding) {
      liveWorkerNames.delete(worker.name);
      stoppedWorkers.set(worker.name, { name: worker.name, sessionId: worker.sessionId, tool: worker.tool, directory: worker.directory });
    },
    async stopWorkerByName(name: string) {
      liveWorkerNames.delete(name);
      stoppedWorkers.set(name, { name, sessionId: `conv-${name}`, tool: 'antigravity', directory: scope.cwd });
    },
    async stopLaunch(launch: WorkerLaunch) { liveWorkerNames.delete(launch.name); },
    async listParticipants(): Promise<ActiveParticipant[]> {
      return [...liveWorkerNames].map(name => ({
        projectId: scope.projectId,
        name,
        baseName: name,
        tool: 'antigravity',
        status: 'listening',
        sessionId: `conv-${name}`,
        directory: scope.cwd,
        hooksBound: true,
        processBound: true,
      }));
    },
    async getStoppedWorker(name: string) {
      const s = stoppedWorkers.get(name);
      return s ? { projectId: scope.projectId, ...s } : undefined;
    },
    async settleWorker() { return true; },
    async readTerminal() { return { ready: true, promptEmpty: true, inputText: '', lines: [] }; },
    async send(_sender: Participant, target: Participant): Promise<Receipt> {
      if (failSendRemaining > 0) {
        failSendRemaining--;
        throw new Error('hcom 명령 실패 (1): sender inactive');
      }
      const eventId = ++seq;
      return { eventId, deliveredTo: [target.name] };
    },
    follow(_afterId, onEvent, onError) {
      followCount++;
      currentOnEvent = onEvent;
      currentOnError = onError;
      return async () => {
        if (currentOnEvent === onEvent) {
          currentOnEvent = undefined;
          currentOnError = undefined;
        }
      };
    },
  };

  return {
    client,
    emit(ev) {
      currentOnEvent?.({ projectId: scope.projectId, ...ev });
    },
    failFollow(err) {
      currentOnError?.(err);
    },
    getFollowCount: () => followCount,
    getStartCodexCount: () => startCodexCount,
    setLiveWorkers(names) {
      for (const old of liveWorkerNames) {
        if (!names.includes(old)) {
          stoppedWorkers.set(old, { name: old, sessionId: `conv-${old}`, tool: 'antigravity', directory: scope.cwd });
        }
      }
      liveWorkerNames = new Set(names);
    },
    setFailSendCount(n) { failSendRemaining = n; },
  };
}

test('멈춤 방지 1: 워커가 작업 도중(active 이후) 사망해도 3분 타임아웃까지 안 기다리고 즉시 실패 처리된다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-hang-crash-'));
  const dataDir = join(root, 'data');
  const dir = join(root, 'proj');
  mkdirSync(dir, { recursive: true });
  let ctrl!: ControllableHcom;

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    replyTimeoutMs: 60_000, // 60초 설정이지만 워커 사망 시 1초 이내 즉시 탈출해야 함
    pollIntervalMs: 50,
    createHcom: scope => { ctrl = createControllableHcom(scope); return ctrl.client; },
    createCodex: async () => ({
      isAlive: () => true,
      startThread: async () => 'th-crash-1',
      resumeThread: async id => id,
      runTurn: async () => ({ threadId: 'th-crash-1', turnId: 't1', status: 'completed', finalText: 'ok' }),
      close: async () => {},
    }),
  });

  try {
    const snap = manager.registerProject(dir, { name: 'CrashTest' });
    const pid = snap.project.projectId;
    const wid = snap.workers[0]!.workerId;
    await manager.startWorker(pid, wid);

    const startedAt = Date.now();
    const p = manager.sendDirectWorkerMessage(pid, wid, 'req-crash-1', '긴 작업 수행');
    await new Promise(r => setTimeout(r, 80));
    // 워커가 작업을 시작(active)했다가 중간에 stopped(크래시)됨
    ctrl.emit({ id: 20, type: 'status', instance: 'w1', data: { status: 'active' } });
    await new Promise(r => setTimeout(r, 40));
    ctrl.setLiveWorkers([]);
    ctrl.emit({ id: 21, type: 'status', instance: 'w1', data: { status: 'stopped' } });

    const res = await p;
    const elapsed = Date.now() - startedAt;
    assert.equal(res.request.status, 'failed');
    assert.match(res.request.error ?? '', /종료되어 회신할 수 없습니다/);
    assert.ok(elapsed < 5000, `워커 사망 감지가 너무 느림: ${elapsed}ms`);
    assert.equal(manager.store.getWorker(pid, wid)?.status, 'stopped');
  } finally {
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('멈춤 방지 2: 워커가 활동 이벤트를 계속 보내면 유휴 타임아웃이 연장되어 정상 완료된다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-hang-idle-ext-'));
  const dataDir = join(root, 'data');
  const dir = join(root, 'proj');
  mkdirSync(dir, { recursive: true });
  let ctrl!: ControllableHcom;

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    replyTimeoutMs: 800,
    pollIntervalMs: 50,
    createHcom: scope => { ctrl = createControllableHcom(scope); return ctrl.client; },
    createCodex: async () => ({
      isAlive: () => true,
      startThread: async () => 'th-idle-1',
      resumeThread: async id => id,
      runTurn: async () => ({ threadId: 'th-idle-1', turnId: 't1', status: 'completed', finalText: 'ok' }),
      close: async () => {},
    }),
  });

  try {
    const snap = manager.registerProject(dir, { name: 'IdleExtTest' });
    const pid = snap.project.projectId;
    const wid = snap.workers[0]!.workerId;
    await manager.startWorker(pid, wid);

    const p = manager.sendDirectWorkerMessage(pid, wid, 'req-idle-1', '오래 걸리는 작업');
    await new Promise(r => setTimeout(r, 200));
    // replyTimeoutMs(800ms)를 넘겨 총 ~1100ms 동안 250ms 간격으로 활동 이벤트 전송
    ctrl.emit({ id: 20, type: 'status', instance: 'w1', data: { status: 'active', context: 'tool:read' } });
    await new Promise(r => setTimeout(r, 250));
    ctrl.emit({ id: 21, type: 'status', instance: 'w1', data: { status: 'active', context: 'tool:edit' } });
    await new Promise(r => setTimeout(r, 250));
    ctrl.emit({ id: 22, type: 'status', instance: 'w1', data: { status: 'active', context: 'tool:test' } });
    await new Promise(r => setTimeout(r, 250));
    ctrl.emit({ id: 23, type: 'status', instance: 'w1', data: { status: 'active', context: 'tool:verify' } });
    await new Promise(r => setTimeout(r, 150));
    // 최종 회신 도착 (sender: orch1, requestEventId: 11)
    ctrl.emit({
      id: 24,
      type: 'message',
      instance: 'w1',
      data: {
        from: 'w1',
        sender_kind: 'instance',
        scope: 'mentions',
        delivered_to: ['orch1'],
        reply_to: '11',
        intent: 'inform',
        text: '결과: 연장 후 정상 완료',
      },
    });

    const res = await p;
    assert.equal(res.request.status, 'completed');
    assert.equal(res.request.finalText, '결과: 연장 후 정상 완료');
  } finally {
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('멈춤 방지 3: hcom follow 스트림 일시 단절 시 자동 재구독하여 대기 중이던 회신을 놓치지 않고 완료한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-hang-follow-'));
  const dataDir = join(root, 'data');
  const dir = join(root, 'proj');
  mkdirSync(dir, { recursive: true });
  let ctrl!: ControllableHcom;

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    replyTimeoutMs: 5000,
    pollIntervalMs: 50,
    createHcom: scope => { ctrl = createControllableHcom(scope); return ctrl.client; },
    createCodex: async () => ({
      isAlive: () => true,
      startThread: async () => 'th-follow-1',
      resumeThread: async id => id,
      runTurn: async () => ({ threadId: 'th-follow-1', turnId: 't1', status: 'completed', finalText: 'ok' }),
      close: async () => {},
    }),
  });

  try {
    const snap = manager.registerProject(dir, { name: 'FollowTest' });
    const pid = snap.project.projectId;
    const wid = snap.workers[0]!.workerId;
    await manager.startWorker(pid, wid);
    assert.equal(ctrl.getFollowCount(), 1);

    const p = manager.sendDirectWorkerMessage(pid, wid, 'req-follow-1', '재구독 중 작업');
    await new Promise(r => setTimeout(r, 80));
    // 1회 일시 단절 발생 -> 400ms 후 자동 재구독되어야 함
    ctrl.failFollow(new Error('hcom 이벤트 구독 종료 (1)'));
    await new Promise(r => setTimeout(r, 600));
    assert.equal(ctrl.getFollowCount(), 2);

    // 재구독된 새 스트림으로 회신 도착
    ctrl.emit({
      id: 30,
      type: 'message',
      instance: 'w1',
      data: {
        from: 'w1',
        sender_kind: 'instance',
        scope: 'mentions',
        delivered_to: ['orch1'],
        reply_to: '11',
        intent: 'inform',
        text: '결과: 재구독 후 회신 성공',
      },
    });

    const res = await p;
    assert.equal(res.request.status, 'completed');
    assert.equal(res.request.finalText, '결과: 재구독 후 회신 성공');
  } finally {
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('멈춤 방지 4: 워커/Codex 시작 중 조기 취소 시 작업이 실행되지 않고 즉시 취소되며 락이 풀린다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-hang-early-cancel-'));
  const dataDir = join(root, 'data');
  const dir = join(root, 'proj');
  mkdirSync(dir, { recursive: true });
  let ctrl!: ControllableHcom;
  let codexTurns = 0;

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    createHcom: scope => { ctrl = createControllableHcom(scope, { slowLaunchMs: 200 }); return ctrl.client; },
    createCodex: async () => {
      await new Promise(r => setTimeout(r, 200));
      return {
        isAlive: () => true,
        startThread: async () => 'th-early-1',
        resumeThread: async id => id,
        runTurn: async () => {
          codexTurns++;
          return { threadId: 'th-early-1', turnId: `t-${codexTurns}`, status: 'completed', finalText: '후속 완료' };
        },
        close: async () => {},
      };
    },
  });

  try {
    const snap = manager.registerProject(dir, { name: 'EarlyCancel' });
    const pid = snap.project.projectId;

    // 1. Codex 연결(200ms) 도중 40ms 시점에 즉시 취소
    const p1 = manager.submitRequest(pid, 'req-early-1', '연결 중 취소될 요청');
    await new Promise(r => setTimeout(r, 40));
    const cancelled = await manager.cancelRequest(pid, 'req-early-1');
    assert.equal(cancelled.status, 'cancelled');
    const r1 = await p1;
    assert.equal(r1.status, 'cancelled');
    assert.equal(codexTurns, 0, '취소된 요청은 runTurn을 실행하면 안 됨');

    // 2. 락이 즉시 해제되어 다음 요청이 정상 완료됨
    const r2 = await manager.submitRequest(pid, 'req-early-2', '정상 후속 요청');
    assert.equal(r2.status, 'completed');
    assert.equal(r2.finalText, '후속 완료');
    assert.equal(codexTurns, 1);
  } finally {
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('멈춤 방지 5: delegate_work hcom.send 참가자 만료 시 1회 자동 재등록 재시도 및 완전 실패 시 워커 working 고착 방지', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-hang-delegate-retry-'));
  const dataDir = join(root, 'data');
  const dir = join(root, 'proj');
  mkdirSync(dir, { recursive: true });
  let ctrl!: ControllableHcom;
  let capturedToolCall!: (params: Record<string, unknown>) => Promise<{ success: boolean; contentItems: Array<{ type: 'inputText'; text: string }> }>;

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    replyTimeoutMs: 3000,
    pollIntervalMs: 40,
    createHcom: scope => { ctrl = createControllableHcom(scope); return ctrl.client; },
    createCodex: async opts => {
      capturedToolCall = opts.onToolCall as typeof capturedToolCall;
      let calls = 0;
      return {
        isAlive: () => true,
        startThread: async () => 'th-retry-1',
        resumeThread: async id => id,
        runTurn: async input => {
          calls++;
          if ('text' in input) {
            const wid = manager.store.listWorkers(manager.listProjects()[0]!.project.projectId)[0]!.workerId;
            const res = await capturedToolCall({ callId: `c-${calls}`, tool: 'delegate_work', arguments: { workerId: wid, task: '작업 지시' } });
            if (!res.success) {
              return { threadId: 'th-retry-1', turnId: `t-${calls}`, status: 'completed', finalText: `도구 실패 처리: ${res.contentItems[0]?.text}` };
            }
            return { threadId: 'th-retry-1', turnId: `t-${calls}`, status: 'completed' };
          }
          return { threadId: 'th-retry-1', turnId: `t-${calls}`, status: 'completed', finalText: '재시도 위임 최종 완료' };
        },
        close: async () => {},
      };
    },
  });

  try {
    const snap = manager.registerProject(dir, { name: 'DelegateRetry' });
    const pid = snap.project.projectId;
    const wid = snap.workers[0]!.workerId;
    await manager.startWorker(pid, wid);

    // Case A: 1회만 hcom.send 실패(참가자 만료) -> 자동 재등록(orch2) 후 2차 시도 성공
    ctrl.setFailSendCount(1);
    const p1 = manager.submitRequest(pid, 'req-retry-ok', '1회 만료 복구');
    await new Promise(r => setTimeout(r, 120));
    assert.ok(ctrl.getStartCodexCount() >= 2, '참가자 만료 시 자동 재등록해야 함');
    ctrl.emit({
      id: 40,
      type: 'message',
      instance: 'w1',
      data: {
        from: 'w1',
        sender_kind: 'instance',
        scope: 'mentions',
        delivered_to: [`orch${ctrl.getStartCodexCount()}`],
        reply_to: '11',
        intent: 'inform',
        text: '결과: 완료',
      },
    });
    const r1 = await p1;
    assert.equal(r1.status, 'completed');
    assert.equal(r1.finalText, '재시도 위임 최종 완료');

    // Case B: 2회 연속 hcom.send 실패 -> 워커 상태가 working에 고착되지 않고 ready로 복구됨
    ctrl.setFailSendCount(5);
    const r2 = await manager.submitRequest(pid, 'req-retry-fail', '연속 전송 실패');
    assert.equal(r2.status, 'completed');
    assert.match(r2.finalText ?? '', /워커 전달 실패/);
    assert.equal(manager.store.getWorker(pid, wid)?.status, 'ready', '전송 실패 시 워커 상태가 working에 고착되면 안 됨');

    // 워커가 working에 고착되지 않았으므로 삭제도 409 없이 즉시 성공
    const del = await manager.deleteProject(pid);
    assert.equal(del.deletedProjectId, pid);
  } finally {
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('멈춤 방지 6: 실제 CodexSession 프로세스의 유휴 타임아웃 연장 및 AbortSignal 즉시 중단(turn/interrupt)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-codex-proc-'));
  const scriptPath = join(root, 'fake-codex-server.mjs');
  writeFileSync(scriptPath, `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
let turnSeq = 0;
let gotInterrupt = false;
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { serverInfo: { name: 'fake' } } });
  if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: 'th-live-1' } } });
  if (msg.method === 'turn/interrupt') { gotInterrupt = true; return; }
  if (msg.method === 'turn/start') {
    const turnId = 'turn-' + (++turnSeq);
    const text = msg.params.input?.[0]?.text || '';
    send({ id: msg.id, result: { turn: { id: turnId } } });
    send({ method: 'turn/started', params: { threadId: 'th-live-1', turn: { id: turnId } } });
    if (text === 'slow-stream') {
      // timeoutMs(900ms)보다 길게 1250ms 걸리지만 250ms마다 delta를 보내므로 연장되어 완료되어야 함
      let n = 0;
      const iv = setInterval(() => {
        n++;
        send({ method: 'item/reasoning/summaryTextDelta', params: { threadId: 'th-live-1', turnId, delta: 'step ' + n } });
        if (n >= 5) {
          clearInterval(iv);
          send({ method: 'item/completed', params: { threadId: 'th-live-1', turnId, item: { type: 'agentMessage', phase: 'final_answer', text: '스트림 완료' } } });
          send({ method: 'turn/completed', params: { threadId: 'th-live-1', turn: { id: turnId, status: 'completed' } } });
        }
      }, 250);
    }
    // text === 'hang-forever'일 때는 아무 응답도 안 보내고 멈춤
  }
});
`, 'utf8');

  try {
    const session = await CodexSession.connect({
      command: process.execPath,
      args: [scriptPath],
      cwd: root,
      env: process.env,
      timeoutMs: 900,
    });
    const tid = await session.startThread();
    assert.equal(tid, 'th-live-1');
    assert.equal(session.isAlive(), true);

    // 1. 유휴 타임아웃 연장 검증 (총 1250ms > timeoutMs 900ms 이지만 delta 수신으로 정상 완료)
    const turn1 = await session.runTurn({ text: 'slow-stream' });
    assert.equal(turn1.status, 'completed');
    assert.equal(turn1.finalText, '스트림 완료');
    assert.equal(session.isAlive(), true);

    // 2. 멈춘 턴에 AbortSignal 발동 -> 200ms 이내 즉시 중단 및 isAlive() === false
    const ac = new AbortController();
    const startedAt = Date.now();
    setTimeout(() => ac.abort(), 80);
    await assert.rejects(() => session.runTurn({ text: 'hang-forever' }, ac.signal), /취소되었습니다/);
    const abortElapsed = Date.now() - startedAt;
    assert.ok(abortElapsed < 1000, `AbortSignal 중단 지연: ${abortElapsed}ms`);
    assert.equal(session.isAlive(), false);
    await session.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('멈춤 방지 7: HTTP/SSE 동시 경합(작업 중 삭제·폴더 변경 409 차단 + 초기화 API 404 + 취소 후 복구 + 중복 요청 멱등성)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-hang-http-race-'));
  const dataDir = join(root, 'data');
  const dirA = join(root, 'proj-a');
  const dirB = join(root, 'proj-b');
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    createHcom: scope => createControllableHcom(scope).client,
    createCodex: async () => {
      let alive = true;
      return {
        isAlive: () => alive,
        startThread: async () => 'th-race-1',
        resumeThread: async id => id,
        runTurn: async (_input, signal) => {
          await new Promise<void>((_res, rej) => {
            signal?.addEventListener('abort', () => { alive = false; rej(new Error('사용자 요청에 의해 취소되었습니다.')); }, { once: true });
          });
          return { threadId: 'th-race-1', turnId: 't1', status: 'completed', finalText: '' };
        },
        close: async () => { alive = false; },
      };
    },
  });

  const handle = await startGuiServer({ manager, appVersion: '1.2.0', token: 'tok-race' });
  const headers = { 'content-type': 'application/json', 'x-hcom-token': 'tok-race' };

  try {
    const snap = manager.registerProject(dirA, { name: 'RaceProj' });
    const pid = snap.project.projectId;

    // 1. 동일 requestId 동시 연타 -> 첫 번째 202, 두 번째 200(deduplicated: true)
    const r1 = await fetch(`${handle.baseUrl}/api/projects/${pid}/requests`, {
      method: 'POST', headers, body: JSON.stringify({ requestId: 'req-dup-1', prompt: '작업 시작' }),
    });
    assert.equal(r1.status, 202);
    const r2 = await fetch(`${handle.baseUrl}/api/projects/${pid}/requests`, {
      method: 'POST', headers, body: JSON.stringify({ requestId: 'req-dup-1', prompt: '작업 시작' }),
    });
    assert.equal(r2.status, 200);
    const r2Json = await r2.json() as { deduplicated: boolean };
    assert.equal(r2Json.deduplicated, true);

    await new Promise(r => setTimeout(r, 60));

    // 2. 작업 진행 중 삭제·폴더 변경은 409로 안전 차단, 폐지된 reset-session은 404 반환
    const [delBusy, folderBusy, resetMissing] = await Promise.all([
      fetch(`${handle.baseUrl}/api/projects/${pid}`, { method: 'DELETE', headers }),
      fetch(`${handle.baseUrl}/api/projects/${pid}`, { method: 'PATCH', headers, body: JSON.stringify({ folderPath: dirB }) }),
      fetch(`${handle.baseUrl}/api/projects/${pid}/reset-session`, { method: 'POST', headers }),
    ]);
    assert.equal(delBusy.status, 409);
    assert.equal(folderBusy.status, 409);
    assert.equal(resetMissing.status, 404);

    // 3. 취소 호출 -> 즉시 취소되고 곧바로 폴더 변경, 삭제 전부 200 성공 (reset-session은 계속 404)
    const cancelRes = await fetch(`${handle.baseUrl}/api/projects/${pid}/requests/req-dup-1/cancel`, { method: 'POST', headers });
    assert.equal(cancelRes.status, 200);
    await new Promise(r => setTimeout(r, 80));

    const resetStillMissing = await fetch(`${handle.baseUrl}/api/projects/${pid}/reset-session`, { method: 'POST', headers });
    assert.equal(resetStillMissing.status, 404);
    const folderOk = await fetch(`${handle.baseUrl}/api/projects/${pid}`, { method: 'PATCH', headers, body: JSON.stringify({ folderPath: dirB }) });
    assert.equal(folderOk.status, 200);
    const delOk = await fetch(`${handle.baseUrl}/api/projects/${pid}`, { method: 'DELETE', headers });
    assert.equal(delOk.status, 200);
  } finally {
    await handle.close();
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('멈춤 방지 8: 유실 워커 복구·재개 실패 시 기존 Codex ID 유지·probe 일시 실패 시 회신 보존', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-hang-fallback-'));
  const dataDir = join(root, 'data');
  const dir = join(root, 'proj');
  mkdirSync(dir, { recursive: true });

  let ctrl!: ControllableHcom;
  let resumeAttempted = false;
  let freshThreadCount = 0;
  let failProbeOnce = true;

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    replyTimeoutMs: 5000,
    pollIntervalMs: 30,
    createHcom: scope => {
      ctrl = createControllableHcom(scope);
      const origProbe = ctrl.client.probeWorker.bind(ctrl.client);
      ctrl.client.probeWorker = async (name, cwd) => {
        if (failProbeOnce) {
          failProbeOnce = false;
          throw new Error('일시적인 probe 오류');
        }
        return origProbe(name, cwd);
      };
      // getStoppedWorker가 항상 undefined(유실/아카이브됨)를 반환해도 새 세션으로 폴백해야 함
      ctrl.client.getStoppedWorker = async () => undefined;
      return ctrl.client;
    },
    createCodex: async () => ({
      isAlive: () => true,
      startThread: async () => `th-fresh-${++freshThreadCount}`,
      resumeThread: async () => {
        resumeAttempted = true;
        throw new Error('App Server 오류: thread not found');
      },
      runTurn: async () => ({ threadId: `th-fresh-${freshThreadCount}`, turnId: 't1', status: 'completed', finalText: '폴백 복구 완료' }),
      close: async () => {},
    }),
  });

  try {
    const snap = manager.registerProject(dir, { name: 'FallbackProj' });
    const pid = snap.project.projectId;
    const wid = snap.workers[0]!.workerId;

    // 1. 기존 스레드를 재개하지 못하면 ID를 보존하고 새 스레드를 만들지 않는다.
    manager.store.updateCodexSession(pid, { threadId: 'expired-thread-old', status: 'stopped' });
    await assert.rejects(manager.submitRequest(pid, 'req-fb-1', '만료 스레드 복구'), /새 세션은 생성하지 않았습니다/);
    assert.equal(resumeAttempted, true);
    assert.equal(freshThreadCount, 0);
    assert.equal(manager.getProjectSnapshot(pid).codex.threadId, 'expired-thread-old');
    assert.equal(manager.store.getRequest(pid, 'req-fb-1')?.status, 'failed');

    // 2. 저장된 stopped 워커 기록이 hcom에서 사라져 있어도 startWorker가 새 세션으로 폴백 시작
    manager.store.updateWorker(pid, wid, { hcomName: 'ghost-worker', conversationId: 'ghost-conv-1', status: 'stopped' });
    const started = await manager.startWorker(pid, wid);
    assert.equal(started.status, 'ready');
    assert.equal(started.hcomName, 'w1');

    // 3. 워커 회신이 도착한 뒤 probeWorker가 일시 실패해도 이미 받은 회신은 유실하지 않고 정상 완료
    const sendP = manager.sendDirectWorkerMessage(pid, wid, 'req-fb-probe', '회신 보존 확인');
    setTimeout(() => {
      ctrl.emit({
        id: 25,
        type: 'message',
        instance: 'w1',
        data: {
          from: 'w1',
          sender_kind: 'instance',
          scope: 'mentions',
          delivered_to: ['orch1'],
          reply_to: '11',
          intent: 'inform',
          text: '결과: 회신 유실 없음',
        },
      });
    }, 40);
    const done = await sendP;
    assert.equal(done.request.status, 'completed');
    assert.equal(done.request.finalText, '결과: 회신 유실 없음');

    // 4. hcom.startCodex가 일시 실패해도 오케스트레이터 단독 작업은 차단되지 않고 정상 완수된다
    const dirSolo = join(root, 'proj-solo');
    mkdirSync(dirSolo, { recursive: true });
    const managerSolo = new ProjectManager({
      dataDir: join(root, 'data-solo'),
      codexCommand: 'mock-codex',
      createHcom: scope => {
        const c = createControllableHcom(scope).client;
        c.startCodex = async () => { throw new Error('hcom 일시 오류'); };
        return c;
      },
      createCodex: async () => ({
        isAlive: () => true,
        startThread: async () => 'th-solo-only',
        resumeThread: async id => id,
        runTurn: async () => ({ threadId: 'th-solo-only', turnId: 't-solo', status: 'completed', finalText: 'hcom 없이도 단독 완료' }),
        close: async () => {},
      }),
    });
    try {
      const soloSnap = managerSolo.registerProject(dirSolo, { name: 'SoloOnly' });
      const soloReq = await managerSolo.submitRequest(soloSnap.project.projectId, 'req-solo-only', '혼자 처리해줘');
      assert.equal(soloReq.status, 'completed');
      assert.equal(soloReq.finalText, 'hcom 없이도 단독 완료');
    } finally {
      await managerSolo.shutdownAll();
    }
  } finally {
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});
