import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ProjectManager, type CodexClient, type HcomClient } from '../src/runtime/index.ts';
import { compareSemver, createCliUpdateManager, extractSemver, resolveTrustedNpmRunner, runDefaultCliUpdate } from '../src/server/cli-updates.ts';
import type { CliDiagnostics } from '../src/server/diagnostics.ts';
import { startGuiServer } from '../src/server/index.ts';

test('extractSemver와 compareSemver는 CLI 버전 문자열을 정확히 파싱·비교한다', () => {
  assert.equal(extractSemver('codex-cli 0.118.0'), '0.118.0');
  assert.equal(extractSemver('hcom 0.7.31'), '0.7.31');
  assert.equal(extractSemver('v1.5.26-beta.1'), '1.5.26');
  assert.equal(extractSemver('unknown'), null);

  assert.equal(compareSemver('0.7.31', '0.7.32'), -1);
  assert.equal(compareSemver('0.7.31', '0.7.31'), 0);
  assert.equal(compareSemver('1.10.0', '1.9.9'), 1);
});

test('GET /api/cli-updates와 POST /api/cli-updates/:cli/update가 업데이트 감지·실행·뱃지 해제를 정확히 처리한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-cli-upd-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });

  let currentHcomVer = 'hcom 0.7.31';
  let currentCodexVer = 'codex-cli 0.120.0';
  let updateCalls = 0;
  let lastCodexTarget: string | null | undefined;

  const getDiagnostics = (): CliDiagnostics => ({
    codex: { ok: true, path: 'C:\\Users\\test\\AppData\\Roaming\\npm\\codex.cmd', version: currentCodexVer, authenticated: true },
    hcom: { ok: true, path: 'C:\\Users\\test\\.local\\bin\\hcom.exe', version: currentHcomVer },
    agy: { ok: true, path: 'C:\\Users\\test\\AppData\\Local\\agy\\bin\\agy.exe', version: '1.5.26', authenticated: true },
  });

  const cliUpdates = createCliUpdateManager({
    getDiagnostics,
    fetchLatest: async key => (key === 'hcom' ? '0.7.32' : key === 'codex' ? '0.121.0' : null),
    runUpdate: async (key, _diag, targetVersion) => {
      updateCalls++;
      if (key === 'hcom') {
        currentHcomVer = 'hcom 0.7.32';
        return { ok: true, output: 'updated to 0.7.32', message: 'hcom CLI 업데이트를 완료했습니다.' };
      }
      if (key === 'codex') {
        lastCodexTarget = targetVersion;
        currentCodexVer = `codex-cli ${targetVersion}`;
        return { ok: true, output: `updated to ${targetVersion}`, message: `Codex CLI v${targetVersion} 업데이트를 완료했습니다.` };
      }
      return { ok: false, output: '', message: 'unsupported' };
    },
  });

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'mock-codex',
    createHcom: (scope): HcomClient => ({
      scope,
      async initialize() {},
      async startCodex(t) { return { projectId: scope.projectId, name: 'o', sessionId: t, tool: 'adhoc', status: 'listening' }; },
      async stopCodex() {},
      async launchWorker() { return { name: 'w', batchId: 'b', readiness: 'ready' }; },
      async resumeWorker(w) { return { name: w.name, batchId: 'b', readiness: 'ready' }; },
      async probeWorker() { throw new Error('unused'); },
      async verifyResumedWorker(w) { return w; },
      async stopWorker() {},
      async stopWorkerByName() {},
      async stopLaunch() {},
      async listParticipants() { return []; },
      async getStoppedWorker() { return undefined; },
      async settleWorker() { return true; },
      async readTerminal() { return { ready: true, promptEmpty: true, inputText: '', lines: [] }; },
      async send() { return { eventId: 1, deliveredTo: [] }; },
      follow() { return async () => {}; },
    }),
    createCodex: async (): Promise<CodexClient> => ({
      isAlive: () => true,
      async startThread() { return 'th-1'; },
      async resumeThread(id) { return id; },
      async runTurn() { return { threadId: 'th-1', turnId: 't1', status: 'completed', finalText: 'ok' }; },
      async close() {},
    }),
  });

  const srv = await startGuiServer({
    manager,
    appVersion: '1.2.0',
    port: 0,
    token: 'upd-test-token',
    getDiagnostics,
    cliUpdates,
  });

  try {
    const headers = { authorization: 'Bearer upd-test-token' };

    // 1. 초기 확인: hcom 0.7.31 -> 0.7.32, codex 0.120.0 -> 0.121.0 업데이트 감지
    const r1 = await fetch(`${srv.baseUrl}/api/cli-updates`, { headers });
    assert.equal(r1.status, 200);
    const j1 = await r1.json() as { hasUpdates: boolean; updateCount: number; items: Record<string, { updateAvailable: boolean; latestVersion: string | null; updateCommand: string | null }> };
    assert.equal(j1.hasUpdates, true);
    assert.equal(j1.updateCount, 2);
    assert.equal(j1.items.hcom?.updateAvailable, true);
    assert.equal(j1.items.hcom?.latestVersion, '0.7.32');
    assert.equal(j1.items.codex?.updateAvailable, true);
    assert.equal(j1.items.codex?.updateCommand, 'npm install -g @openai/codex@0.121.0');

    // 2. 잘못된 CLI 이름 400 거절 + Codex 미승인/불일치 targetVersion 400 거절
    const bad = await fetch(`${srv.baseUrl}/api/cli-updates/unknown/update`, { method: 'POST', headers });
    assert.equal(bad.status, 400);
    const codexNoVer = await fetch(`${srv.baseUrl}/api/cli-updates/codex/update`, { method: 'POST', headers });
    assert.equal(codexNoVer.status, 400);
    const codexWrongVer = await fetch(`${srv.baseUrl}/api/cli-updates/codex/update`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ targetVersion: '9.9.9' }),
    });
    assert.equal(codexWrongVer.status, 400);
    assert.equal(updateCalls, 0);

    // 3. hcom + 승인된 정확한 Codex 버전 업데이트 실행 -> hasUpdates=false로 뱃지 해제
    const r2 = await fetch(`${srv.baseUrl}/api/cli-updates/hcom/update`, { method: 'POST', headers });
    assert.equal(r2.status, 200);
    const j2 = await r2.json() as { ok: boolean; updates: { hasUpdates: boolean; updateCount: number } };
    assert.equal(j2.ok, true);
    assert.equal(j2.updates.updateCount, 1);

    const r3 = await fetch(`${srv.baseUrl}/api/cli-updates/codex/update`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ targetVersion: '0.121.0' }),
    });
    assert.equal(r3.status, 200);
    const j3 = await r3.json() as { ok: boolean; updates: { hasUpdates: boolean; updateCount: number } };
    assert.equal(j3.ok, true);
    assert.equal(lastCodexTarget, '0.121.0');
    assert.equal(updateCalls, 2);
    assert.equal(j3.updates.hasUpdates, false);
    assert.equal(j3.updates.updateCount, 0);

    // 4. 전역 @latest 미사용 및 설정 버튼 빨간 뱃지 마크업 확인
    const cliUpdatesSrc = readFileSync(join(process.cwd(), 'src', 'server', 'cli-updates.ts'), 'utf8');
    assert.equal(cliUpdatesSrc.includes('@openai/codex@latest'), false);
    const html = readFileSync(join(process.cwd(), 'src', 'web', 'index.html'), 'utf8');
    assert.ok(html.includes('id="settingsUpdateBadge"'));
  } finally {
    await srv.close();
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Windows npm 폴백은 검증된 node.exe + npm-cli.js 쌍만 인자 배열로 실행하고 미확인 시 차단하며 업데이트 후 버전을 재확인한다', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'hcom-npm-runner-')));
  try {
    // 1. 신뢰 가능한 node.exe + sibling npm-cli.js 검증 및 비정상 실행 파일(hcom_gui.exe) 거부
    const goodDir = join(root, 'nodejs');
    const npmBinDir = join(goodDir, 'node_modules', 'npm', 'bin');
    mkdirSync(npmBinDir, { recursive: true });
    const fakeNode = join(goodDir, 'node.exe');
    const fakeNpmCli = join(npmBinDir, 'npm-cli.js');
    writeFileSync(fakeNode, 'stub');
    writeFileSync(fakeNpmCli, '// stub');

    const badAppExe = join(root, 'hcom_gui.exe');
    writeFileSync(badAppExe, 'stub');
    const badNodeOnly = join(root, 'orphan', 'node.exe');
    mkdirSync(join(root, 'orphan'), { recursive: true });
    writeFileSync(badNodeOnly, 'stub');

    assert.equal(await resolveTrustedNpmRunner({ platform: 'win32', candidateNodePaths: [badAppExe, badNodeOnly] }), null);
    const resolved = await resolveTrustedNpmRunner({ platform: 'win32', candidateNodePaths: [badAppExe, fakeNode] });
    assert.ok(resolved);
    assert.equal(resolved.executable.toLowerCase(), fakeNode.toLowerCase());
    assert.deepEqual(resolved.baseArgs.map(a => a.toLowerCase()), [fakeNpmCli.toLowerCase()]);

    // 2. 가짜 실행기 테스트: codex update 미지원 시 verified node.exe + npm-cli.js로 고정 버전 실행
    const diag: CliDiagnostics = {
      codex: { ok: true, path: 'C:\\Users\\test\\AppData\\Roaming\\npm\\codex.cmd', version: 'codex-cli 0.120.0', authenticated: true },
      hcom: { ok: true, path: 'hcom', version: 'hcom 0.7.31' },
      agy: { ok: true, path: 'agy', version: '1.5.26', authenticated: true },
    };
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const okRes = await runDefaultCliUpdate('codex', diag, '0.121.0', {
      resolveNpmRunner: async () => resolved,
      execFile: async (file, args) => {
        calls.push({ file, args });
        if (args[0] === 'update') throw new Error('unrecognized subcommand update');
        return { stdout: 'added 1 package', stderr: '' };
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.file, resolved.executable);
    assert.deepEqual(calls[1]!.args, [resolved.baseArgs[0]!, 'install', '-g', '@openai/codex@0.121.0']);

    // 3. 신뢰할 수 있는 Node/npm 미확인 시 폴백 차단 + 수동 안내
    const blockedRes = await runDefaultCliUpdate('codex', diag, '0.121.0', {
      resolveNpmRunner: async () => null,
      execFile: async () => { throw new Error('unrecognized subcommand update'); },
    });
    assert.equal(blockedRes.ok, false);
    assert.match(blockedRes.message, /npm install -g @openai\/codex@0\.121\.0/);

    // 4. 업데이트 명령이 0으로 끝나도 실제 설치 버전이 오르지 않았으면 실패로 판정
    const staleMgr = createCliUpdateManager({
      getDiagnostics: () => diag,
      fetchLatest: async key => (key === 'codex' ? '0.121.0' : null),
      runUpdate: async () => ({ ok: true, output: 'noop', message: 'ok' }),
    });
    const staleResult = await staleMgr.update('codex', '0.121.0');
    assert.equal(staleResult.ok, false);
    assert.match(staleResult.message, /확인되지 않았습니다/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
