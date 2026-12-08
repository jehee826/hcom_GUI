import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ProjectManager, type CodexClient, type HcomClient } from '../src/runtime/index.ts';
import { listProjectSlashCommands, parseSkillFrontmatter, searchProjectFiles } from '../src/server/autocomplete.ts';
import { startGuiServer } from '../src/server/index.ts';

test('parseSkillFrontmatter와 listProjectSlashCommands는 내장 명령 및 프로젝트·사용자 스킬을 중복 없이 수집한다', async () => {
  const parsed = parseSkillFrontmatter('\uFEFF---\nname: "custom-skill"\ndescription: \'설명 텍스트\'\n---\n# body');
  assert.equal(parsed.name, 'custom-skill');
  assert.equal(parsed.description, '설명 텍스트');

  const root = mkdtempSync(join(tmpdir(), 'hcom-ac-skills-'));
  const projDir = join(root, 'proj');
  const fakeHome = join(root, 'home');
  mkdirSync(join(projDir, '.agents', 'skills', 'deploy-helper'), { recursive: true });
  mkdirSync(join(fakeHome, '.agents', 'skills', 'deploy-helper'), { recursive: true });
  mkdirSync(join(fakeHome, '.agents', 'skills', 'global-lint'), { recursive: true });

  writeFileSync(
    join(projDir, '.agents', 'skills', 'deploy-helper', 'SKILL.md'),
    '---\nname: deploy-helper\ndescription: 프로젝트 전용 배포 스킬\n---\n',
    'utf8',
  );
  writeFileSync(
    join(fakeHome, '.agents', 'skills', 'deploy-helper', 'SKILL.md'),
    '---\nname: deploy-helper\ndescription: 전역 배포 스킬(덮어쓰여야 함)\n---\n',
    'utf8',
  );
  writeFileSync(
    join(fakeHome, '.agents', 'skills', 'global-lint', 'SKILL.md'),
    '---\nname: global-lint\ndescription: 전역 린트 스킬\n---\n',
    'utf8',
  );

  try {
    const items = await listProjectSlashCommands(projDir, 'codex', { homeDir: fakeHome, refresh: true });
    assert.equal(items.some(i => i.source === 'builtin' && i.name === 'new'), false);
    assert.ok(items.some(i => i.source === 'builtin' && i.name === 'review'));
    const deploy = items.filter(i => i.name === 'deploy-helper');
    assert.equal(deploy.length, 1);
    assert.equal(deploy[0]?.scope, 'project');
    assert.equal(deploy[0]?.description, '프로젝트 전용 배포 스킬');
    const globalLint = items.find(i => i.name === 'global-lint');
    assert.equal(globalLint?.scope, 'user');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('searchProjectFiles는 Git/비Git 프로젝트에서 무시 폴더를 제외하고 파일명 우선순위로 검색한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-ac-files-'));
  const nonGitDir = join(root, 'plain');
  mkdirSync(join(nonGitDir, 'src', 'web'), { recursive: true });
  mkdirSync(join(nonGitDir, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(nonGitDir, 'src', 'web', 'app.ts'), '// app\n', 'utf8');
  writeFileSync(join(nonGitDir, 'src', 'app-helper.ts'), '// helper\n', 'utf8');
  writeFileSync(join(nonGitDir, 'node_modules', 'pkg', 'app.js'), '// ignored\n', 'utf8');

  const gitDir = join(root, 'repo');
  mkdirSync(join(gitDir, 'backend'), { recursive: true });
  execFileSync('git', ['init'], { cwd: gitDir, stdio: 'ignore', windowsHide: true });
  writeFileSync(join(gitDir, 'backend', 'main.py'), 'print(1)\n', 'utf8');
  writeFileSync(join(gitDir, 'README.md'), '# hi\n', 'utf8');

  try {
    const plainRes = await searchProjectFiles(nonGitDir, 'app');
    assert.ok(plainRes.some(f => f.path === 'src/web/app.ts'));
    assert.equal(plainRes.some(f => f.path.includes('node_modules')), false);

    const gitRes = await searchProjectFiles(gitDir, 'main');
    assert.equal(gitRes[0]?.path, 'backend/main.py');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP /api/projects/:id/commands 와 /files 엔드포인트 및 웹 자동완성 UI 요소가 정상 동작한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-ac-http-'));
  const dataDir = join(root, 'data');
  const projDir = join(root, 'proj');
  mkdirSync(join(projDir, 'src'), { recursive: true });
  writeFileSync(join(projDir, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');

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
      async probeWorker(name, cwd) {
        return { projectId: scope.projectId, name, sessionId: 'c1', status: 'listening', tool: 'antigravity', directory: cwd ?? scope.cwd, hooksBound: true, processBound: true, evidence: 'hcom-managed-binding' };
      },
      async verifyResumedWorker(w) { return w; },
      async stopWorker() {},
      async stopWorkerByName() {},
      async stopLaunch() {},
      async listParticipants() { return []; },
      async getStoppedWorker() { return undefined; },
      async settleWorker() { return true; },
      async readTerminal() { return { ready: true, promptEmpty: true, inputText: '', lines: ['>'] }; },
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

  const srv = await startGuiServer({ manager, appVersion: '1.2.0', port: 0, token: 'ac-test-token' });
  try {
    const snap = manager.registerProject(projDir, { name: 'AcProj' });
    const pid = snap.project.projectId;
    const headers = { authorization: 'Bearer ac-test-token' };

    const cmdRes = await fetch(`${srv.baseUrl}/api/projects/${pid}/commands`, { headers });
    assert.equal(cmdRes.status, 200);
    const cmdJson = await cmdRes.json() as { engine: string; commands: Array<{ name: string; source: string }> };
    assert.equal(cmdJson.engine, 'codex');
    assert.ok(cmdJson.commands.some(c => c.name === 'btw' && c.source === 'builtin'));
    assert.ok(cmdJson.commands.some(c => c.name === 'plan' && c.source === 'builtin'));
    assert.ok(cmdJson.commands.some(c => c.name === 'fast' && c.source === 'builtin'));
    assert.ok(cmdJson.commands.some(c => c.name === 'review' && c.source === 'builtin'));
    assert.ok(cmdJson.commands.some(c => c.name === 'compact' && c.source === 'builtin'));
    assert.equal(cmdJson.commands.some(c => c.name === 'new' && c.source === 'builtin'), false);

    // /btw 사이드 질문 API: 메인 requests DB를 오염시키지 않고 독립 응답을 반환한다.
    const btwRes = await fetch(`${srv.baseUrl}/api/projects/${pid}/btw`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ question: '이 프로젝트 구조 요약해줘', history: [{ question: '이전 질문', answer: '이전 답' }] }),
    });
    assert.equal(btwRes.status, 200);
    const btwJson = await btwRes.json() as { answer: string; engine: string };
    assert.equal(btwJson.answer, 'ok');
    assert.equal(btwJson.engine, 'codex');
    assert.equal(manager.listRequestsPage(pid, { limit: 10 }).total, 0);

    const fileRes = await fetch(`${srv.baseUrl}/api/projects/${pid}/files?q=index`, { headers });
    assert.equal(fileRes.status, 200);
    const fileJson = await fileRes.json() as { files: Array<{ path: string }> };
    assert.ok(fileJson.files.some(f => f.path === 'src/index.ts'));

    const html = readFileSync(join(process.cwd(), 'src', 'web', 'index.html'), 'utf8');
    assert.ok(html.includes('id="composerAutocomplete"'));
    assert.ok(html.includes('id="sideChatSection"'));
    assert.ok(html.includes('id="addSideChatBtn"'));

    const appSrc = readFileSync(join(process.cwd(), 'src', 'web', 'app.ts'), 'utf8');
    assert.ok(appSrc.includes('createSafeExternalLink'));
    assert.ok(appSrc.includes('splitTrailingUrlPunctuation'));
    assert.ok(appSrc.includes("a.rel = 'noopener noreferrer'"));
  } finally {
    await srv.close();
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});
