import { sessionEnvironment } from '../session-env.ts';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, win32 } from 'node:path';
import { promisify } from 'node:util';
import type { RequestFileChange } from '../store/index.ts';

const execFileAsync = promisify(execFile);

export interface GitRepoInfo {
  readonly rootPath: string;
  readonly rootKey: string;
  readonly gitCommonDir: string;
  readonly gitCommonDirKey: string;
  readonly defaultName: string;
  readonly isGitRepo?: boolean;
}

export interface GitSnapshot {
  readonly branchStatus: string;
  readonly commitStatus: string;
}

export interface GitInspector {
  resolveProject(folderPath: string): GitRepoInfo;
  readSnapshot(cwd: string): GitSnapshot;
}

export function isAbsolutePath(value: string): boolean {
  return Boolean(value) && (isAbsolute(value) || win32.isAbsolute(value));
}

export function canonicalizePath(value: string): string {
  if (!isAbsolutePath(value)) throw new Error('절대 경로가 필요합니다.');
  const resolved = resolve(value);
  try {
    return realpathSync.native(resolved);
  } catch {
    return win32.normalize(resolved);
  }
}

export function normalizePathKey(value: string): string {
  return win32.normalize(canonicalizePath(value)).replace(/[\\/]+$/, '').toLowerCase();
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true, env: sessionEnvironment(process.env),
    timeout: 15_000,
    maxBuffer: 10 * 1024 * 1024,
  }).trim();
}

async function runGitAsync(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true, env: sessionEnvironment(process.env),
    timeout: 15_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout.trim();
}

export function resolveGitProject(folderPath: string): GitRepoInfo {
  if (!isAbsolutePath(folderPath)) throw new Error('프로젝트 경로는 절대 경로여야 합니다.');
  const realFolder = canonicalizePath(folderPath);
  let stats;
  try {
    stats = statSync(realFolder);
  } catch {
    throw new Error(`프로젝트 폴더를 찾을 수 없습니다: ${folderPath}`);
  }
  if (!stats.isDirectory()) throw new Error(`폴더 경로가 아닙니다: ${folderPath}`);

  let toplevelRaw: string | null = null;
  let commonDirRaw: string | null = null;
  try {
    toplevelRaw = runGit(realFolder, ['rev-parse', '--path-format=absolute', '--show-toplevel']);
    commonDirRaw = runGit(realFolder, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  } catch {
    toplevelRaw = null;
    commonDirRaw = null;
  }

  if (toplevelRaw && commonDirRaw) {
    const rootPath = canonicalizePath(toplevelRaw);
    const gitCommonDir = canonicalizePath(commonDirRaw);
    return {
      rootPath,
      rootKey: normalizePathKey(rootPath),
      gitCommonDir,
      gitCommonDirKey: normalizePathKey(gitCommonDir),
      defaultName: basename(rootPath) || rootPath,
      isGitRepo: true,
    };
  }

  // Git 저장소가 아닌 일반 폴더도 프로젝트로 등록한다.
  const rootKey = normalizePathKey(realFolder);
  return {
    rootPath: realFolder,
    rootKey,
    gitCommonDir: realFolder,
    gitCommonDirKey: `dir:${rootKey}`,
    defaultName: basename(realFolder) || realFolder,
    isGitRepo: false,
  };
}

export function readGitSnapshot(cwd: string): GitSnapshot {
  if (!isAbsolutePath(cwd)) return { branchStatus: '확인 필요', commitStatus: '확인 필요' };
  const realCwd = canonicalizePath(cwd);

  try {
    const inside = runGit(realCwd, ['rev-parse', '--is-inside-work-tree']);
    if (inside !== 'true') return { branchStatus: 'Git 없음', commitStatus: 'Git 없음' };
  } catch {
    return { branchStatus: 'Git 없음', commitStatus: 'Git 없음' };
  }

  let branchStatus = '확인 필요';
  try {
    const branch = runGit(realCwd, ['symbolic-ref', '--short', 'HEAD']);
    if (branch) branchStatus = branch;
  } catch {
    try {
      const detached = runGit(realCwd, ['rev-parse', '--short', 'HEAD']);
      if (detached) branchStatus = `detached@${detached}`;
    } catch {
      branchStatus = '확인 필요';
    }
  }

  let commitStatus = '커밋 없음';
  try {
    const commit = runGit(realCwd, ['log', '-1', '--format=%h %s']);
    if (commit) commitStatus = commit;
  } catch (error) {
    const status = error && typeof error === 'object' && 'status' in error ? (error as { status?: unknown }).status : undefined;
    commitStatus = status === 128 ? '커밋 없음' : '확인 필요';
  }

  return { branchStatus, commitStatus };
}

export function validateRelativeDocPath(projectRoot: string, docPath: string): string {
  const trimmed = docPath.trim();
  if (!trimmed || trimmed.includes('\0') || isAbsolutePath(trimmed)) {
    throw new Error('설계 문서 경로는 프로젝트 상대 경로여야 합니다.');
  }
  const normalized = normalize(trimmed).replace(/\\/g, '/');
  const full = resolve(projectRoot, normalized);
  const rel = relative(resolve(projectRoot), full);
  if (!rel || rel.startsWith('..') || isAbsolutePath(rel)) {
    throw new Error(`프로젝트 밖의 설계 문서 경로는 허용되지 않습니다: ${docPath}`);
  }
  return rel.replace(/\\/g, '/');
}

export interface WorkingFileStat {
  readonly path: string;
  readonly status: 'added' | 'modified' | 'deleted';
  readonly additions: number;
  readonly deletions: number;
  readonly size: number;
  readonly mtimeMs: number;
}

function countFileLinesSafe(fullPath: string): { lines: number; size: number; mtimeMs: number } {
  try {
    const st = statSync(fullPath);
    if (!st.isFile()) return { lines: 0, size: 0, mtimeMs: 0 };
    if (st.size > 512_000) return { lines: 0, size: st.size, mtimeMs: st.mtimeMs };
    const buf = readFileSync(fullPath);
    if (buf.includes(0)) return { lines: 0, size: st.size, mtimeMs: st.mtimeMs };
    const text = buf.toString('utf8');
    const lines = text.length === 0 ? 0 : text.split(/\r?\n/).length;
    return { lines, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return { lines: 0, size: 0, mtimeMs: 0 };
  }
}

function applyNumstatOutput(map: Map<string, WorkingFileStat>, realCwd: string, out: string): void {
  if (!out) return;
  for (const line of out.split(/\r?\n/)) {
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const additions = parts[0] === '-' ? 0 : Math.max(0, Number.parseInt(parts[0]!, 10) || 0);
    const deletions = parts[1] === '-' ? 0 : Math.max(0, Number.parseInt(parts[1]!, 10) || 0);
    const relPath = parts.slice(2).join('\t').trim().replace(/\\/g, '/');
    if (!relPath) continue;
    let mtimeMs = 0;
    let size = 0;
    try {
      const st = statSync(resolve(realCwd, relPath));
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch {}
    const prev = map.get(relPath);
    map.set(relPath, {
      path: relPath,
      status: prev?.status ?? 'modified',
      additions: (prev?.additions ?? 0) + additions,
      deletions: (prev?.deletions ?? 0) + deletions,
      size,
      mtimeMs,
    });
  }
}

function applyPorcelainOutput(map: Map<string, WorkingFileStat>, realCwd: string, statusOut: string): void {
  for (const rawLine of statusOut.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const xy = rawLine.slice(0, 2);
    const rawPath = rawLine.slice(3).trim();
    const relPath = (rawPath.includes(' -> ') ? rawPath.split(' -> ').at(-1)! : rawPath)
      .replace(/^"|"$/g, '')
      .replace(/\\/g, '/');
    if (!relPath) continue;
    const existing = map.get(relPath);
    if (xy === '??' || xy.includes('A')) {
      const info = countFileLinesSafe(resolve(realCwd, relPath));
      map.set(relPath, {
        path: relPath,
        status: 'added',
        additions: existing && existing.additions > 0 ? existing.additions : info.lines,
        deletions: existing?.deletions ?? 0,
        size: info.size,
        mtimeMs: info.mtimeMs,
      });
    } else if (xy.includes('D') && existing) {
      map.set(relPath, { ...existing, status: 'deleted' });
    }
  }
}

export function hasGitMarker(dir: string): boolean {
  let cur = dir;
  for (let depth = 0; depth < 64; depth++) {
    if (existsSync(join(cur, '.git'))) return true;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
  return false;
}

export function captureWorkingTreeStats(cwd: string): Map<string, WorkingFileStat> | null {
  if (!isAbsolutePath(cwd)) return null;
  let realCwd: string;
  try {
    realCwd = canonicalizePath(cwd);
    if (!hasGitMarker(realCwd)) return null;
    const inside = runGit(realCwd, ['rev-parse', '--is-inside-work-tree']);
    if (inside !== 'true') return null;
  } catch {
    return null;
  }

  const map = new Map<string, WorkingFileStat>();
  try { applyNumstatOutput(map, realCwd, runGit(realCwd, ['diff', '--numstat'])); } catch {}
  try { applyNumstatOutput(map, realCwd, runGit(realCwd, ['diff', '--cached', '--numstat'])); } catch {}
  try { applyPorcelainOutput(map, realCwd, runGit(realCwd, ['status', '--porcelain=v1', '-uall'])); } catch {}
  return map;
}

/** 이벤트 루프를 블로킹하지 않고 병렬로 워킹트리 변경 통계를 수집한다. */
export async function captureWorkingTreeStatsAsync(cwd: string): Promise<Map<string, WorkingFileStat> | null> {
  if (!isAbsolutePath(cwd)) return null;
  let realCwd: string;
  try {
    realCwd = canonicalizePath(cwd);
    if (!hasGitMarker(realCwd)) return null;
    const inside = await runGitAsync(realCwd, ['rev-parse', '--is-inside-work-tree']);
    if (inside !== 'true') return null;
  } catch {
    return null;
  }

  const [unstaged, staged, porcelain] = await Promise.all([
    runGitAsync(realCwd, ['diff', '--numstat']).catch(() => ''),
    runGitAsync(realCwd, ['diff', '--cached', '--numstat']).catch(() => ''),
    runGitAsync(realCwd, ['status', '--porcelain=v1', '-uall']).catch(() => ''),
  ]);
  const map = new Map<string, WorkingFileStat>();
  applyNumstatOutput(map, realCwd, unstaged);
  applyNumstatOutput(map, realCwd, staged);
  applyPorcelainOutput(map, realCwd, porcelain);
  return map;
}

export function computeWorkingTreeDelta(
  before: Map<string, WorkingFileStat> | null,
  after: Map<string, WorkingFileStat> | null,
): RequestFileChange[] {
  if (!after || after.size === 0) return [];
  const out: RequestFileChange[] = [];
  for (const [path, cur] of after.entries()) {
    const prev = before?.get(path);
    if (!prev) {
      out.push({
        path,
        status: cur.status,
        additions: cur.additions,
        deletions: cur.deletions,
      });
      continue;
    }
    const dAdd = cur.additions - prev.additions;
    const dDel = cur.deletions - prev.deletions;
    if (dAdd > 0 || dDel > 0) {
      out.push({
        path,
        status: cur.status,
        additions: Math.max(0, dAdd),
        deletions: Math.max(0, dDel),
      });
    } else if (cur.mtimeMs !== prev.mtimeMs || cur.size !== prev.size) {
      out.push({
        path,
        status: cur.status,
        additions: cur.additions,
        deletions: cur.deletions,
      });
    }
  }
  return out.slice(0, 40);
}

function resolveSafeDiffTarget(cwd: string, relPath: string): { safeRel: string; realCwd: string; realFull: string } {
  const safeRel = validateRelativeDocPath(cwd, relPath);
  const realCwd = canonicalizePath(cwd);
  const realCwdKey = normalizePathKey(realCwd);
  const fullPath = resolve(realCwd, safeRel);
  const realFull = canonicalizePath(fullPath);
  const realFullKey = normalizePathKey(realFull);
  if (realFullKey !== realCwdKey && !realFullKey.startsWith(`${realCwdKey}\\`) && !realFullKey.startsWith(`${realCwdKey}/`)) {
    throw new Error(`프로젝트 밖의 파일은 조회할 수 없습니다: ${relPath}`);
  }
  return { safeRel, realCwd, realFull };
}

function readUntrackedFilePreview(realFull: string, safeRel: string): { path: string; diff: string } {
  try {
    const st = statSync(realFull);
    if (st.isFile() && st.size <= 256_000) {
      const buf = readFileSync(realFull);
      if (buf.includes(0)) {
        return { path: safeRel, diff: '(바이너리 파일은 미리보기를 지원하지 않습니다.)' };
      }
      const content = buf.toString('utf8').slice(0, 20_000);
      const preview = content.split(/\r?\n/).map(line => `+ ${line}`).join('\n');
      return { path: safeRel, diff: `--- /dev/null\n+++ b/${safeRel}\n${preview}` };
    }
  } catch {}
  return { path: safeRel, diff: '(표시할 변경 내역이나 파일 내용이 없습니다.)' };
}

export function readFileDiffPreview(cwd: string, relPath: string): { path: string; diff: string } {
  const { safeRel, realCwd, realFull } = resolveSafeDiffTarget(cwd, relPath);
  try {
    const unstaged = runGit(realCwd, ['diff', '--no-color', '--', safeRel]);
    const staged = runGit(realCwd, ['diff', '--cached', '--no-color', '--', safeRel]);
    const combined = [staged, unstaged].filter(Boolean).join('\n');
    if (combined) {
      return { path: safeRel, diff: combined.slice(0, 24_000) };
    }
  } catch {}
  return readUntrackedFilePreview(realFull, safeRel);
}

/** 이벤트 루프를 블로킹하지 않고 병렬로 파일 Diff 미리보기를 조회한다. */
export async function readFileDiffPreviewAsync(cwd: string, relPath: string): Promise<{ path: string; diff: string }> {
  const { safeRel, realCwd, realFull } = resolveSafeDiffTarget(cwd, relPath);
  const [staged, unstaged] = await Promise.all([
    runGitAsync(realCwd, ['diff', '--cached', '--no-color', '--', safeRel]).catch(() => ''),
    runGitAsync(realCwd, ['diff', '--no-color', '--', safeRel]).catch(() => ''),
  ]);
  const combined = [staged, unstaged].filter(Boolean).join('\n');
  if (combined) {
    return { path: safeRel, diff: combined.slice(0, 24_000) };
  }
  return readUntrackedFilePreview(realFull, safeRel);
}

export const defaultGitInspector: GitInspector = {
  resolveProject: resolveGitProject,
  readSnapshot: readGitSnapshot,
};
