import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertAuthorizedIpcEvent, isPathWithinAllowedRoots } from '../electron/local-file.ts';
import { sessionEnvironment } from '../src/session-env.ts';
import { createUsageLoader, type CodexRateLimitsSnapshot } from '../src/server/usage.ts';
import { createUsageSettings } from '../src/server/usage-settings.ts';
import { ProjectManager } from '../src/runtime/index.ts';
import { startGuiServer } from '../src/server/index.ts';

test('SEC04 자식 프로세스에 공급자별 가짜 자격증명만 전달한다', () => {
  const source = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: tmpdir(),
    OPENAI_API_KEY: 'fake-openai', ANTHROPIC_API_KEY: 'fake-anthropic', GEMINI_API_KEY: 'fake-gemini',
    AWS_SECRET_ACCESS_KEY: 'fake-aws', RANDOM_SECRET: 'fake-unrelated', NODE_OPTIONS: '--require=untrusted', HCOM_NAME: 'parent', CODEX_HOME: tmpdir() };
  for (const provider of ['codex', 'agy', 'hcom', 'none', 'claude', 'gemini'] as const) {
    const env = sessionEnvironment(source, undefined, provider);
    const received = JSON.parse(execFileSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], { env, windowsHide: true, encoding: 'utf8' }));
    assert.equal(received.AWS_SECRET_ACCESS_KEY, undefined); assert.equal(received.RANDOM_SECRET, undefined);
    assert.equal(received.NODE_OPTIONS, undefined); assert.equal(received.HCOM_NAME, undefined);
    assert.equal(received.OPENAI_API_KEY, provider === 'codex' ? source.OPENAI_API_KEY : undefined);
    assert.equal(received.ANTHROPIC_API_KEY, provider === 'claude' ? source.ANTHROPIC_API_KEY : undefined);
    assert.equal(received.GEMINI_API_KEY, ['agy', 'gemini'].includes(provider) ? source.GEMINI_API_KEY : undefined);
  }
});

test('SEC04 사용량 조회 OFF는 공급자 접근 경로에 진입하지 않으며 동의는 재실행 후 유지된다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-usage-consent-'));
  try {
    const settings = createUsageSettings(root); let claude = 0, gemini = 0;
    const loader = createUsageLoader('fake', 120000, settings.get, {
      codex: async () => ({ available: false } as CodexRateLimitsSnapshot), agy: async () => null,
      claude: async () => { claude++; return null; }, gemini: async () => { gemini++; return null; },
    });
    await loader(true); assert.equal(claude, 0); assert.equal(gemini, 0);
    settings.set({ claude: true, gemini: false }); await loader();
    assert.equal(claude, 1); assert.equal(gemini, 0);
    assert.deepEqual(createUsageSettings(root).get(), { claude: true, gemini: false });
    settings.set({ claude: false, gemini: true }); await loader();
    assert.equal(claude, 1); assert.equal(gemini, 1);
    settings.set({ claude: false, gemini: false }); await loader(true);
    assert.equal(claude, 1); assert.equal(gemini, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('계정 한도 수동 갱신은 캐시를 건너뛰고 진행 중 조회를 공유한다', async () => {
  const previous = { available: false, planType: null } as CodexRateLimitsSnapshot;
  const current = { ...previous, planType: 'plus' };
  let resolveRefresh!: (value: CodexRateLimitsSnapshot) => void;
  const refresh = new Promise<CodexRateLimitsSnapshot>(resolve => { resolveRefresh = resolve; });
  let reads = 0;
  const load = createUsageLoader(undefined, 120_000, undefined, {
    codex: () => ++reads === 1 ? Promise.resolve(previous) : refresh,
    agy: async () => null,
  });

  assert.equal((await load()).codex, previous);
  assert.equal((await load()).codex, previous);
  const manual = load(true);
  const repeatedManual = load(true);
  const scheduled = load();
  assert.equal(reads, 2);
  resolveRefresh(current);
  for (const result of await Promise.all([manual, repeatedManual, scheduled])) {
    assert.equal(result.codex, current);
  }
  assert.equal((await load()).codex, current);
  assert.equal(reads, 2);
});

test('SEC04 hcom 메타데이터 조회에는 키를 주지 않고 실행 공급자의 가짜 키만 전달한다', () => {
  const source = sessionEnvironment(process.env);
  const script = `
    import { HcomAdapter } from ${JSON.stringify(new URL('../src/hcom/index.ts', import.meta.url).href)};
    const calls = [];
    const adapter = new HcomAdapter({ projectId: 'fixture', cwd: process.cwd(), hcomDir: process.cwd() }, async (args, env) => {
      calls.push({ args, env });
      if (args[0] === 'relay') return { code: 0, stdout: 'Relay: disabled', stderr: '' };
      return { code: 0, stdout: JSON.stringify({ launched: 1, failed: 0, names: ['fixture'], batch_id: 'fake', readiness: { status: 'ready' } }), stderr: '' };
    });
    await adapter.initialize();
    await adapter.launchWorker({ engine: 'codex' });
    await adapter.launchWorker({ engine: 'agy', permissionMode: 'read-only' });
    process.stdout.write(JSON.stringify(calls));
  `;
  const calls = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    windowsHide: true, encoding: 'utf8', env: { ...source, OPENAI_API_KEY: 'fake-openai', GEMINI_API_KEY: 'fake-gemini',
      ANTHROPIC_API_KEY: 'fake-anthropic', AWS_SECRET_ACCESS_KEY: 'fake-aws' },
  }));
  assert.equal(calls[0].env.OPENAI_API_KEY, undefined);
  assert.equal(calls[0].env.GEMINI_API_KEY, undefined);
  assert.equal(calls[1].env.OPENAI_API_KEY, 'fake-openai');
  assert.ok(calls[1].args.includes('read-only'));
  assert.equal(calls[1].args.includes('danger-full-access'), false);
  assert.equal(calls[1].env.GEMINI_API_KEY, undefined);
  assert.equal(calls[2].env.GEMINI_API_KEY, 'fake-gemini');
  assert.equal(calls[2].env.OPENAI_API_KEY, undefined);
  for (const call of calls) {
    assert.equal(call.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(call.env.AWS_SECRET_ACCESS_KEY, undefined);
  }
});

test('SEC05 쿠키·URL 토큰을 쓰지 않고 동일 포트 Origin과 x-hcom-token 헤더로만 API·SSE를 인증한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-header-auth-'));
  const manager = new ProjectManager({ dataDir: root, codexCommand: 'fake' });
  const server = await startGuiServer({ manager, appVersion: 'test', token: 'fake-token-not-for-logs' });
  try {
    // URL 쿼리 토큰 거부
    assert.equal((await fetch(server.baseUrl + '/api/events?token=fake-token-not-for-logs')).status, 401);
    // 포트 간 공유 위험이 있는 세션 쿠키 발급 경로 제거 확인
    const sessionRes = await fetch(server.baseUrl + '/api/auth/session', { method: 'POST', headers: { 'x-hcom-token': server.token } });
    assert.equal(sessionRes.status, 404);
    assert.equal(sessionRes.headers.get('set-cookie'), null);
    // 쿠키 단독 요청 거부
    assert.equal((await fetch(server.baseUrl + '/api/health', { headers: { cookie: 'hcom_session=fake-token-not-for-logs' } })).status, 401);
    // 다른 포트·다른 Origin·null Origin은 유효 토큰이 있어도 403 차단
    const headers = { 'x-hcom-token': server.token };
    assert.equal((await fetch(server.baseUrl + '/api/health', { headers: { ...headers, origin: 'http://localhost:12345' } })).status, 403);
    assert.equal((await fetch(server.baseUrl + '/api/health', { headers: { ...headers, origin: 'http://127.0.0.1:9999' } })).status, 403);
    assert.equal((await fetch(server.baseUrl + '/api/health', { headers: { ...headers, origin: 'null' } })).status, 403);
    assert.equal((await fetch(server.baseUrl + '/api/health', { headers: { ...headers, 'sec-fetch-site': 'cross-site' } })).status, 403);
    // 동일 포트 Origin + 헤더 토큰 요청 성공 및 Set-Cookie 미발행 확인
    const health = await fetch(server.baseUrl + '/api/health', { headers: { ...headers, origin: server.baseUrl, 'sec-fetch-site': 'same-origin' } });
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('set-cookie'), null);
    const events = await fetch(server.baseUrl + '/api/events', { headers: { ...headers, origin: server.baseUrl } });
    assert.equal(events.status, 200);
    assert.equal(events.headers.get('set-cookie'), null);
    assert.match(events.headers.get('content-type')!, /text\/event-stream/);
    await events.body?.cancel();
    const access = await fetch(server.baseUrl + '/api/usage/access', { headers });
    assert.deepEqual(await access.json(), { claude: false, gemini: false });

    const settingsUrl = server.baseUrl + '/api/usage/access';
    const jsonHeaders = { 'content-type': 'application/json' };
    const badJson = { method: 'PATCH', body: 'invalid-json-fixture' };
    const unauthenticated = await fetch(settingsUrl, { ...badJson, headers: jsonHeaders });
    assert.equal(unauthenticated.status, 401);
    const malformed = await fetch(settingsUrl, { ...badJson, headers: { ...headers, ...jsonHeaders } });
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), { error: '요청 본문 형식이 올바르지 않습니다.' });
    const oversized = await fetch(settingsUrl, {
      method: 'PATCH', headers: { ...headers, ...jsonHeaders }, body: JSON.stringify('x'.repeat(1024 * 1024)),
    });
    assert.equal(oversized.status, 413);
    assert.deepEqual(await oversized.json(), { error: '요청 본문이 최대 크기를 초과했습니다.' });

    // Electron 메인 프로세스가 환경변수로 인증 토큰을 파일에 쓰지 않는지 확인
    const electronMain = readFileSync(join(process.cwd(), 'electron', 'main.ts'), 'utf8');
    assert.equal(electronMain.includes('HCOM_GUI_TEST_INFO_FILE'), false);
    // 웹 부트스트랩이 URL 쿼리·해시에서 인증 토큰을 읽지 않는지 확인
    const webApp = readFileSync(join(process.cwd(), 'src', 'web', 'app.ts'), 'utf8');
    assert.equal(/location\.(?:search|hash)[^\n]*get\(['"]token['"]\)/.test(webApp), false);
    assert.equal(/new URLSearchParams\(window\.location\.(?:search|hash)/.test(webApp), false);
  } finally { await server.close(); await manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); }
});

test('Electron IPC 발신자·메인 프레임·정확한 Origin 및 파일 위치 열기 허용 루트를 검증한다', () => {
  const mainFrame = { url: 'http://127.0.0.1:43120/' };
  const subFrame = { url: 'http://127.0.0.1:43120/' };
  const wrongOriginFrame = { url: 'http://127.0.0.1:9999/' };
  const nullOriginFrame = { url: 'about:blank' };
  const expectedWc = { mainFrame };

  // 정상 메인 창 + 메인 프레임 + 동일 Origin 허용
  assert.doesNotThrow(() => assertAuthorizedIpcEvent({ sender: expectedWc, senderFrame: mainFrame }, expectedWc, 'http://127.0.0.1:43120'));
  // 다른 창·서브프레임·다른 포트·null Origin·닫힌 창 모두 차단
  assert.throws(() => assertAuthorizedIpcEvent({ sender: { mainFrame }, senderFrame: mainFrame }, expectedWc, 'http://127.0.0.1:43120'));
  assert.throws(() => assertAuthorizedIpcEvent({ sender: expectedWc, senderFrame: subFrame }, expectedWc, 'http://127.0.0.1:43120'));
  assert.throws(() => assertAuthorizedIpcEvent({ sender: expectedWc, senderFrame: wrongOriginFrame }, { mainFrame: wrongOriginFrame }, 'http://127.0.0.1:43120'));
  assert.throws(() => assertAuthorizedIpcEvent({ sender: expectedWc, senderFrame: nullOriginFrame }, { mainFrame: nullOriginFrame }, 'http://127.0.0.1:43120'));
  assert.throws(() => assertAuthorizedIpcEvent({ sender: expectedWc, senderFrame: mainFrame }, null, 'http://127.0.0.1:43120'));

  // Electron 메인 프로세스의 3개 IPC 핸들러 모두 authorizeIpc 호출 및 webview·리다이렉트 차단 확인
  const electronMain = readFileSync(join(process.cwd(), 'electron', 'main.ts'), 'utf8');
  assert.match(electronMain, /ipcMain\.handle\('hcomGui:getConfig'[\s\S]{0,80}authorizeIpc\(event\)/);
  assert.match(electronMain, /ipcMain\.handle\('hcomGui:revealLocalFile'[\s\S]{0,80}authorizeIpc\(event\)/);
  assert.match(electronMain, /ipcMain\.handle\('hcomGui:pickFolder'[\s\S]{0,80}authorizeIpc\(event\)/);
  assert.ok(electronMain.includes("'will-redirect'"));
  assert.ok(electronMain.includes("'will-attach-webview'"));
  // 서버 CSP가 불필요한 임의 로컬 포트 대신 connect-src 'self'만 허용하는지 확인
  const serverSrc = readFileSync(join(process.cwd(), 'src', 'server', 'index.ts'), 'utf8');
  assert.ok(serverSrc.includes("connect-src 'self';"));

  // 허용 루트 검사(내부 파일 허용, 외부 파일·외부 심볼릭 링크 차단)
  const root = mkdtempSync(join(tmpdir(), 'hcom-ipc-roots-'));
  try {
    const projectDir = join(root, 'project');
    const outsideDir = join(root, 'outside');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const insideFile = join(projectDir, 'inside.txt');
    const outsideFile = join(outsideDir, 'secret.txt');
    writeFileSync(insideFile, 'ok');
    writeFileSync(outsideFile, 'outside');
    assert.equal(isPathWithinAllowedRoots(insideFile, [projectDir]), true);
    assert.equal(isPathWithinAllowedRoots(outsideFile, [projectDir]), false);
    const linkDir = join(projectDir, 'linked-out');
    symlinkSync(outsideDir, linkDir, 'junction');
    assert.equal(isPathWithinAllowedRoots(join(linkDir, 'secret.txt'), [projectDir]), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
