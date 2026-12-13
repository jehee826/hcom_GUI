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

export async function runDefaultCliUpdate(
  key: CliUpdateKey,
  diag: CliDiagnostics,
  targetVersion?: string | null,
): Promise<{ ok: boolean; output: string; message: string }> {
  if (key === 'hcom') {
    const bin = diag.hcom.path || 'hcom';
    try {
      const { stdout, stderr } = await execFileAsync(bin, ['update'], {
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
      const { stdout, stderr } = await execFileAsync(bin, ['update'], {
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
        const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        try {
          const { stdout, stderr } = await execFileAsync(npmBin, ['install', '-g', `@openai/codex@${pinnedVersion}`], {
            encoding: 'utf8',
            timeout: 120_000,
            windowsHide: true, env: sessionEnvironment(process.env),
          });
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
    const { stdout, stderr } = await execFileAsync(agyBin, ['update'], {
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
