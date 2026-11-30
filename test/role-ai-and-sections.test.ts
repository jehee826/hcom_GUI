import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { extractAgyToolCall } from '../src/agy/index.ts';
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
    async clearBannerOverlay() { return false; },
    async readTerminal(): Promise<TerminalState> {
      return { ready: true, promptEmpty: true, inputText: '', lines: ['>'] };
    },
    async clearJammedInput() { return false; },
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

    // Project A: switch orchestrator codex -> agy -> run -> back to codex => resumes SAME codex thread ID + hands off delta context!
    await manager.switchOrchestratorEngine(pidA, 'agy');
    const reqA2 = await manager.submitRequest(pidA, 'req-a2', 'agy turn on A');
    assert.match(reqA2.finalText ?? '', /^\[Antigravity\]/);
    assert.match(reqA2.finalText ?? '', /\[이전 AI 세션 맥락 인계\]/);
    assert.match(reqA2.finalText ?? '', /hello A/);
    assert.match(reqA2.finalText ?? '', /\[현재 사용자 요청\]\nagy turn on A/);
    const aAgyConv = manager.getProjectSnapshot(pidA).codex.threadId;
    assert.ok(aAgyConv?.startsWith('agy-conv-real-'));

    // Second consecutive turn on agy must NOT repeat context handoff
    const reqA2b = await manager.submitRequest(pidA, 'req-a2b', 'agy second turn');
    assert.equal(reqA2b.finalText, '[Antigravity] agy second turn');

    await manager.switchOrchestratorEngine(pidA, 'codex');
    assert.equal(manager.getProjectSnapshot(pidA).codex.threadId, aCodexThread);
    const reqA3 = await manager.submitRequest(pidA, 'req-a3', 'back to codex');
    assert.ok(codexResumedIds.includes(aCodexThread!));
    // Returning to codex receives ONLY delta turns from agy (turn (1) starts at agy turn on A, not hello A)
    assert.match(reqA3.finalText ?? '', /\[이전 AI 세션 맥락 인계\]/);
    assert.match(reqA3.finalText ?? '', /\(1\) 사용자: agy turn on A/);
    assert.match(reqA3.finalText ?? '', /\(2\) 사용자: agy second turn/);

    // Switch back to agy on A => resumes SAME agy conversation ID + receives delta from req-a3!
    await manager.switchOrchestratorEngine(pidA, 'agy');
    assert.equal(manager.getProjectSnapshot(pidA).codex.threadId, aAgyConv);
    const reqA4 = await manager.submitRequest(pidA, 'req-a4', 'back to agy');
    assert.ok(agyResumedIds.includes(aAgyConv!));
    assert.match(reqA4.finalText ?? '', /\[이전 AI 세션 맥락 인계\]/);
    assert.match(reqA4.finalText ?? '', /back to codex/);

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
  assert.equal(html.includes('id="openVscodeBtn"'), true);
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
  assert.equal(appTs.includes('settingsInstructionsInput'), true);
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

test('오케스트레이터에 명령을 보내면 정지 상태인 프로젝트의 모든 워커가 자동으로 함께 켜진다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-v110-autostart-workers-'));
  const dataDir = join(root, 'data');
  const dir = join(root, 'proj');
  mkdirSync(dir, { recursive: true });

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    createCodex: async () => ({
      async startThread() { return 'th-auto-1'; },
      async resumeThread(id) { return id; },
      async runTurn() { return { threadId: 'th-auto-1', turnId: 't-1', status: 'completed', finalText: '확인했습니다.' }; },
      async close() {},
    }),
    createHcom: scope => makeMultiEngineHcom(scope).client,
  });

  try {
    const snap = manager.registerProject(dir, { name: 'AutoStartProj' });
    const pid = snap.project.projectId;
    const w2 = await manager.addWorker(pid, { requestKey: 'add-w2', name: '보조 워커', aiEngine: 'codex', start: false });

    assert.equal(manager.store.listWorkers(pid).length, 2);
    assert.ok(manager.store.listWorkers(pid).every(w => w.status === 'stopped'));

    const res = await manager.submitRequest(pid, 'req-auto-1', '작업 시작해줘');
    assert.equal(res.status, 'completed');

    // 백그라운드 워커 자동 시작 완료 대기
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const workers = manager.store.listWorkers(pid);
      if (workers.every(w => w.status === 'ready')) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    const workersAfter = manager.store.listWorkers(pid);
    assert.equal(workersAfter.length, 2);
    assert.equal(workersAfter.find(w => w.workerId === snap.workers[0]!.workerId)?.status, 'ready');
    assert.equal(workersAfter.find(w => w.workerId === w2.workerId)?.status, 'ready');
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

    // Open validation: bad target -> 400
    const badOpen = await fetch(`${handle.baseUrl}/api/projects/${pid}/open`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ target: 'unknown' }),
    });
    assert.equal(badOpen.status, 400);
  } finally {
    await handle.close();
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});
