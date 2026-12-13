import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';

test('SEC07 신규 커밋의 개인 이메일과 내부 문서를 공개 전 차단한다', () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-public-check-'));
  const script = resolve('scripts/check-public.ts');
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Security fixture', GIT_COMMITTER_NAME: 'Security fixture',
    GIT_AUTHOR_EMAIL: '123+security-fixture@users.noreply.github.com', GIT_COMMITTER_EMAIL: '123+security-fixture@users.noreply.github.com' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env, windowsHide: true, encoding: 'utf8' }).trim();
  const check = (base: string) => spawnSync(process.execPath, [script, base], { cwd: root, env, windowsHide: true, encoding: 'utf8' });
  try {
    git('init', '-b', 'develop'); writeFileSync(join(root, 'fixture.txt'), 'fixture');
    git('add', 'fixture.txt'); git('commit', '-m', 'test: baseline');
    const base = git('rev-parse', 'HEAD');
    assert.equal(check(base).status, 0);
    const missingBase = 'f'.repeat(base.length);
    const rewrittenHistory = check(missingBase);
    assert.equal(rewrittenHistory.status, 0);
    assert.match(rewrittenHistory.stdout, /신규 커밋 1개/);
    // GitHub 웹 PR 스쿼시/머지 커밋의 공식 커미터(noreply@github.com)는 허용된다
    writeFileSync(join(root, 'merge-fixture.txt'), 'merged'); git('add', 'merge-fixture.txt');
    execFileSync('git', ['commit', '-m', 'test: github web merge fixture'], { cwd: root, env: { ...env, GIT_COMMITTER_EMAIL: 'noreply@github.com' }, windowsHide: true });
    assert.equal(check(base).status, 0);
    writeFileSync(join(root, 'fixture.txt'), 'changed'); git('add', 'fixture.txt');
    execFileSync('git', ['commit', '-m', 'test: email fixture'], { cwd: root, env: { ...env, GIT_AUTHOR_EMAIL: 'person@example.invalid' }, windowsHide: true });
    assert.equal(check(base).status, 1);
    const rewrittenHistoryWithPrivateEmail = check(missingBase);
    assert.equal(rewrittenHistoryWithPrivateEmail.status, 1);
    assert.match(rewrittenHistoryWithPrivateEmail.stderr, /작성자와 커미터/);
    const newBase = git('rev-parse', 'HEAD');
    mkdirSync(join(root, 'docs')); writeFileSync(join(root, 'docs', 'devlog.md'), 'internal fixture');
    git('add', 'docs/devlog.md'); git('commit', '-m', 'test: internal fixture');
    const result = check(newBase); assert.equal(result.status, 1); assert.match(result.stderr, /docs\/devlog.md/);
    // 범위 내에서 추가 후 삭제한 내부 문서도 여전히 검출된다
    git('rm', 'docs/devlog.md'); git('commit', '-m', 'test: remove internal fixture');
    assert.equal(check(newBase).status, 1);
    // 삭제 이후 새 기준점에서는 통과하며, 민감 패턴(개인키 헤더) 추가 시 차단된다
    const cleanBase = git('rev-parse', 'HEAD');
    assert.equal(check(cleanBase).status, 0);
    writeFileSync(join(root, 'leak.txt'), '-----BEGIN ' + 'PRIVATE KEY-----\nfake-body\n');
    git('add', 'leak.txt'); git('commit', '-m', 'test: key header fixture');
    const keyResult = check(cleanBase);
    assert.equal(keyResult.status, 1);
    assert.match(keyResult.stderr, /개인키 헤더/);
    // test/ 하위도 예외 없이 검사하며, 명시적 합성 픽스처 표식이 없는 스테이징 비밀값은 차단한다
    git('config', 'user.email', '123+security-fixture@users.noreply.github.com');
    mkdirSync(join(root, 'test'), { recursive: true });
    writeFileSync(join(root, 'test', 'accidental.test.ts'), 'const leaked = "-----BEGIN ' + 'PRIVATE KEY-----";\n');
    git('add', 'test/accidental.test.ts');
    const stagedFail = spawnSync(process.execPath, [script, '--staged'], { cwd: root, env, windowsHide: true, encoding: 'utf8' });
    assert.equal(stagedFail.status, 1);
    assert.match(stagedFail.stderr, /개인키 헤더/);
    writeFileSync(join(root, 'test', 'accidental.test.ts'), 'const leaked = "-----BEGIN ' + 'PRIVATE KEY-----"; // synthetic-secret-fixture\n');
    git('add', 'test/accidental.test.ts');
    const stagedPass = spawnSync(process.execPath, [script, '--staged'], { cwd: root, env, windowsHide: true, encoding: 'utf8' });
    assert.equal(stagedPass.status, 0);
    // --full-tree 옵션은 기준 커밋 이전에 이미 들어가 최종 트리에 남은 비밀 패턴(leak.txt)까지 검출한다
    git('reset', 'HEAD', 'test/accidental.test.ts');
    const fullTreeBase = git('rev-parse', 'HEAD');
    const fullTreeRes = spawnSync(process.execPath, [script, fullTreeBase, '--full-tree'], { cwd: root, env, windowsHide: true, encoding: 'utf8' });
    assert.equal(fullTreeRes.status, 1);
    assert.match(fullTreeRes.stderr, /최종 트리 leak\.txt/);
  } finally {
    assert.equal(resolve(dirname(root)), resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true });
  }
});
