import { sessionEnvironment } from '../session-env.ts';
import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, win32 } from 'node:path';
import { promisify } from 'node:util';
import type { CliDiagnostics } from './diagnostics.ts';

const execFileAsync = promisify(execFile);

export type CliUpdateKey = 'codex' | 'hcom' | 'agy';

export interface CliUpdateItem {
  readonly key: CliUpdateKey;
  readonly label: string;
  readonly installed: boolean;
  readonly currentVersion: string | null;
  readonly latestVersion: string | null;
  readonly updateAvailable: boolean;
  readonly canSelfUpdate: boolean;
  readonly updateCommand: string | null;
  readonly note: string | null;
  readonly error: string | null;
}

export interface CliUpdatesSnapshot {
  readonly checkedAt: string;
  readonly hasUpdates: boolean;
  readonly updateCount: number;
  readonly items: Record<CliUpdateKey, CliUpdateItem>;
}

export interface CliUpdateRunResult {
  readonly ok: boolean;
  readonly key: CliUpdateKey;
  readonly message: string;
  readonly output: string;
  readonly updates: CliUpdatesSnapshot;
}

export function extractSemver(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = raw.match(/\bv?(\d+\.\d+\.\d+)(?:-[0-9A-Za-z.-]+)?\b/);
  return match?.[1] ?? null;
}

export function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map(n => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map(n => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va < vb) return -1;
    if (va > vb) return 1;
  }
  return 0;
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 4500): Promise<Record<string, unknown> | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        accept: 'application/json',
        'user-agent': 'hcom_gui',
      },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export type LatestVersionFetcher = (key: CliUpdateKey) => Promise<string | null>;

export async function fetchLatestCliVersion(key: CliUpdateKey): Promise<string | null> {
  if (key === 'codex') {
    const data = await fetchJsonWithTimeout('https://registry.npmjs.org/@openai/codex/latest');
    return extractSemver(typeof data?.version === 'string' ? data.version : null);
  }
  if (key === 'hcom') {
    const pypi = await fetchJsonWithTimeout('https://pypi.org/pypi/hcom/json');
    const info = pypi?.info && typeof pypi.info === 'object' ? pypi.info as Record<string, unknown> : null;
    const fromPypi = extractSemver(typeof info?.version === 'string' ? info.version : null);
    if (fromPypi) return fromPypi;
    const gh = await fetchJsonWithTimeout('https://api.github.com/repos/aannoo/hcom/releases/latest');
    return extractSemver(typeof gh?.tag_name === 'string' ? gh.tag_name : null);
  }
  return null;
}

function isCodexDesktopBundledPath(cliPath: string | null | undefined): boolean {
  if (!cliPath) return false;
  return /\\Programs\\OpenAI\\Codex\\|\\WindowsApps\\OpenAI\.Codex/i.test(cliPath);
}

export function isExactSemver(raw: string | null | undefined): raw is string {
  return typeof raw === 'string' && /^\d+\.\d+\.\d+$/.test(raw.trim());
}

export interface TrustedNpmRunner {
  readonly executable: string;
  readonly baseArgs: readonly string[];
}

function isInsideDirectory(rootDir: string, targetPath: string): boolean {
  const rel = process.platform === 'win32'
    ? win32.relative(rootDir.toLowerCase(), targetPath.toLowerCase())
    : relative(rootDir, targetPath);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Windows에서는 Electron의 process.execPath가 배포 앱 EXE일 수 있으므로,
 * 셸을 열지 않고 신뢰할 수 있는 node.exe와 동일 설치 폴더의 npm-cli.js 쌍을 검증해 반환한다.
 */
export async function resolveTrustedNpmRunner(options: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  candidateNodePaths?: readonly string[];
} = {}): Promise<TrustedNpmRunner | null> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (platform !== 'win32') {
    return { executable: 'npm', baseArgs: [] };
  }

  const candidates: string[] = [];
  if (options.candidateNodePaths) {
    candidates.push(...options.candidateNodePaths);
  } else {
    if (!process.versions.electron && basename(process.execPath).toLowerCase() === 'node.exe') {
      candidates.push(process.execPath);
    }
    const progFiles = env.ProgramFiles;
    const progFiles86 = env['ProgramFiles(x86)'];
    const localAppData = env.LOCALAPPDATA;
    const nvmSymlink = env.NVM_SYMLINK;
    if (progFiles) candidates.push(join(progFiles, 'nodejs', 'node.exe'));
    if (progFiles86) candidates.push(join(progFiles86, 'nodejs', 'node.exe'));
    if (localAppData) candidates.push(join(localAppData, 'Programs', 'nodejs', 'node.exe'));
    if (nvmSymlink) candidates.push(join(nvmSymlink, 'node.exe'));
    try {
      const { stdout } = await execFileAsync('where.exe', ['node.exe'], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true,
        env: sessionEnvironment(env),
      });
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) candidates.push(trimmed);
      }
    } catch {}
  }

  const seen = new Set<string>();
  for (const rawCandidate of candidates) {
    if (!rawCandidate || !existsSync(rawCandidate)) continue;
    let realNode: string;
    try {
      realNode = realpathSync.native(rawCandidate);
    } catch {
      continue;
    }
    const lowerNode = realNode.toLowerCase();
    if (seen.has(lowerNode)) continue;
    seen.add(lowerNode);
    if (basename(realNode).toLowerCase() !== 'node.exe') continue;
    const nodeDir = dirname(realNode);
    const npmRoot = join(nodeDir, 'node_modules', 'npm');
    const npmCli = join(npmRoot, 'bin', 'npm-cli.js');
    if (!existsSync(npmCli)) continue;
    try {
      const realNpmRoot = realpathSync.native(npmRoot);
      const realNpmCli = realpathSync.native(npmCli);
      if (basename(realNpmCli).toLowerCase() !== 'npm-cli.js') continue;
      if (!isInsideDirectory(realNpmRoot, realNpmCli)) continue;
      return { executable: realNode, baseArgs: [realNpmCli] };
    } catch {
      continue;
    }
  }
  return null;
}

export interface CliUpdateRunnerDeps {
  readonly execFile?: (
    file: string,
    args: readonly string[],
    options: { encoding: 'utf8'; timeout: number; windowsHide: boolean; env: NodeJS.ProcessEnv },
  ) => Promise<{ stdout: string; stderr: string }>;
  readonly resolveNpmRunner?: () => Promise<TrustedNpmRunner | null>;
}

export async function runDefaultCliUpdate(
  key: CliUpdateKey,
  diag: CliDiagnostics,
  targetVersion?: string | null,
  deps: CliUpdateRunnerDeps = {},
): Promise<{ ok: boolean; output: string; message: string }> {
  const execRun = deps.execFile ?? ((file, args, options) => execFileAsync(file, [...args], options));
  const resolveNpm = deps.resolveNpmRunner ?? (() => resolveTrustedNpmRunner());
  if (key === 'hcom') {
    const bin = diag.hcom.path || 'hcom';
    try {
      const { stdout, stderr } = await execRun(bin, ['update'], {
        encoding: 'utf8',
        timeout: 90_000,
        windowsHide: true, env: sessionEnvironment(process.env),
      });
      const out = `${stdout}\n${stderr}`.trim();
      return { ok: true, output: out.slice(-2000), message: 'hcom CLI 업데이트를 완료했습니다.' };
    } catch (error) {
      const errObj = error as { stdout?: string; stderr?: string; message?: string };
      const out = `${errObj.stdout ?? ''}\n${errObj.stderr ?? ''}\n${errObj.message ?? ''}`.trim();
      return { ok: false, output: out.slice(-2000), message: `hcom 업데이트 실패: ${errObj.message ?? String(error)}` };
    }
  }

  if (key === 'codex') {
    const pinnedVersion = targetVersion?.trim() ?? null;
    if (!isExactSemver(pinnedVersion)) {
      return {
        ok: false,
        output: '',
        message: 'Codex 업데이트는 확인된 정확한 대상 버전(targetVersion) 승인이 필요합니다.',
      };
    }
    const bin = diag.codex.path || 'codex';
    try {
      const { stdout, stderr } = await execRun(bin, ['update'], {
        encoding: 'utf8',
        timeout: 120_000,
        windowsHide: true, env: sessionEnvironment(process.env),
      });
      const out = `${stdout}\n${stderr}`.trim();
      return { ok: true, output: out.slice(-2000), message: `Codex CLI v${pinnedVersion} 업데이트를 완료했습니다.` };
    } catch (error) {
      const errObj = error as { stdout?: string; stderr?: string; message?: string };
      const errOut = `${errObj.stdout ?? ''}\n${errObj.stderr ?? ''}\n${errObj.message ?? ''}`.trim();
      if (!isCodexDesktopBundledPath(diag.codex.path) && /unrecognized subcommand|unknown command/i.test(errOut)) {
        const npmRunner = await resolveNpm();
        if (!npmRunner) {
          return {
            ok: false,
            output: errOut.slice(-2000),
            message: `신뢰할 수 있는 Node/npm 실행 경로를 확인하지 못해 자동 폴백을 중단했습니다. 터미널에서 직접 실행해 주세요: npm install -g @openai/codex@${pinnedVersion}`,
          };
        }
        try {
          const { stdout, stderr } = await execRun(
            npmRunner.executable,
            [...npmRunner.baseArgs, 'install', '-g', `@openai/codex@${pinnedVersion}`],
            {
              encoding: 'utf8',
              timeout: 120_000,
              windowsHide: true, env: sessionEnvironment(process.env),
            },
          );
          const out = `${stdout}\n${stderr}`.trim();
          return { ok: true, output: out.slice(-2000), message: `Codex CLI v${pinnedVersion} 업데이트를 완료했습니다.` };
        } catch (npmErr) {
          const npmObj = npmErr as { stdout?: string; stderr?: string; message?: string };
          const out = `${npmObj.stdout ?? ''}\n${npmObj.stderr ?? ''}\n${npmObj.message ?? ''}`.trim();
          return { ok: false, output: out.slice(-2000), message: `Codex 업데이트 실패: ${npmObj.message ?? String(npmErr)}` };
        }
      }
      return { ok: false, output: errOut.slice(-2000), message: `Codex 업데이트 실패: ${errObj.message ?? String(error)}` };
    }
  }

  const agyBin = diag.agy.path || 'agy';
  try {
    const { stdout, stderr } = await execRun(agyBin, ['update'], {
      encoding: 'utf8',
      timeout: 120_000,
      windowsHide: true, env: sessionEnvironment(process.env),
    });
    const out = `${stdout}\n${stderr}`.trim();
    const alreadyLatest = /already on the latest|up to date/i.test(out);
    return {
      ok: true,
      output: out.slice(-2000),
      message: alreadyLatest ? 'Antigravity CLI가 이미 최신 버전입니다.' : 'Antigravity CLI 업데이트를 완료했습니다.',
    };
  } catch (error) {
    const errObj = error as { stdout?: string; stderr?: string; message?: string };
    const out = `${errObj.stdout ?? ''}\n${errObj.stderr ?? ''}\n${errObj.message ?? ''}`.trim();
    return { ok: false, output: out.slice(-2000), message: `Antigravity 업데이트 실패: ${errObj.message ?? String(error)}` };
  }
}

export interface CliUpdateManager {
  check(refresh?: boolean): Promise<CliUpdatesSnapshot>;
  update(key: CliUpdateKey, targetVersion?: string): Promise<CliUpdateRunResult>;
  invalidate(): void;
}

export function createCliUpdateManager(options: {
  getDiagnostics: (refresh?: boolean) => CliDiagnostics | Promise<CliDiagnostics>;
  fetchLatest?: LatestVersionFetcher;
  runUpdate?: (key: CliUpdateKey, diag: CliDiagnostics, targetVersion?: string | null) => Promise<{ ok: boolean; output: string; message: string }>;
  ttlMs?: number;
}): CliUpdateManager {
  const fetchLatest = options.fetchLatest ?? fetchLatestCliVersion;
  const runUpdate = options.runUpdate ?? runDefaultCliUpdate;
  const ttlMs = options.ttlMs ?? 1_800_000;
  let cache: { data: CliUpdatesSnapshot; expiresAt: number } | undefined;
  let inflight: Promise<CliUpdatesSnapshot> | undefined;

  const buildItem = async (
    key: CliUpdateKey,
    label: string,
    diag: CliDiagnostics,
  ): Promise<CliUpdateItem> => {
    const check = diag[key];
    const currentVersion = extractSemver(check.version);
    if (!check.ok) {
      return {
        key,
        label,
        installed: false,
        currentVersion,
        latestVersion: null,
        updateAvailable: false,
        canSelfUpdate: false,
        updateCommand: null,
        note: null,
        error: null,
      };
    }

    if (key === 'agy') {
      return {
        key,
        label,
        installed: true,
        currentVersion,
        latestVersion: null,
        updateAvailable: false,
        canSelfUpdate: true,
        updateCommand: 'agy update',
        note: '자동 업데이트 관리',
        error: null,
      };
    }

    const latestVersion = await fetchLatest(key).catch(() => null);
    const updateAvailable = Boolean(currentVersion && latestVersion && compareSemver(currentVersion, latestVersion) < 0);
    const updateCommand = key === 'hcom'
      ? 'hcom update'
      : (isCodexDesktopBundledPath(check.path) || !latestVersion
        ? 'codex update'
        : `npm install -g @openai/codex@${latestVersion}`);

    return {
      key,
      label,
      installed: true,
      currentVersion,
      latestVersion,
      updateAvailable,
      canSelfUpdate: true,
      updateCommand,
      note: null,
      error: latestVersion ? null : '최신 버전 확인 불가',
    };
  };

  const check = async (refresh = false): Promise<CliUpdatesSnapshot> => {
    if (!refresh && cache && Date.now() < cache.expiresAt) return cache.data;
    if (!inflight) {
      inflight = (async () => {
        const diag = await options.getDiagnostics(refresh);
        const [codex, hcom, agy] = await Promise.all([
          buildItem('codex', 'Codex CLI', diag),
          buildItem('hcom', 'hcom CLI', diag),
          buildItem('agy', 'Antigravity CLI', diag),
        ]);
        const items: Record<CliUpdateKey, CliUpdateItem> = { codex, hcom, agy };
        const updateCount = Object.values(items).filter(i => i.updateAvailable).length;
        return {
          checkedAt: new Date().toISOString(),
          hasUpdates: updateCount > 0,
          updateCount,
          items,
        };
      })()
        .then(data => {
          cache = { data, expiresAt: Date.now() + ttlMs };
          return data;
        })
        .finally(() => { inflight = undefined; });
    }
    return inflight;
  };

  const update = async (key: CliUpdateKey, targetVersion?: string): Promise<CliUpdateRunResult> => {
    const snapshot = await check(false);
    const approvedVersion = targetVersion?.trim() || null;
    if (key === 'codex') {
      const expected = snapshot.items.codex.latestVersion;
      if (!isExactSemver(approvedVersion) || !expected || approvedVersion !== expected) {
        return {
          ok: false,
          key,
          message: '승인된 Codex 대상 버전이 확인된 최신 버전과 일치하지 않습니다. 버전을 다시 확인한 뒤 진행해 주세요.',
          output: '',
          updates: snapshot,
        };
      }
    }
    const diag = await options.getDiagnostics(false);
    const result = await runUpdate(key, diag, approvedVersion ?? snapshot.items[key].latestVersion);
    cache = undefined;
    const updates = await check(true);
    if (result.ok && key === 'codex' && approvedVersion) {
      const installedVersion = updates.items.codex.currentVersion;
      if (!installedVersion || compareSemver(installedVersion, approvedVersion) < 0) {
        return {
          ok: false,
          key,
          message: `Codex 업데이트 명령은 종료되었지만 설치된 버전이 v${approvedVersion}로 확인되지 않았습니다 (현재: ${installedVersion ? `v${installedVersion}` : '확인 불가'}).`,
          output: result.output,
          updates,
        };
      }
    }
    return {
      ok: result.ok,
      key,
      message: result.message,
      output: result.output,
      updates,
    };
  };

  return {
    check,
    update,
    invalidate() {
      cache = undefined;
    },
  };
}
