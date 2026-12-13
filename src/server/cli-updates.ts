import { sessionEnvironment } from '../session-env.ts';
import { execFile } from 'node:child_process';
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

export function isExactSemver(raw: string | null | undefined): raw is string {
  return typeof raw === 'string' && /^\d+\.\d+\.\d+$/.test(raw.trim());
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

export type CodexInstallKind = 'desktop-exe' | 'native-exe' | 'npm-wrapper' | 'unsupported';

export function classifyCodexInstall(
  cliPath: string | null | undefined,
  platform: NodeJS.Platform = process.platform,
): CodexInstallKind {
  if (!cliPath?.trim()) return 'unsupported';
  const trimmed = cliPath.trim();
  if (isCodexDesktopBundledPath(trimmed)) return 'desktop-exe';
  if (platform === 'win32') {
    if (/\.(?:cmd|bat)$/i.test(trimmed)) return 'npm-wrapper';
    if (/\.exe$/i.test(trimmed)) return 'native-exe';
    return 'unsupported';
  }
  return 'native-exe';
}

export interface CliUpdateRunnerDeps {
  readonly platform?: NodeJS.Platform;
  readonly execFile?: (
    file: string,
    args: readonly string[],
    options: { encoding: 'utf8'; timeout: number; windowsHide: boolean; env: NodeJS.ProcessEnv },
  ) => Promise<{ stdout: string; stderr: string }>;
}

export async function runDefaultCliUpdate(
  key: CliUpdateKey,
  diag: CliDiagnostics,
  targetVersion?: string | null,
  deps: CliUpdateRunnerDeps = {},
): Promise<{ ok: boolean; output: string; message: string }> {
  const platform = deps.platform ?? process.platform;
  const execRun = deps.execFile ?? ((file, args, options) => execFileAsync(file, [...args], options));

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

    const installKind = classifyCodexInstall(diag.codex.path, platform);
    if (installKind === 'npm-wrapper' || installKind === 'unsupported') {
      return {
        ok: false,
        output: '',
        message: `npm 설치 Codex는 보안을 위해 자동 실행을 지원하지 않습니다. 터미널에서 직접 업데이트해 주세요: npm install -g @openai/codex@${pinnedVersion}`,
      };
    }

    // desktop-exe 또는 native-exe: 셸 없이 실행 파일의 자체 `update` 하위 명령만 직접 실행한다.
    const bin = diag.codex.path!;
    try {
      const { stdout, stderr } = await execRun(bin, ['update'], {
        encoding: 'utf8',
        timeout: 120_000,
        windowsHide: true, env: sessionEnvironment(process.env),
      });
      const out = `${stdout}\n${stderr}`.trim();
      return { ok: true, output: out.slice(-2000), message: `Codex CLI v${pinnedVersion} 업데이트 명령을 완료했습니다.` };
    } catch (error) {
      const errObj = error as { stdout?: string; stderr?: string; message?: string };
      const errOut = `${errObj.stdout ?? ''}\n${errObj.stderr ?? ''}\n${errObj.message ?? ''}`.trim();
      return {
        ok: false,
        output: errOut.slice(-2000),
        message: `Codex 업데이트 실패: ${errObj.message ?? String(error)}`,
      };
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
  platform?: NodeJS.Platform;
  ttlMs?: number;
}): CliUpdateManager {
  const platform = options.platform ?? process.platform;
  const fetchLatest = options.fetchLatest ?? fetchLatestCliVersion;
  const runUpdate = options.runUpdate ?? ((key, diag, target) => runDefaultCliUpdate(key, diag, target, { platform }));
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

    if (key === 'hcom') {
      return {
        key,
        label,
        installed: true,
        currentVersion,
        latestVersion,
        updateAvailable,
        canSelfUpdate: true,
        updateCommand: 'hcom update',
        note: null,
        error: latestVersion ? null : '최신 버전 확인 불가',
      };
    }

    const installKind = classifyCodexInstall(check.path, platform);
    if (installKind === 'npm-wrapper' || installKind === 'unsupported') {
      return {
        key,
        label,
        installed: true,
        currentVersion,
        latestVersion,
        updateAvailable,
        canSelfUpdate: false,
        updateCommand: latestVersion ? `npm install -g @openai/codex@${latestVersion}` : null,
        note: updateAvailable ? '터미널에서 수동 업데이트 필요' : null,
        error: latestVersion ? null : '최신 버전 확인 불가',
      };
    }

    return {
      key,
      label,
      installed: true,
      currentVersion,
      latestVersion,
      updateAvailable,
      canSelfUpdate: true,
      updateCommand: 'codex update',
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
      if (!snapshot.items.codex.canSelfUpdate) {
        return {
          ok: false,
          key,
          message: snapshot.items.codex.updateCommand
            ? `현재 Codex 설치 형태는 자동 업데이트를 지원하지 않습니다. 터미널에서 직접 실행해 주세요: ${snapshot.items.codex.updateCommand}`
            : '현재 Codex 설치 형태는 자동 업데이트를 지원하지 않습니다.',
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
          message: `Codex 업데이트 후 설치 버전을 확인하지 못했습니다 (요청 v${approvedVersion} · 현재 ${installedVersion ? `v${installedVersion}` : '확인 불가'}).`,
          output: result.output,
          updates,
        };
      }
      const message = installedVersion === approvedVersion
        ? `Codex CLI 업데이트 완료 (요청 v${approvedVersion} · 실제 설치 v${installedVersion}).`
        : `Codex CLI 업데이트 완료 (요청 v${approvedVersion} · 실제 설치 v${installedVersion} — 요청보다 높은 버전이 설치됨).`;
      return {
        ok: true,
        key,
        message,
        output: result.output,
        updates,
      };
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
