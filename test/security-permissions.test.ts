import assert from 'node:assert/strict';
import childProcess, { type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { AgyOrchestratorSession, type AgyOrchestratorOptions } from '../src/agy/index.ts';
import type { ProjectScope } from '../src/hcom/index.ts';
import { ProjectManager, type HcomClient } from '../src/runtime/index.ts';
import type { CodexClient } from '../src/runtime/index.ts';
import type { CodexSandboxMode } from '../src/codex/index.ts';
import { ProjectStore } from '../src/store/index.ts';

function fakeHcom(scope: ProjectScope): HcomClient {
  return {
    scope, async initialize() {},
    async startCodex(id) { return { projectId: scope.projectId, name: 'orch', sessionId: id, tool: 'adhoc', status: 'listening' }; },
    async stopCodex() {}, async launchWorker() { return { name: 'worker', batchId: 'batch', readiness: 'ready' }; },
    async resumeWorker() { return { name: 'worker', batchId: 'batch', readiness: 'ready' }; },
    async probeWorker() { throw new Error('unused'); }, async verifyResumedWorker(worker) { return worker; },
    async stopWorker() {}, async stopWorkerByName() {}, async stopLaunch() {},
    async listParticipants() { return []; }, async getStoppedWorker() { return undefined; },
    async settleWorker() { return true; }, async readTerminal() { return { ready: true, promptEmpty: true, inputText: '', lines: [] }; },
    async send() { throw new Error('unused'); }, follow() { return async () => {}; },
  };
}

test('새 레코드는 안전한 권한이며 이전 전권은 명시 권한 선택까지 유지한다', () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-security-permissions-'));
  const dbPath = join(root, 'test.db');
  let store = new ProjectStore(dbPath);
  try {
    const { project, codex, defaultWorker } = store.registerProject({ name: 'test', rootPath: root, gitCommonDir: root,
      gitCommonDirKey: root, hcomDir: join(root, 'hcom'), branchStatus: '', commitStatus: '' });
    assert.equal(codex.sandboxMode, 'workspace-write');
    assert.equal(defaultWorker.permissionMode, 'read-only');
    assert.equal(defaultWorker.permissionConfirmationRequired, false);
    store.updateCodexSession(project.projectId, { sandboxMode: 'danger-full-access' });
    store.updateWorker(project.projectId, defaultWorker.workerId, { permissionMode: 'always-proceed' });
    store.linkCodexThread(project.projectId, 'legacy-guessed', true);
    store.close();
    const legacy = new DatabaseSync(dbPath);
    legacy.exec('ALTER TABLE codex_sessions DROP COLUMN permission_confirmation_required; ALTER TABLE codex_sessions DROP COLUMN permission_pending; ALTER TABLE workers DROP COLUMN permission_confirmation_required; ALTER TABLE workers DROP COLUMN permission_pending; ALTER TABLE codex_thread_links DROP COLUMN ownership_version;');
    legacy.close();
    store = new ProjectStore(dbPath);
    assert.deepEqual(store.listCodexThreadLinks(project.projectId), [{ threadId: 'legacy-guessed', owned: false }]);
    assert.equal(store.getCodexSession(project.projectId)?.permissionConfirmationRequired, true);
    assert.equal(store.getWorker(project.projectId, defaultWorker.workerId)?.permissionConfirmationRequired, true);
    assert.equal(store.updateCodexSession(project.projectId, { model: 'mock' }).permissionConfirmationRequired, true);
    assert.equal(store.updateWorker(project.projectId, defaultWorker.workerId, { model: 'mock' }).permissionConfirmationRequired, true);
    assert.equal(store.updateCodexSession(project.projectId, { sandboxMode: 'danger-full-access' }).permissionConfirmationRequired, false);
    store.updateCodexSession(project.projectId, { permissionPending: true });
    assert.equal(store.updateWorker(project.projectId, defaultWorker.workerId, { permissionMode: 'always-proceed' }).permissionConfirmationRequired, false);
    store.close();
    store = new ProjectStore(dbPath);
    assert.equal(store.getCodexSession(project.projectId)?.permissionConfirmationRequired, false);
    assert.equal(store.getCodexSession(project.projectId)?.permissionPending, true);
    assert.equal(store.getWorker(project.projectId, defaultWorker.workerId)?.permissionConfirmationRequired, false);
    const fresh = store.registerProject({ name: 'new', rootPath: join(root, 'new'), gitCommonDir: join(root, 'new'),
      gitCommonDirKey: join(root, 'new'), hcomDir: join(root, 'new', 'hcom'), branchStatus: '', commitStatus: '' });
    assert.equal(fresh.codex.sandboxMode, 'workspace-write');
    assert.equal(fresh.defaultWorker.permissionMode, 'read-only');
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('native AGY ask는 생성과 재사용 모두 차단하고 권한 변경은 안전한 재시작 뒤 적용한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-security-native-'));
  const folder = join(root, 'project'); mkdirSync(folder);
  const options: AgyOrchestratorOptions[] = [];
  let closed = 0; let failClose = false; let failCreate = false;
  const manager = new ProjectManager({ dataDir: join(root, 'data'), codexCommand: 'unused', agyWorkerMode: 'native',
    createHcom: fakeHcom,
    createCodex: async () => { throw new Error('이 테스트에서 Codex 프로세스 생성 금지'); },
    createAgyOrchestrator: async opts => {
      if (failCreate) throw new Error('mock create failed');
      options.push(opts);
      return { isAlive: () => true, async startThread() { return 'agy-pending-mock'; }, async resumeThread(id) { return id; },
        async runTurn() { throw new Error('모델 호출 금지'); }, async close() { if (failClose) throw new Error('mock close failed'); closed++; } };
    },
  });
  try {
    const snapshot = manager.registerProject(folder); const projectId = snapshot.project.projectId; const workerId = snapshot.workers[0]!.workerId;
    const legacy = new DatabaseSync(manager.store.dbPath);
    legacy.prepare('UPDATE codex_sessions SET permission_confirmation_required = 1 WHERE project_id = ?').run(projectId);
    legacy.prepare('UPDATE workers SET permission_confirmation_required = 1 WHERE worker_id = ?').run(workerId);
    legacy.close();
    manager.updateCodexSettings(projectId, { model: 'mock' });
    await assert.rejects(manager.startProject(projectId), /권한/);
    manager.updateCodexSettings(projectId, { sandboxMode: 'workspace-write' });
    await manager.updateWorkerSettings(projectId, workerId, { model: 'mock' });
    await assert.rejects(manager.startWorker(projectId, workerId), /권한/);
    assert.equal(options.length, 0);
    await manager.updateWorkerSettings(projectId, workerId, { permissionMode: 'ask' });
    await assert.rejects(manager.startWorker(projectId, workerId), /ask/);
    assert.equal(options.length, 0);
    await manager.updateWorkerSettings(projectId, workerId, { permissionMode: 'read-only' });
    await manager.startWorker(projectId, workerId);
    assert.equal(options.at(-1)?.sandbox, 'read-only');
    await manager.updateWorkerSettings(projectId, workerId, { permissionMode: 'ask' });
    await assert.rejects(manager.startWorker(projectId, workerId), /ask/);
    assert.equal(options.length, 1);
    await manager.updateWorkerSettings(projectId, workerId, { permissionMode: 'always-proceed' });
    failClose = true;
    await assert.rejects(manager.startWorker(projectId, workerId), /mock close failed/);
    assert.equal(manager.store.getWorker(projectId, workerId)?.permissionPending, true);
    assert.equal(options.length, 1);
    failClose = false;
    await manager.startWorker(projectId, workerId);
    assert.equal(options.at(-1)?.sandbox, 'danger-full-access');
    assert.equal(manager.store.getWorker(projectId, workerId)?.permissionPending, false);
    assert.equal(closed, 1);
    manager.store.updateWorker(projectId, workerId, { status: 'working' });
    const pending = await manager.updateWorkerSettings(projectId, workerId, { permissionMode: 'read-only', applyNow: true });
    assert.equal(pending.permissionPending, true);
    await assert.rejects(manager.startWorker(projectId, workerId), /새 작업/);
    assert.equal(options.length, 2);
    manager.store.updateWorker(projectId, workerId, { status: 'ready' });
    failCreate = true;
    await assert.rejects(manager.startWorker(projectId, workerId), /mock create failed/);
    assert.equal(manager.store.getWorker(projectId, workerId)?.permissionPending, true);
    failCreate = false;
    await manager.startWorker(projectId, workerId);
    assert.equal(options.at(-1)?.sandbox, 'read-only');
    assert.equal(manager.store.getWorker(projectId, workerId)?.permissionPending, false);
  } finally { failClose = false; await manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); }
});

test('외부 hcom 워커도 권한 변경 전 프로세스 종료 실패 시 새 작업을 시작하지 않는다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-security-hcom-'));
  const folder = join(root, 'project'); mkdirSync(folder);
  let failStop = true; let launches = 0;
  const manager = new ProjectManager({ dataDir: join(root, 'data'), codexCommand: 'unused', agyWorkerMode: 'hcom',
    createHcom: scope => ({ ...fakeHcom(scope), async stopWorkerByName() { if (failStop) throw new Error('mock stop failed'); },
      async launchWorker(opts) { launches++; assert.equal(typeof opts === 'object' && opts.permissionMode, 'read-only'); return { name: 'new-worker', batchId: 'new', readiness: 'ready' }; } }),
  });
  try {
    const snapshot = manager.registerProject(folder); const projectId = snapshot.project.projectId; const workerId = snapshot.workers[0]!.workerId;
    manager.store.updateWorker(projectId, workerId, { aiEngine: 'codex', hcomName: 'old-worker', status: 'ready' });
    await manager.updateWorkerSettings(projectId, workerId, { permissionMode: 'read-only' });
    await assert.rejects(manager.startWorker(projectId, workerId), /mock stop failed/);
    assert.equal(launches, 0);
    assert.equal(manager.store.getWorker(projectId, workerId)?.permissionPending, true);
    failStop = false;
    await manager.startWorker(projectId, workerId);
    assert.equal(launches, 1);
    assert.equal(manager.store.getWorker(projectId, workerId)?.permissionPending, false);
  } finally { failStop = false; await manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); }
});

test('AGY 모의 프로세스는 프롬프트를 argv 없이 공식 stdin NDJSON으로 받는다', async t => {
  const prompt = '가짜 비공개 프롬프트 + 첨부 경로';
  let args: readonly string[] = []; let received = '';
  t.mock.method(childProcess, 'spawn', (_command: string, argv: readonly string[]) => {
    args = argv;
    const child = new EventEmitter() as ChildProcessWithoutNullStreams;
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.stdin.on('data', chunk => { received += chunk.toString(); });
    child.stdin.on('finish', () => {
      (child.stdout as PassThrough).end(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'mock', response: 'ok' } }) + '\n');
      queueMicrotask(() => child.emit('close', 0));
    });
    return child;
  });
  syncBuiltinESMExports();
  const session = await AgyOrchestratorSession.connect({ command: 'mock-agy', cwd: process.cwd(), env: {}, sandbox: 'read-only' });
  try {
    await session.startThread();
    const result = await session.runTurn({ text: prompt });
    assert.equal(result.finalText, 'ok');
    assert.deepEqual(JSON.parse(received), { event: 'user', message: { content: prompt } });
    assert.equal(args.includes(prompt), false);
    assert.equal(args.includes('--print'), false);
    assert.equal(args.includes('--dangerously-skip-permissions'), false);
    assert.deepEqual(args.slice(0, 4), ['--input-format', 'stream-json', '--output-format', 'stream-json']);
  } finally { await session.close(); t.mock.restoreAll(); syncBuiltinESMExports(); }
});

for (const engine of ['codex', 'agy'] as const) {
  test(`${engine} 오케스트레이터 권한은 종료·같은 스레드 재개 성공 뒤 적용하며 실패 시 대기한다`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'hcom-security-orchestrator-'));
    const folder = join(root, 'project'); mkdirSync(folder);
    const sandboxes: Array<CodexSandboxMode | undefined> = [];
    const resumed: string[] = [];
    const runtimePatches: Array<{ sandbox?: CodexSandboxMode }> = [];
    let failClose = false; let failResume = false; let turns = 0;
    const factory = async (options: { sandbox?: CodexSandboxMode }): Promise<CodexClient> => {
      sandboxes.push(options.sandbox);
      return { isAlive: () => true,
        async startThread() { return 'same-thread'; },
        async resumeThread(id) { resumed.push(id); if (failResume) throw new Error('mock resume failed'); return id; },
        setRuntimeConfig(patch) { runtimePatches.push(patch); },
        async runTurn() { turns++; return { threadId: 'same-thread', turnId: `turn-${turns}`, status: 'completed', finalText: 'mock answer' }; },
        async close() { if (failClose) throw new Error('mock orchestrator close failed'); },
      };
    };
    const manager = new ProjectManager({ dataDir: join(root, 'data'), codexCommand: 'unused', createHcom: fakeHcom,
      createCodex: factory, createAgyOrchestrator: factory });
    try {
      const snapshot = manager.registerProject(folder); const projectId = snapshot.project.projectId;
      if (engine === 'agy') await manager.switchOrchestratorEngine(projectId, engine);
      await manager.submitRequest(projectId, 'first', 'first question');
      assert.deepEqual(sandboxes, ['workspace-write']);
      const pending = manager.updateCodexSettings(projectId, { sandboxMode: 'read-only' });
      assert.equal(pending.permissionPending, true);
      assert.equal(runtimePatches.at(-1)?.sandbox, undefined);
      assert.equal(manager.updateCodexSettings(projectId, { model: 'mock' }).permissionPending, true);
      failClose = true;
      await assert.rejects(manager.submitRequest(projectId, 'close-failed', 'new question'), /mock orchestrator close failed/);
      assert.equal(sandboxes.length, 1);
      assert.equal(turns, 1);
      assert.equal(manager.store.getCodexSession(projectId)?.permissionPending, true);
      failClose = false; failResume = true;
      await assert.rejects(manager.submitRequest(projectId, 'resume-failed', 'new question'), /mock resume failed/);
      assert.equal(turns, 1);
      assert.equal(manager.store.getCodexSession(projectId)?.permissionPending, true);
      failResume = false;
      await manager.submitRequest(projectId, 'restarted', 'new question');
      assert.deepEqual(sandboxes, ['workspace-write', 'read-only', 'read-only']);
      assert.deepEqual(resumed, ['same-thread', 'same-thread']);
      assert.equal(manager.store.getCodexSession(projectId)?.threadId, 'same-thread');
      assert.equal(manager.store.getCodexSession(projectId)?.permissionPending, false);
      assert.equal(turns, 2);
    } finally { failClose = false; await manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); }
  });
}

test('진행 중 오케스트레이터 권한 변경과 기존 권한 재확인은 이전 턴 steer를 차단한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-security-steer-'));
  const folder = join(root, 'project'); mkdirSync(folder);
  let started!: () => void; const running = new Promise<void>(resolve => { started = resolve; });
  let finish!: () => void; const completed = new Promise<void>(resolve => { finish = resolve; });
  let steers = 0; let closed = 0;
  const manager = new ProjectManager({ dataDir: join(root, 'data'), codexCommand: 'unused', createHcom: fakeHcom,
    createCodex: async () => ({ isAlive: () => true, async startThread() { return 'active-thread'; }, async resumeThread(id) { return id; },
      async runTurn() { started(); await completed; return { threadId: 'active-thread', turnId: 'active-turn', status: 'completed', finalText: 'mock answer' }; },
      async steerTurn() { steers++; }, async close() { closed++; } }),
  });
  let request: Promise<unknown> | undefined;
  try {
    const snapshot = manager.registerProject(folder); const projectId = snapshot.project.projectId;
    request = manager.submitRequest(projectId, 'running', 'current question');
    await running;
    const legacy = new DatabaseSync(manager.store.dbPath);
    legacy.prepare('UPDATE codex_sessions SET permission_confirmation_required = 1 WHERE project_id = ?').run(projectId);
    legacy.close();
    await assert.rejects(manager.steerRequest(projectId, 'running', 'legacy-steer', 'extra question'), /권한 확인/);
    manager.updateCodexSettings(projectId, { sandboxMode: 'read-only' });
    await assert.rejects(manager.steerRequest(projectId, 'running', 'pending-steer', 'extra question'), /안전한 재시작/);
    await assert.rejects(manager.startProject(projectId), /진행 중인 턴/);
    assert.equal(steers, 0);
    assert.equal(closed, 0);
    finish(); await request;
    assert.equal(manager.store.getCodexSession(projectId)?.permissionPending, true);
  } finally { finish(); await request; await manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); }
});

test('위임을 포함한 동일 요청도 다음 검토 턴 전에 권한 변경으로 재시작한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-security-review-'));
  const folder = join(root, 'project'); mkdirSync(folder);
  let manager!: ProjectManager; let projectId = ''; let workerId = ''; let clients = 0; let closed = 0;
  const sandboxes: Array<CodexSandboxMode | undefined> = [];
  manager = new ProjectManager({ dataDir: join(root, 'data'), codexCommand: 'unused', agyWorkerMode: 'native', createHcom: fakeHcom,
    createCodex: async options => {
      const clientId = ++clients; sandboxes.push(options.sandbox);
      return { isAlive: () => true, async startThread() { return 'review-thread'; }, async resumeThread(id) { assert.equal(id, 'review-thread'); return id; },
        async runTurn(input) {
          if ('text' in input) {
            manager.updateCodexSettings(projectId, { sandboxMode: 'read-only' });
            const delegated = await options.onToolCall!({ callId: 'mock-delegate', tool: 'delegate_work', arguments: { workerId, task: 'mock review task' } });
            assert.equal(delegated.success, true);
            return { threadId: 'review-thread', turnId: 'delegate', status: 'completed' };
          }
          assert.equal(clientId, 2);
          assert.equal(manager.store.getCodexSession(projectId)?.permissionPending, false);
          return { threadId: 'review-thread', turnId: 'review', status: 'completed', finalText: 'verified' };
        }, async close() { closed++; } };
    },
    createAgyOrchestrator: async () => ({ isAlive: () => true, async startThread() { return 'agy-pending-review-worker'; }, async resumeThread(id) { return id; },
      async runTurn() { return { threadId: 'review-worker', turnId: 'worker', status: 'completed', finalText: 'mock worker report' }; }, async close() {} }),
  });
  try {
    const snapshot = manager.registerProject(folder); projectId = snapshot.project.projectId; workerId = snapshot.workers[0]!.workerId;
    const result = await manager.submitRequest(projectId, 'delegated', 'question');
    assert.equal(result.status, 'completed');
    assert.deepEqual(sandboxes, ['workspace-write', 'read-only']);
    assert.equal(closed, 1);
  } finally { await manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); }
});

test('부모 턴 취소 시 즉시 실행된 네이티브 AGY 자식 프로세스가 실제로 종료되고 낮춘 권한이 재사용 없이 적용된다', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-security-agy-abort-'));
  const folder = join(root, 'project'); mkdirSync(folder);
  const originalSpawn = childProcess.spawn;
  const spawnedArgs: string[][] = [];
  let childPid: number | undefined;
  let resolveSpawned!: () => void;
  const childSpawned = new Promise<void>(resolve => { resolveSpawned = resolve; });
  let releaseParent!: () => void;
  const parentGate = new Promise<void>(resolve => { releaseParent = resolve; });
  let cancelMode = true;
  let manager!: ProjectManager;
  let projectId = '';
  let workerId = '';

  const isPidAlive = (pid: number): boolean => {
    try { process.kill(pid, 0); return true; }
    catch { return false; }
  };

  t.mock.method(childProcess, 'spawn', ((command: string, args?: readonly string[], options?: childProcess.SpawnOptions) => {
    if (command === 'mock-real-agy') {
      spawnedArgs.push([...(args ?? [])]);
      const script = cancelMode
        ? 'process.stdin.resume(); setInterval(() => {}, 1000);'
        : 'let buf=""; process.stdin.setEncoding("utf8"); process.stdin.on("data", c => buf += c); process.stdin.on("end", () => { console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", conversation_id: "agy-conv-real", response: "ok-read-only" } })); });';
      const realChild = originalSpawn(process.execPath, ['-e', script], {
        cwd: options?.cwd,
        env: options?.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      if (cancelMode && realChild.pid) {
        childPid = realChild.pid;
        resolveSpawned();
      }
      return realChild;
    }
    return originalSpawn(command, args ?? [], options ?? {});
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();

  manager = new ProjectManager({
    dataDir: join(root, 'data'),
    codexCommand: 'unused',
    agyCommand: 'mock-real-agy',
    agyWorkerMode: 'native',
    createHcom: fakeHcom,
    createAgyOrchestrator: async (options: AgyOrchestratorOptions) => AgyOrchestratorSession.connect({ ...options, command: 'mock-real-agy' }),
    createCodex: async options => ({
      isAlive: () => true,
      async startThread() { return 'parent-thread'; },
      async resumeThread(id) { return id; },
      async runTurn(input, signal) {
        if ('text' in input) {
          const del = await options.onToolCall!({ callId: 'c-abort-del', tool: 'delegate_work', arguments: { workerId, task: '장기 작업' } });
          assert.equal(del.success, true);
          if (cancelMode) {
            await new Promise<void>((resolve, reject) => {
              const onAbort = () => reject(new Error('parent aborted'));
              if (signal?.aborted) { onAbort(); return; }
              signal?.addEventListener('abort', onAbort, { once: true });
              void parentGate.then(() => resolve());
            });
          }
          return { threadId: 'parent-thread', turnId: 't-del', status: 'completed' };
        }
        return { threadId: 'parent-thread', turnId: 't-rev', status: 'completed', finalText: `done:${input.toolOutput.output}` };
      },
      async close() {},
    }),
  });

  try {
    const snap = manager.registerProject(folder);
    projectId = snap.project.projectId;
    workerId = snap.workers[0]!.workerId;
    // 1. 워커를 always-proceed로 명시 설정한 뒤 부모 요청 시작 -> delegate_work 즉시 실제 자식 프로세스 기동
    await manager.updateWorkerSettings(projectId, workerId, { permissionMode: 'always-proceed', applyNow: false });
    const reqPromise = manager.submitRequest(projectId, 'req-cancel-real', '워커에 위임해줘');
    await childSpawned;
    assert.ok(childPid && isPidAlive(childPid), '네이티브 AGY 워커 자식 프로세스가 실제로 실행 중이어야 합니다.');
    assert.equal(spawnedArgs[0]!.includes('--dangerously-skip-permissions'), true);

    // 2. 부모 턴 취소 -> 실제 OS 자식 프로세스 종료 확인
    await manager.cancelRequest(projectId, 'req-cancel-real');
    const cancelled = await reqPromise.catch(() => manager.getRequest(projectId, 'req-cancel-real'));
    assert.equal(cancelled?.status, 'cancelled');
    for (let i = 0; i < 40 && isPidAlive(childPid!); i++) await new Promise(r => setTimeout(r, 50));
    assert.equal(isPidAlive(childPid!), false, '부모 턴 취소 후 네이티브 AGY 자식 프로세스가 실제로 종료되어야 합니다.');
    assert.equal(manager.store.getWorker(projectId, workerId)?.status, 'ready');

    // 3. 권한을 read-only로 낮춘 뒤 재실행 -> 이전 always-proceed 클라이언트를 재사용하지 않고 --sandbox로 실행됨
    cancelMode = false;
    await manager.updateWorkerSettings(projectId, workerId, { permissionMode: 'read-only', applyNow: false });
    const nextReq = await manager.submitRequest(projectId, 'req-lowered-perm', '읽기 전용으로 다시 작업');
    assert.equal(nextReq.status, 'completed');
    assert.match(nextReq.finalText ?? '', /ok-read-only/);
    assert.equal(spawnedArgs.length, 2);
    assert.equal(spawnedArgs[1]!.includes('--dangerously-skip-permissions'), false);
    assert.equal(spawnedArgs[1]!.includes('--sandbox'), true);
  } finally {
    releaseParent();
    await manager.shutdownAll();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  }
});
