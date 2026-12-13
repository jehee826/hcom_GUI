import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { HcomAdapter, type Runner } from '../src/hcom/index.ts';
import { captureWorkingTreeStats, computeWorkingTreeDelta, readFileDiffPreview } from '../src/projects/git.ts';
import { extractTerminalActivityLine, ProjectManager } from '../src/runtime/index.ts';
import { startGuiServer } from '../src/server/index.ts';

// 추출한 UI 함수의 회귀 검증은 기존 한국어 출력 기준을 유지한다.
const koreanText = (source: string, values: Record<string, string | number> = {}): string =>
  source.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => Object.hasOwn(values, key) ? String(values[key]) : match);

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
}

test('전역 SSE는 URL 토큰을 거부하고 HttpOnly 세션 쿠키로 연결된다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-gui-sse-auth-'));
  const dataDir = join(root, 'data');
  const repoDir = join(root, 'repo');
  git(root, 'init', '-b', 'main', repoDir);

  const manager = new ProjectManager({ dataDir, codexCommand: 'codex' });
  const srv = await startGuiServer({ manager, appVersion: '1.1.0', port: 0, token: 'secret-token-123' });
  try {
    // 잘못된 토큰은 401
    const badRes = await fetch(`${srv.baseUrl}/api/events?token=wrong-token`);
    assert.equal(badRes.status, 401);

    // 정상 토큰으로 전역 SSE 연결 시 200 text/event-stream 수신 및 project.event 브로드캐스트 확인
    const ctrl = new AbortController();
    const auth = await fetch(`${srv.baseUrl}/api/auth/session`, { method: 'POST', headers: { 'x-hcom-token': 'secret-token-123' } });
    const cookie = auth.headers.get('set-cookie')!.split(';')[0]!;
    assert.equal((await fetch(`${srv.baseUrl}/api/events?token=secret-token-123`)).status, 401);
    const okRes = await fetch(`${srv.baseUrl}/api/events`, { headers: { cookie }, signal: ctrl.signal });
    assert.equal(okRes.status, 200);
    assert.match(okRes.headers.get('content-type') ?? '', /text\/event-stream/i);

    const reader = okRes.body!.getReader();
    const decoder = new TextDecoder();

    // 프로젝트 등록 이벤트를 발생시켜 전역 SSE로 전달되는지 확인
    manager.registerProject(repoDir, { name: 'sse-test' });
    let chunkText = '';
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !chunkText.includes('event: project.event')) {
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise<{ value: undefined; done: true }>(r => setTimeout(() => r({ value: undefined, done: true }), 1500)),
      ]);
      if (value) chunkText += decoder.decode(value, { stream: true });
      if (done) break;
    }
    ctrl.abort();
    assert.match(chunkText, /event: project\.event/);
    assert.match(chunkText, /project\.registered/);
  } finally {
    await srv.close();
    await manager.detachAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Git 한글 파일명 변경 통계와 diff 미리보기 및 바이너리 차단이 정확히 동작한다', () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-gui-git-unicode-'));
  try {
    const repo = join(root, 'repo');
    git(root, 'init', '-b', 'main', repo);
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Tester');

    writeFileSync(join(repo, '한글테스트.txt'), '첫째 줄\n', 'utf8');
    writeFileSync(join(repo, 'sample.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'init unicode & bin');

    const before = captureWorkingTreeStats(repo);
    assert.ok(before !== null);

    // 한글 파일 수정 + 새 한글 untracked 파일 생성 + 바이너리 파일 수정
    writeFileSync(join(repo, '한글테스트.txt'), '첫째 줄\n둘째 줄 추가\n', 'utf8');
    writeFileSync(join(repo, '신규한글파일.md'), '# 제목\n본문\n', 'utf8');
    writeFileSync(join(repo, 'sample.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03, 0xfe]));
    writeFileSync(join(repo, 'untracked.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]));

    const after = captureWorkingTreeStats(repo);
    assert.ok(after !== null);
    assert.ok(after.has('한글테스트.txt'), `한글 경로가 옥탈 이스케이프 없이 그대로 키로 잡혀야 함: ${[...after.keys()].join(', ')}`);
    assert.ok(after.has('신규한글파일.md'), `untracked 한글 경로도 잡혀야 함: ${[...after.keys()].join(', ')}`);

    const delta = computeWorkingTreeDelta(before, after);
    const modifiedKorean = delta.find(d => d.path === '한글테스트.txt');
    assert.ok(modifiedKorean);
    assert.equal(modifiedKorean.status, 'modified');
    assert.equal(modifiedKorean.additions, 1);

    const addedKorean = delta.find(d => d.path === '신규한글파일.md');
    assert.ok(addedKorean);
    assert.equal(addedKorean.status, 'added');

    const koreanDiff = readFileDiffPreview(repo, '한글테스트.txt');
    assert.match(koreanDiff.diff, /둘째 줄 추가/);

    const untrackedDiff = readFileDiffPreview(repo, '신규한글파일.md');
    assert.match(untrackedDiff.diff, /# 제목/);

    const trackedBinDiff = readFileDiffPreview(repo, 'sample.bin');
    assert.match(trackedBinDiff.diff, /Binary files/);

    const untrackedBinDiff = readFileDiffPreview(repo, 'untracked.bin');
    assert.match(untrackedBinDiff.diff, /바이너리 파일/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HcomAdapter listActive 는 잘못된 JSON 출력 시 명확한 한국어 오류를 던진다', async () => {
  const runner: Runner = async args => {
    if (args[0] === 'list') return { code: 0, stderr: '', stdout: 'not-valid-json{{{' };
    return { code: 0, stderr: '', stdout: 'Relay: not configured\n' };
  };
  const adapter = new HcomAdapter({ projectId: 'p1', cwd: 'C:\\proj', hcomDir: 'C:\\hcom' }, runner);
  await adapter.initialize();
  await assert.rejects(adapter.listParticipants(), /참가자 목록 JSON/);
});

test('renderMarkdownSafe 는 비정상 코드펜스·빈 헤딩에서도 무한 루프 없이 안전하게 렌더링한다', () => {
  const css = readFileSync(join(process.cwd(), 'src', 'web', 'styles.css'), 'utf8');
  const html = readFileSync(join(process.cwd(), 'src', 'web', 'index.html'), 'utf8');

  // CSS 복원 및 레이아웃 방어 규칙 검증
  assert.ok(css.includes('.md-h1'), '.md-h1 스타일이 존재해야 합니다.');
  assert.ok(css.includes('.md-h2'), '.md-h2 스타일이 존재해야 합니다.');
  assert.ok(css.includes('.md-h3'), '.md-h3 스타일이 존재해야 합니다.');
  assert.ok(css.includes('.input-row .btn'), '.input-row .btn 줄바꿈 방지 스타일이 존재해야 합니다.');
  assert.ok(css.includes('html.theme-switching'), '테마 전환 잔상 방지 스타일이 존재해야 합니다.');

  // DOM ID 일치 검증
  const appTs = readFileSync(join(process.cwd(), 'src', 'web', 'app.ts'), 'utf8');
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
  const dynamicIds = new Set([...appTs.matchAll(/\.id\s*=\s*'([^']+)'/g)].map(m => m[1]));
  const elRefs = [...new Set([...appTs.matchAll(/\bel<[^>]+>\('([^']+)'\)|document\.getElementById\('([^']+)'\)/g)].map(m => m[1] || m[2]))];
  const missingIds = elRefs.filter(id => !htmlIds.has(id) && !dynamicIds.has(id));
  assert.deepEqual(missingIds, []);

  // dist/ 빌드 유무와 무관하게 src/web/app.ts 에서 마크다운 렌더러를 추출해 경량 DOM 스텁에서 실행
  const startIdx = appTs.indexOf('function splitTrailingUrlPunctuation(');
  const endIdx = appTs.indexOf('function renderDiagnostics(');
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'src/web/app.ts 에서 마크다운 렌더러를 찾을 수 있어야 합니다.');
  const snippet = stripTypeScriptTypes(appTs.slice(startIdx, endIdx), { mode: 'strip' });

  interface StubNode {
    tag: string;
    className: string;
    textContent: string;
    children: StubNode[];
    attrs: Record<string, string>;
    append: (...items: Array<StubNode | string>) => void;
    appendChild: (item: StubNode) => StubNode;
    setAttribute: (k: string, v: string) => void;
    addEventListener: () => void;
  }
  const makeNode = (tag: string, text = ''): StubNode => {
    const node: StubNode = {
      tag,
      className: '',
      textContent: text,
      children: [],
      attrs: {},
      append(...items) {
        for (const it of items) {
          this.children.push(typeof it === 'string' ? makeNode('#text', it) : it);
        }
      },
      appendChild(item) {
        this.children.push(item);
        return item;
      },
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener() {},
    };
    return node;
  };
  const sandbox = {
    t: koreanText,
    URL,
    document: {
      createElement: (tag: string) => makeNode(tag),
      createTextNode: (t: string) => makeNode('#text', t),
    },
    createCopyIconButton: () => makeNode('button', 'copy'),
    navigator: { clipboard: { writeText: async () => {} } },
  };
  const fn = vm.runInNewContext(`${snippet}\nrenderMarkdownSafe;`, sandbox, { timeout: 1000 }) as (s: string) => StubNode;

  // 과거 무한 루프를 유발하던 입력들: 공백·속성이 붙은 코드펜스, 내용 없는 `### `, 닫히지 않은 코드펜스
  const adversarial = [
    '# 제목 1',
    '## 제목 2',
    '### 제목 3',
    '### ',
    '```ts title="example.ts"',
    'const x = 1;',
    '```',
    '| A | B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '```python unclosed fence',
    'print(42)',
  ].join('\n');

  const rendered = fn(adversarial);
  const allClasses: string[] = [];
  const walk = (n: StubNode): void => {
    if (n.className) allClasses.push(n.className);
    for (const c of n.children) walk(c);
  };
  walk(rendered);

  // 굵게(**...**) 안의 마크다운 링크, 백틱 URL, 일반 URL 변환 및 Codex 내부 지시문(::directive{...}) 숨김
  const linkRendered = fn([
    '::browser-complete{title="Attempted updated board verification"}',
    '**1 → [게시판](http://127.0.0.1:3000/board/)에 반영했습니다.**',
    '문서: `http://127.0.0.1:8000/docs` 및 https://example.com/test.',
  ].join('\n'));
  const anchors: Array<{ href?: string; textContent?: string }> = [];
  const allTexts: string[] = [];
  const collectAnchors = (n: StubNode & { href?: string }): void => {
    if (n.tag === 'a') anchors.push({ href: n.href, textContent: n.textContent });
    if (n.textContent) allTexts.push(n.textContent);
    for (const c of n.children) collectAnchors(c as StubNode & { href?: string });
  };
  collectAnchors(linkRendered);
  assert.equal(allTexts.join(' ').includes('browser-complete'), false);
  assert.deepEqual(
    anchors.map(a => a.href),
    ['http://127.0.0.1:3000/board/', 'http://127.0.0.1:8000/docs', 'https://example.com/test'],
  );

  const localRendered = fn([
    '[git-workflow](C:/Users/Dev/.agents/skills/git-workflow/SKILL.md)',
    '**[공백 경로](<C:/Program Files (x86)/app/readme.md>)**',
    '[행 번호](/workspace/app.ts:12)',
    '[파일 URI](file:///C:/Users/Dev/My%20Project/app.ts#L7)',
    '[실행 URI](javascript:alert(1))',
    '[공유 URI](file://server/share/file.md)',
  ].join('\n'));
  const localAnchors: StubNode[] = [];
  const collectLocal = (node: StubNode): void => {
    if (node.attrs['data-local-file']) localAnchors.push(node);
    for (const child of node.children) collectLocal(child);
  };
  collectLocal(localRendered);
  assert.deepEqual(localAnchors.map(node => node.textContent), ['git-workflow', '공백 경로', '행 번호', '파일 URI']);
  assert.deepEqual(localAnchors.map(node => node.attrs['data-local-file']), [
    'C:/Users/Dev/.agents/skills/git-workflow/SKILL.md',
    'C:/Program Files (x86)/app/readme.md',
    '/workspace/app.ts',
    'C:/Users/Dev/My Project/app.ts',
  ]);

  assert.ok(allClasses.some(c => c.includes('md-h1')), 'md-h1 클래스가 생성되어야 합니다.');
  assert.ok(allClasses.some(c => c.includes('md-h2')), 'md-h2 클래스가 생성되어야 합니다.');
  assert.ok(allClasses.some(c => c.includes('md-h3')), 'md-h3 클래스가 생성되어야 합니다.');
  assert.ok(allClasses.some(c => c.includes('md-code-card')), '속성이 붙은 코드펜스도 코드 블록으로 렌더링되어야 합니다.');
  assert.ok(allClasses.some(c => c.includes('md-table')), '마크다운 테이블이 렌더링되어야 합니다.');
});

test('초기 CLI 환경 안내 모달은 미설치·미로그인 조건에서만 자동 표시되고 공식 안내 링크·UI 요소를 갖춘다', () => {
  const html = readFileSync(join(process.cwd(), 'src', 'web', 'index.html'), 'utf8');
  const css = readFileSync(join(process.cwd(), 'src', 'web', 'styles.css'), 'utf8');
  const appTs = readFileSync(join(process.cwd(), 'src', 'web', 'app.ts'), 'utf8');
  const electronMain = readFileSync(join(process.cwd(), 'electron', 'main.ts'), 'utf8');

  for (const id of ['cliSetupModal', 'cliSetupModalTitle', 'cliSetupSummary', 'cliSetupList', 'cliSetupRecheckBtn', 'cliSetupDoneBtn']) {
    assert.ok(html.includes(`id="${id}"`), `index.html 에 #${id} 요소가 존재해야 합니다.`);
  }
  for (const cls of ['.cli-setup-summary', '.cli-setup-card', '.cli-setup-badge.is-ready', '.cli-setup-badge.is-auth', '.cli-setup-badge.is-missing', '.cli-setup-cmd-row']) {
    assert.ok(css.includes(cls), `styles.css 에 ${cls} 스타일이 존재해야 합니다.`);
  }
  assert.ok(electronMain.includes('shell.openExternal'), 'Electron 메인 프로세스에서 https 외부 안내 링크를 열 수 있어야 합니다.');

  const startIdx = appTs.indexOf('function isCliReady(');
  const endIdx = appTs.indexOf('function hasAnyOpenModal(');
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'src/web/app.ts 에서 CLI 준비 판별 함수를 찾을 수 있어야 합니다.');
  const snippet = stripTypeScriptTypes(appTs.slice(startIdx, endIdx), { mode: 'strip' });
  const needsInitialCliSetup = vm.runInNewContext(`${snippet}\nneedsInitialCliSetup;`, {}, { timeout: 1000 }) as (diag: {
    codex: { ok: boolean; authenticated?: boolean };
    agy: { ok: boolean; authenticated?: boolean };
    hcom: { ok: boolean };
  }) => boolean;

  assert.equal(needsInitialCliSetup({ codex: { ok: false }, agy: { ok: false }, hcom: { ok: false } }), true);
  assert.equal(needsInitialCliSetup({ codex: { ok: false }, agy: { ok: false }, hcom: { ok: true } }), true);
  assert.equal(needsInitialCliSetup({ codex: { ok: true, authenticated: false }, agy: { ok: false }, hcom: { ok: true } }), true);
  assert.equal(needsInitialCliSetup({ codex: { ok: true, authenticated: true }, agy: { ok: true, authenticated: true }, hcom: { ok: false } }), true);
  assert.equal(needsInitialCliSetup({ codex: { ok: true, authenticated: true }, agy: { ok: false }, hcom: { ok: true } }), false);
  assert.equal(needsInitialCliSetup({ codex: { ok: false }, agy: { ok: true, authenticated: true }, hcom: { ok: true } }), false);
});

test('Codex 스타일 로그 요약·탐색 그룹핑·명령 병합 및 워커 터미널 진행 추출이 동작한다', () => {
  // 1. 워커 터미널 활동 한 줄 추출 (ANSI·프롬프트·단축키 안내 제외)
  assert.equal(
    extractTerminalActivityLine([
      '────────────────────────',
      '\x1B[36m⠋ Reading SKILL.md...\x1B[0m',
      '92% context left · Esc to cancel',
      '> ',
    ]),
    'Reading SKILL.md...',
  );
  assert.equal(
    extractTerminalActivityLine(['───────', '> ', '❯ ', 'Esc to cancel']),
    null,
  );

  // 2. 프론트엔드 Codex 스타일 헬퍼 검증 및 불친절한 내부 문구 제거 확인
  const appTs = readFileSync(join(process.cwd(), 'src', 'web', 'app.ts'), 'utf8');
  assert.equal(appTs.includes('CLI 응답 대기 중'), false, '불친절한 내부 문구(CLI 응답 대기 중)가 제거되어야 합니다.');
  assert.equal(appTs.includes('워커 회신 대기 중...'), false, '정지된 위임 대기 문구가 제거되어야 합니다.');

  const startIdx = appTs.indexOf('function formatElapsedSeconds(');
  const endIdx = appTs.indexOf('function codexStepIcon(');
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'src/web/app.ts 에서 Codex 로그 헬퍼를 찾을 수 있어야 합니다.');
  const snippet = stripTypeScriptTypes(appTs.slice(startIdx, endIdx), { mode: 'strip' });
  const helpers = vm.runInNewContext(
    `${snippet}\n({ pickCodexHeadline, formatCompletedWorkSummary, groupCodexTimeline });`,
    { statusLabel: (s: string) => s, t: koreanText },
    { timeout: 1000 },
  ) as {
    pickCodexHeadline: (entries: Array<{ ts: string; source: 'codex' | 'worker'; kind: string; summary: string; detail?: string }>, status: string) => string;
    formatCompletedWorkSummary: (entries: Array<{ ts: string; source: 'codex' | 'worker'; kind: string; summary: string }>, duration: string | null, status: string) => string;
    groupCodexTimeline: (entries: Array<{ ts: string; source: 'codex' | 'worker'; kind: string; summary: string; detail?: string }>) => Array<{ type: string; items?: unknown[]; output?: string }>;
  };

  assert.equal(helpers.pickCodexHeadline([], 'codex_running'), '생각하는 중');
  assert.equal(helpers.pickCodexHeadline([], 'worker_working'), '워커 작업 중');
  assert.equal(
    helpers.pickCodexHeadline([
      { ts: '2026-12-08T00:00:01Z', source: 'codex', kind: 'explore', summary: 'SKILL.md 확인 중' },
      { ts: '2026-12-08T00:00:02Z', source: 'codex', kind: 'command_output', summary: 'noisy stdout line' },
      { ts: '2026-12-08T00:00:03Z', source: 'codex', kind: 'answer_streaming', summary: 'partial answer' },
    ], 'codex_running'),
    'SKILL.md 확인 중',
  );

  const sampleEntries = [
    { ts: '2026-12-08T00:00:01Z', source: 'codex' as const, kind: 'explore', summary: 'README.md 읽는 중' },
    { ts: '2026-12-08T00:00:02Z', source: 'codex' as const, kind: 'explore', summary: 'SKILL.md 확인 중' },
    { ts: '2026-12-08T00:00:03Z', source: 'codex' as const, kind: 'command_start', summary: '$ npm test' },
    { ts: '2026-12-08T00:00:04Z', source: 'codex' as const, kind: 'command_output', summary: '66 pass', detail: 'tests 66\npass 66' },
    { ts: '2026-12-08T00:00:05Z', source: 'codex' as const, kind: 'command_done', summary: '$ npm test', detail: '$ npm test\npass 66' },
    { ts: '2026-12-08T00:00:06Z', source: 'codex' as const, kind: 'file_change', summary: 'src/web/app.ts 수정' },
    { ts: '2026-12-08T00:00:07Z', source: 'codex' as const, kind: 'answer_streaming', summary: '완료했습니다' },
  ];
  const grouped = helpers.groupCodexTimeline(sampleEntries);
  assert.equal(grouped.length, 3);
  assert.equal(grouped[0]?.type, 'explore_group');
  assert.equal(grouped[0]?.items?.length, 2);
  assert.equal(grouped[1]?.type, 'command_step');
  assert.match(grouped[1]?.output ?? '', /pass 66/);
  assert.equal(grouped[2]?.type, 'step');

  const doneText = helpers.formatCompletedWorkSummary(sampleEntries, '18초 작업함', 'completed');
  assert.equal(doneText, '18초 작업함 · 탐색 2, 명령 1, 파일 1 수정');
});
