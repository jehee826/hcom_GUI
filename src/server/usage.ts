import { execFile, spawn } from 'node:child_process';
import { sessionEnvironment } from '../session-env.ts';
import type { UsageAccess } from './usage-settings.ts';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { defaultAgyCandidates, defaultCodexCandidates, resolveExecutableAsync } from './diagnostics.ts';
import { killProcessTree } from '../process-tree.ts';

const execFileAsync = promisify(execFile);

export type UsageProviderId = 'codex' | 'agy' | 'claude' | 'gemini';

export interface UsageWindowSnapshot {
  readonly usedPercent: number;
  readonly remainingPercent: number;
  readonly windowDurationMins: number;
  readonly resetsAt: string | null;
  readonly resetsAtUnix: number | null;
}

export interface CodexRateLimitsSnapshot {
  readonly available: boolean;
  readonly planType: string | null;
  readonly email: string | null;
  readonly primary: UsageWindowSnapshot | null;
  readonly secondary: UsageWindowSnapshot | null;
  readonly creditsBalance: string | null;
  readonly creditsUnlimited: boolean;
  readonly resetCreditsAvailable: number;
  readonly error?: string;
}

export interface SessionTokenUsage {
  readonly engine: 'codex' | 'agy';
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly contextWindow: number | null;
  readonly updatedAt: string;
}

export interface UsageGroupSnapshot {
  readonly name: string;
  readonly description?: string | null;
  readonly primary: UsageWindowSnapshot | null;
  readonly secondary: UsageWindowSnapshot | null;
}

export interface ProviderUsageSnapshot {
  readonly id: UsageProviderId;
  readonly label: string;
  readonly connected: boolean;
  readonly planType: string | null;
  readonly primary: UsageWindowSnapshot | null;
  readonly secondary: UsageWindowSnapshot | null;
  readonly groups?: UsageGroupSnapshot[];
  readonly creditsBalance: string | null;
  readonly creditsUnlimited: boolean;
  readonly resetCreditsAvailable: number;
  readonly sessionTokens?: SessionTokenUsage | null;
  readonly note?: string | null;
}

export interface UsageSnapshot {
  readonly codex: CodexRateLimitsSnapshot;
  readonly providers: ProviderUsageSnapshot[];
  readonly sessionTokens: Partial<Record<'codex' | 'agy', SessionTokenUsage>>;
  readonly fetchedAt: string;
}

function asObj(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function parseWindow(raw: unknown): UsageWindowSnapshot | null {
  const obj = asObj(raw);
  const usedRaw = typeof obj.usedPercent === 'number' ? obj.usedPercent : Number(obj.usedPercent);
  const minsRaw = typeof obj.windowDurationMins === 'number' ? obj.windowDurationMins : Number(obj.windowDurationMins);
  if (!Number.isFinite(usedRaw) || !Number.isFinite(minsRaw)) return null;
  const usedPercent = Math.max(0, Math.min(100, Math.round(usedRaw)));
  const resetsRaw = typeof obj.resetsAt === 'number' ? obj.resetsAt : Number(obj.resetsAt);
  const resetsAtUnix = Number.isFinite(resetsRaw) && resetsRaw > 0 ? Math.floor(resetsRaw) : null;
  return {
    usedPercent,
    remainingPercent: Math.max(0, 100 - usedPercent),
    windowDurationMins: Math.round(minsRaw),
    resetsAt: resetsAtUnix ? new Date(resetsAtUnix * 1000).toISOString() : null,
    resetsAtUnix,
  };
}

function parseClaudeWindow(raw: unknown, windowDurationMins: number): UsageWindowSnapshot | null {
  const obj = asObj(raw);
  const utilRaw = typeof obj.utilization === 'number' ? obj.utilization : Number(obj.utilization);
  if (!Number.isFinite(utilRaw)) return null;
  const usedPercent = Math.max(0, Math.min(100, Math.round(utilRaw)));
  const resetIso = typeof obj.resets_at === 'string' && obj.resets_at.trim() ? obj.resets_at.trim() : null;
  const parsedMs = resetIso ? Date.parse(resetIso) : Number.NaN;
  return {
    usedPercent,
    remainingPercent: Math.max(0, 100 - usedPercent),
    windowDurationMins,
    resetsAt: Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString() : null,
    resetsAtUnix: Number.isFinite(parsedMs) ? Math.floor(parsedMs / 1000) : null,
  };
}

export function parseCodexUsagePayload(accountResult: unknown, rateLimitsResult: unknown): CodexRateLimitsSnapshot {
  const accWrap = asObj(accountResult);
  const acc = asObj(accWrap.account);
  const rlWrap = asObj(rateLimitsResult);
  const rl = asObj(rlWrap.rateLimits);
  const credits = asObj(rl.credits);
  const resetCredits = asObj(rlWrap.rateLimitResetCredits);

  const primary = parseWindow(rl.primary);
  const secondary = parseWindow(rl.secondary);
  const planType = typeof rl.planType === 'string'
    ? rl.planType
    : (typeof acc.planType === 'string' ? acc.planType : null);
  const email = typeof acc.email === 'string' ? acc.email : null;
  const resetCountRaw = typeof resetCredits.availableCount === 'number' ? resetCredits.availableCount : 0;

  return {
    available: Boolean(primary || secondary),
    planType,
    email,
    primary,
    secondary,
    creditsBalance: typeof credits.balance === 'string' ? credits.balance : null,
    creditsUnlimited: credits.unlimited === true,
    resetCreditsAvailable: Math.max(0, Math.floor(resetCountRaw)),
    ...(!primary && !secondary ? { error: 'Codex 사용량 한도 정보를 불러오지 못했습니다.' } : {}),
  };
}

async function fetchCodexRateLimitsLive(codexCommand?: string, timeoutMs = 8000): Promise<CodexRateLimitsSnapshot> {
  const bin = await resolveExecutableAsync(codexCommand, 'codex', defaultCodexCandidates());
  if (!bin) {
    return {
      available: false,
      planType: null,
      email: null,
      primary: null,
      secondary: null,
      creditsBalance: null,
      creditsUnlimited: false,
      resetCreditsAvailable: 0,
      error: 'Codex CLI를 찾을 수 없습니다.',
    };
  }
  const hasAuth = Boolean(process.env.OPENAI_API_KEY?.trim()) || existsSync(join(homedir(), '.codex', 'auth.json'));
  if (!hasAuth) {
    return {
      available: false,
      planType: null,
      email: null,
      primary: null,
      secondary: null,
      creditsBalance: null,
      creditsUnlimited: false,
      resetCreditsAvailable: 0,
      error: 'Codex 로그인이 필요합니다.',
    };
  }

  return new Promise(resolve => {
    let settled = false;
    const child = spawn(bin, ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: sessionEnvironment(process.env, undefined, 'codex') });
    const rl = createInterface({ input: child.stdout });
    let nextId = 1;
    const pending = new Map<number, (msg: Record<string, unknown>) => void>();

    const finish = (snapshot: CodexRateLimitsSnapshot) => {
      if (settled) return;
      settled = true;
      clearTimeout(globalTimer);
      rl.close();
      try { child.stdin.end(); } catch {}
      killProcessTree(child);
      resolve(snapshot);
    };

    const fail = (error: string) => finish({
      available: false,
      planType: null,
      email: null,
      primary: null,
      secondary: null,
      creditsBalance: null,
      creditsUnlimited: false,
      resetCreditsAvailable: 0,
      error,
    });

    const globalTimer = setTimeout(() => fail('Codex 사용량 조회 시간 초과'), timeoutMs);

    child.on('error', err => fail(err.message));
    child.stderr.resume();
    rl.on('line', line => {
      try {
        const msg = asObj(JSON.parse(line));
        const id = typeof msg.id === 'number' ? msg.id : -1;
        const cb = pending.get(id);
        if (cb) {
          pending.delete(id);
          cb(msg);
        }
      } catch {}
    });

    const rpc = (method: string, params: Record<string, unknown> = {}) => new Promise<Record<string, unknown>>(res => {
      const id = nextId++;
      pending.set(id, res);
      try {
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch {
        pending.delete(id);
        res({ error: { message: 'stdin write failed' } });
      }
    });

    void (async () => {
      try {
        const initRes = await rpc('initialize', {
          clientInfo: { name: 'hcom_gui', title: 'hcom_gui', version: '1.0.0' },
          capabilities: { experimentalApi: true },
        });
        if (initRes.error) {
          fail(String(asObj(initRes.error).message || 'Codex 초기화 실패'));
          return;
        }
        child.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);
        const [accountRes, rateRes] = await Promise.all([
          rpc('account/read', {}),
          rpc('account/rateLimits/read', {}),
        ]);
        if (rateRes.error) {
          fail(String(asObj(rateRes.error).message || 'Codex 사용량 조회 실패'));
          return;
        }
        finish(parseCodexUsagePayload(accountRes.result, rateRes.result));
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
      }
    })();
  });
}

function parseAgyBucket(raw: unknown): UsageWindowSnapshot | null {
  const obj = asObj(raw);
  const fracRaw = typeof obj.remaining_fraction === 'number' ? obj.remaining_fraction : Number(obj.remaining_fraction);
  if (!Number.isFinite(fracRaw)) return null;
  const remainingPercent = Math.max(0, Math.min(100, Math.round(fracRaw * 100)));
  const usedPercent = Math.max(0, 100 - remainingPercent);
  const winStr = typeof obj.window === 'string' ? obj.window.trim().toLowerCase() : '';
  const windowDurationMins = winStr === 'weekly' || winStr === '7d' ? 10080 : 300;
  const resetStr = typeof obj.reset_time === 'string' ? obj.reset_time.trim() : '';
  const parsedMs = resetStr ? Date.parse(resetStr) : Number.NaN;
  // 1970-01-01T00:00:00Z 센티널 값은 미사용(리셋 대기 없음)을 의미한다.
  const validReset = Number.isFinite(parsedMs) && parsedMs > 86_400_000;
  return {
    usedPercent,
    remainingPercent,
    windowDurationMins,
    resetsAt: validReset ? new Date(parsedMs).toISOString() : null,
    resetsAtUnix: validReset ? Math.floor(parsedMs / 1000) : null,
  };
}

function localizeAgyGroupName(rawName: string): string {
  const trimmed = rawName.trim();
  if (/^gemini models$/i.test(trimmed)) return 'Gemini 모델';
  if (/^claude and gpt models$/i.test(trimmed)) return 'Claude · GPT 모델';
  return trimmed || '모델 그룹';
}

export function parseAgyUsagePayload(rawJson: unknown): ProviderUsageSnapshot | null {
  const root = asObj(rawJson);
  const cmd = asObj(root.command);
  const data = asObj(cmd.data);
  const rawGroups = Array.isArray(data.groups) ? data.groups : [];
  const groups: UsageGroupSnapshot[] = [];

  for (const item of rawGroups) {
    const gObj = asObj(item);
    const name = localizeAgyGroupName(typeof gObj.name === 'string' ? gObj.name : '');
    const description = typeof gObj.description === 'string' ? gObj.description : null;
    const buckets = Array.isArray(gObj.buckets) ? gObj.buckets : [];
    let primary: UsageWindowSnapshot | null = null;
    let secondary: UsageWindowSnapshot | null = null;
    for (const bucket of buckets) {
      const bObj = asObj(bucket);
      const winStr = typeof bObj.window === 'string' ? bObj.window.trim().toLowerCase() : '';
      const parsed = parseAgyBucket(bucket);
      if (!parsed) continue;
      if (winStr === '5h' || parsed.windowDurationMins <= 600) {
        primary = parsed;
      } else {
        secondary = parsed;
      }
    }
    if (primary || secondary) {
      groups.push({ name, description, primary, secondary });
    }
  }

  if (groups.length === 0) return null;
  const first = groups[0]!;
  return {
    id: 'agy',
    label: 'Antigravity',
    connected: true,
    planType: null,
    primary: first.primary,
    secondary: first.secondary,
    groups,
    creditsBalance: null,
    creditsUnlimited: false,
    resetCreditsAvailable: 0,
    note: null,
  };
}

async function probeAgyProvider(): Promise<ProviderUsageSnapshot | null> {
  const bin = await resolveExecutableAsync(undefined, 'agy', defaultAgyCandidates());
  if (!bin) return null;
  const home = homedir();
  const hasAuth = existsSync(join(home, '.gemini', 'antigravity')) || existsSync(join(home, '.agy'));
  if (!hasAuth) return null;

  try {
    const { stdout } = await execFileAsync(bin, ['--output-format', 'json', '--print', '/usage'], {
      env: sessionEnvironment(process.env, undefined, 'agy'),
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    const parsed = parseAgyUsagePayload(JSON.parse(stdout.trim()));
    if (parsed) return parsed;
  } catch {}

  return {
    id: 'agy',
    label: 'Antigravity',
    connected: true,
    planType: null,
    primary: null,
    secondary: null,
    creditsBalance: null,
    creditsUnlimited: false,
    resetCreditsAvailable: 0,
    note: '사용량 정보를 불러오지 못했습니다. 새로고침을 시도해 주세요.',
  };
}

async function probeClaudeProvider(): Promise<ProviderUsageSnapshot | null> {
  const bin = await resolveExecutableAsync(undefined, 'claude', [join(homedir(), '.local', 'bin', 'claude.exe')]);
  if (!bin) return null;

  const credsPath = join(homedir(), '.claude', '.credentials.json');
  const hasEnvKey = Boolean(process.env.ANTHROPIC_API_KEY?.trim());
  let accessToken: string | null = null;
  let subscriptionType: string | null = null;

  if (existsSync(credsPath)) {
    try {
      const raw = asObj(JSON.parse(readFileSync(credsPath, 'utf8')));
      const oauth = asObj(raw.claudeAiOauth);
      if (typeof oauth.accessToken === 'string' && oauth.accessToken.trim()) {
        accessToken = oauth.accessToken.trim();
      }
      if (typeof oauth.subscriptionType === 'string' && oauth.subscriptionType.trim()) {
        subscriptionType = oauth.subscriptionType.trim();
      }
    } catch {}
  }

  // 로그인/인증되지 않은 Claude CLI는 연동 목록에 노출하지 않는다.
  if (!accessToken && !hasEnvKey) return null;

  let primary: UsageWindowSnapshot | null = null;
  let secondary: UsageWindowSnapshot | null = null;
  if (accessToken) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      try {
        const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
          headers: {
            authorization: `Bearer ${accessToken}`,
            'anthropic-beta': 'oauth-2025-04-20',
          },
          signal: ctrl.signal,
        });
        if (res.ok) {
          const data = asObj(await res.json());
          primary = parseClaudeWindow(data.five_hour, 300);
          secondary = parseClaudeWindow(data.seven_day, 10080);
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {}
  }

  return {
    id: 'claude',
    label: 'Claude',
    connected: true,
    planType: subscriptionType ?? (hasEnvKey ? 'API' : null),
    primary,
    secondary,
    creditsBalance: null,
    creditsUnlimited: false,
    resetCreditsAvailable: 0,
    note: !primary && !secondary ? (hasEnvKey ? 'API 키 연동됨 (종량제)' : '연동됨 (한도 정보 조회 대기)') : null,
  };
}

async function probeGeminiCliProvider(): Promise<ProviderUsageSnapshot | null> {
  const bin = await resolveExecutableAsync(undefined, 'gemini', []);
  if (!bin) return null;
  const oauthPath = join(homedir(), '.gemini', 'oauth_creds.json');
  const hasEnvKey = Boolean(process.env.GEMINI_API_KEY?.trim());
  let hasOauth = false;
  if (existsSync(oauthPath)) {
    try {
      const raw = asObj(JSON.parse(readFileSync(oauthPath, 'utf8')));
      hasOauth = Boolean(raw.access_token || raw.refresh_token);
    } catch {}
  }
  if (!hasOauth && !hasEnvKey) return null;
  return {
    id: 'gemini',
    label: 'Gemini CLI',
    connected: true,
    planType: hasEnvKey ? 'API' : 'OAuth',
    primary: null,
    secondary: null,
    creditsBalance: null,
    creditsUnlimited: false,
    resetCreditsAvailable: 0,
    note: '연동됨 (계정 한도 % API 미제공)',
  };
}

export interface LoadedUsageData {
  readonly codex: CodexRateLimitsSnapshot;
  readonly providers: ProviderUsageSnapshot[];
}

export function buildProvidersFromCodexSnapshot(codex: CodexRateLimitsSnapshot): ProviderUsageSnapshot[] {
  if (!codex.available) return [];
  return [{
    id: 'codex',
    label: 'Codex',
    connected: true,
    planType: codex.planType,
    primary: codex.primary,
    secondary: codex.secondary,
    creditsBalance: codex.creditsBalance,
    creditsUnlimited: codex.creditsUnlimited,
    resetCreditsAvailable: codex.resetCreditsAvailable,
  }];
}

export function createUsageLoader(
  codexCommand?: string,
  ttlMs = 120_000,
  access: () => UsageAccess = () => ({ claude: false, gemini: false }),
  probes: { codex?: () => Promise<CodexRateLimitsSnapshot>; agy?: () => Promise<ProviderUsageSnapshot | null>; claude?: () => Promise<ProviderUsageSnapshot | null>; gemini?: () => Promise<ProviderUsageSnapshot | null> } = {},
): (refresh?: boolean) => Promise<LoadedUsageData> {
  let cache: { data: LoadedUsageData; expiresAt: number; accessKey: string } | undefined;
  let inflight: Promise<LoadedUsageData> | undefined;
  let inflightAccess: string | undefined;

  return async function load(refresh = false): Promise<LoadedUsageData> {
    const enabled = access();
    const accessKey = JSON.stringify(enabled);
    if (inflight && inflightAccess !== accessKey) { await inflight; return load(refresh); }
    if (!refresh && cache && cache.accessKey === accessKey && Date.now() < cache.expiresAt) return cache.data;
    if (!inflight) {
      inflightAccess = accessKey;
      inflight = (async () => {
        const [codex, agy, claude, gemini] = await Promise.all([
          probes.codex ? probes.codex() : fetchCodexRateLimitsLive(codexCommand),
          probes.agy ? probes.agy() : probeAgyProvider(),
          enabled.claude ? (probes.claude ?? probeClaudeProvider)() : Promise.resolve(null),
          enabled.gemini ? (probes.gemini ?? probeGeminiCliProvider)() : Promise.resolve(null),
        ]);
        const providers: ProviderUsageSnapshot[] = [];
        if (codex.available) {
          providers.push(...buildProvidersFromCodexSnapshot(codex));
        }
        if (agy) providers.push(agy);
        if (claude) providers.push(claude);
        if (gemini) providers.push(gemini);
        return { codex, providers };
      })()
        .then(data => {
          cache = { data, expiresAt: Date.now() + ttlMs, accessKey };
          return data;
        })
        .finally(() => { inflight = undefined; inflightAccess = undefined; });
    }
    return inflight;
  };
}
