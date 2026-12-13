import { sessionEnvironment } from '../session-env.ts';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface CliCheck {
  readonly ok: boolean;
  readonly path: string | null;
  readonly version: string | null;
  readonly authenticated?: boolean;
  readonly authReason?: string;
  readonly error?: string;
}

export interface RoleEngineStatus {
  readonly engine: 'codex' | 'agy';
  readonly label: string;
  readonly available: boolean;
  readonly verified: boolean;
  readonly reason?: string;
}

export interface RoleCapabilities {
  readonly orchestrator: {
    readonly codex: RoleEngineStatus;
    readonly agy: RoleEngineStatus;
  };
  readonly worker: {
    readonly codex: RoleEngineStatus;
    readonly agy: RoleEngineStatus;
  };
}

export interface CliDiagnostics {
  readonly codex: CliCheck;
  readonly hcom: CliCheck;
  readonly agy: CliCheck;
  readonly capabilities?: RoleCapabilities;
  readonly cachedAt?: string;
}

const WHERE_CACHE_TTL_MS = 300_000;
const whereCache = new Map<string, { value: string | null; expiresAt: number }>();

function whereCacheKey(command: string): string {
  return `${process.env.PATH ?? ''}::${command}`;
}

function readWhereCache(command: string): { hit: boolean; value: string | null } {
  const entry = whereCache.get(whereCacheKey(command));
  if (!entry) return { hit: false, value: null };
  if (Date.now() >= entry.expiresAt) {
    whereCache.delete(whereCacheKey(command));
    return { hit: false, value: null };
  }
  if (entry.value && !existsSync(entry.value)) {
    whereCache.delete(whereCacheKey(command));
    return { hit: false, value: null };
  }
  return { hit: true, value: entry.value };
}

function writeWhereCache(command: string, value: string | null): void {
  if (whereCache.size > 64) whereCache.clear();
  whereCache.set(whereCacheKey(command), { value, expiresAt: Date.now() + WHERE_CACHE_TTL_MS });
}

function findWhere(command: string): string | null {
  const cached = readWhereCache(command);
  if (cached.hit) return cached.value;
  try {
    const out = execFileSync('where', [command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000, windowsHide: true, env: sessionEnvironment(process.env) });
    const first = out.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? null;
    writeWhereCache(command, first);
    return first;
  } catch {
    writeWhereCache(command, null);
    return null;
  }
}

async function findWhereAsync(command: string): Promise<string | null> {
  const cached = readWhereCache(command);
  if (cached.hit) return cached.value;
  try {
    const { stdout } = await execFileAsync('where', [command], { encoding: 'utf8', timeout: 3000, windowsHide: true, env: sessionEnvironment(process.env) });
    const first = stdout.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? null;
    writeWhereCache(command, first);
    return first;
  } catch {
    writeWhereCache(command, null);
    return null;
  }
}

export function resolveExecutable(explicitPath: string | undefined, command: string, fallbacks: string[]): string | null {
  if (explicitPath && existsSync(explicitPath)) return explicitPath;
  const fromPath = findWhere(command);
  if (fromPath && existsSync(fromPath)) return fromPath;
  for (const candidate of fallbacks) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return explicitPath || null;
}

export async function resolveExecutableAsync(explicitPath: string | undefined, command: string, fallbacks: string[]): Promise<string | null> {
  if (explicitPath && existsSync(explicitPath)) return explicitPath;
  const fromPath = await findWhereAsync(command);
  if (fromPath && existsSync(fromPath)) return fromPath;
  for (const candidate of fallbacks) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return explicitPath || null;
}

export function defaultCodexCandidates(): string[] {
  const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  return [join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')];
}

export function defaultHcomCandidates(): string[] {
  return [join(homedir(), '.local', 'bin', 'hcom.exe')];
}

export function defaultAgyCandidates(): string[] {
  const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  return [join(localAppData, 'agy', 'bin', 'agy.exe')];
}

async function probeBinaryAsync(path: string | null): Promise<CliCheck> {
  if (!path) return { ok: false, path: null, version: null, error: '실행 파일을 찾을 수 없습니다.' };
  try {
    const { stdout } = await execFileAsync(path, ['--version'], {
      encoding: 'utf8',
      timeout: 12_000,
      windowsHide: true, env: sessionEnvironment(process.env),
    });
    return { ok: true, path, version: stdout.trim().split(/\r?\n/)[0]?.trim() || 'ok' };
  } catch (error) {
    const errObj = error as { killed?: boolean; signal?: string; message?: string };
    const timedOut = Boolean(errObj?.killed);
    return {
      ok: false,
      path,
      version: null,
      error: timedOut
        ? 'CLI 버전 응답 시간이 초과되었습니다 (12초).'
        : (error instanceof Error ? error.message : String(error)),
    };
  }
}

function checkCodexAuth(): { authenticated: boolean; reason?: string } {
  if (process.env.OPENAI_API_KEY?.trim()) return { authenticated: true };
  const authPath = join(homedir(), '.codex', 'auth.json');
  if (existsSync(authPath)) return { authenticated: true };
  return { authenticated: false, reason: 'Codex CLI 로그인이 필요합니다 (codex login).' };
}

function checkAgyAuth(): { authenticated: boolean; reason?: string } {
  const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  const candidates = [
    join(homedir(), '.gemini', 'antigravity'),
    join(homedir(), '.agy'),
    join(localAppData, 'agy'),
  ];
  if (candidates.some(p => existsSync(p))) return { authenticated: true };
  return { authenticated: false, reason: 'Antigravity CLI 로그인이 필요합니다 (agy).' };
}

export function deriveRoleCapabilities(diag: Pick<CliDiagnostics, 'codex' | 'hcom' | 'agy'>): RoleCapabilities {
  const buildStatus = (
    engine: 'codex' | 'agy',
    label: string,
    cli: CliCheck,
    needsHcom: boolean,
  ): RoleEngineStatus => {
    if (!cli.ok) {
      return {
        engine,
        label,
        available: false,
        verified: true,
        reason: cli.error || `${label} CLI가 설치되어 있지 않습니다.`,
      };
    }
    if (cli.authenticated === false) {
      return {
        engine,
        label,
        available: false,
        verified: true,
        reason: cli.authReason || `${label} 로그인이 필요합니다.`,
      };
    }
    if (needsHcom && !diag.hcom.ok) {
      return {
        engine,
        label,
        available: false,
        verified: true,
        reason: diag.hcom.error || '워커 연결에 필요한 hcom CLI가 설치되어 있지 않습니다.',
      };
    }
    return { engine, label, available: true, verified: true };
  };

  return {
    orchestrator: {
      codex: buildStatus('codex', 'Codex', diag.codex, false),
      agy: buildStatus('agy', 'Antigravity', diag.agy, false),
    },
    worker: {
      codex: buildStatus('codex', 'Codex', diag.codex, true),
      agy: buildStatus('agy', 'Antigravity', diag.agy, true),
    },
  };
}

export async function runCliDiagnosticsAsync(codexCommand?: string): Promise<CliDiagnostics> {
  const [codexPath, hcomPath, agyPath] = await Promise.all([
    resolveExecutableAsync(codexCommand, 'codex', defaultCodexCandidates()),
    resolveExecutableAsync(undefined, 'hcom', defaultHcomCandidates()),
    resolveExecutableAsync(undefined, 'agy', defaultAgyCandidates()),
  ]);
  const [codexRaw, hcom, agyRaw] = await Promise.all([
    probeBinaryAsync(codexPath),
    probeBinaryAsync(hcomPath),
    probeBinaryAsync(agyPath),
  ]);
  const codexAuth = codexRaw.ok ? checkCodexAuth() : { authenticated: false, reason: codexRaw.error };
  const agyAuth = agyRaw.ok ? checkAgyAuth() : { authenticated: false, reason: agyRaw.error };
  const codex: CliCheck = {
    ...codexRaw,
    authenticated: codexAuth.authenticated,
    ...(codexAuth.reason ? { authReason: codexAuth.reason } : {}),
  };
  const agy: CliCheck = {
    ...agyRaw,
    authenticated: agyAuth.authenticated,
    ...(agyAuth.reason ? { authReason: agyAuth.reason } : {}),
  };
  const capabilities = deriveRoleCapabilities({ codex, hcom, agy });
  return { codex, hcom, agy, capabilities, cachedAt: new Date().toISOString() };
}

export function createDiagnosticsLoader(codexCommand?: string, ttlMs = 60_000): (refresh?: boolean) => Promise<CliDiagnostics> {
  let cache: { data: CliDiagnostics; expiresAt: number } | undefined;
  let inflight: Promise<CliDiagnostics> | undefined;

  return async (refresh = false): Promise<CliDiagnostics> => {
    if (!refresh && cache && Date.now() < cache.expiresAt) return cache.data;
    if (!inflight) {
      inflight = runCliDiagnosticsAsync(codexCommand)
        .then(data => {
          const hasTransientFailure = [data.codex, data.hcom, data.agy].some(c => c.path !== null && !c.ok);
          const effectiveTtl = hasTransientFailure ? Math.min(ttlMs, 10_000) : ttlMs;
          cache = { data, expiresAt: Date.now() + effectiveTtl };
          return data;
        })
        .finally(() => { inflight = undefined; });
    }
    return inflight;
  };
}
