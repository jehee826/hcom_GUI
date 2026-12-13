import { execFileSync } from 'node:child_process';
import { sessionEnvironment } from '../src/session-env.ts';

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', env: sessionEnvironment(process.env), windowsHide: true }).trim();
const base = process.argv[2] ?? 'origin/develop';
const commits = git('log', '--format=%H%x09%ae%x09%ce', `${base}..HEAD`).split('\n').filter(Boolean);
let failed = false;
for (const entry of commits) {
  const [sha, author, committer] = entry.split('\t');
  if (![author, committer].every(email => /^\d+\+[^@]+@users\.noreply\.github\.com$/i.test(email ?? '') || /^[^@]+@users\.noreply\.github\.com$/i.test(email ?? ''))) {
    console.error(`[공개 검사] ${sha?.slice(0, 12)}: 작성자와 커미터에 GitHub noreply 이메일이 필요합니다.`);
    failed = true;
  }
}
const files = git('ls-files').split('\n');
const blocked = files.filter(file => /^docs\/(?:devlog\.md|handoff\.md|manual-test-checklist\.md|plan\/)/i.test(file));
for (const file of blocked) { console.error(`[공개 검사] 내부 문서 포함: ${file}`); failed = true; }
if (failed) process.exitCode = 1;
else console.log(`[공개 검사] 신규 커밋 ${commits.length}개 이메일과 추적 파일 검사 통과`);
