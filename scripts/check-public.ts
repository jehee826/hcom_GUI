import { execFileSync } from 'node:child_process';
import { sessionEnvironment } from '../src/session-env.ts';

const git = (...args: string[]) => execFileSync('git', args, {
  encoding: 'utf8',
  env: sessionEnvironment(process.env),
  windowsHide: true,
  maxBuffer: 16 * 1024 * 1024,
}).trim();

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
  if (candidate && !zeroSha.test(candidate) && gitOk('rev-parse', '--verify', candidate)) {
    return `${candidate}..HEAD`;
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
  /^docs\/(?:devlog|handoff|plan\/|internal\/|.*checklist)/i,
  /(?:^|\/)\.env(?:\.(?!example$)[^/]+)?$/i,
  /(?:^|\/)(?:id_rsa|id_ed25519)$/i,
  /\.(?:pem|key|p12|pfx)$/i,
];

const SECRET_LINE_PATTERNS: ReadonlyArray<{ readonly label: string; readonly regex: RegExp }> = [
  { label: '개인키 헤더', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { label: 'GitHub 토큰', regex: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { label: 'OpenAI/Anthropic 키', regex: /\b(?:sk-proj-[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{20,})\b/ },
  { label: 'AWS 액세스 키', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: '웹훅 URL', regex: /https:\/\/(?:hooks\.slack\.com\/services\/|discord\.com\/api\/webhooks\/)/i },
];

const isBlockedPath = (file: string): boolean => BLOCKED_PATH_PATTERNS.some(pattern => pattern.test(file));
const isNoReplyEmail = (email: string | undefined): boolean =>
  /^\d+\+[^@]+@users\.noreply\.github\.com$/i.test(email ?? '')
  || /^[^@]+@users\.noreply\.github\.com$/i.test(email ?? '');

const range = resolveRange(process.argv[2]);
const commits = git('log', '--format=%H%x09%ae%x09%ce', range).split('\n').filter(Boolean);
let failed = false;

for (const entry of commits) {
  const [sha, author, committer] = entry.split('\t');
  if (!isNoReplyEmail(author) || !isNoReplyEmail(committer)) {
    console.error(`[공개 검사] ${sha?.slice(0, 12)}: 작성자와 커미터에 GitHub noreply 이메일이 필요합니다.`);
    failed = true;
  }
}

// 현재 추적 파일뿐 아니라 이번 커밋 범위에서 추가·수정·이름 변경된 모든 경로를 함께 검사한다(삭제 커밋은 제외).
const trackedFiles = git('ls-files').split('\n').filter(Boolean);
const touchedFiles = commits.length > 0
  ? git('log', '--diff-filter=AMCR', '--name-only', '--pretty=format:', range).split('\n').filter(Boolean)
  : [];
const inspectedPaths = new Set([...trackedFiles, ...touchedFiles]);
for (const file of inspectedPaths) {
  if (isBlockedPath(file)) {
    console.error(`[공개 검사] 내부 문서 또는 민감 파일 포함: ${file}`);
    failed = true;
  }
}

// 신규 커밋에 추가된 줄에서 실수로 포함된 비밀키·웹훅 패턴을 검사한다(테스트 픽스처 경로 제외).
if (commits.length > 0) {
  const patch = git('log', '-p', '--no-color', '--unified=0', range);
  let currentFile = '';
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6);
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    if (/^(?:test\/|scripts\/check-public\.ts$)/.test(currentFile)) continue;
    const added = line.slice(1);
    for (const rule of SECRET_LINE_PATTERNS) {
      if (rule.regex.test(added)) {
        console.error(`[공개 검사] ${currentFile}: 민감 패턴(${rule.label})이 추가되었습니다.`);
        failed = true;
      }
    }
  }
}

if (failed) process.exitCode = 1;
else console.log(`[공개 검사] 신규 커밋 ${commits.length}개 이메일·경로·민감 패턴 검사 통과`);
