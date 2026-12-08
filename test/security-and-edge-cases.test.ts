import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { killProcessTree } from '../src/process-tree.ts';
import { readFileDiffPreview, validateRelativeDocPath } from '../src/projects/git.ts';
import { ProjectManager } from '../src/runtime/index.ts';
import { startGuiServer } from '../src/server/index.ts';

function rawHttpGet(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('보안 1: 잘못된 Host 헤더(DNS rebinding)를 403 차단하고 기본 보안 헤더를 응답한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-sec-host-'));
  const manager = new ProjectManager({ dataDir: join(root, 'data'), codexCommand: 'mock-codex' });
  const srv = await startGuiServer({ manager, appVersion: '1.3.0', port: 0, token: 'sec-tok-1' });
  try {
    const badHost = await rawHttpGet(srv.port, '/api/health', {
      host: 'evil.example.com:80',
      'x-hcom-token': 'sec-tok-1',
    });
    assert.equal(badHost.status, 403);
    assert.match(badHost.body, /Host/);

    const okRes = await rawHttpGet(srv.port, '/api/health', {
      host: `127.0.0.1:${srv.port}`,
      'x-hcom-token': 'sec-tok-1',
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers['x-frame-options'], 'DENY');
    assert.equal(okRes.headers['referrer-policy'], 'no-referrer');
    assert.equal(okRes.headers['x-content-type-options'], 'nosniff');
  } finally {
    await srv.close();
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('보안 2: NUL 바이트·상위 경로·심볼릭 링크(Junction)로 프로젝트 밖 파일 조회를 차단한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-sec-path-'));
  const projectDir = join(root, 'project');
  const outsideDir = join(root, 'outside');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'secret.txt'), 'TOP_SECRET_VALUE\n', 'utf8');
  writeFileSync(join(projectDir, 'inside.txt'), 'hello\n', 'utf8');

  const junctionPath = join(projectDir, 'linked-outside');
  symlinkSync(outsideDir, junctionPath, process.platform === 'win32' ? 'junction' : 'dir');

  const manager = new ProjectManager({ dataDir: join(root, 'data'), codexCommand: 'mock-codex' });
  const srv = await startGuiServer({ manager, appVersion: '1.3.0', port: 0, token: 'sec-tok-2' });
  try {
    assert.throws(() => validateRelativeDocPath(projectDir, 'bad\0path.txt'), /상대 경로/);
    assert.throws(() => validateRelativeDocPath(projectDir, '../outside/secret.txt'), /프로젝트 밖/);
    assert.throws(() => readFileDiffPreview(projectDir, 'linked-outside/secret.txt'), /프로젝트 밖/);

    const snap = manager.registerProject(projectDir, { name: 'SecProj' });
    const pid = snap.project.projectId;

    const escapeRes = await fetch(`${srv.baseUrl}/api/projects/${pid}/file-diff?path=linked-outside/secret.txt`, {
      headers: { 'x-hcom-token': 'sec-tok-2' },
    });
    assert.equal(escapeRes.status, 403);

    const validRes = await fetch(`${srv.baseUrl}/api/projects/${pid}/file-diff?path=inside.txt`, {
      headers: { 'x-hcom-token': 'sec-tok-2' },
    });
    assert.equal(validRes.status, 200);
    const validJson = await validRes.json() as { diff: string };
    assert.match(validJson.diff, /\+ hello/);

    // 삭제된 프로젝트 폴더를 /open 요청 시 404 반환
    rmSync(projectDir, { recursive: true, force: true });
    const missingOpen = await fetch(`${srv.baseUrl}/api/projects/${pid}/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hcom-token': 'sec-tok-2' },
      body: JSON.stringify({ target: 'folder' }),
    });
    assert.equal(missingOpen.status, 404);
  } finally {
    await srv.close();
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('보안·안정성 3: killProcessTree는 실행 중인 자식 프로세스를 즉시 정리하고 Electron will-navigate는 origin을 엄격 검증한다', async () => {
  const electronMain = readFileSync(join(process.cwd(), 'electron', 'main.ts'), 'utf8');
  assert.ok(electronMain.includes('new URL(targetUrl).origin !== allowedOrigin'), 'Electron will-navigate는 URL.origin 일치 검증을 사용해야 합니다.');

  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  const exited = new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('자식 프로세스가 5초 안에 종료되지 않았습니다.')), 5000);
    child.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
  });
  killProcessTree(child);
  await exited;
});
