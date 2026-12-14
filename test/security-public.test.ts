import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { scanPatchForSecrets } from '../scripts/check-public.ts';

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

    // 허용 공개 아키텍처 문서는 통과하고, 강제 추적(-f)된 AGENTS.md 및 docs/sequrity|security 문서는 staged·범위 검사에서 차단된다
    // core.quotepath=true 환경에서도 -z 및 -c core.quotepath=false로 비ASCII(한글) 경로와 작업 트리 전체 스캔이 정상 동작해야 한다
    git('config', 'core.quotepath', 'true');
    git('rm', 'leak.txt');
    git('commit', '-m', 'test: remove leak fixture');
    mkdirSync(join(root, 'docs', 'design'), { recursive: true });
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'docs', 'design', 'architecture.md'), 'synthetic public architecture fixture\n');
    writeFileSync(join(root, 'docs', 'design', '한글 공개 아키텍처.md'), 'synthetic public korean architecture fixture\n');
    writeFileSync(join(root, 'src', '한글 정상 모듈.ts'), 'export const greeting = "안녕하세요";\n');
    writeFileSync(join(root, '.gitignore'), 'AGENTS.md\n/docs/sequrity/\n/docs/security/\n');
    git('add', 'docs/design/architecture.md', 'docs/design/한글 공개 아키텍처.md', 'src/한글 정상 모듈.ts', '.gitignore');
    assert.equal(spawnSync(process.execPath, [script, '--staged'], { cwd: root, env, windowsHide: true, encoding: 'utf8' }).status, 0);
    git('commit', '-m', 'test: public architecture and ignore fixture');
    let guardBase = git('rev-parse', 'HEAD');
    assert.equal(spawnSync(process.execPath, [script, guardBase, '--full-tree'], { cwd: root, env, windowsHide: true, encoding: 'utf8' }).status, 0);

    for (const blockedPath of [
      'AGENTS.md',
      'nested/AGENTS.md',
      'nested 한글/AGENTS.md',
      'docs/sequrity/audit-fixture.md',
      'docs/sequrity/한글 파일.md',
      'docs/security/audit-fixture.md',
    ]) {
      mkdirSync(dirname(join(root, blockedPath)), { recursive: true });
      writeFileSync(join(root, blockedPath), 'synthetic-doc-fixture\n');
      git('add', '-f', blockedPath);

      const blockedStaged = spawnSync(process.execPath, [script, '--staged'], { cwd: root, env, windowsHide: true, encoding: 'utf8' });
      assert.equal(blockedStaged.status, 1);
      assert.ok(blockedStaged.stderr.includes(blockedPath), `staged stderr should mention ${blockedPath}`);

      const blockedRangeBeforeCommit = check(guardBase);
      assert.equal(blockedRangeBeforeCommit.status, 1);
      assert.ok(blockedRangeBeforeCommit.stderr.includes(blockedPath), `range stderr before commit should mention ${blockedPath}`);

      git('commit', '-m', `test: force tracked ${blockedPath}`);
      const blockedRange = check(guardBase);
      assert.equal(blockedRange.status, 1);
      assert.ok(blockedRange.stderr.includes(blockedPath), `committed range stderr should mention ${blockedPath}`);

      const blockedFullTree = spawnSync(process.execPath, [script, guardBase, '--full-tree'], { cwd: root, env, windowsHide: true, encoding: 'utf8' });
      assert.equal(blockedFullTree.status, 1);
      assert.ok(blockedFullTree.stderr.includes(blockedPath), `full-tree stderr should mention ${blockedPath}`);

      git('rm', blockedPath);
      git('commit', '-m', `test: remove ${blockedPath}`);
      assert.equal(check(guardBase).status, 1);
      guardBase = git('rev-parse', 'HEAD');
      assert.equal(spawnSync(process.execPath, [script, guardBase, '--full-tree'], { cwd: root, env, windowsHide: true, encoding: 'utf8' }).status, 0);
    }

    // 비ASCII 추적 파일은 패치 검사(core.quotepath=false)와 --full-tree 전체 작업 트리 스캔 모두에서 검출된다
    writeFileSync(join(root, 'src', '한글 비밀 스캔.ts'), 'const synthetic = "-----BEGIN ' + 'PRIVATE KEY-----";\n');
    git('add', 'src/한글 비밀 스캔.ts');
    const nonAsciiStaged = spawnSync(process.execPath, [script, '--staged'], { cwd: root, env, windowsHide: true, encoding: 'utf8' });
    assert.equal(nonAsciiStaged.status, 1);
    assert.match(nonAsciiStaged.stderr, /src\/한글 비밀 스캔\.ts: 민감 패턴\(개인키 헤더\)/);

    git('commit', '-m', 'test: non-ascii secret fixture');
    const nonAsciiRange = check(guardBase);
    assert.equal(nonAsciiRange.status, 1);
    assert.match(nonAsciiRange.stderr, /src\/한글 비밀 스캔\.ts: 민감 패턴\(개인키 헤더\)/);

    const nonAsciiBase = git('rev-parse', 'HEAD');
    const nonAsciiFullTree = spawnSync(process.execPath, [script, nonAsciiBase, '--full-tree'], { cwd: root, env, windowsHide: true, encoding: 'utf8' });
    assert.equal(nonAsciiFullTree.status, 1);
    assert.match(nonAsciiFullTree.stderr, /최종 트리 src\/한글 비밀 스캔\.ts:1/);

    git('rm', 'src/한글 비밀 스캔.ts');
    git('commit', '-m', 'test: remove non-ascii secret fixture');
    guardBase = git('rev-parse', 'HEAD');

    // 같은 커밋에서 test/ 예외 라인 뒤에 오는 비ASCII 일반 경로(알파벳순으로 test/ 뒤)는 이전 파일 예외를 상속하지 않는다
    writeFileSync(join(root, 'test', '한글-예외.test.ts'), 'const ok = "-----BEGIN ' + 'PRIVATE KEY-----"; // synthetic-secret-fixture\n');
    writeFileSync(join(root, 'z-한글-미면제.ts'), 'const bad = "-----BEGIN ' + 'PRIVATE KEY-----"; // synthetic-secret-fixture\n');
    git('add', 'test/한글-예외.test.ts', 'z-한글-미면제.ts');
    git('commit', '-m', 'test: boundary non-exempt non-ascii file');
    const mixedCommitCheck = check(guardBase);
    assert.equal(mixedCommitCheck.status, 1);
    assert.match(mixedCommitCheck.stderr, /z-한글-미면제\.ts: 민감 패턴\(개인키 헤더\)/);
  } finally {
    assert.equal(resolve(dirname(root)), resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('SEC07 패치 경계와 알 수 없는 헤더에서는 이전 파일 예외를 재사용하지 않는다', () => {
  const keyHeader = '-----BEGIN ' + 'PRIVATE KEY-----';
  const cleanPatch = [
    'diff --git a/scripts/check-public.ts b/scripts/check-public.ts',
    '--- a/scripts/check-public.ts',
    '+++ b/scripts/check-public.ts',
    '@@ -1 +1 @@',
    `+const rule = /${keyHeader}/;`,
    'diff --git a/src/한글-정상.ts b/src/한글-정상.ts',
    '--- /dev/null',
    '+++ b/src/한글-정상.ts',
    '@@ -0,0 +1 @@',
    '+export const ok = "정상";',
  ].join('\n');
  assert.equal(scanPatchForSecrets(cleanPatch), false);

  const unknownHeaderPatch = [
    'diff --git a/scripts/check-public.ts b/scripts/check-public.ts',
    '--- a/scripts/check-public.ts',
    '+++ b/scripts/check-public.ts',
    '@@ -1 +1 @@',
    `+const rule = /${keyHeader}/;`,
    'diff --git a/unknown b/unknown',
    '--- a/unknown',
    '+++ "b/인용-불명.ts"',
    '@@ -0,0 +1 @@',
    `+const leaked = "${keyHeader}";`,
  ].join('\n');
  assert.equal(scanPatchForSecrets(unknownHeaderPatch), true);

  const missingPlusHeaderPatch = [
    'diff --git a/scripts/check-public.ts b/scripts/check-public.ts',
    '--- a/scripts/check-public.ts',
    '+++ b/scripts/check-public.ts',
    '@@ -1 +1 @@',
    `+const rule = /${keyHeader}/;`,
    'diff --git a/no-header.ts b/no-header.ts',
    '@@ -0,0 +1 @@',
    `+const leaked = "${keyHeader}";`,
  ].join('\n');
  assert.equal(scanPatchForSecrets(missingPlusHeaderPatch), true);

  const bodyPatch = [
    'diff --git a/src/example.txt b/src/example.txt',
    '--- /dev/null',
    '+++ b/src/example.txt',
    '@@ -0,0 +1 @@',
    `+++ ${keyHeader}`,
  ].join('\n');
  assert.equal(scanPatchForSecrets(bodyPatch), true);
});
