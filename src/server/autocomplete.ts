import { sessionEnvironment } from '../session-env.ts';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { hasGitMarker } from '../projects/git.ts';
import type { AiEngine } from '../store/index.ts';

const execFileAsync = promisify(execFile);

export interface SlashCommandItem {
  readonly name: string;
  readonly description: string;
  readonly source: 'builtin' | 'skill';
  readonly scope?: 'project' | 'user';
}

export interface ProjectFileItem {
  readonly path: string;
}

const BUILTIN_SLASH_COMMANDS: readonly SlashCommandItem[] = [
  { name: 'btw', description: '메인 대화와 분리된 사이드 채팅 질문 (/btw <질문>)', source: 'builtin' },
  { name: 'plan', description: '코드 수정 없이 설계·작업 계획·분배안만 먼저 수립', source: 'builtin' },
  { name: 'fast', description: '이번 요청만 워커 위임 없이 오케스트레이터 단독으로 빠르게 처리', source: 'builtin' },
  { name: 'review', description: '현재 작업트리 변경 사항(git diff) 코드 리뷰 요청', source: 'builtin' },
  { name: 'compact', description: '현재 대화 맥락을 핵심 요약으로 압축해 새 세션으로 인계', source: 'builtin' },
  { name: 'model', description: '모델 및 추론 강도 선택 열기', source: 'builtin' },
  { name: 'workers', description: '새 워커 추가 창 열기', source: 'builtin' },
  { name: 'settings', description: '프로젝트 · CLI 설정 창 열기', source: 'builtin' },
  { name: 'usage', description: '계정 사용량 및 세션 토큰 현황 열기', source: 'builtin' },
];

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'release',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '__pycache__',
  'build',
  'target',
  'coverage',
  '.turbo',
  '.cache',
]);

export function parseSkillFrontmatter(content: string): { name?: string; description?: string } {
  const match = content.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const block = match[1] ?? '';
  let name: string | undefined;
  let description: string | undefined;
  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1]?.toLowerCase();
    let val = (kv[2] ?? '').trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).trim();
    }
    if (key === 'name' && val && !name) name = val;
    if (key === 'description' && val && !description) description = val;
  }
  return { name, description };
}

async function scanSkillsDirectory(dir: string, scope: 'project' | 'user'): Promise<SlashCommandItem[]> {
  if (!existsSync(dir)) return [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const items: SlashCommandItem[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillFile = join(dir, entry.name, 'SKILL.md');
    if (!existsSync(skillFile)) continue;
    try {
      const raw = await readFile(skillFile, 'utf8');
      const meta = parseSkillFrontmatter(raw.slice(0, 4096));
      const name = (meta.name || entry.name).trim();
      if (!name) continue;
      const desc = (meta.description || `${name} 스킬 실행`).replace(/\s+/g, ' ').trim();
      items.push({
        name,
        description: desc.length > 120 ? `${desc.slice(0, 117)}...` : desc,
        source: 'skill',
        scope,
      });
    } catch {}
  }
  return items;
}

const commandCache = new Map<string, { items: SlashCommandItem[]; expiresAt: number }>();
const COMMAND_CACHE_TTL_MS = 30_000;

export async function listProjectSlashCommands(
  cwd: string,
  engine: AiEngine,
  options?: { homeDir?: string; refresh?: boolean },
): Promise<SlashCommandItem[]> {
  const home = options?.homeDir ?? homedir();
  const cacheKey = `${cwd}::${engine}::${home}`;
  if (!options?.refresh) {
    const cached = commandCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) return cached.items;
  }

  const projectDirs = [
    join(cwd, '.agents', 'skills'),
    join(cwd, '.codex', 'skills'),
    join(cwd, '.agent', 'skills'),
  ];
  const userDirs = engine === 'agy'
    ? [
      join(home, '.gemini', 'antigravity', 'skills'),
      join(home, '.gemini', 'config', 'skills'),
      join(home, '.agents', 'skills'),
      join(home, '.gemini', 'antigravity', 'builtin', 'skills'),
    ]
    : [
      join(home, '.codex', 'skills'),
      join(home, '.agents', 'skills'),
      join(home, '.gemini', 'config', 'skills'),
    ];

  const [projectLists, userLists] = await Promise.all([
    Promise.all(projectDirs.map(d => scanSkillsDirectory(d, 'project'))),
    Promise.all(userDirs.map(d => scanSkillsDirectory(d, 'user'))),
  ]);

  const seen = new Set<string>(BUILTIN_SLASH_COMMANDS.map(c => c.name.toLowerCase()));
  const projectSkills: SlashCommandItem[] = [];
  const userSkills: SlashCommandItem[] = [];

  for (const list of projectLists) {
    for (const item of list) {
      const key = item.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      projectSkills.push(item);
    }
  }
  for (const list of userLists) {
    for (const item of list) {
      const key = item.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      userSkills.push(item);
    }
  }

  projectSkills.sort((a, b) => a.name.localeCompare(b.name));
  userSkills.sort((a, b) => a.name.localeCompare(b.name));
  const items = [...BUILTIN_SLASH_COMMANDS, ...projectSkills, ...userSkills];

  if (commandCache.size > 32) commandCache.clear();
  commandCache.set(cacheKey, { items, expiresAt: Date.now() + COMMAND_CACHE_TTL_MS });
  return items;
}

const fileListCache = new Map<string, { files: string[]; expiresAt: number }>();
const FILE_LIST_CACHE_TTL_MS = 15_000;

async function listWorkspaceFilesRaw(cwd: string): Promise<string[]> {
  const cached = fileListCache.get(cwd);
  if (cached && Date.now() < cached.expiresAt) return cached.files;

  let files: string[] = [];
  if (hasGitMarker(cwd)) {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-c', 'core.quotePath=false', 'ls-files', '--cached', '--others', '--exclude-standard'],
        { cwd, encoding: 'utf8', timeout: 4_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: sessionEnvironment(process.env) },
      );
      files = stdout
        .split(/\r?\n/)
        .map(line => line.trim().replace(/\\/g, '/'))
        .filter(Boolean)
        .slice(0, 4000);
    } catch {}
  }

  if (files.length === 0) {
    const collected: string[] = [];
    const maxFiles = 1500;
    const maxDepth = 6;
    const walk = async (dir: string, relPrefix: string, depth: number): Promise<void> => {
      if (depth > maxDepth || collected.length >= maxFiles) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (collected.length >= maxFiles) break;
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          await walk(join(dir, entry.name), nextRel, depth + 1);
        } else if (entry.isFile()) {
          collected.push(relPrefix ? `${relPrefix}/${entry.name}` : entry.name);
        }
      }
    };
    await walk(cwd, '', 0);
    files = collected;
  }

  if (fileListCache.size > 32) fileListCache.clear();
  fileListCache.set(cwd, { files, expiresAt: Date.now() + FILE_LIST_CACHE_TTL_MS });
  return files;
}

export async function searchProjectFiles(
  cwd: string,
  query: string,
  limit = 25,
): Promise<ProjectFileItem[]> {
  const capped = Math.max(1, Math.min(50, Math.floor(limit)));
  const files = await listWorkspaceFilesRaw(cwd);
  const needle = query.trim().toLowerCase().replace(/\\/g, '/');
  if (!needle) {
    return files.slice(0, capped).map(p => ({ path: p }));
  }

  const scored: Array<{ path: string; score: number }> = [];
  for (const filePath of files) {
    const lowerPath = filePath.toLowerCase();
    const base = basename(lowerPath);
    let score = -1;
    if (base === needle) score = 0;
    else if (base.startsWith(needle)) score = 1;
    else if (lowerPath.startsWith(needle)) score = 2;
    else if (base.includes(needle)) score = 3;
    else if (lowerPath.includes(needle)) score = 4;
    if (score >= 0) {
      scored.push({ path: filePath, score });
    }
  }
  scored.sort((a, b) => (a.score - b.score) || (a.path.length - b.path.length) || a.path.localeCompare(b.path));
  return scored.slice(0, capped).map(item => ({ path: item.path }));
}
