import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sessionEnvironment } from '../src/session-env.ts';

const gitRaw = (...args: string[]) => execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
  encoding: 'utf8',
  env: sessionEnvironment(process.env),
  windowsHide: true,
  maxBuffer: 16 * 1024 * 1024,
});

const git = (...args: string[]) => gitRaw(...args).trim();
const gitPaths = (...args: string[]): string[] => gitRaw(...args).split('\0').filter(Boolean);

const gitOk = (...args: string[]): boolean => {
  try {
    git(...args);
    return true;
  } catch {
    return false;
  }
};

function resolveRange(rawBase: string | undefined): string {
  const zeroSha = /^0+$/;
  const candidate = rawBase?.trim();
  if (candidate && !zeroSha.test(candidate)) {
    if (gitOk('rev-parse', '--verify', '--quiet', `${candidate}^{commit}`)) {
      return `${candidate}..HEAD`;
    }
    // 이력을 재작성해 기존 기준 커밋이 없으면 현재 이력 전체를 검사한다.
    return 'HEAD';
  }
  if (gitOk('rev-parse', '--verify', 'origin/develop')) {
    return 'origin/develop..HEAD';
  }
  if (gitOk('rev-parse', '--verify', 'HEAD~1')) {
    return 'HEAD~1..HEAD';
  }
  return 'HEAD';
}

const BLOCKED_PATH_PATTERNS: readonly RegExp[] = [
  /^docs\/(?:devlog|handoff|plan\/|internal\/|sequrity\/|security\/|.*checklist)/i,
  /(?:^|\/)AGENTS\.md$/i,
  /(?:^|\/)\.env(?:\.(?!example$)[^/]+)?$/i,
  /(?:^|\/)(?:id_rsa|id_ed25519)$/i,
  /\.(?:pem|key|p12|pfx)$/i,
];

const BINARY_EXT_RE = /\.(?:png|ico|bmp|jpg|jpeg|webp|gif|woff2?|ttf|eot|exe|dll|zip|asar|pdf)$/i;

const SECRET_LINE_PATTERNS: ReadonlyArray<{ readonly label: string; readonly regex: RegExp }> = [
  { label: '개인키 헤더', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { label: 'GitHub 토큰', regex: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { label: 'OpenAI/Anthropic 키', regex: /\b(?:sk-proj-[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{20,})\b/ },
  { label: 'AWS 액세스 키', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: '웹훅 URL', regex: /https:\/\/(?:hooks\.slack\.com\/services\/|discord\.com\/api\/webhooks\/)/i },
];

const isBlockedPath = (file: string): boolean => BLOCKED_PATH_PATTERNS.some(pattern => pattern.test(file));
const isUserNoReplyEmail = (email: string | undefined): boolean =>
  /^\d+\+[^@]+@users\.noreply\.github\.com$/i.test(email ?? '')
  || /^[^@]+@users\.noreply\.github\.com$/i.test(email ?? '');
// GitHub 웹 PR 머지·스쿼시 커밋은 커미터 이메일이 공식 noreply@github.com으로 기록된다.
const isAllowedCommitterEmail = (email: string | undefined): boolean =>
  isUserNoReplyEmail(email) || /^noreply@github\.com$/i.test(email ?? '');

// 테스트 전체를 예외 처리하지 않고, 검사 규칙 정의 파일과 명시적 합성 픽스처 표식만 예외로 좁힌다.
const isSyntheticExemptLine = (file: string, line: string): boolean =>
  file === 'scripts/check-public.ts'
  || (file.startsWith('test/') && /\bsynthetic-secret-fixture\b/.test(line));

export function scanPatchForSecrets(patch: string): boolean {
  let found = false;
  let currentFile = '';
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('commit ') || line.startsWith('diff --')) {
      currentFile = '';
      inHunk = false;
      continue;
    }
    if (line.startsWith('@@ ')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith('+++ b/')) currentFile = line.slice(6).replace(/\t?\r?$/, '');
      continue;
    }
    if (!line.startsWith('+')) continue;
    const added = line.slice(1);
    if (isSyntheticExemptLine(currentFile, added)) continue;
    for (const rule of SECRET_LINE_PATTERNS) {
      if (rule.regex.test(added)) {
        console.error(`[공개 검사] ${currentFile || '(경로 미상)'}: 민감 패턴(${rule.label})이 추가되었습니다.`);
        found = true;
      }
    }
  }
  return found;
}

function scanTrackedTreeForSecrets(files: readonly string[]): boolean {
  let found = false;
  for (const file of files) {
    if (file === 'package-lock.json' || BINARY_EXT_RE.test(file)) continue;
    let content: string;
    try {
      content = readFileSync(file, 'utf8');
    } catch {
      console.error(`[공개 검사] 최종 트리에서 추적 파일을 읽지 못했습니다: ${file}`);
      found = true;
      continue;
    }
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (isSyntheticExemptLine(file, line)) continue;
      for (const rule of SECRET_LINE_PATTERNS) {
        if (rule.regex.test(line)) {
          console.error(`[공개 검사] 최종 트리 ${file}:${i + 1}: 민감 패턴(${rule.label})이 포함되어 있습니다.`);
          found = true;
        }
      }
    }
  }
  return found;
}

function runCli(): void {
  const args = process.argv.slice(2);
  const stagedOnly = args.includes('--staged');
  const fullTree = args.includes('--full-tree');
  const baseArg = args.find(arg => !arg.startsWith('--'));
  let failed = false;

  if (stagedOnly) {
    const configuredEmail = gitOk('config', 'user.email') ? git('config', 'user.email') : '';
    if (!isUserNoReplyEmail(configuredEmail)) {
      console.error('[공개 검사] 로컬 git user.email에 GitHub noreply 이메일이 필요합니다.');
      failed = true;
    }
    const stagedFiles = gitPaths('diff', '--cached', '--diff-filter=AMCR', '--name-only', '-z');
    for (const file of stagedFiles) {
      if (isBlockedPath(file)) {
        console.error(`[공개 검사] 스테이징된 내부 문서 또는 민감 파일 포함: ${file}`);
        failed = true;
      }
    }
    const stagedPatch = gitRaw('diff', '--cached', '--no-color', '--unified=0');
    if (scanPatchForSecrets(stagedPatch)) failed = true;
    if (failed) process.exitCode = 1;
    else console.log(`[공개 검사] 스테이징 파일 ${stagedFiles.length}개 로컬 사전 검사 통과`);
  } else {
    const range = resolveRange(baseArg);
    const commits = git('log', '--format=%H%x09%ae%x09%ce', range).split('\n').filter(Boolean);

    for (const entry of commits) {
      const [sha, author, committer] = entry.split('\t');
      if (!isUserNoReplyEmail(author) || !isAllowedCommitterEmail(committer)) {
        console.error(`[공개 검사] ${sha?.slice(0, 12)}: 작성자와 커미터에 GitHub noreply 이메일이 필요합니다.`);
        failed = true;
      }
    }

    // 현재 추적 파일과 커밋 범위 내 추가·수정·이름 변경 파일, 스테이징 파일까지 함께 검사한다.
    const trackedFiles = gitPaths('ls-files', '-z');
    const touchedFiles = commits.length > 0
      ? gitPaths('log', '--diff-filter=AMCR', '--name-only', '-z', '--pretty=format:', range)
      : [];
    const stagedFiles = gitPaths('diff', '--cached', '--diff-filter=AMCR', '--name-only', '-z');
    const inspectedPaths = new Set([...trackedFiles, ...touchedFiles, ...stagedFiles]);
    for (const file of inspectedPaths) {
      if (isBlockedPath(file)) {
        console.error(`[공개 검사] 내부 문서 또는 민감 파일 포함: ${file}`);
        failed = true;
      }
    }

    if (commits.length > 0) {
      const patch = gitRaw('log', '-p', '--no-color', '--unified=0', range);
      if (scanPatchForSecrets(patch)) failed = true;
    }
    const stagedPatch = gitRaw('diff', '--cached', '--no-color', '--unified=0');
    if (stagedPatch && scanPatchForSecrets(stagedPatch)) failed = true;

    if (fullTree && scanTrackedTreeForSecrets(trackedFiles)) {
      failed = true;
    }

    if (failed) process.exitCode = 1;
    else console.log(`[공개 검사] 신규 커밋 ${commits.length}개 이메일·경로·민감 패턴${fullTree ? ' 및 최종 트리' : ''} 검사 통과`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  runCli();
}
