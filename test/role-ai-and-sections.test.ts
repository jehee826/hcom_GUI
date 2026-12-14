import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { extractAgyToolCall, extractAgyToolCalls } from '../src/agy/index.ts';
import { HcomAdapter, type CommandResult, type HcomEvent, type Participant, type ProjectScope, type TerminalState, type WorkerBinding } from '../src/hcom/index.ts';
import { ProjectManager, type CodexClient, type HcomClient } from '../src/runtime/index.ts';
import { startGuiServer } from '../src/server/index.ts';
import { parseAgyUsagePayload, parseCodexUsagePayload } from '../src/server/usage.ts';
import { ProjectStore } from '../src/store/index.ts';

function makeMultiEngineHcom(scope: ProjectScope): {
  client: HcomClient;
  launchedEngines: string[];
  resumedSessions: Array<{ name: string; sessionId: string; tool: string }>;
} {
  let seq = 10;
  let workerSeq = 0;
  let listener: ((ev: HcomEvent) => void) | undefined;
  const active = new Map<string, { name: string; sessionId: string; cwd: string; tool: string }>();
  const stopped = new Map<string, { name: string; sessionId: string; cwd: string; tool: string }>();
  const launchedEngines: string[] = [];
  const resumedSessions: Array<{ name: string; sessionId: string; tool: string }> = [];

  const client: HcomClient = {
    scope,
    async initialize() {},
    async startCodex(threadId) {
      return { projectId: scope.projectId, name: `orch-${threadId.slice(0, 6)}`, sessionId: threadId, tool: 'adhoc', status: 'listening' };
    },
    async stopCodex() {},
    async launchWorker(opts) {
      const engine = typeof opts === 'object' && opts.engine === 'codex' ? 'codex' : 'agy';
      launchedEngines.push(engine);
      const name = `${engine}w${++workerSeq}`;
      const cwd = typeof opts === 'object' ? (opts.cwd ?? scope.cwd) : scope.cwd;
      const sessionId = `${engine}-sess-${workerSeq}`;
      active.set(name, { name, sessionId, cwd, tool: engine });
      return { name, batchId: `b-${workerSeq}`, readiness: 'ready' };
    },
    async resumeWorker(binding) {
      resumedSessions.push({ name: binding.name, sessionId: binding.sessionId, tool: binding.tool });
      active.set(binding.name, { name: binding.name, sessionId: binding.sessionId, cwd: binding.directory, tool: binding.tool });
      return { name: binding.name, batchId: 'b-resume', readiness: 'ready' };
    },
    async probeWorker(name): Promise<WorkerBinding> {
      const found = active.get(name)!;
      return {
        projectId: scope.projectId,
        name,
        sessionId: found.sessionId,
        status: 'listening',
        tool: found.tool,
        directory: found.cwd,
        hooksBound: true,
        processBound: true,
        evidence: 'hcom-managed-binding',
      };
    },
    async verifyResumedWorker(binding) { return binding; },
    async stopWorker(binding) {
      const cur = active.get(binding.name);
      if (cur) stopped.set(binding.name, cur);
      active.delete(binding.name);
    },
    async stopWorkerByName(name) {
      const cur = active.get(name);
      if (cur) stopped.set(name, cur);
      active.delete(name);
    },
    async stopLaunch(launch) {
      active.delete(launch.name);
    },
    async listParticipants() {
      return [...active.values()].map(a => ({
        projectId: scope.projectId,
        name: a.name,
        baseName: a.name,
        sessionId: a.sessionId,
        tool: a.tool,
        status: 'listening',
        directory: a.cwd,
        hooksBound: true,
        processBound: true,
      }));
    },
    async getStoppedWorker(name) {
      const s = stopped.get(name);
      if (!s) return undefined;
      return { projectId: scope.projectId, name: s.name, tool: s.tool, sessionId: s.sessionId, directory: s.cwd };
    },
    async settleWorker() { return true; },
    async readTerminal(): Promise<TerminalState> {
      return { ready: true, promptEmpty: true, inputText: '', lines: ['>'] };
    },
    async send(sender, target, text) {
      const eventId = ++seq;
      const replyId = ++seq;
      setTimeout(() => {
        listener?.({
          projectId: scope.projectId,
          id: replyId,
          type: 'message',
          instance: target.name,
          data: {
            from: target.name,
            sender_kind: 'instance',
            intent: 'inform',
            reply_to: String(eventId),
            delivered_to: [sender.name],
            text: `reply(${target.tool}): ${text.slice(0, 32)}`,
          },
        });
      }, 10);
      return { eventId, deliveredTo: [target.name] };
    },
    follow(_afterId, onEvent) {
      listener = onEvent;
      return async () => { listener = undefined; };
    },
  };

  return { client, launchedEngines, resumedSessions };
}

test('미동의 이력은 인계하지 않고 재연결에서도 기존 본 대화 세션을 재개한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-main-continuity-'));
  const folder = join(root, 'project'); mkdirSync(folder);
  const texts: string[] = [], resumed: string[] = [];
  let starts = 0;
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const manager = new ProjectManager({
    dataDir: join(root, 'data'), codexCommand: 'fake',
    createHcom: scope => makeMultiEngineHcom(scope).client,
    createCodex: async () => ({
      async startThread() { starts++; return 'original-thread'; },
      async resumeThread(id) { resumed.push(id); return id; },
      async runTurn(input) {
        const text = 'text' in input ? input.text : '';
        texts.push(text);
        if (text.endsWith('first queued')) { entered(); await gate; }
        return { threadId: 'original-thread', turnId: 'turn', status: 'completed', finalText: 'answer' };
      },
      async close() {},
    }),
  });
  try {
    const id = manager.registerProject(folder).project.projectId;
    await manager.submitRequest(id, 'seed', 'previous conversation');
    manager.store.updateCodexSession(id, { needsContextHandoff: true, lastSeenRequestId: null });
    const first = manager.submitRequest(id, 'first', 'first queued');
    const second = manager.submitRequest(id, 'second', 'second queued');
    await ready;
    release();
    await Promise.all([first, second]);
    assert.equal(texts[1], 'first queued');
    assert.equal(texts[2], 'second queued');
    await manager.detachProject(id);
    await manager.submitRequest(id, 'after-reconnect', 'continue');
    assert.equal(texts[3], 'continue');
    assert.equal(starts, 1);
    assert.deepEqual(resumed, ['original-thread']);
    assert.equal(manager.getProjectSnapshot(id).codex.threadId, 'original-thread');
  } finally {
    release(); await manager.shutdownAll(); rmSync(root, { recursive: true, force: true });
  }
});

test('역할별 AI 전환 시 프로젝트별 독립 설정·세션 ID 보존/재개·작업 중 409 거절이 동작한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-v110-roles-'));
  const dataDir = join(root, 'data');
  const dirA = join(root, 'projA');
  const dirB = join(root, 'projB');
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  const codexResumedIds: string[] = [];
  const agyResumedIds: string[] = [];
  let codexThreadSeq = 0;
  let agyConvSeq = 0;
  let holdTurnResolve: (() => void) | undefined;
  let holdNextCodexTurn = false;
  const hcoms = new Map<string, ReturnType<typeof makeMultiEngineHcom>>();

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    agyCommand: 'mock-agy',
    createCodex: async (): Promise<CodexClient> => {
      let tid = '';
      return {
        async startThread() { tid = `codex-thread-${++codexThreadSeq}`; return tid; },
        async resumeThread(id) { codexResumedIds.push(id); tid = id; return id; },
        async runTurn(input) {
          if (holdNextCodexTurn) {
            holdNextCodexTurn = false;
            await new Promise<void>(resolve => { holdTurnResolve = resolve; });
          }
          const txt = 'text' in input ? input.text : input.toolOutput.output;
          return { threadId: tid, turnId: 't-codex', status: 'completed', finalText: `[Codex] ${txt}` };
        },
        async close() {},
      };
    },
    createAgyOrchestrator: async (): Promise<CodexClient> => {
      let cid = '';
      return {
        async startThread() { cid = `agy-pending-${++agyConvSeq}`; return cid; },
        async resumeThread(id) { agyResumedIds.push(id); cid = id; return id; },
        async runTurn(input) {
          if (cid.startsWith('agy-pending-')) cid = `agy-conv-real-${agyConvSeq}`;
          const txt = 'text' in input ? input.text : input.toolOutput.output;
          return { threadId: cid, turnId: 't-agy', status: 'completed', finalText: `[Antigravity] ${txt}` };
        },
        async close() {},
      };
    },
    createHcom: scope => {
      const h = makeMultiEngineHcom(scope);
      hcoms.set(scope.projectId, h);
      return h.client;
    },
  });

  const handle = await startGuiServer({
    manager,
    appVersion: '1.0.0',
    token: 'tok-roles',
    getDiagnostics: () => ({
      codex: { ok: true, path: 'codex', version: '0.172.0', authenticated: true },
      hcom: { ok: true, path: 'hcom', version: '0.7.31' },
      agy: { ok: true, path: 'agy', version: '1.5.18', authenticated: true },
    }),
  });

  const headers = { 'content-type': 'application/json', 'x-hcom-token': 'tok-roles' };

  try {
    // Diagnostics exposes verified role capabilities for both roles (>= 2 AIs each)
    const diagRes = await fetch(`${handle.baseUrl}/api/diagnostics`, { headers });
    const diagJson = await diagRes.json() as { capabilities: { orchestrator: Record<string, { available: boolean }>; worker: Record<string, { available: boolean }> } };
    assert.equal(diagJson.capabilities.orchestrator.codex.available, true);
    assert.equal(diagJson.capabilities.orchestrator.agy.available, true);
    assert.equal(diagJson.capabilities.worker.codex.available, true);
    assert.equal(diagJson.capabilities.worker.agy.available, true);

    const snapA = manager.registerProject(dirA, { name: 'ProjA' });
    const snapB = manager.registerProject(dirB, { name: 'ProjB' });
    const pidA = snapA.project.projectId;
    const pidB = snapB.project.projectId;
    const wA = snapA.workers[0]!.workerId;
    const wB = snapB.workers[0]!.workerId;

    // Project B: swap both roles (Orchestrator -> agy, Worker -> codex) while Project A stays default (codex + agy)
    const swBOrch = await fetch(`${handle.baseUrl}/api/projects/${pidB}/codex/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ aiEngine: 'agy' }),
    });
    assert.equal(swBOrch.status, 200);

    const swBWorker = await fetch(`${handle.baseUrl}/api/projects/${pidB}/workers/${wB}/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ aiEngine: 'codex' }),
    });
    assert.equal(swBWorker.status, 200);

    // Run turn on A (codex) and B (agy)
    const reqA1 = await manager.submitRequest(pidA, 'req-a1', 'hello A');
    const reqB1 = await manager.submitRequest(pidB, 'req-b1', 'hello B');
    assert.equal(reqA1.finalText, '[Codex] hello A');
    assert.equal(reqB1.finalText, '[Antigravity] hello B');

    const aCodexThread = manager.getProjectSnapshot(pidA).codex.threadId;
    const bAgyConv = manager.getProjectSnapshot(pidB).codex.threadId;
    assert.ok(aCodexThread?.startsWith('codex-thread-'));
    assert.ok(bAgyConv?.startsWith('agy-conv-real-'));

    // AI를 왕복해도 각 공급자의 기존 세션만 재개하고 다른 공급자 대화는 전달하지 않는다.
    await manager.switchOrchestratorEngine(pidA, 'agy');
    const reqA2 = await manager.submitRequest(pidA, 'req-a2', 'agy turn on A');
    assert.match(reqA2.finalText ?? '', /^\[Antigravity\]/);
    assert.equal(reqA2.finalText, '[Antigravity] agy turn on A');
    assert.doesNotMatch(reqA2.finalText ?? '', /hello A|이전 AI 세션 맥락 인계/);
    const aAgyConv = manager.getProjectSnapshot(pidA).codex.threadId;
    assert.ok(aAgyConv?.startsWith('agy-conv-real-'));

    // 같은 AI의 연속 요청에도 앱의 이력 인계 프롬프트가 붙지 않는다.
    const reqA2b = await manager.submitRequest(pidA, 'req-a2b', 'agy second turn');
    assert.equal(reqA2b.finalText, '[Antigravity] agy second turn');

    await manager.switchOrchestratorEngine(pidA, 'codex');
    assert.equal(manager.getProjectSnapshot(pidA).codex.threadId, aCodexThread);
    const reqA3 = await manager.submitRequest(pidA, 'req-a3', 'back to codex');
    assert.ok(codexResumedIds.includes(aCodexThread!));
    // Codex로 돌아가도 Antigravity의 대화 내용이 추가되지 않는다.
    assert.equal(reqA3.finalText, '[Codex] back to codex');
    assert.doesNotMatch(reqA3.finalText ?? '', /agy turn on A|agy second turn|이전 AI 세션 맥락 인계/);

    // Antigravity 재방문 시 저장된 ID를 재개하며 Codex 대화는 전달하지 않는다.
    await manager.switchOrchestratorEngine(pidA, 'agy');
    assert.equal(manager.getProjectSnapshot(pidA).codex.threadId, aAgyConv);
    const reqA4 = await manager.submitRequest(pidA, 'req-a4', 'back to agy');
    assert.ok(agyResumedIds.includes(aAgyConv!));
    assert.equal(reqA4.finalText, '[Antigravity] back to agy');
    assert.doesNotMatch(reqA4.finalText ?? '', /back to codex|이전 AI 세션 맥락 인계/);

    // Worker AI switching & same-session resume on switch-back (agy -> codex -> agy)
    const startedWA = await manager.startWorker(pidA, wA);
    assert.equal(startedWA.aiEngine, 'agy');
    const agyWorkerConv = startedWA.conversationId;
    const agyWorkerHcom = startedWA.hcomName;
    assert.ok(agyWorkerConv?.startsWith('agy-sess-'));

    const switchedToCodex = await manager.updateWorkerSettings(pidA, wA, { aiEngine: 'codex', applyNow: true });
    assert.equal(switchedToCodex.aiEngine, 'codex');
    assert.ok(switchedToCodex.conversationId?.startsWith('codex-sess-'));

    const switchedBackToAgy = await manager.updateWorkerSettings(pidA, wA, { aiEngine: 'agy', applyNow: true });
    assert.equal(switchedBackToAgy.aiEngine, 'agy');
    assert.equal(switchedBackToAgy.conversationId, agyWorkerConv);
    assert.equal(switchedBackToAgy.hcomName, agyWorkerHcom);
    assert.ok(hcoms.get(pidA)!.resumedSessions.some(s => s.sessionId === agyWorkerConv && s.tool === 'agy'));

    // Switching orchestrator AI while a request is running must be rejected with 409!
    await manager.switchOrchestratorEngine(pidA, 'codex');
    holdNextCodexTurn = true;
    const inflightPromise = manager.submitRequest(pidA, 'req-busy', 'busy turn');
    await new Promise(resolve => setTimeout(resolve, 40));
    const busySwitchRes = await fetch(`${handle.baseUrl}/api/projects/${pidA}/codex/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ aiEngine: 'agy' }),
    });
    assert.equal(busySwitchRes.status, 409);
    holdTurnResolve?.();
    await inflightPromise;
  } finally {
    await handle.close();
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('프로젝트 섹션 생성·이름 변경·접힘·이동·삭제가 재시작 후에도 유지되며 세션 기록에 영향을 주지 않는다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-v110-sections-'));
  const dataDir = join(root, 'data');
  const dir1 = join(root, 'p1');
  const dir2 = join(root, 'p2');
  mkdirSync(dir1, { recursive: true });
  mkdirSync(dir2, { recursive: true });

  const manager = new ProjectManager({ dataDir, codexCommand: 'mock-codex' });
  const handle = await startGuiServer({ manager, appVersion: '1.0.0', token: 'tok-sec' });
  const headers = { 'content-type': 'application/json', 'x-hcom-token': 'tok-sec' };

  try {
    const p1 = manager.registerProject(dir1, { name: 'Alpha' });
    const p2 = manager.registerProject(dir2, { name: 'Beta' });
    manager.store.updateCodexSession(p1.project.projectId, { threadId: 'keep-thread-1' });
    manager.store.acceptRequest({ projectId: p1.project.projectId, requestId: 'req-keep', prompt: 'keep history' });

    // Create section
    const createRes = await fetch(`${handle.baseUrl}/api/sections`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: '업무' }),
    });
    assert.equal(createRes.status, 201);
    const { section } = await createRes.json() as { section: { sectionId: string; name: string; collapsed: boolean } };
    assert.equal(section.name, '업무');
    assert.equal(section.collapsed, false);

    // Move Alpha into section & rename + collapse section
    const moveRes = await fetch(`${handle.baseUrl}/api/projects/${p1.project.projectId}/section`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ sectionId: section.sectionId }),
    });
    assert.equal(moveRes.status, 200);

    const renameRes = await fetch(`${handle.baseUrl}/api/sections/${section.sectionId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ name: '핵심 업무', collapsed: true }),
    });
    assert.equal(renameRes.status, 200);

    // Verify persistence across reopening ProjectStore (simulated app restart)
    const reopened = new ProjectStore(join(dataDir, 'state.sqlite'));
    try {
      const secs = reopened.listSections();
      assert.equal(secs.length, 1);
      assert.equal(secs[0]!.name, '핵심 업무');
      assert.equal(secs[0]!.collapsed, true);
      assert.equal(reopened.getProject(p1.project.projectId)?.sectionId, section.sectionId);
      assert.equal(reopened.getProject(p2.project.projectId)?.sectionId, null);
    } finally {
      reopened.close();
    }

    // Delete section -> Alpha returns to general list, session & request history untouched
    const delRes = await fetch(`${handle.baseUrl}/api/sections/${section.sectionId}`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(delRes.status, 200);

    const listRes = await fetch(`${handle.baseUrl}/api/projects`, { headers });
    const listData = await listRes.json() as { projects: Array<{ project: { projectId: string; sectionId: string | null } }>; sections: unknown[] };
    assert.equal(listData.sections.length, 0);
    assert.equal(listData.projects.find(p => p.project.projectId === p1.project.projectId)?.project.sectionId, null);
    assert.equal(manager.store.getCodexSession(p1.project.projectId)?.threadId, 'keep-thread-1');
    assert.equal(manager.store.getRequest(p1.project.projectId, 'req-keep')?.prompt, 'keep history');
  } finally {
    await handle.close();
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('기존 1.0.0 DB 스키마가 1.1.0으로 무손실 업그레이드되고 기본 AI 구성을 유지한다', () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-v100-upgrade-'));
  const dbPath = join(root, 'state.sqlite');
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
    CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE projects (
      project_id TEXT PRIMARY KEY, name TEXT NOT NULL, root_path TEXT NOT NULL,
      git_common_dir TEXT NOT NULL UNIQUE, git_common_dir_raw TEXT NOT NULL,
      hcom_dir TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE codex_sessions (
      project_id TEXT PRIMARY KEY REFERENCES projects(project_id) ON DELETE CASCADE,
      cwd TEXT NOT NULL, thread_id TEXT UNIQUE, hcom_name TEXT, status TEXT NOT NULL,
      last_error TEXT, updated_at TEXT NOT NULL
    );
    CREATE TABLE workers (
      worker_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      request_key TEXT, name TEXT NOT NULL, is_default INTEGER NOT NULL DEFAULT 0,
      cwd TEXT NOT NULL, hcom_name TEXT, conversation_id TEXT UNIQUE, status TEXT NOT NULL,
      last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO projects VALUES ('p-legacy', 'LegacyProj', 'C:\\legacy', 'dir:c:/legacy', 'dir:c:/legacy', 'C:\\legacy\\hcom', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO codex_sessions VALUES ('p-legacy', 'C:\\legacy', 'legacy-thread-99', 'solo', 'stopped', NULL, '2026-01-01T00:00:00Z');
    INSERT INTO workers VALUES ('w-legacy', 'p-legacy', NULL, '기본 워커', 1, 'C:\\legacy', 'luna', 'legacy-conv-77', 'stopped', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  `);
  legacyDb.close();

  const store = new ProjectStore(dbPath);
  try {
    const project = store.getProject('p-legacy');
    const codex = store.getCodexSession('p-legacy');
    const worker = store.getWorker('p-legacy', 'w-legacy');
    assert.equal(project?.sectionId, null);
    assert.equal(codex?.aiEngine, 'codex');
    assert.equal(codex?.threadId, 'legacy-thread-99');
    assert.equal(codex?.engineSessions.codex?.sessionId, 'legacy-thread-99');
    assert.equal(worker?.aiEngine, 'agy');
    assert.equal(worker?.conversationId, 'legacy-conv-77');
    assert.equal(worker?.engineSessions.agy?.conversationId, 'legacy-conv-77');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('extractAgyToolCall과 HcomAdapter codex 워커 실행/검증 인자가 정확히 동작한다', async () => {
  const parsed = extractAgyToolCall('워커 목록을 확인하겠습니다.\n```hcom_tool_call\n{"name":"delegate_work","arguments":{"workerId":"w1","task":"run tests"}}\n```');
  assert.ok(parsed);
  assert.equal(parsed.name, 'delegate_work');
  assert.equal(parsed.arguments.workerId, 'w1');
  assert.equal(parsed.commentary, '워커 목록을 확인하겠습니다.');
  assert.equal(extractAgyToolCall('일반 답변입니다.'), null);

  // 병렬 호출: 다중 hcom_tool_call 블록 및 JSON 배열 파싱 검증
  const multiBlocks = extractAgyToolCalls(
    '두 워커에 병렬 위임합니다.\n```hcom_tool_call\n{"name":"delegate_work","arguments":{"workerId":"w1","task":"A"}}\n```\n```hcom_tool_call\n{"name":"delegate_work","arguments":{"workerId":"w2","task":"B"}}\n```',
  );
  assert.equal(multiBlocks.calls.length, 2);
  assert.equal(multiBlocks.calls[0]?.arguments.workerId, 'w1');
  assert.equal(multiBlocks.calls[1]?.arguments.workerId, 'w2');
  assert.equal(multiBlocks.commentary, '두 워커에 병렬 위임합니다.');

  const arrayBlock = extractAgyToolCalls(
    '배열 병렬 위임\n```hcom_tool_call\n[{"name":"delegate_work","arguments":{"workerId":"w1","task":"X"}},{"name":"delegate_work","arguments":{"workerId":"w2","task":"Y"}}]\n```',
  );
  assert.equal(arrayBlock.calls.length, 2);
  assert.equal(arrayBlock.calls[0]?.arguments.task, 'X');
  assert.equal(arrayBlock.calls[1]?.arguments.task, 'Y');

  const calls: string[][] = [];
  const runner = async (args: string[]): Promise<CommandResult> => {
    calls.push(args);
    if (args[0] === 'relay' && args[1] === 'status') return { code: 0, stdout: 'Relay: not configured\n', stderr: '' };
    if (args[0] === 'codex') return { code: 0, stdout: JSON.stringify({ launched: 1, failed: 0, names: ['zori'], batch_id: 'b1' }), stderr: '' };
    if (args[0] === 'list' && args[1] === '--json') {
      return {
        code: 0,
        stdout: JSON.stringify([{
          name: 'zori',
          base_name: 'zori',
          tool: 'codex',
          directory: 'C:\\proj',
          hooks_bound: true,
          process_bound: true,
          session_id: 'codex-sid-1',
          status: 'listening',
        }]),
        stderr: '',
      };
    }
    return { code: 0, stdout: '{}', stderr: '' };
  };
  const hcom = new HcomAdapter({ projectId: 'p1', cwd: 'C:\\proj', hcomDir: 'C:\\hcom' }, runner);
  await hcom.initialize();
  const launch = await hcom.launchWorker({ engine: 'codex', model: 'gpt-6.2-sol', effort: 'high', permissionMode: 'always-proceed' });
  assert.equal(launch.name, 'zori');
  const launchArgs = calls.find(c => c[0] === 'codex')!;
  assert.ok(launchArgs.includes('--model') && launchArgs.includes('gpt-6.2-sol'));
  assert.ok(launchArgs.includes('model_reasoning_effort=high'));
  assert.ok(launchArgs.includes('--sandbox') && launchArgs.includes('danger-full-access'));
  const bound = await hcom.probeWorker('zori');
  assert.equal(bound.tool, 'codex');
  assert.equal(bound.sessionId, 'codex-sid-1');
});

test('UI에서 우측 하단 hcom 활동 영역이 제거되고 설정·섹션·워커 카드 부분 갱신 및 Codex Desktop UX 구조가 적용되어 있다', () => {
  const html = readFileSync(join(process.cwd(), 'src', 'web', 'index.html'), 'utf8');
  const appTs = readFileSync(join(process.cwd(), 'src', 'web', 'app.ts'), 'utf8');
  const css = readFileSync(join(process.cwd(), 'src', 'web', 'styles.css'), 'utf8');

  assert.equal(html.includes('hcomLogList'), false);
  assert.equal(html.includes('toggleHcomLogBtn'), false);
  assert.equal(html.includes('activitySummaryText'), false);
  assert.equal(html.includes('id="settingsBtn"'), true);
  assert.equal(html.includes('id="settingsModal"'), true);
  assert.equal(html.includes('id="contextMenu"'), true);
  assert.equal(html.includes('id="sectionNameModal"'), true);
  assert.equal(html.includes('id="addWorkerEngineBtn"'), true);

  assert.equal(appTs.includes('renderHcomMessages'), false);
  assert.equal(appTs.includes('patchWorkerCardElement'), true);
  assert.equal(appTs.includes('dirtyWorkerCards'), true);
  assert.equal(appTs.includes('data-worker-card'), true);
  assert.equal(html.includes('id="usageMiniCard"'), false);
  assert.equal(html.includes('id="versionLabel"'), false);
  assert.equal(html.includes('id="updateBtn"'), false);
  assert.equal(html.includes('id="updateModal"'), false);
  assert.equal(html.includes('id="diagnosticsBtn"'), false);
  assert.equal(html.includes('id="diagnosticsModal"'), false);
  assert.equal(html.includes('id="instructionsModalBtn"'), false);
  assert.equal(html.includes('id="instructionsModal"'), false);
  assert.equal(html.includes('id="cliMiniList"'), false);
  assert.equal(html.includes('id="openRegisterBtn"'), false);
  assert.equal(html.includes('id="headerBranchBadge"'), true);
  assert.equal(html.includes('id="openFolderBtn"'), true);
  assert.equal(html.includes('id="openVscodeBtn"'), false);
  assert.equal(html.includes('id="renameProjectBtn"'), true);
  assert.equal(html.includes('id="resetSessionBtn"'), false);
  assert.equal(html.includes('id="addWorkerCwdInput"'), false);
  assert.equal(html.includes('id="renameModal"'), true);
  assert.equal(html.includes('id="assignFolderModal"'), true);
  assert.equal(html.includes('id="ledHoverTooltip"'), true);
  assert.equal(appTs.includes('workerLedClass'), true);
  assert.equal(appTs.includes('workerLedTooltipText'), true);
  assert.equal(appTs.includes('workerStatusLabel'), false);
  assert.equal(appTs.includes('statusDotClass'), false);
  assert.equal(appTs.includes('expandedDelegations'), false);
  assert.equal(appTs.includes('buildInlineDelegationsElement'), true);
  assert.equal(css.includes('.inline-delegation-card'), true);
  assert.equal(appTs.includes('접수 중'), false);
  assert.equal(css.includes('.worker-led.led-on'), true);
  assert.equal(css.includes('.worker-led.led-working'), true);
  assert.equal(css.includes('.worker-led.led-off'), true);
  assert.equal(css.includes('position: fixed;'), true);
  assert.equal(html.includes('id="scrollToBottomBtn"'), true);
  assert.equal(html.includes('id="orchEnginePickerBtn"'), true);
  assert.equal(html.includes('id="fileDiffModal"'), true);
  assert.equal(html.includes('id="usageArc5h"'), true);
  assert.equal(html.includes('id="usageArcWeek"'), true);
  assert.equal(html.includes('id="usageHoverPopover"'), true);
  assert.equal(html.includes('id="usageModal"'), true);
  // 사용량 버튼은 좌측 레일 하단 설정 버튼 바로 위에 배치되고 기본 100% 꽉 찬 호를 가진다.
  const railBottomIdx = html.indexOf('class="rail-bottom"');
  const usageBtnIdx = html.indexOf('id="usageBtn"');
  const settingsBtnIdx = html.indexOf('id="settingsBtn"');
  assert.ok(railBottomIdx > 0 && usageBtnIdx > railBottomIdx && settingsBtnIdx > usageBtnIdx);
  assert.equal(html.includes('id="usageArc5h" class="usage-arc-fill" d="M 5.04 7.12 A 8.5 8.5 0 0 1 18.96 7.12" pathLength="100" stroke-dasharray="100 100"'), true);
  assert.equal(appTs.includes("['codex', 'agy', 'claude', 'gemini']"), true);
  assert.equal(appTs.includes('buildUsageTabsBar'), true);
  assert.equal(html.includes('id="sendBtnArrowIcon"'), true);
  assert.equal(html.includes('id="sendBtnStopIcon"'), true);
  assert.equal(appTs.includes('syncComposerSendButton'), true);
  assert.equal(appTs.includes('autoResizePromptInput'), true);
  assert.equal(appTs.includes('buildChangedFilesCard'), true);
  assert.equal(appTs.includes('applyThemeMode'), true);
  assert.equal(appTs.includes('connectGlobalSse'), true);
  assert.equal(appTs.includes('settingsInstructionsInput'), false);
  assert.equal(appTs.includes("cancelBtn.textContent = '취소'"), false);
  assert.equal(appTs.includes("req.error && req.status !== 'cancelled'"), true);
  assert.equal(css.includes('html[data-theme="dark"]'), true);
  assert.equal(css.includes('.changed-files-card'), true);
  assert.equal(css.includes('.scroll-bottom-btn'), true);
});

test('종료된 요청에 남은 잔류 위임과 워커 정지 이후에도 AI 변경이 차단되지 않고 실시간 사용량 API가 동작한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-v110-stale-usage-'));
  const dataDir = join(root, 'data');
  const dir = join(root, 'proj');
  mkdirSync(dir, { recursive: true });

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    createHcom: scope => makeMultiEngineHcom(scope).client,
  });

  const handle = await startGuiServer({
    manager,
    appVersion: '1.0.0',
    token: 'tok-usage',
    getUsage: () => parseCodexUsagePayload(
      { account: { email: 'user@example.com', planType: 'plus' } },
      {
        rateLimits: {
          planType: 'plus',
          primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 1795953535 },
          secondary: { usedPercent: 64, windowDurationMins: 10080, resetsAt: 1796108274 },
          credits: { balance: '0', unlimited: false },
        },
        rateLimitResetCredits: { availableCount: 2 },
      },
    ),
  });
  const headers = { 'content-type': 'application/json', 'x-hcom-token': 'tok-usage' };

  try {
    const snap = manager.registerProject(dir, { name: 'StaleTest' });
    const pid = snap.project.projectId;
    const wid = snap.workers[0]!.workerId;

    // 1. Simulate a terminated (needs_attention) request with a leftover 'sent' delegation
    manager.store.acceptRequest({ projectId: pid, requestId: 'req-old', prompt: 'old' });
    manager.store.updateRequest(pid, 'req-old', { status: 'needs_attention' });
    manager.store.createDelegation({
      projectId: pid,
      requestId: 'req-old',
      workerId: wid,
      toolCallId: 'tc-old',
      requestEventId: 1,
      prompt: 'old task',
    });

    // Stale delegation on terminated request must NOT count as active or block AI switching
    assert.equal(manager.store.hasActiveDelegation(pid), false);
    assert.equal(manager.store.hasActiveDelegation(pid, wid), false);

    const swOrch = await fetch(`${handle.baseUrl}/api/projects/${pid}/codex/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ aiEngine: 'agy' }),
    });
    assert.equal(swOrch.status, 200);

    const swWorker = await fetch(`${handle.baseUrl}/api/projects/${pid}/workers/${wid}/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ aiEngine: 'codex' }),
    });
    assert.equal(swWorker.status, 200);

    // 2. Stopping a worker clears any active direct_worker request and allows switching immediately
    manager.store.acceptRequest({ projectId: pid, requestId: 'req-direct-stuck', prompt: 'stuck', mode: 'direct_worker', targetWorkerId: wid });
    manager.store.updateRequest(pid, 'req-direct-stuck', { status: 'worker_working' });
    await manager.stopWorker(pid, wid);
    assert.equal(manager.store.getRequest(pid, 'req-direct-stuck')?.status, 'cancelled');

    const swWorkerBack = await fetch(`${handle.baseUrl}/api/projects/${pid}/workers/${wid}/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ aiEngine: 'agy' }),
    });
    assert.equal(swWorkerBack.status, 200);

    // 3. Reopening ProjectStore automatically cleans up stale 'sent' delegations on terminated requests
    const reopened = new ProjectStore(join(dataDir, 'state.sqlite'));
    try {
      const staleDels = reopened.listDelegations(pid, 'req-old');
      assert.equal(staleDels[0]?.status, 'cancelled');
    } finally {
      reopened.close();
    }

    // 4. GET /api/usage returns parsed Codex primary/secondary limits & only connected providers
    const usageRes = await fetch(`${handle.baseUrl}/api/usage?projectId=${encodeURIComponent(pid)}`, { headers });
    assert.equal(usageRes.status, 200);
    const usageJson = await usageRes.json() as {
      codex: { available: boolean; planType: string; primary: { usedPercent: number; remainingPercent: number }; secondary: { usedPercent: number }; resetCreditsAvailable: number };
      providers: Array<{ id: string; connected: boolean; primary?: { remainingPercent: number } | null }>;
    };
    assert.equal(usageJson.codex.available, true);
    assert.equal('email' in usageJson.codex, false);
    assert.equal(usageJson.codex.planType, 'plus');
    assert.equal(usageJson.codex.primary.usedPercent, 18);
    assert.equal(usageJson.codex.primary.remainingPercent, 82);
    assert.equal(usageJson.codex.secondary.usedPercent, 64);
    assert.equal(usageJson.codex.resetCreditsAvailable, 2);
    assert.equal(usageJson.providers.length, 1);
    assert.equal(usageJson.providers[0]!.id, 'codex');
    assert.equal(usageJson.providers[0]!.connected, true);
    assert.equal(usageJson.providers[0]!.primary?.remainingPercent, 82);

    // 5. parseAgyUsagePayload parses agy --output-format json --print /usage cleanly
    const agyParsed = parseAgyUsagePayload({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.1716, reset_time: '2026-12-03T15:06:32Z' },
                { id: 'gemini-5h', window: '5h', remaining_fraction: 0.941, reset_time: '2026-11-30T10:55:14Z' },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
                { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
              ],
            },
          ],
        },
      },
    });
    assert.ok(agyParsed);
    assert.equal(agyParsed.id, 'agy');
    assert.equal(agyParsed.connected, true);
    assert.equal(agyParsed.primary?.remainingPercent, 94);
    assert.equal(agyParsed.secondary?.remainingPercent, 17);
    assert.equal(agyParsed.groups?.length, 2);
    assert.equal(agyParsed.groups?.[0]?.name, 'Gemini 모델');
    assert.equal(agyParsed.groups?.[1]?.name, 'Claude · GPT 모델');
    assert.equal(agyParsed.groups?.[1]?.primary?.resetsAt, null);
  } finally {
    await handle.close();
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('오케스트레이터 자율성: 워커를 강제로 켜지 않고도 혼자 완수하며, dynamicTools로 워커 존재를 인지하고 위임 실패 시 직접 마무리한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-v120-orch-autonomy-'));
  const dataDir = join(root, 'data');
  const dir = join(root, 'proj');
  mkdirSync(dir, { recursive: true });

  let seenDynamicTools: Array<{ name: string; description: string }> = [];
  let delegateFailureNotice = '';
  let failWorkerLaunch = false;

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    createCodex: async opts => {
      seenDynamicTools = (opts.dynamicTools ?? []).map(t => ({ name: t.name, description: t.description }));
      return {
        async startThread() { return 'th-auto-1'; },
        async resumeThread(id) { return id; },
        async runTurn(input) {
          if ('text' in input && input.text.includes('위임 시도')) {
            const workersRes = await opts.onToolCall!({ callId: 'c-list', tool: 'list_workers', arguments: {} });
            const workers = JSON.parse(workersRes.contentItems[0]!.text) as Array<{ workerId: string }>;
            const delRes = await opts.onToolCall!({
              callId: 'c-del-fail',
              tool: 'delegate_work',
              arguments: { workerId: workers[0]!.workerId, task: '실패할 위임' },
            });
            assert.equal(delRes.success, false);
            delegateFailureNotice = delRes.contentItems[0]!.text;
            return { threadId: 'th-auto-1', turnId: 't-2', status: 'completed', finalText: '워커 시작 실패로 오케스트레이터가 직접 완료했습니다.' };
          }
          return { threadId: 'th-auto-1', turnId: 't-1', status: 'completed', finalText: '오케스트레이터 단독 완료' };
        },
        async close() {},
      };
    },
    createHcom: scope => {
      const base = makeMultiEngineHcom(scope).client;
      const origLaunch = base.launchWorker.bind(base);
      base.launchWorker = async opts => {
        if (failWorkerLaunch) throw new Error('모의 워커 실행 실패');
        return origLaunch(opts);
      };
      return base;
    },
  });

  try {
    const snap = manager.registerProject(dir, { name: 'AutonomyProj', defaultWorkerName: 'UI워커' });
    const pid = snap.project.projectId;
    const w2 = await manager.addWorker(pid, { requestKey: 'add-w2', name: '보조 워커', aiEngine: 'codex', start: false });

    assert.equal(manager.store.listWorkers(pid).length, 2);
    assert.ok(manager.store.listWorkers(pid).every(w => w.status === 'stopped'));

    // 1. 오케스트레이터 단독 작업 완수 + 정지된 워커를 강제로 켜지 않음
    const res = await manager.submitRequest(pid, 'req-solo-1', '간단한 수정 혼자 해줘');
    assert.equal(res.status, 'completed');
    assert.equal(res.finalText, '오케스트레이터 단독 완료');

    // 워커 목록을 dynamicTools에서 기본 인지해야 함
    const delegateTool = seenDynamicTools.find(t => t.name === 'delegate_work');
    assert.ok(delegateTool);
    assert.match(delegateTool.description, /UI워커/);
    assert.match(delegateTool.description, /보조 워커/);

    // 워커는 강제 기동되지 않고 stopped 상태 유지
    const workersAfter = manager.store.listWorkers(pid);
    assert.equal(workersAfter.find(w => w.workerId === snap.workers[0]!.workerId)?.status, 'stopped');
    assert.equal(workersAfter.find(w => w.workerId === w2.workerId)?.status, 'stopped');

    // 2. 오케스트레이터가 위임을 시도했으나 워커 시작이 실패해도 요청 전체가 터지지 않고 직접 완수 가능
    failWorkerLaunch = true;
    const res2 = await manager.submitRequest(pid, 'req-solo-fallback-2', '위임 시도 후 폴백');
    assert.equal(res2.status, 'completed');
    assert.match(delegateFailureNotice, /시작 실패/);
    assert.match(res2.finalText ?? '', /직접 완료/);
  } finally {
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('오케스트레이터 단독 완수: hcom startCodex가 실패해도 오케스트레이터 세션은 단독 작업을 정상 완료한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-v120-orch-no-hcom-participant-'));
  const dataDir = join(root, 'data');
  const dir = join(root, 'proj');
  mkdirSync(dir, { recursive: true });

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    createCodex: async () => ({
      async startThread() { return 'th-solo-only'; },
      async resumeThread(id) { return id; },
      async runTurn() { return { threadId: 'th-solo-only', turnId: 't-solo', status: 'completed', finalText: 'hcom 참가자 없이도 단독 완료' }; },
      async close() {},
    }),
    createHcom: scope => {
      const base = makeMultiEngineHcom(scope).client;
      base.startCodex = async () => { throw new Error('일시적 hcom start 실패'); };
      return base;
    },
  });

  try {
    const snap = manager.registerProject(dir, { name: 'SoloOnlyProj' });
    const res = await manager.submitRequest(snap.project.projectId, 'req-solo-only', '단독 작업 1');
    assert.equal(res.status, 'completed');
    assert.equal(res.finalText, 'hcom 참가자 없이도 단독 완료');
    // 2번째 연속 요청(기존 세션 재사용 경로)도 hcom 실패에 막히지 않고 완료되어야 함
    const res2 = await manager.submitRequest(snap.project.projectId, 'req-solo-only-2', '단독 작업 2');
    assert.equal(res2.status, 'completed');
    assert.equal(res2.finalText, 'hcom 참가자 없이도 단독 완료');
  } finally {
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('작업 완료 시 변경 파일(+/-) 요약과 Diff 조회 API, 전역 SSE, 외부 열기 검증이 동작한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-v110-diff-sse-'));
  const dataDir = join(root, 'data');
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });

  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'app.txt'), 'line1\nline2\n', 'utf8');
  execFileSync('git', ['add', 'app.txt'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    createCodex: async () => ({
      async startThread() { return 'th-diff-1'; },
      async resumeThread(id) { return id; },
      async runTurn() {
        writeFileSync(join(repoDir, 'app.txt'), 'line1\nline2-updated\nline3-added\n', 'utf8');
        writeFileSync(join(repoDir, 'aurora.html'), '<h1>Aurora</h1>\n', 'utf8');
        return { threadId: 'th-diff-1', turnId: 't-diff-1', status: 'completed', finalText: '파일 수정 완료' };
      },
      async close() {},
    }),
    createHcom: scope => makeMultiEngineHcom(scope).client,
  });

  const handle = await startGuiServer({ manager, appVersion: '1.0.0', token: 'tok-diff' });
  const headers = { 'content-type': 'application/json', 'x-hcom-token': 'tok-diff' };

  try {
    const snap = manager.registerProject(repoDir, { name: 'DiffProj' });
    const pid = snap.project.projectId;

    // Connect global SSE before request
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${handle.baseUrl}/api/events`, { headers: { 'x-hcom-token': 'tok-diff' }, signal: sseAbort.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();

    const completed = await manager.submitRequest(pid, 'req-diff-1', '파일 두 개 작업해줘');
    assert.equal(completed.status, 'completed');
    assert.ok(completed.fileChanges.length >= 2);
    const modifiedApp = completed.fileChanges.find(f => f.path === 'app.txt');
    const addedAurora = completed.fileChanges.find(f => f.path === 'aurora.html');
    assert.ok(modifiedApp && modifiedApp.additions === 2 && modifiedApp.deletions === 1);
    assert.ok(addedAurora && addedAurora.status === 'added' && addedAurora.additions >= 1);

    // Check file-diff endpoint for both modified tracked and untracked new files
    const diffRes = await fetch(`${handle.baseUrl}/api/projects/${pid}/file-diff?path=app.txt`, { headers });
    assert.equal(diffRes.status, 200);
    const diffJson = await diffRes.json() as { path: string; diff: string };
    assert.equal(diffJson.path, 'app.txt');
    assert.match(diffJson.diff, /\+line2-updated/);

    const newDiffRes = await fetch(`${handle.baseUrl}/api/projects/${pid}/file-diff?path=aurora.html`, { headers });
    assert.equal(newDiffRes.status, 200);
    const newDiffJson = await newDiffRes.json() as { path: string; diff: string };
    assert.match(newDiffJson.diff, /\+ <h1>Aurora<\/h1>/);

    // Global SSE received request.finished event
    const chunk = await reader.read();
    const sseText = new TextDecoder().decode(chunk.value);
    assert.match(sseText, /project\.event/);
    sseAbort.abort();

    // Open validation: bad target / removed vscode target -> 400
    const badOpen = await fetch(`${handle.baseUrl}/api/projects/${pid}/open`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ target: 'vscode' }),
    });
    assert.equal(badOpen.status, 400);
  } finally {
    await handle.close();
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('v1.2.0: 프로젝트·워커 이름 변경, 우클릭 작업 폴더 재할당, 3색 워커 LED 및 실 CLI 진행 문구가 동작한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-v120-features-'));
  const dataDir = join(root, 'data');
  const dirA = join(root, 'folder-a');
  const dirB = join(root, 'folder-b');
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  const startedIn: string[] = [];
  const resumedIn: Array<{ cwd: string; id: string }> = [];
  const ranIn: string[] = [];
  let rejectResume = false;
  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    createHcom: scope => makeMultiEngineHcom(scope).client,
    createCodex: async ({ cwd }) => ({
      async startThread() { startedIn.push(cwd); return 'th-old-reset-test'; },
      async resumeThread(id) {
        resumedIn.push({ cwd, id });
        if (rejectResume) throw new Error('no such thread');
        return id;
      },
      async compactThread() {}, async deleteThread() {}, async close() {},
      async runTurn() {
        ranIn.push(cwd);
        return { threadId: 'th-old-reset-test', turnId: 'test', status: 'completed', finalText: 'ok' };
      },
    }),
  });

  const handle = await startGuiServer({
    manager,
    appVersion: '1.2.0',
    token: 'tok-v120',
  });
  const headers = { 'content-type': 'application/json', 'x-hcom-token': 'tok-v120' };

  try {
    const snap = manager.registerProject(dirA, { name: 'InitialProj' });
    const pid = snap.project.projectId;
    const wid = snap.workers[0]!.workerId;

    // 1. Rename project via PATCH /api/projects/:projectId
    const renameProjRes = await fetch(`${handle.baseUrl}/api/projects/${pid}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ name: 'RenamedProj' }),
    });
    assert.equal(renameProjRes.status, 200);
    const renameProjJson = await renameProjRes.json() as { snapshot: { project: { name: string; rootPath: string } } };
    assert.equal(renameProjJson.snapshot.project.name, 'RenamedProj');

    // 2. Rename worker via PATCH /api/projects/:projectId/workers/:workerId/settings
    const renameWorkerRes = await fetch(`${handle.baseUrl}/api/projects/${pid}/workers/${wid}/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ name: '리뷰 워커' }),
    });
    assert.equal(renameWorkerRes.status, 200);
    const renameWorkerJson = await renameWorkerRes.json() as { worker: { name: string } };
    assert.equal(renameWorkerJson.worker.name, '리뷰 워커');

    const first = await manager.submitRequest(pid, 'req-before-folder', '기존 대화');
    assert.equal(first.status, 'completed');
    manager.store.updateWorker(pid, wid, { conversationId: 'worker-folder-history', status: 'ready' });

    // 작업 폴더를 재할당해도 기존 대화와 워커의 세션 ID를 보존한다.
    const assignRes = await fetch(`${handle.baseUrl}/api/projects/${pid}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ folderPath: dirB }),
    });
    assert.equal(assignRes.status, 200);
    const assignJson = await assignRes.json() as { snapshot: {
      project: { rootPath: string };
      codex: { cwd: string; threadId: string };
      workers: Array<{ cwd: string; conversationId: string }>;
    } };
    const expectedDirB = realpathSync.native(dirB);
    assert.equal(assignJson.snapshot.project.rootPath, expectedDirB);
    assert.equal(assignJson.snapshot.codex.cwd, expectedDirB);
    assert.equal(assignJson.snapshot.workers[0]?.cwd, expectedDirB);
    assert.equal(assignJson.snapshot.codex.threadId, 'th-old-reset-test');
    assert.equal(assignJson.snapshot.workers[0]?.conversationId, 'worker-folder-history');
    assert.equal(manager.store.getRequest(pid, first.requestId)?.status, 'completed');

    rejectResume = true;
    await assert.rejects(manager.submitRequest(pid, 'req-resume-failure', '재개 실패'), /기존 세션/);
    assert.equal(manager.getProjectSnapshot(pid).codex.threadId, 'th-old-reset-test');
    rejectResume = false;
    const resumed = await manager.submitRequest(pid, 'req-after-folder', '기존 대화 이어가기');
    assert.equal(resumed.status, 'completed');
    const expectedDirA = realpathSync.native(dirA);
    assert.deepEqual(startedIn, [expectedDirA]);
    assert.deepEqual(resumedIn, Array.from({ length: 2 }, () => ({ cwd: expectedDirB, id: 'th-old-reset-test' })));
    assert.deepEqual(ranIn, [expectedDirA, expectedDirB]);

    // 4. Assigning folder while worker is working must reject with 409
    manager.store.updateWorker(pid, wid, { status: 'working' });
    const blockedAssign = await fetch(`${handle.baseUrl}/api/projects/${pid}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ folderPath: dirA }),
    });
    assert.equal(blockedAssign.status, 409);

    // 5. CLI progress must not emit synthetic 'Codex 요청 분석 시작' on turn/started
    manager.store.updateWorker(pid, wid, { status: 'ready' });
    manager.store.acceptRequest({ projectId: pid, requestId: 'req-cli-prog', prompt: 'hello' });
    const fakeRuntime = {
      projectId: pid,
      hcom: makeMultiEngineHcom({ projectId: pid, hcomDir: snap.project.hcomDir, cwd: dirB }).client,
      settingsPath: join(snap.project.hcomDir, 'agy.json'),
      launches: new Map(),
      bindings: new Map(),
      events: [],
      eventWaiters: new Set(),
      reconciled: true,
      activeRequest: { requestId: 'req-cli-prog', round: 0, abortController: new AbortController() },
    };
    const handleProgress = (manager as unknown as { handleCodexProgress: (p: string, r: unknown, ev: { method: string; params: Record<string, unknown> }) => void }).handleCodexProgress;
    handleProgress.call(manager, pid, fakeRuntime, { method: 'turn/started', params: {} });
    assert.equal(manager.getRequestProgress(pid, 'req-cli-prog').length, 0);

    handleProgress.call(manager, pid, fakeRuntime, { method: 'item/reasoning/summaryTextDelta', params: { delta: 'Checking repository files' } });
    const entries = manager.getRequestProgress(pid, 'req-cli-prog');
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.summary, 'Checking repository files');

    // 6. 폐지된 초기화 API는 404를 반환하고 기존 스레드와 상태를 유지한다.
    manager.store.updateRequest(pid, 'req-cli-prog', { status: 'completed' });
    manager.store.updateCodexSession(pid, { threadId: 'th-old-reset-test', status: 'ready' });
    const resetRes = await fetch(`${handle.baseUrl}/api/projects/${pid}/reset-session`, {
      method: 'POST',
      headers,
    });
    assert.equal(resetRes.status, 404);
    const unchangedCodex = manager.getProjectSnapshot(pid).codex;
    assert.equal(unchangedCodex.threadId, 'th-old-reset-test');
    assert.equal(unchangedCodex.status, 'ready');

    // 맥락 압축은 기존 스레드 ID와 대화 이력을 보존한다.
    const historyCount = manager.store.listRequests(pid).length;
    const compactRes = await fetch(`${handle.baseUrl}/api/projects/${pid}/compact`, { method: 'POST', headers });
    assert.equal(compactRes.status, 200);
    const compacted = await compactRes.json() as {
      compactedCount: number;
      summary: string;
      snapshot: { codex: { threadId: string | null } };
    };
    assert.ok(compacted.compactedCount > 0);
    assert.match(compacted.summary, /hello/);
    assert.equal(compacted.snapshot.codex.threadId, 'th-old-reset-test');
    assert.equal(manager.store.listRequests(pid).length, historyCount);

    // 7. Delete project removes from DB without touching local folder files
    const delRes = await fetch(`${handle.baseUrl}/api/projects/${pid}`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json() as { ok: boolean; deletedProjectId: string; selectedProjectId: string | null };
    assert.equal(delJson.ok, true);
    assert.equal(delJson.deletedProjectId, pid);
    assert.equal(manager.listProjects().length, 0);
  } finally {
    await handle.close();
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('안정성 복구: 죽은 CodexSession 자동 재연결, resumeThread 실패 시 close 누수 방지, 취소 시 즉시 턴 중단 및 락 해제가 동작한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-v120-stability-'));
  const dataDir = join(root, 'data');
  const dir = join(root, 'proj');
  mkdirSync(dir, { recursive: true });

  let connectCount = 0;
  let closedCount = 0;
  let mode: 'fail_dead' | 'active_writer' | 'hang_until_abort' | 'ok' = 'fail_dead';

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    createHcom: scope => makeMultiEngineHcom(scope).client,
    createCodex: async () => {
      connectCount++;
      let alive = true;
      return {
        isAlive: () => alive,
        startThread: async () => 'th-stab-1',
        resumeThread: async id => {
          if (mode === 'active_writer') {
            throw new Error('App Server 오류: {"code":-32600,"message":"thread th-stab-1 already has an active writer"}');
          }
          return id;
        },
        runTurn: async (_input, signal) => {
          if (mode === 'fail_dead') {
            alive = false;
            throw new Error('턴 응답 시간이 초과됐습니다. 접수 여부 확인이 필요합니다.');
          }
          if (mode === 'hang_until_abort') {
            await new Promise<void>((_resolve, reject) => {
              if (signal?.aborted) {
                alive = false;
                reject(new Error('사용자 요청에 의해 취소되었습니다.'));
                return;
              }
              signal?.addEventListener('abort', () => {
                alive = false;
                reject(new Error('사용자 요청에 의해 취소되었습니다.'));
              }, { once: true });
            });
          }
          return { threadId: 'th-stab-1', turnId: `turn-${connectCount}`, status: 'completed', finalText: '정상 완료' };
        },
        close: async () => {
          alive = false;
          closedCount++;
        },
      };
    },
  });

  try {
    const snap = manager.registerProject(dir, { name: 'StabProj' });
    const pid = snap.project.projectId;

    // 1. 1차 요청에서 타임아웃으로 세션이 죽어도(alive=false), 다음 요청이 자동으로 새 세션을 연결해 성공한다.
    await assert.rejects(() => manager.submitRequest(pid, 'req-dead-1', '1차 타임아웃'), /턴 응답 시간이 초과/);
    assert.equal(connectCount, 1);

    // 2. resumeThread에서 already has an active writer 발생 시 client.close() 호출 및 한글 안내 반환
    mode = 'active_writer';
    await assert.rejects(() => manager.submitRequest(pid, 'req-writer-2', '2차 writer 충돌'), /다른 hcom_gui 또는 Codex 세션이 이 스레드를 점유 중/);
    assert.equal(connectCount, 2);
    assert.equal(closedCount, 1);

    // 3. 정상 모드로 전환 시 자동으로 새 세션 연결 후 성공
    mode = 'ok';
    const recovered = await manager.submitRequest(pid, 'req-ok-3', '3차 복구');
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.finalText, '정상 완료');
    assert.equal(connectCount, 3);

    // 4. 진행 중인 턴을 cancelRequest로 취소하면 AbortSignal로 즉시 중단되고 다음 요청이 락 없이 즉시 실행된다.
    mode = 'hang_until_abort';
    const hangingPromise = manager.submitRequest(pid, 'req-cancel-4', '4차 취소 테스트');
    await new Promise(r => setTimeout(r, 30));
    const cancelled = await manager.cancelRequest(pid, 'req-cancel-4');
    assert.equal(cancelled.status, 'cancelled');
    await hangingPromise.catch(() => {});

    mode = 'ok';
    const afterCancel = await manager.submitRequest(pid, 'req-after-cancel-5', '5차 취소 직후 요청');
    assert.equal(afterCancel.status, 'completed');
    assert.equal(afterCancel.finalText, '정상 완료');
  } finally {
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('병렬 위임: 한 턴에 여러 워커에게 동시 delegate_work를 보내고 broadcast/reply_to 누락 회신까지 취합해 완료한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-v120-parallel-'));
  const dataDir = join(root, 'data');
  const dir = join(root, 'proj');
  mkdirSync(dir, { recursive: true });

  let emitHcomEvent: ((ev: { projectId: string; id: number; type: string; instance?: string; data: Record<string, unknown> }) => void) | undefined;
  let nextEventId = 100;
  let reviewOutputReceived = '';

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    replyTimeoutMs: 5000,
    approvalDebounceMs: 15,
    pollIntervalMs: 20,
    createHcom: scope => {
      const base = makeMultiEngineHcom(scope);
      const client = base.client;
      const origSend = client.send.bind(client);
      const origFollow = client.follow.bind(client);
      client.follow = (afterId, onEvent, onError) => {
        emitHcomEvent = onEvent;
        return origFollow(afterId, onEvent, onError);
      };
      client.send = async (sender, target, text) => {
        const receipt = await origSend(sender, target, text);
        const replyId = ++nextEventId;
        setTimeout(() => {
          if (text.includes('50*30')) {
            // 정상 mentions + reply_to 회신
            emitHcomEvent?.({
              projectId: scope.projectId,
              id: replyId,
              type: 'message',
              instance: target.name,
              data: {
                from: target.name,
                sender_kind: 'instance',
                scope: 'mentions',
                delivered_to: [sender.name],
                reply_to: String(receipt.eventId),
                intent: 'inform',
                text: '결과: 1500',
              },
            });
          } else {
            // PowerShell 스플래팅 broadcast + reply_to 누락 회신
            emitHcomEvent?.({
              projectId: scope.projectId,
              id: replyId,
              type: 'message',
              instance: target.name,
              data: {
                from: target.name,
                sender_kind: 'instance',
                scope: 'broadcast',
                delivered_to: [sender.name, 'other-worker'],
                text: '결과: 1400',
              },
            });
          }
        }, 20);
        return receipt;
      };
      return client;
    },
    createCodex: async opts => {
      let turnNo = 0;
      return {
        isAlive: () => true,
        startThread: async () => 'th-parallel-1',
        resumeThread: async id => id,
        runTurn: async input => {
          turnNo++;
          if (turnNo === 1) {
            const workersRes = await opts.onToolCall!({ callId: 'c-list', tool: 'list_workers', arguments: {} });
            const workers = JSON.parse(workersRes.contentItems[0]!.text) as Array<{ workerId: string; name: string }>;
            assert.equal(workers.length, 2);
            const [resA, resB] = await Promise.all([
              opts.onToolCall!({ callId: 'c-del-1', tool: 'delegate_work', arguments: { workerId: workers[0]!.workerId, task: '50*30 계산' } }),
              opts.onToolCall!({ callId: 'c-del-2', tool: 'delegate_work', arguments: { workerId: workers[1]!.workerId, task: '70*20 계산' } }),
            ]);
            assert.equal(resA.success, true);
            assert.equal(resB.success, true);
            return { threadId: 'th-parallel-1', turnId: 't-1', status: 'completed' };
          }
          if ('toolOutput' in input) {
            reviewOutputReceived = input.toolOutput.output;
          }
          return { threadId: 'th-parallel-1', turnId: 't-2', status: 'completed', finalText: 'UI: 1500 / 백엔드: 1400' };
        },
        close: async () => {},
      };
    },
  });

  try {
    const snap = manager.registerProject(dir, { name: 'ParallelProj', defaultWorkerName: 'UI' });
    const pid = snap.project.projectId;
    await manager.addWorker(pid, { name: '백엔드', requestKey: 'add-be-parallel', start: false });

    const done = await manager.submitRequest(pid, 'req-parallel-1', 'UI 50*30, 백엔드 70*20 병렬 계산');
    assert.equal(done.status, 'completed');
    assert.equal(done.finalText, 'UI: 1500 / 백엔드: 1400');
    assert.match(reviewOutputReceived, /1500/);
    assert.match(reviewOutputReceived, /1400/);

    const dels = manager.listDelegations(pid, 'req-parallel-1');
    assert.equal(dels.length, 2);
    assert.ok(dels.every(d => d.status === 'reviewed'));
  } finally {
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('병렬 위임 엣지: 형제 워커 승인 상태 보호, request.codex_reviewing SSE 발행, 한 워커 실패 시 형제 보호·오케스트레이터 복구 및 명시 취소 즉시 중단', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-v120-parallel-edge-'));
  const dataDir = join(root, 'data');
  const dir = join(root, 'proj');
  mkdirSync(dir, { recursive: true });

  let emitHcomEvent: ((ev: { projectId: string; id: number; type: string; instance?: string; data: Record<string, unknown> }) => void) | undefined;
  let nextEventId = 200;
  let scenario: 'approval_isolation' | 'partial_fail_recovery' | 'explicit_cancel' = 'approval_isolation';
  let workerBApprovalClearedPrematurely = false;
  let codexReviewingEventCount = 0;
  let lastReviewOutput = '';

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    replyTimeoutMs: 5000,
    approvalDebounceMs: 15,
    pollIntervalMs: 20,
    createHcom: scope => {
      const base = makeMultiEngineHcom(scope);
      const client = base.client;
      const origSend = client.send.bind(client);
      const origFollow = client.follow.bind(client);
      client.follow = (afterId, onEvent, onError) => {
        emitHcomEvent = onEvent;
        return origFollow(afterId, onEvent, onError);
      };
      client.send = async (sender, target, text) => {
        const receipt = await origSend(sender, target, text);
        if (scenario === 'approval_isolation') {
          if (text.includes('TASK_A')) {
            // 워커 A는 승인 대기 진입 후 잠시 뒤 승인 완료 및 회신
            setTimeout(() => {
              emitHcomEvent?.({
                projectId: scope.projectId,
                id: ++nextEventId,
                type: 'status',
                instance: target.name,
                data: { status: 'blocked', context: 'approval', detail: '파일 쓰기 승인 필요' },
              });
            }, 15);
            setTimeout(() => {
              const reqNow = manager.store.getRequest(scope.projectId, 'req-edge-1');
              if (reqNow?.status !== 'waiting_approval' || !reqNow.pendingApproval) {
                workerBApprovalClearedPrematurely = true;
              }
              emitHcomEvent?.({
                projectId: scope.projectId,
                id: ++nextEventId,
                type: 'message',
                instance: target.name,
                data: {
                  from: target.name,
                  sender_kind: 'instance',
                  scope: 'mentions',
                  delivered_to: [sender.name],
                  reply_to: `#${receipt.eventId}`,
                  intent: 'inform',
                  text: 'A 완료',
                },
              });
            }, 220);
          } else {
            // 워커 B는 워커 A가 waiting_approval 상태일 때 active 이벤트 및 회신을 보냄
            setTimeout(() => {
              emitHcomEvent?.({
                projectId: scope.projectId,
                id: ++nextEventId,
                type: 'status',
                instance: target.name,
                data: { status: 'active', context: 'working' },
              });
            }, 90);
            setTimeout(() => {
              emitHcomEvent?.({
                projectId: scope.projectId,
                id: ++nextEventId,
                type: 'message',
                instance: target.name,
                data: {
                  from: target.name,
                  sender_kind: 'instance',
                  scope: 'mentions',
                  delivered_to: [sender.name],
                  reply_to: String(receipt.eventId),
                  intent: 'inform',
                  text: 'B 완료',
                },
              });
            }, 140);
          }
        } else if (scenario === 'partial_fail_recovery') {
          // 한 워커(A)가 종료되어도 형제 워커(B)는 정상 완료되고 오케스트레이터가 두 결과를 모두 받아 완수한다.
          if (text.includes('TASK_A')) {
            setTimeout(() => {
              emitHcomEvent?.({
                projectId: scope.projectId,
                id: ++nextEventId,
                type: 'life',
                instance: target.name,
                data: { action: 'stopped', reason: 'crash' },
              });
            }, 25);
          } else {
            setTimeout(() => {
              emitHcomEvent?.({
                projectId: scope.projectId,
                id: ++nextEventId,
                type: 'message',
                instance: target.name,
                data: {
                  from: target.name,
                  sender_kind: 'instance',
                  scope: 'mentions',
                  delivered_to: [sender.name],
                  reply_to: String(receipt.eventId),
                  intent: 'inform',
                  text: 'B 정상 완료',
                },
              });
            }, 70);
          }
        }
        return receipt;
      };
      return client;
    },
    createCodex: async opts => {
      let turnNo = 0;
      return {
        isAlive: () => true,
        startThread: async () => 'th-edge-1',
        resumeThread: async id => id,
        runTurn: async input => {
          turnNo++;
          if ('toolOutput' in input) {
            lastReviewOutput = input.toolOutput.output;
            return { threadId: 'th-edge-1', turnId: `t-${turnNo}`, status: 'completed', finalText: '병렬 엣지 완료' };
          }
          const workersRes = await opts.onToolCall!({ callId: `c-list-${turnNo}`, tool: 'list_workers', arguments: {} });
          const workers = JSON.parse(workersRes.contentItems[0]!.text) as Array<{ workerId: string }>;
          await Promise.all([
            opts.onToolCall!({ callId: `c-a-${turnNo}`, tool: 'delegate_work', arguments: { workerId: workers[0]!.workerId, task: 'TASK_A' } }),
            opts.onToolCall!({ callId: `c-b-${turnNo}`, tool: 'delegate_work', arguments: { workerId: workers[1]!.workerId, task: 'TASK_B' } }),
          ]);
          return { threadId: 'th-edge-1', turnId: `t-${turnNo}`, status: 'completed' };
        },
        close: async () => {},
      };
    },
  });

  try {
    const snap = manager.registerProject(dir, { name: 'ParallelEdge', defaultWorkerName: 'WorkerA' });
    const pid = snap.project.projectId;
    await manager.addWorker(pid, { name: 'WorkerB', requestKey: 'add-wb-edge', start: false });

    const unsub = manager.subscribeEvents(ev => {
      if (ev.projectId === pid && ev.kind === 'request.codex_reviewing') {
        codexReviewingEventCount++;
      }
    });

    try {
      // 1. 승인 대기 보호 + #prefix reply_to + request.codex_reviewing SSE 검증
      const done = await manager.submitRequest(pid, 'req-edge-1', '승인 격리 테스트');
      assert.equal(done.status, 'completed');
      assert.equal(workerBApprovalClearedPrematurely, false);
      assert.equal(codexReviewingEventCount, 1);

      // 2. 워커 A 크래시 시 형제 워커 B는 보호되고 오케스트레이터가 실패 통지 + B 회신을 함께 받아 완수
      scenario = 'partial_fail_recovery';
      const recovered = await manager.submitRequest(pid, 'req-edge-2', '부분 실패 복구 테스트');
      assert.equal(recovered.status, 'completed');
      assert.match(lastReviewOutput, /B 정상 완료/);
      assert.match(lastReviewOutput, /워커 실행 실패/);
      const dels2 = manager.listDelegations(pid, 'req-edge-2');
      assert.ok(dels2.some(d => d.status === 'failed'));
      assert.ok(dels2.some(d => d.status === 'reviewed'));

      // 3. 명시적 사용자 취소는 병렬 대기 중인 모든 워커 대기를 즉시 중단
      scenario = 'explicit_cancel';
      const cancelStart = Date.now();
      const cancelPromise = manager.submitRequest(pid, 'req-edge-3', '병렬 취소 테스트');
      await new Promise(r => setTimeout(r, 60));
      await manager.cancelRequest(pid, 'req-edge-3');
      const cancelled = await cancelPromise;
      assert.equal(cancelled.status, 'cancelled');
      assert.ok(Date.now() - cancelStart < 2000);
    } finally {
      unsub();
    }
  } finally {
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});
