import { applyStaticTranslations, getLanguage, setLanguage, t } from './i18n.js';
import { AttachmentComposer, renderMessageAttachments, type ChatAttachment } from './attachments.js';
import { chatTimeline, hasCompletedAnswer, queuedRequestIds, type ChatTimelineRecord } from './chat-display.js';
import { usageLimit, structuredUsageLimit } from './usage-limit.js';
import './composer-input.js';
import type { ComposerInput } from './composer-input.js';

interface BridgeConfig {
  baseUrl: string;
  token: string;
  version: string;
  dataDir: string;
}

interface HcomGuiBridge {
  getConfig(): Promise<BridgeConfig>;
  setWindowTheme?(theme: 'light' | 'dark'): Promise<void>;
  pickFolder(): Promise<string | null>;
  revealLocalFile(path: string): Promise<{ error?: string }>;
}

declare global {
  interface Window {
    hcomGui?: HcomGuiBridge;
  }
}

interface ModelOption {
  id: string;
  displayName: string;
  efforts: string[];
  defaultEffort: string | null;
  isDefault: boolean;
  effortModelMap?: Record<string, string>;
}

interface ModelCatalog {
  codex: ModelOption[];
  agy: ModelOption[];
  codexLive?: boolean;
  agyLive?: boolean;
  cachedAt: string;
}

type AiEngine = 'codex' | 'agy';

interface ProjectSectionRecord {
  sectionId: string;
  name: string;
  collapsed: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

interface OrchestratorEngineState {
  sessionId: string | null;
  hcomName: string | null;
  model: string | null;
  reasoningEffort: string | null;
  serviceTier: string | null;
}

interface WorkerEngineState {
  conversationId: string | null;
  hcomName: string | null;
  model: string | null;
  reasoningEffort: string | null;
}

interface ProjectRecord {
  projectId: string;
  name: string;
  rootPath: string;
  hcomDir: string;
  sectionId?: string | null;
}

interface CodexRecord {
  permissionConfirmationRequired?: boolean;
  permissionPending?: boolean;
  projectId: string;
  cwd: string;
  aiEngine?: AiEngine;
  threadId: string | null;
  hcomName: string | null;
  model: string | null;
  reasoningEffort: string | null;
  serviceTier?: string | null;
  sandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access';
  engineSessions?: Partial<Record<AiEngine, OrchestratorEngineState>>;
  status: string;
  lastError: string | null;
}

interface WorkerRecord {
  permissionConfirmationRequired?: boolean;
  permissionPending?: boolean;
  workerId: string;
  projectId: string;
  name: string;
  isDefault: boolean;
  cwd: string;
  aiEngine?: AiEngine;
  hcomName: string | null;
  conversationId: string | null;
  model: string | null;
  reasoningEffort: string | null;
  permissionMode: 'always-proceed' | 'ask' | 'read-only';
  engineSessions?: Partial<Record<AiEngine, WorkerEngineState>>;
  status: string;
  lastError: string | null;
}

interface HandoffRecord {
  projectId: string;
  branchStatus: string;
  commitStatus: string;
}

interface ProjectSnapshot {
  compacting?: boolean;
  project: ProjectRecord;
  codex: CodexRecord;
  workers: WorkerRecord[];
  handoff: HandoffRecord;
  selected: boolean;
}

interface UserReplyEntry {
  replyKey: string;
  question: string;
  answer: string;
  createdAt: string;
  kind?: 'steer';
  attachments?: ChatAttachment[];
}

interface PendingApprovalRecord {
  approvalId?: string;
  workerId: string;
  workerName: string;
  hcomName: string;
  context: string;
  detail: string;
  detectedAt: string;
}

interface ProgressLogEntry {
  ts: string;
  source: 'codex' | 'worker';
  kind: string;
  summary: string;
  detail?: string;
  eventId?: number;
  workerId?: string;
}

interface RequestFileChange {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  additions: number;
  deletions: number;
}

interface RequestRecord {
  projectId: string;
  requestId: string;
  mode: 'codex' | 'direct_worker';
  targetWorkerId: string | null;
  prompt: string;
  attachments?: ChatAttachment[];
  status: string;
  round: number;
  codexTurnId: string | null;
  reviewTurnId: string | null;
  pendingQuestion: string | null;
  pendingQuestionOptions: string[];
  pendingApproval: PendingApprovalRecord | null;
  userReplies: UserReplyEntry[];
  progressSummary: ProgressLogEntry[];
  fileChanges?: RequestFileChange[];
  finalText: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

interface DelegationRecord {
  delegationId: string;
  requestId: string;
  workerId: string;
  round: number;
  requestEventId: number | null;
  replyEventId: number | null;
  prompt: string;
  replyText: string | null;
  summaryText: string | null;
  status: string;
  createdAt?: string;
  updatedAt?: string;
}

interface EventDelta {
  compacting?: boolean;
  project?: ProjectRecord;
  codex?: CodexRecord;
  worker?: WorkerRecord;
  request?: RequestRecord;
  delegations?: DelegationRecord[];
  handoff?: HandoffRecord;
}

interface WorkerTerminalSnapshot {
  ready: boolean;
  blocked: boolean;
  status: string;
  lines: string[];
}

interface WorkerLogsState {
  progress: ProgressLogEntry[];
  transcript: unknown;
  terminal: WorkerTerminalSnapshot | null;
  loading: boolean;
  error: string | null;
  loadedAt: number | null;
}

interface CliCheck {
  ok: boolean;
  path: string | null;
  version: string | null;
  authenticated?: boolean;
  authReason?: string;
  error?: string;
}

interface RoleEngineStatus {
  engine: AiEngine;
  label: string;
  available: boolean;
  verified: boolean;
  reason?: string;
}

interface RoleCapabilities {
  orchestrator: Record<AiEngine, RoleEngineStatus>;
  worker: Record<AiEngine, RoleEngineStatus>;
}

interface CliDiagnostics {
  codex: CliCheck;
  hcom: CliCheck;
  agy: CliCheck;
  capabilities?: RoleCapabilities;
}

interface UsageWindowSnapshot {
  usedPercent: number;
  remainingPercent: number;
  windowDurationMins: number;
  resetsAt: string | null;
  resetsAtUnix: number | null;
}

interface CodexRateLimitsSnapshot {
  available: boolean;
  planType: string | null;
  primary: UsageWindowSnapshot | null;
  secondary: UsageWindowSnapshot | null;
  creditsBalance: string | null;
  creditsUnlimited: boolean;
  resetCreditsAvailable: number;
  error?: string;
}

interface SessionTokenUsage {
  engine: AiEngine;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  contextWindow: number | null;
  updatedAt: string;
}

interface UsageGroupSnapshot {
  name: string;
  description?: string | null;
  primary: UsageWindowSnapshot | null;
  secondary: UsageWindowSnapshot | null;
}

interface ProviderUsageSnapshot {
  id: 'codex' | 'agy' | 'claude' | 'gemini';
  label: string;
  connected: boolean;
  planType: string | null;
  primary: UsageWindowSnapshot | null;
  secondary: UsageWindowSnapshot | null;
  groups?: UsageGroupSnapshot[];
  creditsBalance: string | null;
  creditsUnlimited: boolean;
  resetCreditsAvailable: number;
  note?: string | null;
}

interface UsageSnapshot {
  codex: CodexRateLimitsSnapshot;
  providers: ProviderUsageSnapshot[];
  fetchedAt: string;
}

interface OptionChoice {
  value: string;
  title: string;
  subtitle?: string;
}

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const FALLBACK_MODELS: ModelCatalog = {
  codex: [
    { id: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'medium', isDefault: true },
    { id: 'gpt-6.1-terra', displayName: 'GPT-6.1 Terra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low', isDefault: false },
  ],
  agy: [
    { id: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', isDefault: true },
    { id: 'gemini-4-carbon-high', displayName: 'Gemini 4 Carbon (High)', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', isDefault: false },
    { id: 'claude-sonnet-5-5-high', displayName: 'Claude Sonnet 5.5 (High)', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', isDefault: false },
  ],
  codexLive: false,
  agyLive: false,
  cachedAt: '',
};

const EFFORT_SHORT_LABELS: Record<string, string> = {
  low: 'Low',
  medium: 'Med',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  ultra: 'Ultra',
};

const EFFORT_LABELS: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  ultra: 'Ultra',
};

const CODEX_PERMISSION_OPTIONS: OptionChoice[] = [
  { value: 'workspace-write', title: '작업폴더 쓰기', subtitle: '프로젝트 폴더 내부 수정·실행 허용. 보호된 작업은 승인 요청' },
  { value: 'read-only', title: '읽기 전용', subtitle: '분석·조회만 허용, 파일 쓰기 차단' },
  { value: 'danger-full-access', title: '전체 허용', subtitle: '샌드박스 제한 없이 모든 명령 허용' },
];

const WORKER_PERMISSION_OPTIONS: OptionChoice[] = [
  { value: 'always-proceed', title: '전체 허용', subtitle: '전체 접근 · 승인 생략' },
  { value: 'ask', title: '묻기', subtitle: '필요 시 승인 요청 · 작업 폴더 쓰기' },
  { value: 'read-only', title: '읽기 전용', subtitle: '계획·분석 전용 (파일 수정 제한)' },
];

function workerPermissionOptions(engine: AiEngine): OptionChoice[] {
  return WORKER_PERMISSION_OPTIONS.map(option => engine === 'agy' && option.value === 'ask'
    ? { ...option, title: t('묻기 (Antigravity 미지원)'), subtitle: t('실제 승인 연동이 검증되지 않은 실행은 차단합니다.') }
    : { ...option, title: t(option.title), subtitle: option.subtitle ? t(option.subtitle) : undefined });
}

const PERMISSION_SHORT_LABELS: Record<string, string> = {
  'always-proceed': '전체 허용',
  ask: '묻기',
  'read-only': '읽기전용',
};

const CODEX_SANDBOX_LABELS: Record<string, string> = {
  'workspace-write': '작업폴더 쓰기',
  'read-only': '읽기 전용',
  'danger-full-access': '전체 허용',
};

const ACTIVE_REQUEST_STATUSES = new Set([
  'accepted',
  'codex_running',
  'worker_working',
  'codex_reviewing',
  'waiting_approval',
]);

const PAGE_LIMIT = 30;

type ThemeMode = 'light' | 'dark' | 'system';

const THEME_STORAGE_KEY = 'hcom_gui_theme';

function loadSavedThemeMode(): ThemeMode {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'dark' || raw === 'light' || raw === 'system') return raw;
  } catch {}
  return 'light';
}

function applyThemeMode(mode: ThemeMode): void {
  state.themeMode = mode;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {}
  const resolved = mode === 'system'
    ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    : mode;
  const root = document.documentElement;
  root.classList.add('theme-switching');
  root.dataset.theme = resolved;
  void root.offsetHeight;
  root.classList.remove('theme-switching');
  void window.hcomGui?.setWindowTheme?.(resolved).catch(() => {});
}

async function applyLanguageChange(lang: 'ko' | 'en'): Promise<void> {
  if (state.languageSaving) return;
  state.languageSaving = true;
  renderSettingsModal();
  try {
    // 설치 앱의 서버 포트가 바뀌어도 선택한 언어를 유지한다.
    await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ language: lang }) });
  } catch {
    state.languageSaving = false;
    renderSettingsModal();
    showNotice(t('언어 설정을 저장하지 못했습니다. 다시 시도해 주세요.'), true);
    return;
  }
  state.languageSaving = false;
  setLanguage(lang);
  applyStaticTranslations(document);
  renderAll();
  renderUsage();
  renderSettingsUpdateBadge();
  if (!el<HTMLElement>('settingsModal').classList.contains('hidden')) {
    renderSettingsModal();
  }
  if (!el<HTMLElement>('usageModal').classList.contains('hidden')) {
    renderUsageModal();
  }
  if (!el<HTMLElement>('cliSetupModal').classList.contains('hidden')) {
    renderCliSetupModal();
  }
  if (!el<HTMLElement>('addWorkerModal').classList.contains('hidden')) {
    syncAddWorkerModalLabels();
  }
  if (!el<HTMLElement>('sectionNameModal').classList.contains('hidden')) {
    const creating = state.sectionModal.mode === 'create';
    el<HTMLElement>('sectionNameModalTitle').textContent = creating ? t('섹션 만들기') : t('섹션 이름 바꾸기');
    el<HTMLButtonElement>('confirmSectionNameBtn').textContent = creating ? t('만들기') : t('저장');
  }
  if (!el<HTMLElement>('renameModal').classList.contains('hidden')) {
    const project = state.renameModal.kind === 'project';
    el<HTMLElement>('renameModalTitle').textContent = project ? t('프로젝트 이름 바꾸기') : t('워커 이름 바꾸기');
    el<HTMLElement>('renameModalLabel').textContent = project ? t('프로젝트 이름') : t('워커 이름');
  }
  if (!el<HTMLElement>('usageHoverPopover').classList.contains('hidden')) {
    renderUsageHoverPopover();
  }
}

const state = {
  config: { baseUrl: window.location.origin, token: '', version: '1.0.0', dataDir: '' } as BridgeConfig,
  themeMode: loadSavedThemeMode(),
  languageSaving: false,
  usageAccess: { claude: false, gemini: false },
  usageAccessSaving: false,
  messageDelivery: 'queue' as 'queue' | 'steer',
  messageDeliverySaving: false,
  collapsedQueues: new Set<string>(),
  projects: [] as ProjectSnapshot[],
  sections: [] as ProjectSectionRecord[],
  projectSearch: '',
  selectedProjectId: null as string | null,
  composerTarget: 'codex',
  activeDetail: null as {
    snapshot: ProjectSnapshot;
    sessionTokens: Partial<Record<AiEngine, SessionTokenUsage>>;
    requests: RequestRecord[];
    delegations: DelegationRecord[];
    progressByRequest: Record<string, ProgressLogEntry[]>;
    latestSeq: number;
    hasMoreRequests: boolean;
    totalRequests: number;
  } | null,
  models: FALLBACK_MODELS as ModelCatalog,
  modelsLoading: true,
  diagnostics: null as CliDiagnostics | null,
  cliUpdates: null as {
    checkedAt: string;
    hasUpdates: boolean;
    updateCount: number;
    items: Record<'codex' | 'hcom' | 'agy', {
      key: 'codex' | 'hcom' | 'agy';
      label: string;
      installed: boolean;
      currentVersion: string | null;
      latestVersion: string | null;
      updateAvailable: boolean;
      canSelfUpdate: boolean;
      updateCommand: string | null;
      note: string | null;
      error: string | null;
    }>;
  } | null,
  cliUpdatingKeys: new Set<string>(),
  cliSetupAutoShown: false,
  cliSetupChecking: false,
  usage: null as UsageSnapshot | null,
  usageRequest: null as Promise<void> | null,
  usageActiveTab: null as ProviderUsageSnapshot['id'] | null,
  usageHoverHideTimer: null as number | null,
  eventSource: null as HeaderSseClient | null,
  globalEventSource: null as HeaderSseClient | null,
  unreadCompletedProjects: new Set<string>(),
  addWorkerDraft: {
    projectId: null as string | null,
    aiEngine: 'agy' as AiEngine,
    model: null as string | null,
    effort: null as string | null,
    permissionMode: 'read-only' as WorkerRecord['permissionMode'],
  },
  sectionModal: {
    mode: 'create' as 'create' | 'rename',
    sectionId: null as string | null,
    assignProjectId: null as string | null,
  },
  renameModal: {
    kind: 'project' as 'project' | 'worker',
    projectId: null as string | null,
    workerId: null as string | null,
  },
  assignFolderProjectId: null as string | null,
  settingsSwitching: false,
  activePopoverAnchor: null as HTMLElement | null,
  activePopoverRerender: null as (() => void) | null,
  expandedWorkers: new Set<string>(),
  expandedWorkerInternalLogs: new Set<string>(),
  expandedWorkerPrompts: new Set<string>(),
  expandedRequestLogs: new Set<string>(),
  expandedInlineWorkerLogs: new Set<string>(),
  expandedCodexSubitems: new Set<string>(),
  workerLogs: new Map<string, WorkerLogsState>(),
  workerLatestProgress: new Map<string, ProgressLogEntry>(),
  workerLogTabs: new Map<string, 'terminal' | 'events'>(),
  questionDrafts: new Map<string, string>(),
  loadingOlder: new Set<string>(),
  projectSelectionSeq: 0,
  dirtyWhileHidden: false,
  dirtyRequestThinking: new Set<string>(),
  dirtyRequestGroups: new Set<string>(),
  dirtyWorkerCards: new Set<string>(),
  dirtyWorkerSlots: new Set<string>(),
  dirtyWorkersPanel: false,
  dirtyHeader: false,
  partialRenderTimer: null as number | null,
  refreshTimer: null as number | null,
  refreshInFlight: false,
  refreshQueuedProjectId: null as string | null,
  activeRefreshSeq: 0,
  activeSseMeta: null as {
    projectId: string;
    streamId: string;
    source: HeaderSseClient;
    visibilityRevision: number;
    hiddenWhileConnected: boolean;
  } | null,
  visibilitySyncSeq: 0,
  pendingRestoreWorkerSyncProjectId: null as string | null,
  activeRefreshCapture: null as {
    projectId: string;
    reqSeq: number;
    structuralEvents: Array<{
      seq?: number;
      kind: string;
      delta?: EventDelta;
      needsFullRefresh: boolean;
    }>;
    requestProgress: Map<string, ProgressLogEntry[]>;
  } | null,
  workerLogSeq: new Map<string, number>(),
  workerLogCaptures: new Map<string, {
    reqSeq: number;
    progress: ProgressLogEntry[];
  }>(),
  submittingApprovals: new Set<string>(),
  submittingWorkerInputs: new Set<string>(),
  fileDiffReqSeq: 0,
  slashCommandsCache: new Map<string, ReturnType<typeof fetchProjectSlashCommands>>(),
  acOpen: false,
  acKind: null as 'slash' | 'mention' | null,
  acQuery: '',
  acStart: 0,
  acEnd: 0,
  acActiveIndex: 0,
  acItems: [] as Array<{
    kind: 'builtin' | 'skill' | 'worker' | 'file';
    label: string;
    description: string;
    badge: string;
    insertText: string;
    commandName?: string;
  }>,
  acLoading: false,
  acReqSeq: 0,
  acFileTimer: null as number | null,
  composerModeChip: null as 'btw' | 'plan' | 'fast' | 'review' | null,
  sideChatsByProject: new Map<string, Array<{
    id: string;
    title: string;
    expanded: boolean;
    draft: string;
    aiEngine: AiEngine;
    model: string | null;
    reasoningEffort: string | null;
    serviceTier: 'priority' | null;
    controller?: AbortController;
    closing?: boolean;
    highlightUntil?: number;
    messages: Array<{
      question: string; answer: string; pending?: boolean; error?: string; startedAt?: number; durationSec?: number;
      engine?: AiEngine; model?: string | null; reasoningEffort?: string | null; serviceTier?: 'priority' | null;
    }>;
  }>>(),
};

function workerLedClass(status: string): 'led-on' | 'led-working' | 'led-off' {
  if (status === 'working' || status === 'starting' || status === 'needs_attention') return 'led-working';
  if (status === 'ready') return 'led-on';
  return 'led-off';
}

function workerLedTooltipText(status: string): string {
  if (status === 'working' || status === 'starting' || status === 'needs_attention') return t('작업중');
  if (status === 'ready') return t('켜짐');
  return t('꺼짐');
}

function showLedTooltip(target: HTMLElement): void {
  const tip = document.getElementById('ledHoverTooltip');
  const label = target.dataset.ledTooltip;
  if (!tip || !label) return;
  tip.textContent = label;
  tip.classList.remove('hidden');
  const rect = target.getBoundingClientRect();
  const centerX = rect.left + rect.width / 2;
  const topY = Math.max(28, rect.top - 8);
  tip.style.left = `${centerX}px`;
  tip.style.top = `${topY}px`;
}

function hideLedTooltip(): void {
  const tip = document.getElementById('ledHoverTooltip');
  if (tip) tip.classList.add('hidden');
}

function attachWorkerLedHover(dot: HTMLElement): void {
  dot.addEventListener('mouseenter', () => { showLedTooltip(dot); });
  dot.addEventListener('mouseleave', () => { hideLedTooltip(); });
  dot.addEventListener('focus', () => { showLedTooltip(dot); });
  dot.addEventListener('blur', () => { hideLedTooltip(); });
}

function syncWorkerLedElement(dot: HTMLElement, status: string): void {
  const tooltip = workerLedTooltipText(status);
  dot.className = `worker-led ${workerLedClass(status)}`;
  dot.dataset.ledTooltip = tooltip;
  dot.setAttribute('aria-label', tooltip);
}

function statusLabel(status: string): string {
  const labels: Record<string, string> = {
    stopped: '정지',
    starting: '시작 중',
    ready: '켜짐',
    running: '작업 중',
    working: '작업 중',
    needs_attention: '승인/확인 필요',
    disconnected: '연결 끊김',
    error: '오류',
    accepted: '대기',
    codex_running: '진행 중',
    worker_working: '워커 작업 중',
    codex_reviewing: '검수 중',
    waiting_user: '답변 대기',
    waiting_approval: '승인 대기',
    completed: '완료',
    failed: '실패',
    timed_out: '시간 초과',
    cancelled: '취소됨',
    interrupted: '중단',
    needs_verification: '확인 필요',
  };
  return labels[status] ? t(labels[status]!) : status;
}

function progressKindLabel(kind: string): string {
  const labels: Record<string, string> = {
    reasoning: '추론',
    reasoning_done: '추론 요약',
    commentary: '진행 설명',
    explore: '탐색',
    command: '명령',
    command_start: '명령 실행',
    command_output: '명령 출력',
    command_done: '명령 완료',
    fileChange: '파일',
    file_change: '파일 수정',
    mcp: 'MCP 도구',
    delegation: '워커 위임',
    terminal_activity: '실행 상태',
    activity: '작업 중',
    liveness: '상태 확인',
    answer_streaming: '답변 작성',
    tool: '도구',
    status: '상태',
    message: '메시지',
    approval: '승인',
  };
  return labels[kind] ? t(labels[kind]!) : kind;
}

function shortTime(ts: string): string {
  try {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    return d.toTimeString().slice(0, 8);
  } catch {
    return '';
  }
}

function formatWorkDuration(startIso: string, endIso: string): string | null {
  const s = Date.parse(startIso);
  const e = Date.parse(endIso);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return null;
  const secs = Math.max(1, Math.round((e - s) / 1000));
  if (secs < 60) return t('{secs}초 작업함', { secs });
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  return remSecs > 0
    ? t('{mins}분 {remSecs}초 작업함', { mins, remSecs })
    : t('{mins}분 작업함', { mins });
}

function koreanClockTime(ts: string): string {
  try {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    const h = d.getHours();
    const m = String(d.getMinutes()).padStart(2, '0');
    const period = h < 12 ? t('오전') : t('오후');
    const hour12 = h % 12 === 0 ? 12 : h % 12;
    return `${period} ${hour12}:${m}`;
  } catch {
    return '';
  }
}

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

function groupAgyModels(raw: ModelOption[]): ModelOption[] {
  const groups = new Map<string, {
    baseId: string;
    displayName: string;
    effortModelMap: Record<string, string>;
    efforts: string[];
    defaultId: string;
    defaultEffort: string | null;
    isDefault: boolean;
  }>();

  for (const item of raw) {
    const match = item.id.match(/^(.+)-(low|medium|high|xhigh|max|ultra)$/i);
    const effort = match ? match[2]!.toLowerCase() : null;
    const baseId = match ? match[1]! : item.id;
    const cleanName = effort
      ? item.displayName.replace(/\s*\((?:Low|Medium|High|XHigh|Max|Ultra)\)\s*$/i, '').trim()
      : item.displayName;

    let grp = groups.get(baseId);
    if (!grp) {
      grp = {
        baseId,
        displayName: cleanName || baseId,
        effortModelMap: {},
        efforts: [],
        defaultId: item.id,
        defaultEffort: effort ?? item.defaultEffort,
        isDefault: item.isDefault,
      };
      groups.set(baseId, grp);
    }
    if (item.isDefault) {
      grp.isDefault = true;
      grp.defaultId = item.id;
      if (effort) grp.defaultEffort = effort;
    }
    if (effort) {
      grp.effortModelMap[effort] = item.id;
      if (!grp.efforts.includes(effort)) grp.efforts.push(effort);
    }
  }

  const AGY_ALL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
  return [...groups.values()].map(grp => {
    const variantEfforts = [...grp.efforts].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
    // agy CLI는 --effort (low|medium|high|xhigh|max)를 모든 세션에서 지원하므로 전체 5단계를 제공한다.
    const fullEfforts = AGY_ALL_EFFORTS;
    const defEffort = grp.defaultEffort && fullEfforts.includes(grp.defaultEffort)
      ? grp.defaultEffort
      : (variantEfforts.at(-1) ?? 'high');
    const defId = (defEffort && grp.effortModelMap[defEffort]) ? grp.effortModelMap[defEffort]! : grp.defaultId;
    return {
      id: defId,
      displayName: grp.displayName,
      efforts: fullEfforts,
      defaultEffort: defEffort,
      isDefault: grp.isDefault,
      ...(Object.keys(grp.effortModelMap).length > 0 ? { effortModelMap: grp.effortModelMap } : {}),
    };
  });
}

function getAgyCatalog(): ModelOption[] {
  return groupAgyModels(state.models.agy);
}

function resolveModelOption(catalog: ModelOption[], modelId: string | null): ModelOption | undefined {
  if (modelId) {
    const exact = catalog.find(m => m.id === modelId);
    if (exact) return exact;
    const byVariant = catalog.find(m => m.effortModelMap && Object.values(m.effortModelMap).includes(modelId));
    if (byVariant) return byVariant;
  }
  return catalog.find(m => m.isDefault) ?? catalog[0];
}

function resolveModelIdForEffort(option: ModelOption | undefined, fallbackModelId: string | null, effort: string | null): string | null {
  if (!option) return fallbackModelId;
  if (option.effortModelMap && effort && option.effortModelMap[effort]) {
    return option.effortModelMap[effort]!;
  }
  return fallbackModelId === null && !option.effortModelMap ? null : option.id;
}

function shortModelLabel(modelId: string | null, catalog: ModelOption[]): string {
  const match = resolveModelOption(catalog, modelId);
  if (modelId) return match ? match.displayName : modelId;
  return match ? match.displayName : t('기본 모델');
}

function effortDisplay(effort: string | null, catalog: ModelOption[], modelId: string | null): string {
  if (effort) return EFFORT_LABELS[effort] ?? effort;
  if (modelId) {
    const suffix = modelId.match(/-(low|medium|high|xhigh|max|ultra)$/i)?.[1]?.toLowerCase();
    if (suffix) return EFFORT_LABELS[suffix] ?? suffix;
  }
  const resolved = resolveModelOption(catalog, modelId)?.defaultEffort ?? 'medium';
  return EFFORT_LABELS[resolved] ?? resolved;
}

function effortsForModel(catalog: ModelOption[], modelId: string | null): string[] {
  const matched = resolveModelOption(catalog, modelId);
  return matched && matched.efforts.length > 0 ? matched.efforts : ['low', 'medium', 'high', 'xhigh', 'max'];
}

function clearChildren(node: HTMLElement): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

let noticeHideTimer: number | null = null;

function showNotice(text: string | null, isError = false, autoHideMs?: number): void {
  if (isError && text) text = usageNotice(text) ?? text;
  if (noticeHideTimer !== null) {
    window.clearTimeout(noticeHideTimer);
    noticeHideTimer = null;
  }
  const box = el<HTMLDivElement>('bannerNotice');
  if (!text) {
    box.classList.add('hidden');
    box.textContent = '';
    return;
  }
  box.textContent = text;
  box.title = t('클릭하여 닫기');
  box.classList.toggle('error', isError);
  box.classList.remove('hidden');
  if (autoHideMs && autoHideMs > 0) {
    noticeHideTimer = window.setTimeout(() => {
      noticeHideTimer = null;
      showNotice(null);
    }, autoHideMs);
  }
}

function createCopySvg(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const front = document.createElementNS(ns, 'rect');
  front.setAttribute('x', '3.5');
  front.setAttribute('y', '6.5');
  front.setAttribute('width', '9.5');
  front.setAttribute('height', '9.5');
  front.setAttribute('rx', '2.4');
  front.setAttribute('stroke', 'currentColor');
  front.setAttribute('stroke-width', '1.5');
  const back = document.createElementNS(ns, 'path');
  back.setAttribute('d', 'M7 6.5V5.9C7 4.57 8.07 3.5 9.4 3.5H14.1C15.43 3.5 16.5 4.57 16.5 5.9V10.6C16.5 11.93 15.43 13 14.1 13H13');
  back.setAttribute('stroke', 'currentColor');
  back.setAttribute('stroke-width', '1.5');
  back.setAttribute('stroke-linecap', 'round');
  svg.append(back, front);
  return svg;
}

function createCheckSvg(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', 'M4.5 10.5L8.2 14.2L15.8 6.4');
  p.setAttribute('stroke', 'currentColor');
  p.setAttribute('stroke-width', '1.7');
  p.setAttribute('stroke-linecap', 'round');
  p.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(p);
  return svg;
}

async function copyText(text: string, btn?: HTMLButtonElement): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    if (btn) {
      if (btn.classList.contains('copy-icon-btn')) {
        clearChildren(btn);
        btn.appendChild(createCheckSvg());
        btn.classList.add('is-copied');
        const prevTitle = btn.title;
        btn.title = t('복사됨');
        window.setTimeout(() => {
          clearChildren(btn);
          btn.appendChild(createCopySvg());
          btn.classList.remove('is-copied');
          btn.title = prevTitle || t('복사');
        }, 1400);
      } else {
        const prev = btn.textContent;
        btn.textContent = t('복사됨');
        window.setTimeout(() => { btn.textContent = prev; }, 1400);
      }
    }
  } catch {}
}

function createCopyIconButton(text: string, title = t('복사')): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'copy-icon-btn';
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.appendChild(createCopySvg());
  btn.addEventListener('click', event => {
    event.stopPropagation();
    void copyText(text, btn);
  });
  return btn;
}

const attachmentComposer = new AttachmentComposer({
  getProjectId: () => state.activeDetail?.snapshot.project.projectId === state.selectedProjectId ? state.selectedProjectId : null,
  getConfig: () => state.config,
  onChange: () => syncComposerSendButton(),
  onError: message => showNotice(message, true),
});

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    'x-hcom-token': state.config.token,
    ...(init?.body ? { 'content-type': 'application/json' } : {}),
  };
  const res = await fetch(`${state.config.baseUrl}${path}`, { ...init, headers, credentials: 'omit' });
  const data = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : t('요청 실패 ({status})', { status: res.status }));
  }
  return data as T;
}

/* ============================================================================
 * Sleek Custom Popover System (Effort Pill Slider + Clean Option Menus)
 * ========================================================================== */

function closePopover(): void {
  const portal = el<HTMLDivElement>('popoverPortal');
  portal.classList.add('hidden');
  clearChildren(portal);
  state.activePopoverRerender = null;
  if (state.activePopoverAnchor) {
    state.activePopoverAnchor.classList.remove('is-open');
    state.activePopoverAnchor = null;
  }
}

function positionPopover(rect: DOMRect, preferAbove = true): void {
  const portal = el<HTMLDivElement>('popoverPortal');
  portal.classList.remove('hidden');
  const popRect = portal.getBoundingClientRect();
  const margin = 10;

  let top = preferAbove ? rect.top - popRect.height - 8 : rect.bottom + 8;
  if (top < margin) top = rect.bottom + 8;
  if (top + popRect.height > window.innerHeight - margin) {
    top = Math.max(margin, rect.top - popRect.height - 8);
  }

  let left = rect.left;
  if (left + popRect.width > window.innerWidth - margin) {
    left = Math.max(margin, rect.right - popRect.width);
  }
  if (left < margin) left = margin;

  portal.style.top = `${Math.round(top)}px`;
  portal.style.left = `${Math.round(left)}px`;
}

function createBoltSvg(filled = false): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '17');
  svg.setAttribute('height', '17');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('fill', 'none');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', 'M11.2 2.5L4.8 11H10L8.8 17.5L15.2 9H10L11.2 2.5Z');
  p.setAttribute('fill', filled ? 'currentColor' : 'none');
  p.setAttribute('stroke', 'currentColor');
  p.setAttribute('stroke-width', '1.45');
  p.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(p);
  return svg;
}

function openOptionPopover(config: {
  anchor: HTMLElement;
  title?: string;
  options: OptionChoice[];
  currentValue: string;
  preferAbove?: boolean;
  onSelect: (value: string) => void;
}): void {
  if (state.activePopoverAnchor === config.anchor) {
    closePopover();
    return;
  }
  closePopover();
  state.activePopoverAnchor = config.anchor;
  config.anchor.classList.add('is-open');

  const portal = el<HTMLDivElement>('popoverPortal');
  clearChildren(portal);

  if (config.title) {
    const head = document.createElement('div');
    head.className = 'pop-list-head';
    const lbl = document.createElement('span');
    lbl.className = 'inspector-title';
    lbl.textContent = config.title;
    head.appendChild(lbl);
    portal.appendChild(head);
  }

  const list = document.createElement('div');
  list.className = 'pop-list';
  for (const opt of config.options) {
    const item = document.createElement('button');
    item.type = 'button';
    const isSel = opt.value === config.currentValue;
    item.className = `pop-item${isSel ? ' is-selected' : ''}`;
    item.addEventListener('click', () => {
      closePopover();
      config.onSelect(opt.value);
    });

    const main = document.createElement('div');
    main.className = 'pop-item-main';
    const title = document.createElement('span');
    title.className = 'pop-item-title';
    title.textContent = opt.title;
    main.appendChild(title);
    if (opt.subtitle) {
      const sub = document.createElement('span');
      sub.className = 'pop-item-sub';
      sub.textContent = opt.subtitle;
      main.appendChild(sub);
    }
    item.appendChild(main);

    if (isSel) {
      const chk = document.createElement('span');
      chk.className = 'pop-item-check';
      chk.textContent = '✓';
      item.appendChild(chk);
    }
    list.appendChild(item);
  }
  portal.appendChild(list);
  positionPopover(config.anchor.getBoundingClientRect(), config.preferAbove ?? true);
}

function openModelEffortPopover(config: {
  anchor: HTMLElement;
  source: 'codex' | 'agy';
  currentModel: string | null;
  currentEffort: string | null;
  currentFast?: boolean;
  preferAbove?: boolean;
  onChange: (next: { model: string | null; effort: string | null }) => void;
  onToggleFast?: (fast: boolean) => void;
  applyAction?: { label: string; hint?: string; onApply: (next: { model: string | null; effort: string | null }) => void };
}): void {
  if (state.activePopoverAnchor === config.anchor) {
    closePopover();
    return;
  }
  const anchorRect = config.anchor.getBoundingClientRect();
  closePopover();
  state.activePopoverAnchor = config.anchor;
  config.anchor.classList.add('is-open');

  let view: 'effort' | 'models' = 'effort';
  let selModel = config.currentModel;
  let selEffort = config.currentEffort
    ?? (config.currentModel?.match(/-(low|medium|high|xhigh|max|ultra)$/i)?.[1]?.toLowerCase() ?? null);
  let isFast = Boolean(config.currentFast);
  let hasChanged = false;

  const getLiveCatalog = (): ModelOption[] => (config.source === 'codex' ? state.models.codex : getAgyCatalog());

  const emitChange = (model: string | null, effort: string | null) => {
    selModel = model;
    selEffort = effort;
    hasChanged = true;
    config.onChange({ model: selModel, effort: selEffort });
  };

  const renderInner = () => {
    const portal = el<HTMLDivElement>('popoverPortal');
    clearChildren(portal);
    const catalog = getLiveCatalog();

    if (view === 'models') {
      const head = document.createElement('div');
      head.className = 'pop-list-head';
      const backBtn = document.createElement('button');
      backBtn.type = 'button';
      backBtn.className = 'pop-back-btn';
      backBtn.textContent = `‹ ${t('추론 강도')}`;
      backBtn.addEventListener('click', () => {
        view = 'effort';
        renderInner();
      });
      head.appendChild(backBtn);
      portal.appendChild(head);

      const list = document.createElement('div');
      list.className = 'pop-list';

      const defaultItem = document.createElement('button');
      defaultItem.type = 'button';
      defaultItem.className = `pop-item${!selModel ? ' is-selected' : ''}`;
      defaultItem.addEventListener('click', () => {
        emitChange(null, selEffort);
        view = 'effort';
        renderInner();
      });
      const defMain = document.createElement('div');
      defMain.className = 'pop-item-main';
      const defTitle = document.createElement('span');
      defTitle.className = 'pop-item-title';
      defTitle.textContent = t('CLI 기본 모델');
      defMain.appendChild(defTitle);
      defaultItem.appendChild(defMain);
      if (!selModel) {
        const chk = document.createElement('span');
        chk.className = 'pop-item-check';
        chk.textContent = '✓';
        defaultItem.appendChild(chk);
      }
      list.appendChild(defaultItem);

      const currentFamily = resolveModelOption(catalog, selModel);
      for (const m of catalog) {
        const item = document.createElement('button');
        item.type = 'button';
        const isSel = Boolean(selModel && currentFamily?.id === m.id);
        item.className = `pop-item${isSel ? ' is-selected' : ''}`;
        item.addEventListener('click', () => {
          const allowed = m.efforts;
          const nextEff = selEffort && allowed.includes(selEffort)
            ? selEffort
            : (m.defaultEffort ?? allowed[0] ?? null);
          const nextModelId = resolveModelIdForEffort(m, m.id, nextEff);
          emitChange(nextModelId, nextEff);
          view = 'effort';
          renderInner();
        });
        const main = document.createElement('div');
        main.className = 'pop-item-main';
        const title = document.createElement('span');
        title.className = 'pop-item-title';
        title.textContent = m.displayName;
        const sub = document.createElement('span');
        sub.className = 'pop-item-sub';
        sub.textContent = m.efforts.map(e => EFFORT_SHORT_LABELS[e] ?? e).join(' · ');
        main.append(title, sub);
        item.appendChild(main);
        if (isSel) {
          const chk = document.createElement('span');
          chk.className = 'pop-item-check';
          chk.textContent = '✓';
          item.appendChild(chk);
        }
        list.appendChild(item);
      }
      portal.appendChild(list);
      positionPopover(anchorRect, config.preferAbove ?? true);
      return;
    }

    // Effort Stepped Pill Slider View
    const activeOpt = resolveModelOption(catalog, selModel);
    const efforts = effortsForModel(catalog, selModel);
    const effectiveEffort = selEffort && efforts.includes(selEffort)
      ? selEffort
      : (activeOpt?.defaultEffort ?? efforts[Math.floor(efforts.length / 2)] ?? efforts[0]!);
    const activeIdx = Math.max(0, efforts.indexOf(effectiveEffort));

    const card = document.createElement('div');
    card.className = 'effort-card';

    const head = document.createElement('div');
    head.className = 'effort-card-head';

    if (config.onToggleFast) {
      const fastBtn = document.createElement('button');
      fastBtn.type = 'button';
      fastBtn.className = `effort-fast-btn${isFast ? ' is-active' : ''}`;
      fastBtn.setAttribute('aria-pressed', String(isFast));
      fastBtn.title = isFast ? t('Fast 모드 켜짐 (클릭하여 끄기)') : t('Fast 모드 꺼짐 (클릭하여 켜기)');
      fastBtn.appendChild(createBoltSvg(isFast));
      fastBtn.addEventListener('click', () => {
        isFast = !isFast;
        config.onToggleFast?.(isFast);
        renderInner();
      });
      head.appendChild(fastBtn);
    } else {
      const leftSpacer = document.createElement('span');
      leftSpacer.className = 'effort-head-spacer';
      head.appendChild(leftSpacer);
    }

    const center = document.createElement('div');
    center.className = 'effort-head-center';
    const title = document.createElement('div');
    title.className = 'effort-current-title';
    title.textContent = EFFORT_LABELS[effectiveEffort] ?? effectiveEffort;
    const modelBtn = document.createElement('button');
    modelBtn.type = 'button';
    modelBtn.className = 'effort-model-link';
    modelBtn.textContent = `${shortModelLabel(selModel, catalog)} ›`;
    modelBtn.addEventListener('click', () => {
      view = 'models';
      renderInner();
    });
    center.append(title, modelBtn);

    const rightSpacer = document.createElement('span');
    rightSpacer.className = 'effort-head-spacer';
    head.append(center, rightSpacer);

    const applyEffortChoice = (chosen: string) => {
      const nextModelId = activeOpt?.effortModelMap
        ? resolveModelIdForEffort(activeOpt, selModel, chosen)
        : selModel;
      emitChange(nextModelId, chosen);
      renderInner();
    };

    const track = document.createElement('div');
    track.className = `effort-track${isFast ? ' is-fast' : ''}`;
    const fill = document.createElement('div');
    fill.className = `effort-track-fill${isFast ? ' is-fast' : ''}`;
    const ratio = efforts.length > 1 ? activeIdx / (efforts.length - 1) : 1;
    fill.style.width = `calc(${Math.round(ratio * 100)}% + ${Math.round((1 - ratio) * 28)}px)`;
    track.appendChild(fill);

    for (let i = 0; i < efforts.length; i++) {
      const eff = efforts[i]!;
      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.className = `effort-stop${i < activeIdx ? ' is-filled' : ''}${i === activeIdx ? ' is-active' : ''}`;
      stopBtn.title = EFFORT_LABELS[eff] ?? eff;
      const dot = document.createElement('span');
      dot.className = 'effort-stop-dot';
      stopBtn.appendChild(dot);
      stopBtn.addEventListener('click', event => {
        event.stopPropagation();
        applyEffortChoice(eff);
      });
      track.appendChild(stopBtn);
    }

    track.addEventListener('click', event => {
      const rect = track.getBoundingClientRect();
      const rel = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
      const idx = Math.round(rel * (efforts.length - 1));
      const chosen = efforts[idx];
      if (chosen) applyEffortChoice(chosen);
    });

    card.append(head, track);

    if (config.applyAction && hasChanged) {
      const applyRow = document.createElement('div');
      applyRow.className = 'pop-apply-row';
      const hint = document.createElement('span');
      hint.className = 'pop-apply-hint';
      hint.textContent = config.applyAction.hint ?? t('실행 중 워커에 바로 반영');
      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'btn btn-accent btn-xs';
      applyBtn.textContent = config.applyAction.label;
      applyBtn.addEventListener('click', () => {
        const next = { model: selModel, effort: selEffort };
        closePopover();
        config.applyAction!.onApply(next);
      });
      applyRow.append(hint, applyBtn);
      card.appendChild(applyRow);
    }

    portal.appendChild(card);
    positionPopover(anchorRect, config.preferAbove ?? true);
  };

  state.activePopoverRerender = renderInner;
  renderInner();
}

/* ============================================================================
 * 100% XSS-safe Lightweight Markdown + Codex-style Code Block Renderer
 * ========================================================================== */

function splitTrailingUrlPunctuation(rawUrl: string): { url: string; trailing: string } {
  let url = rawUrl;
  let trailing = '';
  while (url.length > 0) {
    const last = url[url.length - 1]!;
    if (last === ')') {
      const opens = (url.match(/\(/g) ?? []).length;
      const closes = (url.match(/\)/g) ?? []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        trailing = last + trailing;
        continue;
      }
      break;
    }
    if ('.,;:!?]\'">}'.includes(last)) {
      url = url.slice(0, -1);
      trailing = last + trailing;
      continue;
    }
    break;
  }
  return { url, trailing };
}

function createSafeExternalLink(href: string, label: string): HTMLAnchorElement | null {
  try {
    const parsed = new URL(href);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const a = document.createElement('a');
    a.className = 'md-link';
    a.href = parsed.toString();
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = label;
    return a;
  } catch {
    return null;
  }
}

function localFileReferencePath(href: string): string | null {
  let path = href.trim();
  if (/^file:/i.test(path)) {
    try {
      const url = new URL(path);
      if (url.hostname && url.hostname !== 'localhost') return null;
      path = decodeURIComponent(url.pathname).replace(/^\/([a-z]:[\/\\])/i, '$1');
    } catch { return null; }
  } else {
    path = path.replace(/#L\d+(?:-L?\d+)?$/, '');
  }
  path = path.replace(/:\d+(?::\d+)?$/, '');
  if (/[\u0000-\u001f\u007f]/.test(path)) return null;
  return /^[a-z]:[\/\\]/i.test(path) || /^\/(?!\/)/.test(path) ? path : null;
}

function createSafeLocalFileLink(href: string, label: string): HTMLAnchorElement | null {
  const path = localFileReferencePath(href);
  if (!path) return null;
  const anchor = document.createElement('a');
  anchor.className = 'md-link';
  anchor.href = '#';
  anchor.textContent = label;
  anchor.title = `${t('탐색기에서 파일 위치 열기')}: ${path}`;
  anchor.setAttribute('data-local-file', path);
  anchor.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    if (!window.hcomGui?.revealLocalFile) {
      showNotice(t('파일 위치 열기는 데스크톱 앱에서 지원합니다.'), false);
      return;
    }
    void window.hcomGui.revealLocalFile(path).then(result => {
      if (result.error) showNotice(result.error, true);
    }).catch(() => showNotice(t('파일 위치를 열 수 없습니다.'), true));
  });
  return anchor;
}

function appendInlineMarkdown(parent: HTMLElement, text: string, depth = 0): void {
  const regex = /(`[^`]+`|\[[^\]]+\]\((?:[^()\n]|\([^()\n]*\))*\)|\*\*[^*]+\*\*|https?:\/\/[^\s<>"'`]+)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const token = match[0]!;
    if (token.startsWith('`') && token.endsWith('`')) {
      const inner = token.slice(1, -1);
      const code = document.createElement('code');
      code.className = 'md-inline-code';
      code.textContent = inner;
      if (/^https?:\/\/\S+$/i.test(inner.trim())) {
        const anchor = createSafeExternalLink(inner.trim(), '');
        if (anchor) {
          anchor.appendChild(code);
          parent.appendChild(anchor);
        } else {
          parent.appendChild(code);
        }
      } else {
        parent.appendChild(code);
      }
    } else if (token.startsWith('[') && token.includes('](') && token.endsWith(')')) {
      const mdLink = token.match(/^\[([^\]]+)\]\((?:<([^>]+)>|([\s\S]+))\)$/);
      const href = mdLink ? (mdLink[2] ?? mdLink[3] ?? '').trim() : '';
      const anchor = mdLink ? createSafeExternalLink(href, mdLink[1]!) ?? createSafeLocalFileLink(href, mdLink[1]!) : null;
      if (anchor) {
        parent.appendChild(anchor);
      } else {
        parent.appendChild(document.createTextNode(token));
      }
    } else if (token.startsWith('**') && token.endsWith('**')) {
      const strong = document.createElement('strong');
      const inner = token.slice(2, -2);
      if (depth < 3) {
        appendInlineMarkdown(strong, inner, depth + 1);
      } else {
        strong.textContent = inner;
      }
      parent.appendChild(strong);
    } else if (/^https?:\/\//i.test(token)) {
      const { url, trailing } = splitTrailingUrlPunctuation(token);
      const anchor = createSafeExternalLink(url, url);
      if (anchor) {
        parent.appendChild(anchor);
        if (trailing) parent.appendChild(document.createTextNode(trailing));
      } else {
        parent.appendChild(document.createTextNode(token));
      }
    } else {
      parent.appendChild(document.createTextNode(token));
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

function renderMarkdownSafe(text: string): HTMLElement {
  const root = document.createElement('div');
  root.className = 'assistant-body';

  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const fence = line.match(/^```([^\n]*)$/);
    if (fence) {
      const lang = fence[1]?.trim().split(/\s+/)[0] || t('일반 텍스트');
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.startsWith('```')) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      const codeText = codeLines.join('\n');

      const card = document.createElement('div');
      card.className = 'md-code-card';
      const head = document.createElement('div');
      head.className = 'md-code-head';
      const langLabel = document.createElement('span');
      langLabel.className = 'md-code-lang';
      langLabel.textContent = `</> ${lang}`;
      const copyBtn = createCopyIconButton(codeText, t('코드 복사'));
      head.append(langLabel, copyBtn);

      const pre = document.createElement('pre');
      pre.className = 'md-code-pre';
      const code = document.createElement('code');
      code.textContent = codeText;
      pre.appendChild(code);
      card.append(head, pre);
      root.appendChild(card);
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    // Codex 내부 UI 지시문(::browser-complete{title="..."}) 단독 줄은 숨긴다(코드블록 내부 및 일반 텍스트는 영향 없음).
    if (/^\s*::[a-z][a-z0-9_-]*\{[^}]*\}\s*$/i.test(line)) {
      i++;
      continue;
    }

    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      const level = heading[1]!.length;
      const h = document.createElement('div');
      h.className = `md-h md-h${level}`;
      appendInlineMarkdown(h, heading[2]!.trim());
      root.appendChild(h);
      i++;
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const ul = document.createElement('ul');
      ul.className = 'md-ul';
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) {
        const li = document.createElement('li');
        appendInlineMarkdown(li, lines[i]!.replace(/^\s*[-*]\s+/, ''));
        ul.appendChild(li);
        i++;
      }
      root.appendChild(ul);
      continue;
    }

    // Markdown table: header row | ... | followed by separator row | --- | --- |
    if (
      line.includes('|')
      && i + 1 < lines.length
      && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[i + 1]!)
    ) {
      const parseCells = (row: string) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
      const headers = parseCells(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes('|')) {
        bodyRows.push(parseCells(lines[i]!));
        i++;
      }
      const wrap = document.createElement('div');
      wrap.className = 'md-table-wrap';
      const table = document.createElement('table');
      table.className = 'md-table';
      const thead = document.createElement('thead');
      const htr = document.createElement('tr');
      for (const hCell of headers) {
        const th = document.createElement('th');
        appendInlineMarkdown(th, hCell);
        htr.appendChild(th);
      }
      thead.appendChild(htr);
      table.appendChild(thead);
      if (bodyRows.length > 0) {
        const tbody = document.createElement('tbody');
        for (const rCells of bodyRows) {
          const tr = document.createElement('tr');
          for (let c = 0; c < headers.length; c++) {
            const td = document.createElement('td');
            appendInlineMarkdown(td, rCells[c] ?? '');
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
      }
      wrap.appendChild(table);
      root.appendChild(wrap);
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length
      && lines[i]!.trim()
      && !lines[i]!.startsWith('```')
      && !/^#{1,3}\s+\S/.test(lines[i]!)
      && !/^\s*[-*]\s+/.test(lines[i]!)
      && !(lines[i]!.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[i + 1]!))
    ) {
      paraLines.push(lines[i]!);
      i++;
    }
    if (paraLines.length === 0) {
      paraLines.push(lines[i]!);
      i++;
    }
    const p = document.createElement('p');
    p.className = 'md-p';
    for (let j = 0; j < paraLines.length; j++) {
      if (j > 0) p.appendChild(document.createElement('br'));
      appendInlineMarkdown(p, paraLines[j]!);
    }
    root.appendChild(p);
  }
  return root;
}

/* ============================================================================
 * Renderers
 * ========================================================================== */

function renderDiagnostics(): void {
  // CLI 진단 정보는 설정 모달 내 "CLI 환경 진단" 섹션에서 표시·갱신한다.
  const modal = document.getElementById('settingsModal');
  if (modal && !modal.classList.contains('hidden')) {
    renderSettingsModal();
  }
}

function createFolderSvg(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('class', 'project-folder-svg');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M2 4.8C2 3.9 2.7 3.2 3.6 3.2H6.4L7.7 4.6H12.4C13.3 4.6 14 5.3 14 6.2V11.4C14 12.3 13.3 13 12.4 13H3.6C2.7 13 2 12.3 2 11.4V4.8Z');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.35');
  svg.appendChild(path);
  return svg;
}

function createEditIconSvg(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const box = document.createElementNS(ns, 'path');
  box.setAttribute('d', 'M9.1 2.7H4.7C3.6 2.7 2.8 3.5 2.8 4.6V11.3C2.8 12.4 3.6 13.2 4.7 13.2H11.4C12.5 13.2 13.3 12.4 13.3 11.3V6.9');
  box.setAttribute('stroke', 'currentColor');
  box.setAttribute('stroke-width', '1.35');
  box.setAttribute('stroke-linecap', 'round');
  box.setAttribute('stroke-linejoin', 'round');
  const pencil = document.createElementNS(ns, 'path');
  pencil.setAttribute('d', 'M11.6 2.3L13.7 4.4L7.8 10.3L5.2 10.8L5.7 8.2L11.6 2.3Z');
  pencil.setAttribute('stroke', 'currentColor');
  pencil.setAttribute('stroke-width', '1.3');
  pencil.setAttribute('stroke-linecap', 'round');
  pencil.setAttribute('stroke-linejoin', 'round');
  svg.append(box, pencil);
  return svg;
}

function getOrchestratorEngine(codex?: CodexRecord | null): AiEngine {
  return codex?.aiEngine === 'agy' ? 'agy' : 'codex';
}

function getWorkerEngine(worker?: WorkerRecord | null): AiEngine {
  return worker?.aiEngine === 'codex' ? 'codex' : 'agy';
}

function engineLabel(engine: AiEngine): string {
  return engine === 'codex' ? 'Codex' : 'Antigravity';
}

function engineShortBadge(engine: AiEngine): string {
  return engine === 'codex' ? 'Codex' : 'agy';
}

function catalogForEngine(engine: AiEngine): ModelOption[] {
  return engine === 'codex' ? state.models.codex : getAgyCatalog();
}

function getRoleCapability(role: 'orchestrator' | 'worker', engine: AiEngine): RoleEngineStatus {
  const fromDiag = state.diagnostics?.capabilities?.[role]?.[engine];
  if (fromDiag) return fromDiag;
  if (!state.diagnostics) {
    return { engine, label: engineLabel(engine), available: true, verified: true };
  }
  const cli = engine === 'codex' ? state.diagnostics.codex : state.diagnostics.agy;
  if (!cli.ok) {
    return { engine, label: engineLabel(engine), available: false, verified: true, reason: cli.error || t('{engine} CLI가 설치되어 있지 않습니다.', { engine: engineLabel(engine) }) };
  }
  if (cli.authenticated === false) {
    return { engine, label: engineLabel(engine), available: false, verified: true, reason: cli.authReason || t('{engine} 로그인이 필요합니다.', { engine: engineLabel(engine) }) };
  }
  if (role === 'worker' && !state.diagnostics.hcom.ok) {
    return { engine, label: engineLabel(engine), available: false, verified: true, reason: state.diagnostics.hcom.error || t('hcom CLI가 필요합니다.') };
  }
  return { engine, label: engineLabel(engine), available: true, verified: true };
}

interface ContextMenuEntry {
  kind: 'item' | 'label' | 'separator';
  label?: string;
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onClick?: () => void;
}

function closeContextMenu(): void {
  const menu = document.getElementById('contextMenu');
  if (!menu) return;
  menu.classList.add('hidden');
  clearChildren(menu);
}

function openContextMenu(clientX: number, clientY: number, entries: ContextMenuEntry[]): void {
  closePopover();
  const menu = el<HTMLDivElement>('contextMenu');
  clearChildren(menu);
  for (const entry of entries) {
    if (entry.kind === 'separator') {
      const sep = document.createElement('div');
      sep.className = 'context-menu-sep';
      menu.appendChild(sep);
      continue;
    }
    if (entry.kind === 'label') {
      const lbl = document.createElement('div');
      lbl.className = 'context-menu-label';
      lbl.textContent = entry.label ?? '';
      menu.appendChild(lbl);
      continue;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `context-menu-item${entry.danger ? ' is-danger' : ''}`;
    btn.disabled = Boolean(entry.disabled);
    const title = document.createElement('span');
    title.className = 'truncate';
    title.textContent = entry.label ?? '';
    btn.appendChild(title);
    if (entry.checked) {
      const chk = document.createElement('span');
      chk.className = 'pop-item-check';
      chk.textContent = '✓';
      btn.appendChild(chk);
    }
    btn.addEventListener('click', event => {
      event.stopPropagation();
      closeContextMenu();
      entry.onClick?.();
    });
    menu.appendChild(btn);
  }
  menu.classList.remove('hidden');
  const margin = 8;
  const rect = menu.getBoundingClientRect();
  const left = Math.max(margin, Math.min(window.innerWidth - rect.width - margin, clientX));
  const top = Math.max(margin, Math.min(window.innerHeight - rect.height - margin, clientY));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function openSectionNameModal(mode: 'create' | 'rename', options?: { sectionId?: string; initialName?: string; assignProjectId?: string }): void {
  state.sectionModal = {
    mode,
    sectionId: options?.sectionId ?? null,
    assignProjectId: options?.assignProjectId ?? null,
  };
  el<HTMLElement>('sectionNameModalTitle').textContent = mode === 'create' ? t('섹션 만들기') : t('섹션 이름 바꾸기');
  el<HTMLButtonElement>('confirmSectionNameBtn').textContent = mode === 'create' ? t('만들기') : t('저장');
  const input = el<HTMLInputElement>('sectionNameInput');
  input.value = options?.initialName ?? '';
  el<HTMLDivElement>('sectionNameError').classList.add('hidden');
  openModal('sectionNameModal');
  window.requestAnimationFrame(() => {
    input.focus();
    input.select();
  });
}

async function handleSaveSectionName(): Promise<void> {
  const input = el<HTMLInputElement>('sectionNameInput');
  const errBox = el<HTMLDivElement>('sectionNameError');
  const name = input.value.trim();
  if (!name) {
    errBox.textContent = t('섹션 이름을 입력해 주세요.');
    errBox.classList.remove('hidden');
    return;
  }
  try {
    if (state.sectionModal.mode === 'create') {
      const res = await api<{ section: ProjectSectionRecord }>('/api/sections', {
        method: 'POST',
        body: JSON.stringify({ name }),
      });
      state.sections.push(res.section);
      if (state.sectionModal.assignProjectId) {
        await handleMoveProjectToSection(state.sectionModal.assignProjectId, res.section.sectionId);
      } else {
        renderProjectList();
      }
    } else if (state.sectionModal.sectionId) {
      const res = await api<{ section: ProjectSectionRecord }>(`/api/sections/${encodeURIComponent(state.sectionModal.sectionId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ name }),
      });
      const idx = state.sections.findIndex(s => s.sectionId === res.section.sectionId);
      if (idx >= 0) state.sections[idx] = res.section;
      renderProjectList();
    }
    closeModal('sectionNameModal');
  } catch (error) {
    errBox.textContent = error instanceof Error ? error.message : String(error);
    errBox.classList.remove('hidden');
  }
}

function openRenameModal(options: { kind: 'project' | 'worker'; projectId: string; workerId?: string; initialName: string }): void {
  state.renameModal = {
    kind: options.kind,
    projectId: options.projectId,
    workerId: options.workerId ?? null,
  };
  el<HTMLElement>('renameModalTitle').textContent = options.kind === 'project' ? t('프로젝트 이름 바꾸기') : t('워커 이름 바꾸기');
  el<HTMLElement>('renameModalLabel').textContent = options.kind === 'project' ? t('프로젝트 이름') : t('워커 이름');
  const input = el<HTMLInputElement>('renameModalInput');
  input.value = options.initialName;
  el<HTMLDivElement>('renameModalError').classList.add('hidden');
  openModal('renameModal');
  window.requestAnimationFrame(() => {
    input.focus();
    input.select();
  });
}

async function handleSaveRename(): Promise<void> {
  const { kind, projectId, workerId } = state.renameModal;
  const input = el<HTMLInputElement>('renameModalInput');
  const errBox = el<HTMLDivElement>('renameModalError');
  const name = input.value.trim();
  if (!projectId) return;
  if (!name) {
    errBox.textContent = t('이름을 입력해 주세요.');
    errBox.classList.remove('hidden');
    return;
  }
  try {
    if (kind === 'project') {
      const res = await api<{ snapshot: ProjectSnapshot }>(`/api/projects/${encodeURIComponent(projectId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ name }),
      });
      if (!applyEventDelta(projectId, { project: res.snapshot.project })) {
        const idx = state.projects.findIndex(p => p.project.projectId === projectId);
        if (idx >= 0) state.projects[idx] = res.snapshot;
        renderProjectList();
      }
      if ('codexTitlePending' in res && res.codexTitlePending) showNotice(t('Codex 제목은 세션 재연결 시 다시 반영합니다.'), true);
      else showNotice(t("프로젝트 이름을 '{name}'(으)로 변경했습니다.", { name: res.snapshot.project.name }), false, 2000);
    } else if (workerId) {
      const res = await api<{ worker: WorkerRecord }>(`/api/projects/${encodeURIComponent(projectId)}/workers/${encodeURIComponent(workerId)}/settings`, {
        method: 'PATCH',
        body: JSON.stringify({ name, applyNow: false }),
      });
      if (!applyEventDelta(projectId, { worker: res.worker })) {
        await refreshProjectsList();
        renderProjectList();
      }
      showNotice(t("워커 이름을 '{name}'(으)로 변경했습니다.", { name: res.worker.name }), false, 2000);
    }
    closeModal('renameModal');
  } catch (error) {
    errBox.textContent = error instanceof Error ? error.message : String(error);
    errBox.classList.remove('hidden');
  }
}

async function assignProjectFolder(projectId: string, folderPath: string): Promise<void> {
  const res = await api<{ snapshot: ProjectSnapshot }>(`/api/projects/${encodeURIComponent(projectId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ folderPath }),
  });
  const pIdx = state.projects.findIndex(p => p.project.projectId === projectId);
  if (pIdx >= 0) state.projects[pIdx] = res.snapshot;
  if (state.activeDetail?.snapshot.project.projectId === projectId) {
    state.activeDetail.snapshot = res.snapshot;
    state.dirtyHeader = true;
    state.dirtyWorkersPanel = true;
    schedulePartialRender();
  }
  renderProjectList();
  showNotice(t('작업 폴더를 할당했습니다: {path}', { path: res.snapshot.project.rootPath }), false, 2600);
}

async function openAssignProjectFolderFlow(snap: ProjectSnapshot): Promise<void> {
  if (window.hcomGui?.pickFolder) {
    const picked = await window.hcomGui.pickFolder();
    if (!picked) return;
    try {
      await assignProjectFolder(snap.project.projectId, picked);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : String(error), true);
    }
    return;
  }
  state.assignFolderProjectId = snap.project.projectId;
  el<HTMLElement>('assignFolderProjectLabel').textContent = snap.project.name;
  const input = el<HTMLInputElement>('assignFolderInput');
  input.value = snap.project.rootPath;
  el<HTMLDivElement>('assignFolderError').classList.add('hidden');
  openModal('assignFolderModal');
  window.requestAnimationFrame(() => {
    input.focus();
    input.select();
  });
}

async function handleSaveAssignFolder(): Promise<void> {
  const projectId = state.assignFolderProjectId;
  const input = el<HTMLInputElement>('assignFolderInput');
  const errBox = el<HTMLDivElement>('assignFolderError');
  if (!projectId) return;
  const folderPath = input.value.trim();
  if (!folderPath) {
    errBox.textContent = t('작업 폴더 경로를 입력해 주세요.');
    errBox.classList.remove('hidden');
    return;
  }
  try {
    await assignProjectFolder(projectId, folderPath);
    closeModal('assignFolderModal');
  } catch (error) {
    errBox.textContent = error instanceof Error ? error.message : String(error);
    errBox.classList.remove('hidden');
  }
}

async function handleDeleteProject(projectId: string, projectName: string): Promise<void> {
  if (!window.confirm(t("'{name}' 프로젝트와 대화 기록을 삭제할까요?\nhcom이 만든 Codex 저장 세션도 삭제됩니다. 가져온 외부 세션과 실제 작업 폴더는 보존됩니다.", { name: projectName }))) {
    return;
  }
  try {
    const res = await api<{ ok: boolean; deletedProjectId: string; selectedProjectId: string | null }>(
      `/api/projects/${encodeURIComponent(projectId)}`,
      { method: 'DELETE' },
    );
    state.projects = state.projects.filter(p => p.project.projectId !== projectId);
    attachmentComposer.clear(projectId);
    state.unreadCompletedProjects.delete(projectId);
    const keyPrefix = `${projectId}:`;
    for (const k of [...state.workerLogs.keys()]) { if (k.startsWith(keyPrefix)) state.workerLogs.delete(k); }
    for (const k of [...state.workerLatestProgress.keys()]) { if (k.startsWith(keyPrefix)) state.workerLatestProgress.delete(k); }
    for (const k of [...state.expandedWorkers]) { if (k.startsWith(keyPrefix)) state.expandedWorkers.delete(k); }
    for (const k of [...state.expandedWorkerInternalLogs]) { if (k.startsWith(keyPrefix)) state.expandedWorkerInternalLogs.delete(k); }
    for (const k of [...state.expandedWorkerPrompts]) { if (k.startsWith(keyPrefix)) state.expandedWorkerPrompts.delete(k); }
    for (const k of [...state.workerLogTabs.keys()]) { if (k.startsWith(keyPrefix)) state.workerLogTabs.delete(k); }
    if (state.selectedProjectId === projectId) {
      state.projectSelectionSeq += 1;
      closeSse();
      state.selectedProjectId = res.selectedProjectId;
      state.composerTarget = 'codex';
      state.activeDetail = null;
      if (res.selectedProjectId) {
        await refreshActiveProject(res.selectedProjectId, true);
      } else {
        renderAll();
      }
    } else {
      renderProjectList();
    }
    showNotice(t("'{name}' 프로젝트를 삭제했습니다.", { name: projectName }), false, 2200);
  } catch (error) {
    showNotice(error instanceof Error ? error.message : String(error), true);
  }
}

async function handleToggleSectionCollapse(sectionId: string): Promise<void> {
  const idx = state.sections.findIndex(s => s.sectionId === sectionId);
  if (idx < 0) return;
  const nextCollapsed = !state.sections[idx]!.collapsed;
  state.sections[idx] = { ...state.sections[idx]!, collapsed: nextCollapsed };
  renderProjectList();
  try {
    const res = await api<{ section: ProjectSectionRecord }>(`/api/sections/${encodeURIComponent(sectionId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ collapsed: nextCollapsed }),
    });
    const curIdx = state.sections.findIndex(s => s.sectionId === sectionId);
    if (curIdx >= 0) state.sections[curIdx] = res.section;
  } catch (error) {
    showNotice(error instanceof Error ? error.message : String(error), true);
  }
}

async function handleDeleteSection(sectionId: string): Promise<void> {
  try {
    await api(`/api/sections/${encodeURIComponent(sectionId)}`, { method: 'DELETE' });
    state.sections = state.sections.filter(s => s.sectionId !== sectionId);
    state.projects = state.projects.map(snap =>
      snap.project.sectionId === sectionId
        ? { ...snap, project: { ...snap.project, sectionId: null } }
        : snap,
    );
    if (state.activeDetail?.snapshot.project.sectionId === sectionId) {
      state.activeDetail.snapshot = {
        ...state.activeDetail.snapshot,
        project: { ...state.activeDetail.snapshot.project, sectionId: null },
      };
    }
    renderProjectList();
  } catch (error) {
    showNotice(error instanceof Error ? error.message : String(error), true);
  }
}

async function handleMoveProjectToSection(projectId: string, sectionId: string | null): Promise<void> {
  try {
    const res = await api<{ snapshot: ProjectSnapshot }>(`/api/projects/${encodeURIComponent(projectId)}/section`, {
      method: 'PATCH',
      body: JSON.stringify({ sectionId }),
    });
    const idx = state.projects.findIndex(p => p.project.projectId === projectId);
    if (idx >= 0) state.projects[idx] = res.snapshot;
    if (state.activeDetail?.snapshot.project.projectId === projectId) {
      state.activeDetail.snapshot = res.snapshot;
    }
    renderProjectList();
  } catch (error) {
    showNotice(error instanceof Error ? error.message : String(error), true);
  }
}

function buildProjectItemButton(snap: ProjectSnapshot): HTMLElement {
  const btn = document.createElement('div');
  btn.setAttribute('role', 'button');
  btn.tabIndex = 0;
  btn.className = `project-item${snap.project.projectId === state.selectedProjectId ? ' active' : ''}`;
  btn.dataset.projectId = snap.project.projectId;
  btn.addEventListener('click', () => { void selectProject(snap.project.projectId); });
  btn.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      void selectProject(snap.project.projectId);
    }
  });
  btn.addEventListener('contextmenu', event => {
    event.preventDefault();
    event.stopPropagation();
    const currentSectionId = snap.project.sectionId ?? null;
    const entries: ContextMenuEntry[] = [
      {
        kind: 'item',
        label: t('작업 폴더 할당...'),
        onClick: () => { void openAssignProjectFolderFlow(snap); },
      },
      {
        kind: 'item',
        label: t('프로젝트 이름 바꾸기'),
        onClick: () => { openRenameModal({ kind: 'project', projectId: snap.project.projectId, initialName: snap.project.name }); },
      },
      { kind: 'separator' },
    ];
    if (state.sections.length > 0) {
      entries.push({ kind: 'label', label: t('섹션으로 이동') });
      for (const sec of state.sections) {
        entries.push({
          kind: 'item',
          label: sec.name,
          checked: currentSectionId === sec.sectionId,
          onClick: () => { void handleMoveProjectToSection(snap.project.projectId, sec.sectionId); },
        });
      }
      entries.push({ kind: 'separator' });
    }
    if (currentSectionId) {
      entries.push({
        kind: 'item',
        label: t('섹션에서 빼기'),
        onClick: () => { void handleMoveProjectToSection(snap.project.projectId, null); },
      });
    }
    entries.push({
      kind: 'item',
      label: t('새 섹션 만들기'),
      onClick: () => { openSectionNameModal('create', { assignProjectId: snap.project.projectId }); },
    });
    entries.push({ kind: 'separator' });
    entries.push({
      kind: 'item',
      label: t('프로젝트 삭제'),
      danger: true,
      onClick: () => { void handleDeleteProject(snap.project.projectId, snap.project.name); },
    });
    openContextMenu(event.clientX, event.clientY, entries);
  });

  const top = document.createElement('div');
  top.className = 'project-item-row';
  const left = document.createElement('div');
  left.className = 'project-item-left';
  const name = document.createElement('span');
  name.className = 'project-item-name';
  name.textContent = snap.project.name;
  const renameBtn = document.createElement('button');
  renameBtn.type = 'button';
  renameBtn.className = 'rename-icon-btn';
  renameBtn.title = t('프로젝트 이름 바꾸기');
  renameBtn.setAttribute('aria-label', t('프로젝트 이름 바꾸기'));
  renameBtn.appendChild(createEditIconSvg());
  renameBtn.addEventListener('click', event => {
    event.stopPropagation();
    openRenameModal({ kind: 'project', projectId: snap.project.projectId, initialName: snap.project.name });
  });
  left.append(createFolderSvg(), name, renameBtn);

  const orchEngine = getOrchestratorEngine(snap.codex);
  const isProjectBusy = snap.codex.status === 'running'
    || snap.codex.status === 'starting'
    || snap.workers.some(w => w.status === 'working' || w.status === 'starting');
  const isUnread = !isProjectBusy
    && snap.project.projectId !== state.selectedProjectId
    && state.unreadCompletedProjects.has(snap.project.projectId);

  const rightIndicator = document.createElement('span');
  rightIndicator.className = 'project-item-right';
  if (isProjectBusy) {
    const spinner = document.createElement('span');
    spinner.className = 'project-spinner';
    spinner.title = t('{engine} 작업 진행 중', { engine: engineLabel(orchEngine) });
    rightIndicator.appendChild(spinner);
  } else if (isUnread) {
    const unreadDot = document.createElement('span');
    unreadDot.className = 'project-unread-dot';
    unreadDot.title = t('새 응답 완료');
    rightIndicator.appendChild(unreadDot);
  }
  top.append(left, rightIndicator);

  const sub = document.createElement('div');
  sub.className = 'project-item-sub';
  const branch = document.createElement('span');
  branch.className = 'mono-text truncate';
  branch.textContent = snap.handoff.branchStatus;
  const workerCount = document.createElement('span');
  const activeWorkers = snap.workers.filter(w => w.status === 'ready' || w.status === 'working').length;
  workerCount.textContent = t('워커 {active}/{total}', { active: activeWorkers, total: snap.workers.length });
  sub.append(branch, workerCount);

  btn.append(top, sub);
  return btn;
}

function renderProjectList(): void {
  const container = el<HTMLDivElement>('projectList');
  clearChildren(container);
  const query = state.projectSearch.trim().toLowerCase();
  const filtered = query
    ? state.projects.filter(s =>
      s.project.name.toLowerCase().includes(query)
      || s.project.rootPath.toLowerCase().includes(query)
      || s.handoff.branchStatus.toLowerCase().includes(query),
    )
    : state.projects;

  if (filtered.length === 0 && (query || state.sections.length === 0)) {
    const empty = document.createElement('div');
    empty.className = 'muted-text';
    empty.style.padding = '12px 8px';
    empty.style.fontSize = '12px';
    empty.textContent = query ? t('검색된 프로젝트가 없습니다.') : t('등록된 프로젝트가 없습니다.');
    container.appendChild(empty);
    return;
  }

  const sectionIds = new Set(state.sections.map(s => s.sectionId));
  let renderedSections = 0;

  for (const section of state.sections) {
    const members = filtered.filter(s => s.project.sectionId === section.sectionId);
    if (query && members.length === 0) continue;
    renderedSections++;

    const isCollapsed = !query && section.collapsed;
    const group = document.createElement('div');
    group.className = `project-section-group${isCollapsed ? ' is-collapsed' : ''}`;
    group.dataset.sectionId = section.sectionId;

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'project-section-header';
    head.dataset.sectionId = section.sectionId;
    head.setAttribute('aria-expanded', String(!isCollapsed));
    head.addEventListener('click', () => { void handleToggleSectionCollapse(section.sectionId); });
    head.addEventListener('contextmenu', event => {
      event.preventDefault();
      event.stopPropagation();
      openContextMenu(event.clientX, event.clientY, [
        {
          kind: 'item',
          label: t('이름 바꾸기'),
          onClick: () => { openSectionNameModal('rename', { sectionId: section.sectionId, initialName: section.name }); },
        },
        { kind: 'separator' },
        {
          kind: 'item',
          label: t('섹션 삭제'),
          danger: true,
          onClick: () => { void handleDeleteSection(section.sectionId); },
        },
      ]);
    });

    const left = document.createElement('span');
    left.className = 'project-section-left';
    const chevron = document.createElement('span');
    chevron.className = 'project-section-chevron';
    chevron.textContent = '▾';
    const title = document.createElement('span');
    title.className = 'truncate';
    title.textContent = section.name;
    left.append(chevron, title);

    const count = document.createElement('span');
    count.className = 'project-section-count';
    count.textContent = String(members.length);
    head.append(left, count);
    group.appendChild(head);

    if (!isCollapsed) {
      const itemsWrap = document.createElement('div');
      itemsWrap.className = 'project-section-items';
      if (members.length === 0) {
        const emptySec = document.createElement('div');
        emptySec.className = 'project-section-empty';
        emptySec.textContent = t('프로젝트를 우클릭해 이동하세요');
        itemsWrap.appendChild(emptySec);
      } else {
        for (const snap of members) {
          itemsWrap.appendChild(buildProjectItemButton(snap));
        }
      }
      group.appendChild(itemsWrap);
    }

    container.appendChild(group);
  }

  const ungrouped = filtered.filter(s => !s.project.sectionId || !sectionIds.has(s.project.sectionId));
  if (renderedSections > 0 && ungrouped.length > 0) {
    const sep = document.createElement('div');
    sep.className = 'project-ungrouped-sep';
    container.appendChild(sep);
  }
  for (const snap of ungrouped) {
    container.appendChild(buildProjectItemButton(snap));
  }
}

const CANCELLABLE_REQUEST_STATUSES = new Set([
  'accepted',
  'codex_running',
  'worker_working',
  'codex_reviewing',
  'waiting_user',
  'waiting_approval',
]);

function getActiveCancellableRequest(): RequestRecord | null {
  const detail = state.activeDetail;
  if (!detail) return null;
  const target = state.composerTarget || 'codex';
  const isWorkerTarget = target.startsWith('worker:');
  const targetWorkerId = isWorkerTarget ? target.slice('worker:'.length) : null;
  let queued: RequestRecord | null = null;
  for (let i = detail.requests.length - 1; i >= 0; i -= 1) {
    const req = detail.requests[i]!;
    if (!CANCELLABLE_REQUEST_STATUSES.has(req.status)) continue;
    const matchesTarget = isWorkerTarget ? req.mode === 'direct_worker' && req.targetWorkerId === targetWorkerId : req.mode !== 'direct_worker';
    if (!matchesTarget) continue;
    if (req.status === 'accepted') { queued ??= req; continue; }
    return req;
  }
  return queued;
}

function autoResizePromptInput(): void {
  const input = document.getElementById('promptInput') as ComposerInput | null;
  if (!input) return;
  input.style.height = 'auto';
  const nextHeight = Math.min(200, Math.max(24, input.scrollHeight));
  input.style.height = `${nextHeight}px`;
  input.style.overflowY = input.scrollHeight > 200 ? 'auto' : 'hidden';
}

function isConversationNearBottom(scroller: HTMLElement, viewportHeight = scroller.clientHeight): boolean {
  return scroller.scrollHeight - scroller.scrollTop - viewportHeight < 96;
}

function updateScrollBottomBtn(): void {
  const btn = document.getElementById('scrollToBottomBtn');
  const scroller = document.getElementById('conversationScroll');
  if (!btn || !scroller) return;
  const hidden = !state.activeDetail || isConversationNearBottom(scroller);
  btn.classList.toggle('hidden', hidden);
}

function scrollConversationToBottom(smooth = false): void {
  const scroller = document.getElementById('conversationScroll');
  if (!scroller) return;
  scroller.scrollTo({
    top: scroller.scrollHeight,
    behavior: smooth ? 'smooth' : 'auto',
  });
  updateScrollBottomBtn();
}

function composerDeliveryState(): { busy: boolean; active?: RequestRecord; supportsSteer: boolean; delivery: 'queue' | 'steer' } {
  const detail = state.activeDetail;
  const busy = Boolean(detail?.requests.some(req => ACTIVE_REQUEST_STATUSES.has(req.status)));
  const active = detail?.requests.find(req => req.mode === 'codex' && ['codex_running', 'codex_reviewing'].includes(req.status));
  const supportsSteer = Boolean(active && state.composerTarget === 'codex' && detail?.snapshot.codex.aiEngine === 'codex' && !detail.snapshot.compacting);
  return { busy, active, supportsSteer, delivery: supportsSteer ? state.messageDelivery : 'queue' };
}

function renderQueuedMessages(): void {
  const panel = el<HTMLElement>('queuedMessages');
  const detail = state.activeDetail;
  const queuedIds = queuedRequestIds(detail?.requests ?? []);
  const queued = detail?.requests.filter(req => queuedIds.has(req.requestId)) ?? [];
  panel.classList.toggle('hidden', !queued.length);
  panel.replaceChildren();
  if (!detail || !queued.length) return;
  const projectId = detail.snapshot.project.projectId;
  const collapsed = state.collapsedQueues.has(projectId);
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'queued-messages-toggle';
  toggle.textContent = `${collapsed ? '›' : '⌄'} ${t('예약 메시지 {count}개', { count: queued.length })}`;
  toggle.setAttribute('aria-expanded', String(!collapsed));
  toggle.addEventListener('click', () => {
    if (collapsed) state.collapsedQueues.delete(projectId);
    else state.collapsedQueues.add(projectId);
    renderQueuedMessages();
  });
  panel.appendChild(toggle);
  if (collapsed) return;
  const list = document.createElement('ol');
  list.className = 'queued-messages-list';
  for (const req of queued) {
    const item = document.createElement('li');
    item.dataset.queuedRequest = req.requestId;
    const body = document.createElement('div');
    body.className = 'queued-message-body';
    const text = document.createElement('div');
    text.className = 'queued-message-text';
    text.textContent = req.prompt || t('첨부 파일');
    const meta = document.createElement('small');
    const targetName = req.mode === 'direct_worker'
      ? detail.snapshot.workers.find(worker => worker.workerId === req.targetWorkerId)?.name ?? t('워커') : t('오케스트레이터');
    meta.textContent = `${targetName} · ${t('현재 작업이 끝나면 전송됩니다.')}${req.attachments?.length ? ' · ' + t('첨부 {count}개', { count: req.attachments.length }) : ''}`;
    body.append(text, meta);
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'queued-message-cancel';
    cancel.textContent = '×';
    cancel.title = t('예약 취소');
    cancel.setAttribute('aria-label', t('예약 취소'));
    cancel.addEventListener('click', () => { void handleCancelRequest(projectId, req.requestId); });
    item.append(body, cancel);
    list.appendChild(item);
  }
  panel.appendChild(list);
}

function syncComposerSendButton(): void {
  const sendBtn = el<HTMLButtonElement>('sendBtn');
  const input = el<ComposerInput>('promptInput');
  const arrowIcon = document.getElementById('sendBtnArrowIcon');
  const stopIcon = document.getElementById('sendBtnStopIcon');
  const detail = state.activeDetail;
  const delivery = composerDeliveryState();

  if (!detail) {
    sendBtn.disabled = true;
    sendBtn.classList.remove('is-stop');
    sendBtn.dataset.mode = 'send';
    sendBtn.title = t('전송 (Enter)');
    sendBtn.setAttribute('aria-label', t('전송'));
    arrowIcon?.classList.remove('hidden');
    stopIcon?.classList.add('hidden');
    return;
  }

  const hasDraft = input.value.trim().length > 0 || state.composerModeChip === 'review' || attachmentComposer.hasFiles(state.selectedProjectId);
  const activeReq = getActiveCancellableRequest();
  const showStop = Boolean(activeReq) && !hasDraft && !state.composerModeChip;

  // 대기 상태에서 입력이 비어 있으면 비활성 회색으로 표시해 Codex Desktop과 동일하게 동작한다.
  sendBtn.disabled = !showStop && (!hasDraft || attachmentComposer.isBlocked(state.selectedProjectId));
  sendBtn.classList.toggle('is-stop', showStop);
  sendBtn.dataset.mode = showStop ? 'stop' : 'send';
  const sendLabel = delivery.busy ? delivery.delivery === 'queue' ? t('다음 메시지 예약') : t('현재 작업 조정') : t('전송');
  sendBtn.title = showStop ? t('작업 취소') : `${sendLabel} (Enter)`;
  sendBtn.setAttribute('aria-label', showStop ? t('작업 취소') : sendLabel);
  arrowIcon?.classList.toggle('hidden', showStop);
  stopIcon?.classList.toggle('hidden', !showStop);
}

let projectSseDisconnected = false;

function renderSessionActivity(): void {
  const element = document.getElementById('sessionActivity');
  if (!element) return;
  const text = !navigator.onLine ? t('연결 중… 인터넷 연결을 기다리고 있습니다.')
    : projectSseDisconnected ? t('연결 중… 앱 서버에 다시 연결하고 있습니다.')
    : state.activeDetail?.snapshot.compacting ? t('컨텍스트 압축 중…') : '';
  element.textContent = text;
  element.classList.toggle('hidden', !text);
}

function readableChatError(raw: string): string {
  if (/httpConnectionFailed|responseStreamConnectionFailed|responseStreamDisconnected|error sending request|ECONNRESET|network unreachable/i.test(raw)) {
    return t('네트워크 연결이 끊겼습니다. 연결이 돌아오면 같은 대화에서 이어서 요청해 주세요. 실행 중이던 작업은 자동으로 다시 실행하지 않았습니다.');
  }
  try {
    const parsed = JSON.parse(raw) as { message?: string };
    return parsed.message || raw;
  } catch { return t(raw); }
}

function renderHeaderAndComposer(): void {
  renderQueuedMessages();
  renderSessionActivity();
  attachmentComposer.render();
  syncOrchestratorUsageNotice();
  const detail = state.activeDetail;
  const importBtn = document.getElementById('importCodexSessionBtn') as HTMLButtonElement | null;
  importBtn?.classList.toggle('hidden', !detail);
  if (importBtn) importBtn.disabled = !detail || detail.snapshot.codex.aiEngine !== 'codex' || detail.requests.some(record => CANCELLABLE_REQUEST_STATUSES.has(record.status)) || Boolean(detail.snapshot.compacting);
  const headerName = el<HTMLSpanElement>('headerProjectName');
  const renameProjectBtn = document.getElementById('renameProjectBtn') as HTMLButtonElement | null;
  const branchBadge = document.getElementById('headerBranchBadge');
  const openFolderBtn = document.getElementById('openFolderBtn') as HTMLButtonElement | null;
  const emptyState = el<HTMLDivElement>('emptyState');
  const feedContainer = el<HTMLDivElement>('feedContainer');
  const input = el<ComposerInput>('promptInput');
  const targetBtn = el<HTMLButtonElement>('targetPickerBtn');
  const engineBtn = document.getElementById('orchEnginePickerBtn') as HTMLButtonElement | null;
  const permBtn = el<HTMLButtonElement>('codexPermPickerBtn');
  const modelBtn = el<HTMLButtonElement>('codexModelEffortBtn');
  const addWorkerBtn = el<HTMLButtonElement>('openAddWorkerBtn');
  const addSideChatBtn = document.getElementById('addSideChatBtn') as HTMLButtonElement | null;

  if (!detail) {
    headerName.textContent = t('프로젝트를 선택하세요');
    renameProjectBtn?.classList.add('hidden');
    branchBadge?.classList.add('hidden');
    openFolderBtn?.classList.add('hidden');
    emptyState.classList.remove('hidden');
    feedContainer.classList.add('hidden');
    el<HTMLDivElement>('turnMinimap').classList.add('hidden');
    input.disabled = true;
    autoResizePromptInput();
    syncComposerSendButton();
    targetBtn.disabled = true;
    if (engineBtn) engineBtn.disabled = true;
    permBtn.disabled = true;
    modelBtn.disabled = true;
    addWorkerBtn.disabled = true;
    if (addSideChatBtn) addSideChatBtn.disabled = true;
    updateScrollBottomBtn();
    return;
  }

  const { project, codex, workers, handoff } = detail.snapshot;
  headerName.textContent = project.name;
  headerName.title = codex.cwd;
  renameProjectBtn?.classList.remove('hidden');

  if (branchBadge) {
    const bText = handoff.branchStatus?.trim();
    if (bText && bText !== 'Git 없음' && bText !== '확인 필요') {
      branchBadge.textContent = bText;
      branchBadge.title = t('현재 브랜치: {branch}', { branch: bText });
      branchBadge.classList.remove('hidden');
    } else {
      branchBadge.classList.add('hidden');
    }
  }
  openFolderBtn?.classList.remove('hidden');

  emptyState.classList.add('hidden');
  feedContainer.classList.remove('hidden');

  // Ensure selected composer target still exists
  if (state.composerTarget.startsWith('worker:')) {
    const wid = state.composerTarget.slice('worker:'.length);
    if (!workers.some(w => w.workerId === wid)) state.composerTarget = 'codex';
  }
  const activeTargetWorker = state.composerTarget.startsWith('worker:')
    ? workers.find(w => `worker:${w.workerId}` === state.composerTarget)
    : undefined;

  const orchEngine = getOrchestratorEngine(codex);
  const orchName = engineLabel(orchEngine);
  const orchCatalog = catalogForEngine(orchEngine);

  targetBtn.disabled = false;
  el<HTMLSpanElement>('targetPickerLabel').textContent = activeTargetWorker
    ? t('직접 · {name}', { name: activeTargetWorker.name })
    : t('오케스트레이터');

  if (engineBtn) {
    engineBtn.disabled = Boolean(activeTargetWorker);
    engineBtn.classList.toggle('hidden', Boolean(activeTargetWorker));
    const lbl = document.getElementById('orchEngineLabel');
    if (lbl) lbl.textContent = orchName;
    engineBtn.title = isOrchestratorBusy(detail)
      ? t('작업 완료 후 오케스트레이터 AI를 전환할 수 있습니다')
      : t('오케스트레이터 AI 빠른 전환');
  }

  permBtn.disabled = false;
  permBtn.title = t('{engine} 권한 범위', { engine: orchName });
  const permissionLabel = orchEngine === 'agy' && codex.sandboxMode === 'workspace-write'
    ? t('파일 수정 허용') : t(CODEX_SANDBOX_LABELS[codex.sandboxMode] ?? codex.sandboxMode);
  el<HTMLSpanElement>('codexPermPickerLabel').textContent = `${permissionLabel}${codex.permissionPending ? ` · ${t('적용 대기')}` : codex.permissionConfirmationRequired ? ` · ${t('권한 확인 필요')}` : ''}`;

  modelBtn.disabled = false;
  modelBtn.title = t('{engine} 모델 및 추론 강도', { engine: orchName });
  const isFastOn = orchEngine === 'codex' && (codex.serviceTier === 'priority' || codex.serviceTier === 'fast');
  document.getElementById('codexFastIcon')?.classList.toggle('hidden', !isFastOn);
  el<HTMLSpanElement>('codexModelLabel').textContent = shortModelLabel(codex.model, orchCatalog);
  el<HTMLSpanElement>('codexEffortLabel').textContent = effortDisplay(codex.reasoningEffort, orchCatalog, codex.model);

  input.disabled = false;
  autoResizePromptInput();
  syncComposerSendButton();
  const modePlaceholders: Record<'btw' | 'plan' | 'fast' | 'review', string> = {
    btw: t('사이드 채팅으로 보낼 질문을 입력하세요'),
    plan: t('코드 수정 없이 설계·계획을 세울 작업을 입력하세요'),
    fast: t('이번 요청만 워커 위임 없이 처리할 작업을 입력하세요'),
    review: t('바로 Enter(전체 Git diff 리뷰) 또는 집중 검토 조건 입력'),
  };
  input.placeholder = state.composerModeChip
    ? modePlaceholders[state.composerModeChip]
    : activeTargetWorker
      ? t('{name}에게 직접 메시지를 보내세요', { name: activeTargetWorker.name })
      : t('{engine}와 함께 작업하세요', { engine: orchName });

  addWorkerBtn.disabled = false;
  if (addSideChatBtn) addSideChatBtn.disabled = false;
  renderUsage();
  updateScrollBottomBtn();
}

function getRequestProgressEntries(req: RequestRecord): ProgressLogEntry[] {
  const live = state.activeDetail?.progressByRequest[req.requestId];
  if (live && live.length > 0) return live;
  return req.progressSummary ?? [];
}

function formatElapsedSeconds(startIso: string, nowMs = Date.now()): string {
  const startMs = Date.parse(startIso);
  if (!Number.isFinite(startMs)) return '';
  const secs = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  if (secs < 60) return t('{secs}초', { secs });
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? t('{mins}분 {rem}초', { mins, rem }) : t('{mins}분', { mins });
}

function activePhaseLabel(status: string): string {
  if (status === 'worker_working') return t('워커 작업 중');
  if (status === 'codex_reviewing') return t('결과 검수 중');
  if (status === 'waiting_approval') return t('명령 승인 대기 중');
  if (status === 'waiting_user') return t('답변 대기 중');
  return t('생각하는 중');
}

function pickCodexHeadline(entries: readonly ProgressLogEntry[], status: string): string {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.kind === 'command_output' || entry.kind === 'answer_streaming' || entry.kind === 'liveness') continue;
    const text = entry.summary.trim();
    if (text) return t(text);
  }
  return activePhaseLabel(status);
}

function formatCompletedWorkSummary(entries: readonly ProgressLogEntry[], duration: string | null, status: string): string {
  let exploreCount = 0;
  let commandCount = 0;
  let fileCount = 0;
  let toolCount = 0;
  let prevCommandStart = '';
  for (const entry of entries) {
    if (entry.kind === 'explore') {
      exploreCount++;
    } else if (entry.kind === 'command' || entry.kind === 'command_start') {
      commandCount++;
      prevCommandStart = entry.summary;
    } else if (entry.kind === 'command_done') {
      if (!prevCommandStart || prevCommandStart !== entry.summary) commandCount++;
      prevCommandStart = '';
    } else if (entry.kind === 'file_change' || entry.kind === 'fileChange') {
      fileCount++;
    } else if (entry.kind === 'mcp' || entry.kind === 'tool') {
      toolCount++;
    }
  }
  const metrics: string[] = [];
  if (exploreCount > 0) metrics.push(t('탐색 {count}', { count: exploreCount }));
  if (commandCount > 0) metrics.push(t('명령 {count}', { count: commandCount }));
  if (fileCount > 0) metrics.push(t('파일 {count} 수정', { count: fileCount }));
  if (toolCount > 0) metrics.push(t('도구 {count}', { count: toolCount }));

  const base = duration ?? (status === 'completed' ? t('작업 완료') : statusLabel(status));
  if (status === 'completed') {
    return metrics.length > 0 ? `${base} · ${metrics.join(', ')}` : base;
  }
  const suffix = duration ? statusLabel(status) : '';
  return [base, suffix, metrics.length > 0 ? metrics.join(', ') : ''].filter(Boolean).join(' · ');
}

type CodexTimelineItem =
  | { readonly type: 'explore_group'; readonly items: ProgressLogEntry[]; readonly ts: string }
  | { readonly type: 'command_step'; readonly summary: string; readonly output: string; readonly ts: string; readonly source: 'codex' | 'worker' }
  | { readonly type: 'step'; readonly entry: ProgressLogEntry };

function groupCodexTimeline(entries: readonly ProgressLogEntry[]): CodexTimelineItem[] {
  const out: CodexTimelineItem[] = [];
  let i = 0;
  while (i < entries.length) {
    const entry = entries[i]!;
    if (entry.kind === 'answer_streaming') {
      i++;
      continue;
    }
    if (entry.kind === 'explore') {
      const grouped: ProgressLogEntry[] = [entry];
      let j = i + 1;
      while (j < entries.length && entries[j]!.kind === 'explore') {
        grouped.push(entries[j]!);
        j++;
      }
      if (grouped.length >= 2) {
        out.push({ type: 'explore_group', items: grouped, ts: grouped[grouped.length - 1]!.ts });
      } else {
        out.push({ type: 'step', entry });
      }
      i = j;
      continue;
    }
    if (entry.kind === 'command_start' || entry.kind === 'command' || entry.kind === 'command_done') {
      let summary = entry.summary;
      let output = entry.detail && entry.detail.trim() !== entry.summary.trim() ? entry.detail : '';
      let ts = entry.ts;
      let j = i + 1;
      while (
        j < entries.length
        && entries[j]!.source === entry.source
        && (entries[j]!.kind === 'command_output' || (entry.kind === 'command_start' && entries[j]!.kind === 'command_done' && entries[j]!.summary === summary))
      ) {
        const next = entries[j]!;
        ts = next.ts;
        if (next.kind === 'command_output') {
          output = next.detail ?? next.summary;
        } else if (next.kind === 'command_done') {
          summary = next.summary;
          if (next.detail) output = next.detail;
          j++;
          break;
        }
        j++;
      }
      out.push({ type: 'command_step', summary, output, ts, source: entry.source });
      i = j;
      continue;
    }
    if (entry.kind === 'command_output') {
      const prev = out.at(-1);
      if (prev && prev.type === 'command_step') {
        out[out.length - 1] = { ...prev, output: entry.detail ?? entry.summary, ts: entry.ts };
      }
      i++;
      continue;
    }
    out.push({ type: 'step', entry });
    i++;
  }
  return out;
}

function codexStepIcon(kind: string): string {
  if (kind === 'explore') return '⌕';
  if (kind === 'command' || kind === 'command_start' || kind === 'command_done') return '$';
  if (kind === 'file_change' || kind === 'fileChange') return '✎';
  if (kind === 'mcp' || kind === 'tool') return '⚙';
  if (kind === 'delegation') return '↗';
  if (kind === 'approval' || kind === 'liveness') return '!';
  return '•';
}

async function openFileDiffModal(projectId: string, relPath: string): Promise<void> {
  const reqSeq = ++state.fileDiffReqSeq;
  el<HTMLElement>('fileDiffModalTitle').textContent = relPath;
  const pre = el<HTMLPreElement>('fileDiffPre');
  pre.textContent = t('변경 내역을 불러오는 중...');
  openModal('fileDiffModal');
  try {
    const res = await api<{ path: string; diff: string }>(`/api/projects/${encodeURIComponent(projectId)}/file-diff?path=${encodeURIComponent(relPath)}`);
    if (state.fileDiffReqSeq !== reqSeq) return;
    pre.textContent = res.diff || t('(표시할 변경 내역이 없습니다.)');
  } catch (error) {
    if (state.fileDiffReqSeq !== reqSeq) return;
    pre.textContent = error instanceof Error ? error.message : String(error);
  }
}

function buildCodexTimelinePanel(
  entries: readonly ProgressLogEntry[],
  scopeKey: string,
  opts: {
    projectId?: string;
    isActive?: boolean;
    emptyActiveText?: string;
    emptyDoneText?: string;
    onRerender: () => void;
    extraClassName?: string;
  },
): HTMLElement {
  const panel = document.createElement('div');
  panel.className = `thinking-log-panel${opts.extraClassName ? ` ${opts.extraClassName}` : ''}`;

  const items = groupCodexTimeline(entries);
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'muted-text';
    empty.style.fontSize = '12px';
    empty.textContent = opts.isActive
      ? (opts.emptyActiveText ?? t('세부 작업 단계가 기록되면 여기에 순서대로 표시됩니다.'))
      : (opts.emptyDoneText ?? t('기록된 세부 작업 단계가 없습니다.'));
    panel.appendChild(empty);
    return panel;
  }

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx]!;
    const subKey = `${scopeKey}:${idx}`;

    if (item.type === 'explore_group') {
      const row = document.createElement('div');
      row.className = 'codex-timeline-row is-muted';
      const open = state.expandedCodexSubitems.has(subKey);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'codex-timeline-btn';
      btn.addEventListener('click', () => {
        if (state.expandedCodexSubitems.has(subKey)) state.expandedCodexSubitems.delete(subKey);
        else state.expandedCodexSubitems.add(subKey);
        opts.onRerender();
      });

      const main = document.createElement('span');
      main.className = 'codex-timeline-main';
      const icon = document.createElement('span');
      icon.className = 'codex-timeline-icon';
      icon.textContent = '⌕';
      const txt = document.createElement('span');
      txt.className = 'codex-timeline-text';
      txt.textContent = t('파일·코드 {count}건 탐색 {arrow}', { count: item.items.length, arrow: open ? '▾' : '›' });
      main.append(icon, txt);

      const tm = document.createElement('span');
      tm.className = 'codex-timeline-time';
      tm.textContent = shortTime(item.ts);
      btn.append(main, tm);
      row.appendChild(btn);

      if (open) {
        const sub = document.createElement('div');
        sub.className = 'codex-timeline-sublist';
        for (const child of item.items) {
          const line = document.createElement('div');
          line.className = 'codex-timeline-subitem';
          line.textContent = child.summary;
          sub.appendChild(line);
        }
        row.appendChild(sub);
      }
      panel.appendChild(row);
      continue;
    }

    if (item.type === 'command_step') {
      const row = document.createElement('div');
      row.className = 'codex-timeline-row';
      const hasOutput = Boolean(item.output && item.output.trim() && item.output.trim() !== item.summary.trim());
      const open = hasOutput && state.expandedCodexSubitems.has(subKey);

      if (hasOutput) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'codex-timeline-btn';
        btn.addEventListener('click', () => {
          if (state.expandedCodexSubitems.has(subKey)) state.expandedCodexSubitems.delete(subKey);
          else state.expandedCodexSubitems.add(subKey);
          opts.onRerender();
        });
        const main = document.createElement('span');
        main.className = 'codex-timeline-main';
        const icon = document.createElement('span');
        icon.className = 'codex-timeline-icon';
        icon.textContent = '$';
        const txt = document.createElement('span');
        txt.className = 'codex-timeline-text codex-timeline-cmd';
        txt.textContent = `${item.summary.replace(/^\$\s*/, '')} ${open ? '▾' : '›'}`;
        main.append(icon, txt);

        const tm = document.createElement('span');
        tm.className = 'codex-timeline-time';
        tm.textContent = shortTime(item.ts);
        btn.append(main, tm);
        row.appendChild(btn);

        if (open) {
          const det = document.createElement('div');
          det.className = 'thinking-log-detail';
          det.textContent = item.output;
          row.appendChild(det);
        }
      } else {
        const head = document.createElement('div');
        head.className = 'codex-timeline-head';
        const main = document.createElement('span');
        main.className = 'codex-timeline-main';
        const icon = document.createElement('span');
        icon.className = 'codex-timeline-icon';
        icon.textContent = '$';
        const txt = document.createElement('span');
        txt.className = 'codex-timeline-text codex-timeline-cmd';
        txt.textContent = item.summary.replace(/^\$\s*/, '');
        main.append(icon, txt);
        const tm = document.createElement('span');
        tm.className = 'codex-timeline-time';
        tm.textContent = shortTime(item.ts);
        head.append(main, tm);
        row.appendChild(head);
      }
      panel.appendChild(row);
      continue;
    }

    const entry = item.entry;
    if (entry.kind === 'commentary') {
      const commentary = document.createElement('div');
      commentary.className = 'activity-commentary';
      commentary.appendChild(renderMarkdownSafe((entry.detail ?? entry.summary).trim()));
      panel.appendChild(commentary);
      continue;
    }
    const row = document.createElement('div');
    const isWarn = entry.kind === 'liveness' || entry.kind === 'approval';
    const isMuted = entry.kind === 'reasoning' || entry.kind === 'reasoning_done' || entry.kind === 'terminal_activity';
    row.className = `codex-timeline-row${isWarn ? ' is-warning' : (isMuted ? ' is-muted' : '')}`;

    const detailText = entry.detail && entry.detail.trim() && entry.detail.trim() !== entry.summary.trim() && !entry.summary.includes(entry.detail.trim())
      ? entry.detail.trim()
      : '';
    const canOpenDiff = Boolean(
      opts.projectId
      && (entry.kind === 'file_change' || entry.kind === 'fileChange')
      && detailText
      && !detailText.startsWith('{')
      && !detailText.startsWith('[')
      && !detailText.includes('\n'),
    );

    if (canOpenDiff && opts.projectId) {
      const targetPath = detailText;
      const pid = opts.projectId;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'codex-timeline-btn';
      btn.title = t('클릭하여 변경 파일 Diff 보기');
      btn.addEventListener('click', () => { void openFileDiffModal(pid, targetPath); });
      const main = document.createElement('span');
      main.className = 'codex-timeline-main';
      const icon = document.createElement('span');
      icon.className = 'codex-timeline-icon';
      icon.textContent = codexStepIcon(entry.kind);
      const txt = document.createElement('span');
      txt.className = 'codex-timeline-text';
      txt.textContent = entry.summary;
      main.append(icon, txt);
      const tm = document.createElement('span');
      tm.className = 'codex-timeline-time';
      tm.textContent = shortTime(entry.ts);
      btn.append(main, tm);
      row.appendChild(btn);
    } else if (detailText && detailText.length > 60) {
      const open = state.expandedCodexSubitems.has(subKey);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'codex-timeline-btn';
      btn.addEventListener('click', () => {
        if (state.expandedCodexSubitems.has(subKey)) state.expandedCodexSubitems.delete(subKey);
        else state.expandedCodexSubitems.add(subKey);
        opts.onRerender();
      });
      const main = document.createElement('span');
      main.className = 'codex-timeline-main';
      const icon = document.createElement('span');
      icon.className = 'codex-timeline-icon';
      icon.textContent = codexStepIcon(entry.kind);
      const txt = document.createElement('span');
      txt.className = 'codex-timeline-text';
      txt.textContent = `${entry.summary} ${open ? '▾' : '›'}`;
      main.append(icon, txt);
      const tm = document.createElement('span');
      tm.className = 'codex-timeline-time';
      tm.textContent = shortTime(entry.ts);
      btn.append(main, tm);
      row.appendChild(btn);
      if (open) {
        const det = document.createElement('div');
        det.className = 'thinking-log-detail';
        det.textContent = detailText;
        row.appendChild(det);
      }
    } else {
      const head = document.createElement('div');
      head.className = 'codex-timeline-head';
      const main = document.createElement('span');
      main.className = 'codex-timeline-main';
      const icon = document.createElement('span');
      icon.className = 'codex-timeline-icon';
      icon.textContent = codexStepIcon(entry.kind);
      const txt = document.createElement('span');
      txt.className = 'codex-timeline-text';
      txt.textContent = entry.summary;
      main.append(icon, txt);
      const tm = document.createElement('span');
      tm.className = 'codex-timeline-time';
      tm.textContent = shortTime(entry.ts);
      head.append(main, tm);
      row.appendChild(head);
    }

    panel.appendChild(row);
  }

  panel.scrollTop = panel.scrollHeight;
  return panel;
}

function openWorkerTerminalPanel(projectId: string, workerId: string): void {
  const rightPanel = document.getElementById('rightSidebar');
  if (rightPanel && rightPanel.classList.contains('collapsed')) {
    rightPanel.classList.remove('collapsed');
  }
  const key = `${projectId}:${workerId}`;
  state.expandedWorkers.add(key);
  const emptyLogKey = `${key}:empty`;
  state.expandedWorkerInternalLogs.add(emptyLogKey);
  state.workerLogTabs.set(emptyLogKey, 'terminal');
  const reports = collectWorkerReports(projectId, workerId);
  const lastReport = reports.at(-1);
  if (lastReport) {
    const turnKey = `${key}:${lastReport.id}`;
    state.expandedWorkerInternalLogs.add(turnKey);
    state.workerLogTabs.set(turnKey, 'terminal');
  }
  renderWorkersPanel();
  void fetchWorkerLogs(projectId, workerId);
}

function tickLiveElapsedTimers(): void {
  const nowMs = Date.now();
  const nodes = document.querySelectorAll<HTMLElement>('[data-live-elapsed]');
  for (const node of nodes) {
    const startIso = node.dataset.liveElapsed;
    if (!startIso) continue;
    node.textContent = formatElapsedSeconds(startIso, nowMs);
  }
  const btwNodes = document.querySelectorAll<HTMLElement>('[data-sidechat-started]');
  for (const node of btwNodes) {
    const startedMs = Number(node.dataset.sidechatStarted);
    if (!Number.isFinite(startedMs)) continue;
    const sec = Math.max(0, Math.floor((nowMs - startedMs) / 1000));
    node.textContent = t('답변 생성 중 · {sec}초', { sec });
  }
}

function buildThinkingBox(req: RequestRecord): HTMLElement {
  const allEntries = getRequestProgressEntries(req);
  // 최종 답변이 나오면 진행 안내를 본문 대신 작업 로그에 남긴다.
  const hasFinalAnswer = hasCompletedAnswer(req);
  const entries = hasFinalAnswer ? allEntries : allEntries.filter(entry => entry.kind !== 'commentary');
  const isUsageFailure = Boolean(usageNotice(req.error) || structuredUsageLimit(req.finalText));
  const isActive = !isUsageFailure && ACTIVE_REQUEST_STATUSES.has(req.status);
  const expansionKey = hasFinalAnswer ? `completed:${req.requestId}` : req.requestId;
  const isExpanded = state.expandedRequestLogs.has(expansionKey);

  const box = document.createElement('div');
  box.className = `thinking-box${hasFinalAnswer ? ' completed-activity' : ''}${isExpanded ? ' is-expanded' : ''}`;
  box.dataset.requestThinking = req.requestId;

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'thinking-toggle';
  toggle.setAttribute('aria-expanded', String(isExpanded));
  toggle.addEventListener('click', () => {
    if (state.expandedRequestLogs.has(expansionKey)) state.expandedRequestLogs.delete(expansionKey);
    else state.expandedRequestLogs.add(expansionKey);
    patchRequestThinkingSlot(req.requestId);
  });

  if (isActive) {
    const dot = document.createElement('span');
    dot.className = 'thinking-dot active';
    toggle.appendChild(dot);
  }

  const summary = document.createElement('span');
  summary.className = `thinking-summary${isActive ? ' is-shimmer' : ''}`;
  if (isActive) {
    summary.textContent = pickCodexHeadline(entries, req.status);
  } else {
    const endTs = entries.at(-1)?.ts ?? req.updatedAt ?? req.createdAt;
    const duration = formatWorkDuration(req.createdAt, endTs);
    summary.textContent = formatCompletedWorkSummary(entries, duration, isUsageFailure ? 'failed' : req.status);
  }
  toggle.appendChild(summary);

  if (isActive) {
    const elapsed = document.createElement('span');
    elapsed.className = 'thinking-elapsed';
    elapsed.dataset.liveElapsed = req.createdAt;
    elapsed.textContent = formatElapsedSeconds(req.createdAt);
    toggle.appendChild(elapsed);
  }

  const chevron = document.createElement('span');
  chevron.className = 'thinking-chevron';
  chevron.textContent = '›';
  toggle.appendChild(chevron);

  box.appendChild(toggle);

  if (isExpanded) {
    box.appendChild(buildCodexTimelinePanel(entries, `req:${expansionKey}`, {
      projectId: req.projectId,
      isActive,
      emptyActiveText: t('작업 단계가 기록되면 여기에 순서대로 표시됩니다.'),
      emptyDoneText: t('기록된 작업 단계가 없습니다.'),
      onRerender: () => { patchRequestThinkingSlot(req.requestId); },
    }));
    if (hasFinalAnswer) {
      const workers = new Map((state.activeDetail?.snapshot.workers ?? []).map(worker => [worker.workerId, worker]));
      const delegations = buildInlineDelegationsElement(req, workers);
      if (delegations) box.appendChild(delegations);
    }
  }
  return box;
}

function delegationStatusText(status: string): string {
  if (status === 'sent') return t('작업중');
  if (status === 'replied') return t('회신 완료');
  if (status === 'reviewed') return t('검수 완료');
  if (status === 'timed_out') return t('시간 초과');
  if (status === 'cancelled') return t('취소됨');
  if (status === 'needs_attention') return t('확인 필요');
  if (status === 'failed') return t('실패');
  return status;
}

function collectDelegationWorkerEntries(
  projectId: string,
  req: RequestRecord,
  del: DelegationRecord,
): ProgressLogEntry[] {
  const fromReq = getRequestProgressEntries(req).filter(e =>
    e.source === 'worker' && (e.workerId === del.workerId || (!e.workerId && del.requestEventId !== null && typeof e.eventId === 'number' && e.eventId >= del.requestEventId && (del.replyEventId === null || e.eventId <= del.replyEventId))),
  );
  const wKey = `${projectId}:${del.workerId}`;
  const logs = state.workerLogs.get(wKey);
  const fromWorker = logs ? filterWorkerStepsForTurn(logs, { requestEventId: del.requestEventId, replyEventId: del.replyEventId }) : [];
  const merged = fromReq.length >= fromWorker.length ? [...fromReq] : [...fromWorker];
  const latestLive = state.workerLatestProgress.get(wKey);
  if (del.status === 'sent' && latestLive && !merged.some(e => e.ts === latestLive.ts && e.summary === latestLive.summary)) {
    merged.push(latestLive);
  }
  return merged;
}

function buildInlineDelegationsElement(
  req: RequestRecord,
  workerById: Map<string, WorkerRecord>,
): HTMLElement | null {
  const delegations = (state.activeDetail?.delegations ?? []).filter(d => d.requestId === req.requestId);
  if (delegations.length === 0) return null;

  const wrap = document.createElement('div');
  wrap.className = 'inline-delegations-wrap';

  for (const del of delegations) {
    const workerName = workerById.get(del.workerId)?.name ?? t('워커');
    const card = document.createElement('div');
    card.className = `inline-delegation-card is-${del.status}`;

    const head = document.createElement('div');
    head.className = 'inline-delegation-head';
    const left = document.createElement('div');
    left.className = 'inline-delegation-title';
    const nameEl = document.createElement('span');
    nameEl.className = 'inline-delegation-worker';
    nameEl.textContent = workerName;
    const roundEl = document.createElement('span');
    roundEl.className = 'inline-delegation-round';
    roundEl.textContent = t('{round}차', { round: del.round });
    left.append(nameEl, roundEl);

    const statusEl = document.createElement('span');
    statusEl.className = `inline-delegation-status is-${del.status}`;
    statusEl.textContent = delegationStatusText(del.status);
    head.append(left, statusEl);
    card.appendChild(head);

    const promptText = del.prompt.trim();
    if (promptText) {
      const promptEl = document.createElement('div');
      promptEl.className = 'inline-delegation-prompt';
      promptEl.textContent = t('지시 · {text}', { text: promptText });
      card.appendChild(promptEl);
    }

    const workerEntries = collectDelegationWorkerEntries(req.projectId, req, del);
    const delLogKey = `del:${del.delegationId}`;
    const isDelOpen = state.expandedInlineWorkerLogs.has(delLogKey);
    const replyBody = (del.replyText ?? del.summaryText ?? '').trim();
    const replyNotice = del.status === 'failed' || del.status === 'timed_out'
      ? usageNotice(replyBody, workerById.get(del.workerId))
      : structuredUsageLimit(replyBody) ? usageNotice(replyBody, workerById.get(del.workerId)) : null;

    if (del.status === 'sent') {
      const actWrap = document.createElement('div');
      actWrap.className = 'inline-delegation-activity';

      const actBox = document.createElement('div');
      actBox.className = `thinking-box${isDelOpen ? ' is-expanded' : ''}`;

      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'thinking-toggle';
      toggle.addEventListener('click', () => {
        if (state.expandedInlineWorkerLogs.has(delLogKey)) {
          state.expandedInlineWorkerLogs.delete(delLogKey);
        } else {
          state.expandedInlineWorkerLogs.add(delLogKey);
          const wKey = `${req.projectId}:${del.workerId}`;
          if (!state.workerLogs.get(wKey)?.loadedAt) {
            void fetchWorkerLogs(req.projectId, del.workerId);
          }
        }
        patchRequestGroup(req.requestId);
      });

      const dot = document.createElement('span');
      dot.className = 'thinking-dot active';
      const summaryEl = document.createElement('span');
      summaryEl.className = 'thinking-summary is-shimmer';
      summaryEl.textContent = workerEntries.length > 0
        ? pickCodexHeadline(workerEntries, 'worker_working')
        : t('워커가 작업을 시작하는 중');
      const elapsed = document.createElement('span');
      elapsed.className = 'thinking-elapsed';
      const delStartIso = del.createdAt ?? req.createdAt;
      elapsed.dataset.liveElapsed = delStartIso;
      elapsed.textContent = formatElapsedSeconds(delStartIso);
      const chevron = document.createElement('span');
      chevron.className = 'thinking-chevron';
      chevron.textContent = '›';
      toggle.append(dot, summaryEl, elapsed, chevron);
      actBox.appendChild(toggle);

      if (isDelOpen) {
        actBox.appendChild(buildCodexTimelinePanel(workerEntries, delLogKey, {
          projectId: req.projectId,
          isActive: true,
          emptyActiveText: t('워커 활동 로그를 수신하는 중입니다...'),
          onRerender: () => { patchRequestGroup(req.requestId); },
        }));
      }
      actWrap.appendChild(actBox);

      const livenessWarn = [...workerEntries].reverse().find(e => e.kind === 'liveness');
      if (livenessWarn) {
        const warnBar = document.createElement('div');
        warnBar.className = 'inline-delegation-liveness';
        const warnTxt = document.createElement('span');
        warnTxt.textContent = livenessWarn.summary;
        const termBtn = document.createElement('button');
        termBtn.type = 'button';
        termBtn.className = 'btn btn-outline btn-xs';
        termBtn.textContent = t('터미널 보기');
        termBtn.addEventListener('click', () => { openWorkerTerminalPanel(req.projectId, del.workerId); });
        warnBar.append(warnTxt, termBtn);
        actWrap.appendChild(warnBar);
      }

      card.appendChild(actWrap);
    } else if (replyBody) {
      if (workerEntries.length > 0) {
        const actWrap = document.createElement('div');
        actWrap.className = 'inline-delegation-activity';
        const actBox = document.createElement('div');
        actBox.className = `thinking-box${isDelOpen ? ' is-expanded' : ''}`;
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'thinking-toggle';
        toggle.addEventListener('click', () => {
          if (state.expandedInlineWorkerLogs.has(delLogKey)) state.expandedInlineWorkerLogs.delete(delLogKey);
          else state.expandedInlineWorkerLogs.add(delLogKey);
          patchRequestGroup(req.requestId);
        });
        const summaryEl = document.createElement('span');
        summaryEl.className = 'thinking-summary';
        const dur = formatWorkDuration(del.createdAt ?? req.createdAt, del.updatedAt ?? req.updatedAt ?? req.createdAt);
        summaryEl.textContent = formatCompletedWorkSummary(workerEntries, dur, 'completed');
        const chevron = document.createElement('span');
        chevron.className = 'thinking-chevron';
        chevron.textContent = '›';
        toggle.append(summaryEl, chevron);
        actBox.appendChild(toggle);
        if (isDelOpen) {
          actBox.appendChild(buildCodexTimelinePanel(workerEntries, delLogKey, {
            projectId: req.projectId,
            isActive: false,
            onRerender: () => { patchRequestGroup(req.requestId); },
          }));
        }
        actWrap.appendChild(actBox);
        card.appendChild(actWrap);
      }

      const replyEl = document.createElement('div');
      replyEl.className = 'inline-delegation-reply';
      replyEl.appendChild(renderMarkdownSafe(replyNotice ?? replyBody));
      card.appendChild(replyEl);
      const activity = card.querySelector(':scope > .inline-delegation-activity');
      if (activity) card.appendChild(activity);
    } else if (del.status === 'timed_out' || del.status === 'failed') {
      const fallbackEl = document.createElement('div');
      fallbackEl.className = 'inline-delegation-waiting';
      fallbackEl.textContent = del.status === 'timed_out'
        ? t('워커 응답 시간 초과 — 오케스트레이터가 이어서 처리합니다.')
        : t('워커 실행 실패 — 오케스트레이터가 이어서 처리합니다.');
      card.appendChild(fallbackEl);
    }

    wrap.appendChild(card);
  }
  return wrap;
}

function buildRequestGroupElement(req: RequestRecord, projectId: string, workerById: Map<string, WorkerRecord>): HTMLElement {
  const limitNotice = usageNotice(req.error) ?? (structuredUsageLimit(req.finalText) ? usageNotice(req.finalText) : null);
  const displayStatus = limitNotice ? 'failed' : req.status;
  const group = document.createElement('div');
  group.className = 'request-group';
  group.dataset.requestGroup = req.requestId;
  group.dataset.chatUser = req.requestId;

  const userWrap = document.createElement('div');
  userWrap.className = 'user-bubble-wrap';
  const bubble = document.createElement('div');
  bubble.className = 'user-bubble';
  bubble.textContent = req.prompt;
  if (req.attachments?.length) bubble.appendChild(renderMessageAttachments(req.attachments, state.config, projectId));
  const userActions = document.createElement('div');
  userActions.className = 'user-bubble-actions';
  const userTime = document.createElement('span');
  userTime.className = 'user-bubble-time';
  userTime.textContent = koreanClockTime(req.createdAt);
  userActions.append(userTime, createCopyIconButton(req.prompt, t('메시지 복사')));
  userWrap.append(bubble, userActions);
  group.appendChild(userWrap);

  const turn = document.createElement('div');
  turn.className = 'assistant-turn';
  turn.dataset.chatResponse = req.requestId;

  // 최종 답변 전과 사용자 질문 대기 중에는 진행 안내를 본문에 표시한다.
  const hasFinalAnswer = hasCompletedAnswer(req);
  const commentaryEntries = getRequestProgressEntries(req).filter(e => e.kind === 'commentary');
  if (!hasFinalAnswer && commentaryEntries.length > 0) {
    const seenTexts = new Set<string>();
    for (const c of commentaryEntries) {
      const text = (c.detail ?? c.summary).trim();
      if (!text || seenTexts.has(text)) continue;
      seenTexts.add(text);
      const commentaryWrap = document.createElement('div');
      commentaryWrap.className = 'assistant-turn assistant-commentary';
      commentaryWrap.dataset.chatCommentary = req.requestId;
      commentaryWrap.dataset.chatTime = c.ts;
      commentaryWrap.appendChild(renderMarkdownSafe(text));
      turn.appendChild(commentaryWrap);
    }
  }

  if (hasFinalAnswer) turn.appendChild(buildThinkingBox(req));

  const inlineDelegations = hasFinalAnswer ? null : buildInlineDelegationsElement(req, workerById);
  if (inlineDelegations) {
    turn.appendChild(inlineDelegations);
  }

  if (req.status === 'waiting_approval' && req.pendingApproval) {
    const approval = req.pendingApproval;
    const isWorkerApproval = Boolean(approval.workerId?.trim());
    const approvalKey = `${projectId}:${req.requestId}:${approval.approvalId ?? ''}`;
    const isSubmitting = state.submittingApprovals.has(approvalKey);
    const appBox = document.createElement('div');
    appBox.className = 'approval-box';
    const appTitle = document.createElement('div');
    appTitle.className = 'approval-title';
    appTitle.textContent = t(isWorkerApproval ? '워커({name}) 승인 대기 · {context}' : 'Codex 승인 대기 · {context}', {
      name: approval.workerName,
      context: t(approval.context || '명령/도구 실행 확인'),
    });
    appBox.appendChild(appTitle);

    if (approval.detail) {
      const appDet = document.createElement('div');
      appDet.className = 'approval-detail';
      appDet.textContent = approval.detail;
      appBox.appendChild(appDet);
    }

    const appActions = document.createElement('div');
    appActions.className = 'approval-actions';
    const approveBtn = document.createElement('button');
    approveBtn.type = 'button';
    approveBtn.className = 'btn btn-primary btn-xs';
    approveBtn.textContent = t('승인하고 계속');
    approveBtn.disabled = isSubmitting;
    const denyBtn = document.createElement('button');
    denyBtn.type = 'button';
    denyBtn.className = 'btn btn-outline btn-xs';
    denyBtn.textContent = t('거절');
    denyBtn.disabled = isSubmitting;
    const submitDecision = (decision: 'approve' | 'deny') => {
      void handleResolveApproval(projectId, req.requestId, decision, approval, [approveBtn, denyBtn]);
    };
    approveBtn.addEventListener('click', () => { submitDecision('approve'); });
    denyBtn.addEventListener('click', () => { submitDecision('deny'); });
    appActions.append(approveBtn, denyBtn);
    appBox.appendChild(appActions);
    turn.appendChild(appBox);
  }

  for (const entry of req.userReplies) {
    if (entry.kind === 'steer') {
      const wrap = document.createElement('div');
      wrap.className = 'user-bubble-wrap steered-message';
      wrap.dataset.chatSteer = req.requestId;
      const bubble = document.createElement('div');
      bubble.className = 'user-bubble';
      bubble.textContent = entry.answer;
      if (entry.attachments?.length) bubble.appendChild(renderMessageAttachments(entry.attachments, state.config, projectId));
      wrap.appendChild(bubble);
      group.appendChild(wrap);
      continue;
    }
    const note = document.createElement('div');
    note.className = 'user-reply-note';
    note.textContent = `Q. ${entry.question}\nA. ${entry.answer}`;
    turn.appendChild(note);
  }

  if (req.status === 'waiting_user' && req.pendingQuestion) {
    const qBox = document.createElement('div');
    qBox.className = 'question-box';
    const qTitle = document.createElement('div');
    qTitle.className = 'question-title';
    qTitle.textContent = t('사용자 판단 필요 · 답변하면 같은 요청에서 이어집니다');
    const qText = document.createElement('div');
    qText.className = 'question-text';
    qText.textContent = req.pendingQuestion;
    qBox.append(qTitle, qText);

    if (req.pendingQuestionOptions.length > 0) {
      const optWrap = document.createElement('div');
      optWrap.className = 'question-options';
      for (const opt of req.pendingQuestionOptions) {
        const optBtn = document.createElement('button');
        optBtn.className = 'btn btn-outline btn-xs';
        optBtn.type = 'button';
        optBtn.textContent = opt;
        optBtn.addEventListener('click', () => { void handleReplyToRequest(projectId, req.requestId, opt); });
        optWrap.appendChild(optBtn);
      }
      qBox.appendChild(optWrap);
    }

    const replyRow = document.createElement('div');
    replyRow.className = 'question-reply-row';
    const replyInput = document.createElement('input');
    replyInput.className = 'input';
    replyInput.type = 'text';
    replyInput.placeholder = t('판단 내용을 입력하고 Enter 또는 버튼을 누르세요');
    replyInput.value = state.questionDrafts.get(req.requestId) ?? '';
    replyInput.addEventListener('input', () => {
      state.questionDrafts.set(req.requestId, replyInput.value);
    });
    const replyBtn = document.createElement('button');
    replyBtn.className = 'btn btn-primary btn-xs';
    replyBtn.type = 'button';
    replyBtn.textContent = t('답변하고 계속');
    const submitAnswer = () => {
      const ans = replyInput.value.trim();
      if (!ans) return;
      replyInput.value = '';
      state.questionDrafts.delete(req.requestId);
      void handleReplyToRequest(projectId, req.requestId, ans);
    };
    replyBtn.addEventListener('click', submitAnswer);
    replyInput.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        submitAnswer();
      }
    });
    replyRow.append(replyInput, replyBtn);
    qBox.appendChild(replyRow);
    turn.appendChild(qBox);
  } else if (limitNotice) {
    const err = document.createElement('div');
    err.className = 'assistant-error';
    err.setAttribute('role', 'alert');
    setUsageAlert(err, usageLimit(req.error) ? req.error : req.finalText);
    turn.appendChild(err);
  } else if (req.finalText) {
    turn.appendChild(renderMarkdownSafe(req.finalText));
  } else if (req.error && req.status !== 'cancelled') {
    const err = document.createElement('div');
    err.className = 'assistant-error';
    err.textContent = `[${statusLabel(req.status)}] ${readableChatError(req.error)}`;
    turn.appendChild(err);
  }

function buildChangedFilesCard(projectId: string, fileChanges: RequestFileChange[]): HTMLElement {
  const card = document.createElement('div');
  card.className = 'changed-files-card';

  if (fileChanges.length > 1) {
    const head = document.createElement('div');
    head.className = 'changed-files-head';
    const lbl = document.createElement('span');
    lbl.textContent = t('변경된 파일 {count}개', { count: fileChanges.length });
    const totals = fileChanges.reduce(
      (acc, f) => ({ add: acc.add + f.additions, del: acc.del + f.deletions }),
      { add: 0, del: 0 },
    );
    const stat = document.createElement('span');
    stat.className = 'changed-file-stats';
    if (totals.add > 0 || totals.del > 0) {
      const a = document.createElement('span');
      a.className = 'diff-add';
      a.textContent = `+${totals.add}`;
      const d = document.createElement('span');
      d.className = 'diff-del';
      d.textContent = `-${totals.del}`;
      stat.append(a, d);
    }
    head.append(lbl, stat);
    card.appendChild(head);
  }

  const list = document.createElement('div');
  list.className = 'changed-files-list';
  for (const fc of fileChanges) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'changed-file-row';
    row.addEventListener('click', () => { void openFileDiffModal(projectId, fc.path); });

    const left = document.createElement('span');
    left.className = 'changed-file-left';
    const badge = document.createElement('span');
    badge.className = `changed-file-badge${fc.status === 'added' ? ' is-added' : (fc.status === 'deleted' ? ' is-deleted' : '')}`;
    badge.textContent = fc.status === 'added' ? '+' : fc.status === 'deleted' ? '−' : '±';

    const name = document.createElement('span');
    name.className = 'changed-file-name mono-text';
    const statusTxt = fc.status === 'added' ? t('추가됨') : fc.status === 'deleted' ? t('삭제됨') : t('수정됨');
    name.textContent = `${fc.path} ${statusTxt}`;
    left.append(badge, name);

    const right = document.createElement('span');
    right.className = 'changed-file-stats';
    if (fc.additions > 0 || fc.deletions > 0) {
      const a = document.createElement('span');
      a.className = 'diff-add';
      a.textContent = `+${fc.additions}`;
      const d = document.createElement('span');
      d.className = 'diff-del';
      d.textContent = `-${fc.deletions}`;
      right.append(a, d);
    }
    const viewTag = document.createElement('span');
    viewTag.className = 'changed-file-action';
    viewTag.textContent = t('변경 사항 보기');
    right.appendChild(viewTag);

    row.append(left, right);
    list.appendChild(row);
  }
  card.appendChild(list);
  return card;
}

  if (req.fileChanges && req.fileChanges.length > 0 && req.status === 'completed') {
    turn.appendChild(buildChangedFilesCard(projectId, req.fileChanges));
  }

  const footer = document.createElement('div');
  footer.className = 'assistant-footer';

  const copyPayload = limitNotice || req.finalText
    || commentaryEntries.map(c => (c.detail ?? c.summary).trim()).filter(Boolean).join('\n\n')
    || '';
  if (copyPayload) {
    footer.appendChild(createCopyIconButton(copyPayload, t('응답 복사')));
  }

  const showStagePill = displayStatus !== 'completed' || req.mode === 'direct_worker' || req.round > 1;
  if (showStagePill) {
    const stagePill = document.createElement('span');
    const pillVariant = req.status === 'waiting_user' || req.status === 'waiting_approval'
      ? 'waiting'
      : displayStatus === 'failed' || displayStatus === 'timed_out'
        ? 'failed'
        : '';
    stagePill.className = `stage-pill${pillVariant ? ` ${pillVariant}` : ''}`;
    stagePill.textContent = `${req.mode === 'direct_worker' ? `${t('직접')} · ` : ''}${statusLabel(displayStatus)}${req.round > 1 ? ` (${t('{round}차', { round: req.round })})` : ''}`;
    footer.appendChild(stagePill);
  }

  const timeSpan = document.createElement('span');
  timeSpan.textContent = koreanClockTime(req.updatedAt || req.createdAt);
  footer.appendChild(timeSpan);

  if (!hasFinalAnswer) turn.appendChild(buildThinkingBox(req));
  turn.appendChild(footer);
  group.appendChild(turn);
  return group;
}

type UsageOwner = { aiEngine?: AiEngine; model?: string | null };

function usageNotice(value: string | null | undefined, owner?: UsageOwner): string | null {
  const limit = usageLimit(value);
  if (limit === 'quota') {
    const session = owner ?? state.activeDetail?.snapshot.codex;
    const engine = session?.aiEngine ?? (owner ? 'agy' : 'codex');
    const provider = state.usage?.providers?.find(item => item.id === engine);
    const groups = provider?.groups ?? [];
    const model = session?.model || resolveModelOption(engine === 'agy' ? getAgyCatalog() : state.models.codex, null)?.id || '';
    const family = /gemini/i.test(model) ? /gemini/i
      : /claude|gpt/i.test(model) ? /claude|gpt/i : null;
    // 모델 그룹이 여럿이면 다른 모델의 초기화 시간을 대신 표시하지 않는다.
    const windows = groups.length > 1
      ? groups.find(group => family?.test(group.name + ' ' + (group.description ?? '')))
      : groups[0] ?? provider ?? (engine === 'codex' ? state.usage?.codex : undefined);
    const countdown = (window: UsageWindowSnapshot | null | undefined, weekly: boolean): string => {
      if (!window || window.windowDurationMins !== (weekly ? 10080 : 300)) return t('확인 불가');
      if (!window.resetsAt) return window.remainingPercent === 100 ? t('초기화 대기 없음') : t('확인 불가');
      const reset = Date.parse(window.resetsAt);
      if (!Number.isFinite(reset)) return t('확인 불가');
      const minutes = Math.max(0, Math.ceil((reset - Date.now()) / 60_000));
      return weekly
        ? t('{days}일 {hours}시간 {minutes}분 후', { days: Math.floor(minutes / 1440), hours: Math.floor(minutes % 1440 / 60), minutes: minutes % 60 })
        : t('{hours}시간 {minutes}분 후', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
    };
    const weeklyExhausted = windows?.secondary?.windowDurationMins === 10080 && windows.secondary.usedPercent >= 100;
    return [t('해당 모델의 사용량을 전부 소진했습니다.'),
      t('5시간초기화: {time}', { time: weeklyExhausted ? t('주간 초기화 시 사용 가능') : countdown(windows?.primary, false) }),
      t('주간초기화: {time}', { time: countdown(windows?.secondary, true) })].join('\n');
  }
  if (limit === 'rate') return t('AI 요청 제한에 도달했습니다. 잠시 후 다시 시도해 주세요.');
  return null;
}

function setUsageAlert(element: HTMLElement, value: string | null | undefined, owner?: UsageOwner): void {
  const session = owner ?? state.activeDetail?.snapshot.codex;
  element.dataset.usageError = value ?? '';
  element.dataset.usageEngine = session?.aiEngine ?? (owner ? 'agy' : 'codex');
  element.dataset.usageModel = session?.model ?? '';
  element.textContent = usageNotice(value, owner);
}

function refreshUsageAlerts(): void {
  for (const element of document.querySelectorAll<HTMLElement>('[data-usage-error]')) {
    const text = usageNotice(element.dataset.usageError, {
      aiEngine: element.dataset.usageEngine as AiEngine, model: element.dataset.usageModel,
    });
    if (element.textContent !== text) element.textContent = text;
  }
}

function arrangeChatTimeline(container: HTMLElement, records: readonly ChatTimelineRecord[]): void {
  const users = new Map<string, HTMLElement>();
  const responses = new Map<string, HTMLElement>();
  const commentaries = new Map<string, HTMLElement[]>();
  const steers = new Map<string, HTMLElement[]>();
  for (const record of records) {
    const escaped = CSS.escape(record.requestId);
    const user = container.querySelector<HTMLElement>('[data-chat-user="' + escaped + '"]');
    const response = container.querySelector<HTMLElement>('[data-chat-response="' + escaped + '"]');
    if (user) users.set(record.requestId, user);
    const adjustments = Array.from(container.querySelectorAll<HTMLElement>('[data-chat-steer="' + escaped + '"]'));
    steers.set(record.requestId, adjustments);
    adjustments.forEach(node => node.remove());
    const comments = Array.from(container.querySelectorAll<HTMLElement>('[data-chat-commentary="' + escaped + '"]'));
    commentaries.set(record.requestId, comments);
    comments.forEach(comment => comment.remove());
    if (response) { responses.set(record.requestId, response); response.remove(); }
  }
  const shown = new Set<string>();
  const timelineRecords = records.map(record => ({ ...record,
    commentary: commentaries.get(record.requestId)?.map(comment => comment.dataset.chatTime!),
  }));
  for (const entry of chatTimeline(timelineRecords)) {
    const node = entry.part === 'steer' ? steers.get(entry.requestId)?.[entry.index!]
      : entry.part === 'commentary' ? commentaries.get(entry.requestId)?.[entry.index!]
      : (entry.part === 'user' ? users : responses).get(entry.requestId);
    if (!node) continue;
    node.classList.remove('hidden');
    container.appendChild(node);
    if (entry.part === 'assistant') shown.add(entry.requestId);
  }
  for (const [id, response] of responses) {
    if (shown.has(id)) continue;
    response.classList.add('hidden');
    container.appendChild(response);
  }
}

function syncOrchestratorUsageNotice(): void {
  const feed = document.getElementById('messageFeed');
  const detail = state.activeDetail;
  if (!feed || !detail) return;
  feed.querySelector('.orchestrator-usage-notice')?.remove();
  const notice = usageNotice(detail.snapshot.codex.lastError);
  // 이전 버전에서 직접 대화 오류가 메인 세션에 저장된 경우도 숨긴다.
  if (detail.requests.some(record => record.mode === 'direct_worker'
    && record.error && record.error === detail.snapshot.codex.lastError)) return;
  const latest = detail.requests.filter(record => record.mode !== 'direct_worker').at(-1);
  if (!notice || usageNotice(latest?.error) || structuredUsageLimit(latest?.finalText)) return;
  const message = document.createElement('div');
  message.className = 'assistant-error orchestrator-usage-notice';
  message.setAttribute('role', 'alert');
  setUsageAlert(message, detail.snapshot.codex.lastError);
  feed.appendChild(message);
}

function renderTurnMinimap(): void {
  const minimap = el<HTMLDivElement>('turnMinimap');
  clearChildren(minimap);
  const detail = state.activeDetail;
  const queuedIds = queuedRequestIds(detail?.requests ?? []);
  const codexRequests = detail ? detail.requests.filter(r => r.mode !== 'direct_worker' && !queuedIds.has(r.requestId)) : [];
  if (!detail || codexRequests.length < 2) {
    minimap.classList.add('hidden');
    return;
  }
  minimap.classList.remove('hidden');
  for (const req of codexRequests.slice(-24)) {
    const tick = document.createElement('button');
    tick.type = 'button';
    tick.className = 'minimap-tick';
    tick.title = req.prompt.slice(0, 60);
    tick.addEventListener('click', () => {
      const target = document.querySelector<HTMLElement>(`[data-request-group="${CSS.escape(req.requestId)}"]`);
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    minimap.appendChild(tick);
  }
}

function patchRequestThinkingSlot(requestId: string): void {
  const detail = state.activeDetail;
  if (!detail) return;
  const req = detail.requests.find(r => r.requestId === requestId);
  if (!req || req.mode === 'direct_worker') return;
  const existing = document.querySelector<HTMLElement>(`[data-request-thinking="${CSS.escape(requestId)}"]`);
  if (!existing || !existing.parentElement) return;
  existing.parentElement.replaceChild(buildThinkingBox(req), existing);
}

function patchRequestGroup(requestId: string): void {
  const detail = state.activeDetail;
  if (!detail) return;
  const req = detail.requests.find(r => r.requestId === requestId);
  if (!req || req.mode === 'direct_worker') return;
  const feed = el<HTMLDivElement>('messageFeed');
  const queuedIds = queuedRequestIds(detail.requests);
  if (queuedIds.has(req.requestId)) return;
  const scroller = el<HTMLElement>('conversationScroll');
  const wasNearBottom = isConversationNearBottom(scroller);
  const projectId = detail.snapshot.project.projectId;
  const workerById = new Map(detail.snapshot.workers.map(w => [w.workerId, w]));
  const nextEl = buildRequestGroupElement(req, projectId, workerById);
  feed.querySelectorAll('[data-chat-commentary="' + CSS.escape(requestId) + '"]').forEach(node => node.remove());
  feed.querySelectorAll('[data-chat-steer="' + CSS.escape(requestId) + '"]').forEach(node => node.remove());
  feed.querySelector('[data-chat-response="' + CSS.escape(requestId) + '"]')?.remove();
  const existing = feed.querySelector<HTMLElement>(`[data-request-group="${CSS.escape(requestId)}"]`);
  if (existing) {
    existing.replaceWith(nextEl);
  } else {
    const emptyCard = feed.querySelector('.welcome-placeholder');
    if (emptyCard) emptyCard.remove();
    feed.appendChild(nextEl);
    renderTurnMinimap();
  }
  const visible = detail.requests.filter(record => record.mode !== 'direct_worker' && !queuedIds.has(record.requestId));
  for (const starting of visible.filter(record => record.status === 'accepted')) {
    if (!feed.querySelector('[data-request-group="' + CSS.escape(starting.requestId) + '"]')) {
      feed.appendChild(buildRequestGroupElement(starting, projectId, workerById));
    }
  }
  arrangeChatTimeline(feed, visible);
  syncOrchestratorUsageNotice();
  if (wasNearBottom) scrollConversationToBottom(false);
  else updateScrollBottomBtn();
}

function renderMessages(): void {
  const feed = el<HTMLDivElement>('messageFeed');
  const scroller = el<HTMLElement>('conversationScroll');
  const loadOlderWrap = el<HTMLDivElement>('loadOlderWrap');
  const loadOlderBtn = el<HTMLButtonElement>('loadOlderBtn');
  const wasNearBottom = isConversationNearBottom(scroller);
  clearChildren(feed);
  const detail = state.activeDetail;
  if (!detail) return;

  if (detail.hasMoreRequests) {
    loadOlderWrap.classList.remove('hidden');
    const loadingOlder = state.loadingOlder.has(state.activeDetail!.snapshot.project.projectId);
    loadOlderBtn.disabled = loadingOlder;
    loadOlderBtn.textContent = loadingOlder
      ? t('불러오는 중...')
      : t('이전 대화 더 불러오기 ({loaded}/{total})', { loaded: detail.requests.length, total: detail.totalRequests });
  } else {
    loadOlderWrap.classList.add('hidden');
  }

  const queuedIds = queuedRequestIds(detail.requests);
  const codexRequests = detail.requests.filter(r => r.mode !== 'direct_worker' && !queuedIds.has(r.requestId));
  if (codexRequests.length === 0) {
    const placeholder = document.createElement('div');
    placeholder.className = 'empty-card welcome-placeholder';
    placeholder.style.margin = '48px auto 0';
    const title = document.createElement('h1');
    title.textContent = `${detail.snapshot.project.name}`;
    const desc = document.createElement('p');
    desc.textContent = t('아래 입력창에서 바로 Codex에게 지시하거나, 우측 워커를 펼쳐 직접 대화 및 로그 확인을 진행할 수 있습니다.');
    placeholder.append(title, desc);
    feed.appendChild(placeholder);
    syncOrchestratorUsageNotice();
    renderTurnMinimap();
    updateScrollBottomBtn();
    return;
  }

  const projectId = detail.snapshot.project.projectId;
  const workerById = new Map(detail.snapshot.workers.map(w => [w.workerId, w]));
  for (const req of codexRequests) {
    feed.appendChild(buildRequestGroupElement(req, projectId, workerById));
  }
  arrangeChatTimeline(feed, codexRequests);
  syncOrchestratorUsageNotice();
  renderTurnMinimap();
  if (wasNearBottom) scrollConversationToBottom(false);
  else updateScrollBottomBtn();
}

function extractTranscriptEntries(transcript: unknown): Array<{ label: string; time: string; text: string }> {
  const out: Array<{ label: string; time: string; text: string }> = [];
  const rawList = Array.isArray(transcript)
    ? transcript
    : (transcript && typeof transcript === 'object' && Array.isArray((transcript as Record<string, unknown>).exchanges))
      ? (transcript as Record<string, unknown>).exchanges as unknown[]
      : [];

  for (const item of rawList.slice(-8)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const ts = typeof obj.timestamp === 'string' ? shortTime(obj.timestamp) : '';
    const action = typeof obj.action === 'string' ? obj.action.trim() : '';
    const assistantText = typeof obj.assistant === 'string' ? obj.assistant.trim() : '';
    const tools = Array.isArray(obj.tools) ? obj.tools : [];
    const edits = Array.isArray(obj.edits) ? obj.edits : [];
    const errors = Array.isArray(obj.errors) ? obj.errors : [];

    for (const tool of tools.slice(0, 5)) {
      if (tool && typeof tool === 'object') {
        const toolInfo = tool as Record<string, unknown>;
        const tName = typeof toolInfo.name === 'string' ? toolInfo.name : 'tool';
        const tDetail = typeof toolInfo.input === 'string'
          ? toolInfo.input
          : (typeof toolInfo.command === 'string' ? toolInfo.command : (typeof toolInfo.output === 'string' ? toolInfo.output : ''));
        out.push({ label: t('도구 · {name}', { name: tName }), time: ts, text: (tDetail || tName).slice(0, 200) });
      }
    }
    if (edits.length > 0) {
      const files = edits
        .map(e => (e && typeof e === 'object' && typeof (e as Record<string, unknown>).file === 'string') ? String((e as Record<string, unknown>).file) : '')
        .filter(Boolean);
      if (files.length > 0) out.push({ label: t('파일 수정'), time: ts, text: files.join(', ') });
    }
    if (errors.length > 0) out.push({ label: t('오류'), time: ts, text: errors.map(String).join('\n').slice(0, 200) });
    const body = action || assistantText;
    if (body) out.push({ label: t('워커 생각·응답'), time: ts, text: body.slice(0, 280) });
  }
  return out;
}

function extractTranscriptReports(transcript: unknown): Array<{ prompt: string; report: string; time: string }> {
  const out: Array<{ prompt: string; report: string; time: string }> = [];
  const rawList = Array.isArray(transcript)
    ? transcript
    : (transcript && typeof transcript === 'object' && Array.isArray((transcript as Record<string, unknown>).exchanges))
      ? (transcript as Record<string, unknown>).exchanges as unknown[]
      : [];

  for (const item of rawList.slice(-6)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const ts = typeof obj.timestamp === 'string' ? shortTime(obj.timestamp) : '';
    const userPrompt = typeof obj.user === 'string'
      ? obj.user.trim()
      : (typeof obj.prompt === 'string' ? obj.prompt.trim() : '');
    const assistantText = typeof obj.assistant === 'string' ? obj.assistant.trim() : '';
    const action = typeof obj.action === 'string' ? obj.action.trim() : '';
    const report = assistantText || action;
    if (!report) continue;
    out.push({ prompt: userPrompt, report, time: ts });
  }
  return out;
}

interface WorkerReportItem {
  id: string;
  sender: 'codex' | 'user' | 'unknown';
  status: string;
  time: string;
  prompt: string;
  attachments?: ChatAttachment[];
  report: string | null;
  requestEventId: number | null;
  replyEventId: number | null;
  sortKey: number;
  responseSortKey: number;
}

function collectWorkerReports(projectId: string, workerId: string): WorkerReportItem[] {
  const detail = state.activeDetail;
  const items: WorkerReportItem[] = [];
  if (detail && detail.snapshot.project.projectId === projectId) {
    const reqById = new Map(detail.requests.map(r => [r.requestId, r]));
    const delegationByReqId = new Map<string, DelegationRecord>();
    for (const del of detail.delegations) {
      if (del.workerId === workerId) delegationByReqId.set(del.requestId, del);
    }

    for (const del of detail.delegations) {
      if (del.workerId !== workerId) continue;
      const parentReq = reqById.get(del.requestId);
      if (parentReq?.mode === 'direct_worker') continue;
      const ts = parentReq?.updatedAt ?? parentReq?.createdAt ?? '';
      items.push({
        id: `del:${del.delegationId}`,
        sender: 'codex',
        status: del.status === 'replied' || del.status === 'reviewed'
          ? 'completed'
          : (del.status === 'sent' ? 'working' : del.status),
        time: ts ? shortTime(ts) : '',
        prompt: del.prompt,
        report: del.replyText ?? del.summaryText ?? null,
        requestEventId: del.requestEventId,
        replyEventId: del.replyEventId,
        sortKey: (parentReq?.createdAt ? Date.parse(parentReq.createdAt) : 0) + del.round * 10,
        responseSortKey: Date.parse(del.updatedAt ?? del.createdAt ?? parentReq?.updatedAt ?? '') || 0,
      });
    }

    for (const req of detail.requests) {
      if (req.mode !== 'direct_worker' || req.targetWorkerId !== workerId) continue;
      const linkedDel = delegationByReqId.get(req.requestId);
      items.push({
        id: `req:${req.requestId}`,
        sender: 'user',
        status: req.status,
        time: shortTime(req.updatedAt || req.createdAt),
        prompt: req.prompt,
        attachments: req.attachments,
        report: req.finalText ?? (req.status === 'cancelled' ? null : req.error) ?? null,
        requestEventId: linkedDel?.requestEventId ?? null,
        replyEventId: linkedDel?.replyEventId ?? null,
        sortKey: Date.parse(req.createdAt) || 0,
        responseSortKey: Date.parse(req.updatedAt) || 0,
      });
    }
  }

  if (items.length > 0) {
    items.sort((a, b) => a.sortKey - b.sortKey);
    return items.slice(-20);
  }

  // 앱 이력이 아직 없으면 transcript의 최근 대화를 같은 채팅 흐름으로 표시
  const logs = state.workerLogs.get(`${projectId}:${workerId}`);
  const fromTranscript = extractTranscriptReports(logs?.transcript);
  return fromTranscript.map((entry, idx) => ({
    id: `tr:${idx}`,
    sender: 'unknown',
    status: 'completed',
    time: entry.time,
    prompt: entry.prompt,
    report: entry.report,
    requestEventId: null,
    replyEventId: null,
    sortKey: idx,
    responseSortKey: idx,
  }));
}

function filterWorkerStepsForTurn(
  logs: WorkerLogsState | undefined,
  item?: Pick<WorkerReportItem, 'requestEventId' | 'replyEventId'>,
): ProgressLogEntry[] {
  const all = logs?.progress ?? [];
  if (!item || item.requestEventId === null) {
    return all.slice(-30);
  }
  const minId = item.requestEventId;
  const maxId = item.replyEventId;
  const scoped = all.filter(entry =>
    typeof entry.eventId === 'number'
    && entry.eventId >= minId
    && (maxId === null || entry.eventId <= maxId),
  );
  return scoped.length > 0 ? scoped : all.slice(-20);
}

function buildWorkerInternalLogPanel(
  projectId: string,
  workerId: string,
  logKey: string,
  logs: WorkerLogsState | undefined,
  turnScope?: Pick<WorkerReportItem, 'requestEventId' | 'replyEventId'>,
): HTMLElement {
  const panel = document.createElement('div');
  panel.className = 'thinking-log-panel worker-inline-log-panel';

  if (!logs || logs.loading) {
    const loading = document.createElement('div');
    loading.className = 'muted-text';
    loading.style.fontSize = '11.5px';
    loading.textContent = t('도구·명령·파일 변경 로그 불러오는 중...');
    panel.appendChild(loading);
    return panel;
  }

  if (logs.error) {
    const err = document.createElement('div');
    err.className = 'error-text';
    err.textContent = logs.error;
    panel.appendChild(err);
    return panel;
  }

  // 오케스트레이터와 동일한 Codex Desktop 스타일 타임라인 (탐색 그룹핑 · 명령 출력 접힘 · 파일 Diff 연동)
  const steps = filterWorkerStepsForTurn(logs, turnScope);
  const transcriptEntries = extractTranscriptEntries(logs.transcript);

  if (steps.length > 0) {
    const timeline = buildCodexTimelinePanel(steps, `wrk:${logKey}`, {
      projectId,
      isActive: false,
      onRerender: () => { patchWorkerLogSlot(projectId, workerId, false); },
    });
    while (timeline.firstChild) {
      panel.appendChild(timeline.firstChild);
    }
  } else if (transcriptEntries.length > 0) {
    for (const t of transcriptEntries) {
      const row = document.createElement('div');
      row.className = 'thinking-log-row';
      const rowMeta = document.createElement('div');
      rowMeta.className = 'thinking-log-meta';
      const lbl = document.createElement('span');
      lbl.textContent = t.label;
      const tm = document.createElement('span');
      tm.textContent = t.time;
      rowMeta.append(lbl, tm);
      const sum = document.createElement('div');
      sum.className = 'thinking-log-summary';
      sum.textContent = t.text;
      row.append(rowMeta, sum);
      panel.appendChild(row);
    }
  } else {
    const empty = document.createElement('div');
    empty.className = 'muted-text';
    empty.style.fontSize = '11.5px';
    empty.textContent = t('기록된 도구 호출 · 명령어 · 파일 변경 로그가 없습니다.');
    panel.appendChild(empty);
  }

  // 조용한 하단 유틸리티 (새로고침 + 필요할 때만 펼쳐보는 원본 터미널)
  const showRawTerm = state.workerLogTabs.get(logKey) === 'terminal';
  const toolsFoot = document.createElement('div');
  toolsFoot.className = 'worker-log-foot';

  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'footer-icon-btn';
  refreshBtn.textContent = t('새로고침');
  refreshBtn.addEventListener('click', () => { void fetchWorkerLogs(projectId, workerId); });
  toolsFoot.appendChild(refreshBtn);

  if (logs.terminal && logs.terminal.lines.length > 0) {
    const rawBtn = document.createElement('button');
    rawBtn.type = 'button';
    rawBtn.className = 'footer-icon-btn';
    rawBtn.textContent = showRawTerm ? t('원본 터미널 숨기기 ▴') : t('원본 터미널 보기 ▾');
    rawBtn.addEventListener('click', () => {
      state.workerLogTabs.set(logKey, showRawTerm ? 'events' : 'terminal');
      patchWorkerLogSlot(projectId, workerId, false);
    });
    toolsFoot.appendChild(rawBtn);
  }
  panel.appendChild(toolsFoot);

  if (showRawTerm && logs.terminal && logs.terminal.lines.length > 0) {
    const termBox = document.createElement('pre');
    termBox.className = 'worker-terminal-box';
    termBox.textContent = logs.terminal.lines.join('\n');
    panel.appendChild(termBox);
    window.requestAnimationFrame(() => {
      termBox.scrollTop = termBox.scrollHeight;
    });
  }

  return panel;
}

function populateWorkerReportAndLogs(
  slot: HTMLElement,
  projectId: string,
  workerId: string,
  autoScroll = true,
): void {
  const prevThread = slot.querySelector<HTMLElement>('.worker-chat-thread');
  const prevScrollTop = prevThread?.scrollTop ?? 0;
  const wasNearBottom = !prevThread || (prevThread.scrollHeight - prevThread.scrollTop - prevThread.clientHeight < 64);

  clearChildren(slot);
  const key = `${projectId}:${workerId}`;
  const logs = state.workerLogs.get(key);
  const worker = state.activeDetail?.snapshot.project.projectId === projectId
    ? state.activeDetail.snapshot.workers.find(w => w.workerId === workerId)
    : undefined;
  const latestProgress = state.workerLatestProgress.get(key) ?? logs?.progress.at(-1);
  const isWorking = worker?.status === 'working';

  const toggleInlineLog = (logKey: string) => {
    if (state.expandedWorkerInternalLogs.has(logKey)) {
      state.expandedWorkerInternalLogs.delete(logKey);
    } else {
      state.expandedWorkerInternalLogs.add(logKey);
      if (!logs || logs.loadedAt === null) {
        void fetchWorkerLogs(projectId, workerId);
      }
    }
    patchWorkerLogSlot(projectId, workerId, false);
  };

  // 1. 승인 대기 상태이면 최상단에 즉시 승인/거절 배너 노출
  if (logs?.terminal?.blocked) {
    const approvalRequest = state.activeDetail?.snapshot.project.projectId === projectId
      ? state.activeDetail.requests.findLast(req => req.status === 'waiting_approval' && req.pendingApproval?.workerId === workerId)
      : undefined;
    const approval = approvalRequest?.pendingApproval;
    const isSubmittingInput = approvalRequest && approval
      ? state.submittingApprovals.has(`${projectId}:${approvalRequest.requestId}:${approval.approvalId ?? ''}`)
      : state.submittingWorkerInputs.has(key);
    const blockedBar = document.createElement('div');
    blockedBar.className = 'worker-blocked-bar';
    const bTxt = document.createElement('div');
    bTxt.className = 'worker-blocked-text';
    bTxt.textContent = t('워커가 명령 승인 대기 중입니다');
    const bActs = document.createElement('div');
    bActs.className = 'worker-blocked-actions';
    const appBtn = document.createElement('button');
    appBtn.type = 'button';
    appBtn.className = 'btn btn-primary btn-xs';
    appBtn.textContent = t('승인 (Enter)');
    appBtn.disabled = isSubmittingInput;
    const denyBtn = document.createElement('button');
    denyBtn.type = 'button';
    denyBtn.className = 'btn btn-outline btn-xs';
    denyBtn.textContent = t('거절 (Esc)');
    denyBtn.disabled = isSubmittingInput;
    const submitInput = (decision: 'approve' | 'deny') => {
      if (approvalRequest && approval) {
        void handleResolveApproval(projectId, approvalRequest.requestId, decision, approval, [appBtn, denyBtn]);
      } else {
        void handleWorkerTerminalInput(projectId, workerId, decision, [appBtn, denyBtn]);
      }
    };
    appBtn.addEventListener('click', () => { submitInput('approve'); });
    denyBtn.addEventListener('click', () => { submitInput('deny'); });
    bActs.append(appBtn, denyBtn);
    blockedBar.append(bTxt, bActs);
    slot.appendChild(blockedBar);
  }

  // 2. Codex 대화 세션과 동일한 채팅 흐름 (오른쪽 수신 말풍선 ↔ 왼쪽 워커 응답 + 그 자리에서 바로 펼쳐지는 내부 로그)
  const reports = collectWorkerReports(projectId, workerId);
  const thread = document.createElement('div');
  thread.className = 'worker-chat-thread';

  if (reports.length === 0) {
    const emptyWrap = document.createElement('div');
    emptyWrap.className = 'worker-reply-wrap';

    const empty = document.createElement('div');
    empty.className = 'worker-thread-empty';
    if (isWorking) {
      const dot = document.createElement('span');
      dot.className = 'thinking-dot active';
      const txt = document.createElement('span');
      txt.textContent = latestProgress?.summary ? t('작업 중 · {summary}', { summary: latestProgress.summary }) : t('작업을 진행하고 있습니다...');
      empty.append(dot, txt);
    } else if (worker?.status === 'ready') {
      empty.textContent = t('작동 중 · Codex가 위임하거나 직접 메시지를 보내면 대화가 여기에 표시됩니다.');
    } else if (worker?.status === 'starting') {
      empty.textContent = t('워커를 시작하는 중입니다...');
    } else {
      empty.textContent = t('대화 기록이 없습니다.');
    }
    emptyWrap.appendChild(empty);

    // 대화가 아직 없을 때도 내부 로그 화살표를 누르면 그 자리에서 바로 펼쳐짐
    const emptyLogKey = `${key}:empty`;
    const isEmptyLogOpen = state.expandedWorkerInternalLogs.has(emptyLogKey);
    const emptyToggle = document.createElement('button');
    emptyToggle.type = 'button';
    emptyToggle.className = 'worker-work-toggle';
    emptyToggle.setAttribute('aria-expanded', String(isEmptyLogOpen));
    emptyToggle.textContent = isEmptyLogOpen ? t('내부 로그 ▾') : t('내부 로그 ›');
    emptyToggle.addEventListener('click', () => toggleInlineLog(emptyLogKey));
    emptyWrap.appendChild(emptyToggle);

    if (isEmptyLogOpen) {
      emptyWrap.appendChild(buildWorkerInternalLogPanel(projectId, workerId, emptyLogKey, logs));
    }

    thread.appendChild(emptyWrap);
  } else {
    for (let idx = 0; idx < reports.length; idx++) {
      const item = reports[idx]!;
      const isLast = idx === reports.length - 1;
      const limitNotice = item.status !== 'completed' ? usageNotice(item.report, worker) : structuredUsageLimit(item.report) ? usageNotice(item.report, worker) : null;
      const isPending = !limitNotice && (item.status === 'working' || item.status === 'worker_working' || item.status === 'accepted');

      const turnGroup = document.createElement('div');
      turnGroup.className = 'worker-turn-group';
      turnGroup.dataset.chatUser = item.id;

      // 오른쪽 수신 메시지 말풍선 (Codex가 보냄 / 직접 지시)
      if (item.prompt || item.attachments?.length) {
        const incomingWrap = document.createElement('div');
        incomingWrap.className = 'worker-incoming-wrap';

        if (item.sender === 'codex') {
          const origin = document.createElement('div');
          origin.className = 'worker-incoming-origin';
          origin.textContent = t('↗ Codex가 보냄');
          incomingWrap.appendChild(origin);
        }

        const bubble = document.createElement('div');
        bubble.className = 'worker-incoming-bubble';
        const promptKey = `${key}:${item.id}`;
        const isLong = item.prompt.length > 130 || item.prompt.split('\n').length > 3;
        const isPromptOpen = state.expandedWorkerPrompts.has(promptKey);

        const promptText = document.createElement('div');
        promptText.className = `worker-incoming-text${isLong && !isPromptOpen ? ' is-clamped' : ''}`;
        promptText.textContent = item.prompt;
        bubble.appendChild(promptText);
        if (item.attachments?.length) bubble.appendChild(renderMessageAttachments(item.attachments, state.config, projectId));

        if (isLong) {
          const moreBtn = document.createElement('button');
          moreBtn.type = 'button';
          moreBtn.className = 'worker-more-btn';
          moreBtn.textContent = isPromptOpen ? t('접기 ▴') : t('더 보기 ▾');
          moreBtn.addEventListener('click', () => {
            if (state.expandedWorkerPrompts.has(promptKey)) state.expandedWorkerPrompts.delete(promptKey);
            else state.expandedWorkerPrompts.add(promptKey);
            patchWorkerLogSlot(projectId, workerId, false);
          });
          bubble.appendChild(moreBtn);
        }

        incomingWrap.appendChild(bubble);

        const incomingActions = document.createElement('div');
        incomingActions.className = 'user-bubble-actions worker-incoming-actions';
        if (item.time) {
          const tSpan = document.createElement('span');
          tSpan.className = 'user-bubble-time';
          tSpan.textContent = item.time;
          incomingActions.appendChild(tSpan);
        }
        incomingActions.appendChild(createCopyIconButton(item.prompt, t('메시지 복사')));
        incomingWrap.appendChild(incomingActions);
        turnGroup.appendChild(incomingWrap);
      }

      // 왼쪽 워커 응답 영역 (Codex처럼 플랫한 본문 + 클릭 시 그 자리에서 쫘르륵 펼쳐지는 내부 로그)
      const replyWrap = document.createElement('div');
      replyWrap.className = 'worker-reply-wrap';

      const turnLogKey = `${key}:${item.id}`;
      const isTurnLogOpen = state.expandedWorkerInternalLogs.has(turnLogKey);
      const workToggle = document.createElement('button');
      workToggle.type = 'button';
      workToggle.className = 'worker-work-toggle';
      workToggle.setAttribute('aria-expanded', String(isTurnLogOpen));
      workToggle.addEventListener('click', () => toggleInlineLog(turnLogKey));

      const turnStepsCount = filterWorkerStepsForTurn(logs, item).length;
      const arrow = isTurnLogOpen ? '▾' : '›';
      if (!limitNotice && (isPending || (isLast && isWorking))) {
        const dot = document.createElement('span');
        dot.className = 'thinking-dot active';
        const lbl = document.createElement('span');
        lbl.textContent = latestProgress?.summary
          ? `${t('작업 중 · {summary}', { summary: latestProgress.summary })} ${arrow}`
          : `${t('작업 중...')} ${arrow}`;
        workToggle.append(dot, lbl);
      } else {
        const lbl = document.createElement('span');
        const stepBadge = turnStepsCount > 0 ? ` (${t('{count}단계', { count: turnStepsCount })})` : '';
        lbl.textContent = item.status === 'completed' && !limitNotice
          ? `${t('작업 완료')}${stepBadge} ${arrow}`
          : `${statusLabel(limitNotice ? 'failed' : item.status)}${stepBadge} ${arrow}`;
        workToggle.appendChild(lbl);
      }
      if (item.report) {
        const mdWrap = document.createElement('div');
        mdWrap.className = 'worker-report-md';
        if (limitNotice) {
          mdWrap.classList.add('assistant-error');
          mdWrap.setAttribute('role', 'alert');
          setUsageAlert(mdWrap, item.report, worker);
        } else {
          mdWrap.appendChild(renderMarkdownSafe(item.report));
        }
        replyWrap.appendChild(mdWrap);

        const foot = document.createElement('div');
        foot.className = 'worker-reply-footer';
        foot.appendChild(createCopyIconButton(limitNotice ?? item.report, t('응답 복사')));
        if (item.time) {
          const tm = document.createElement('span');
          tm.textContent = item.time;
          foot.appendChild(tm);
        }
        replyWrap.appendChild(foot);
      } else if (!isPending) {
        const note = document.createElement('div');
        note.className = 'muted-text';
        note.style.fontSize = '12px';
        note.textContent = statusLabel(limitNotice ? 'failed' : item.status);
        replyWrap.appendChild(note);
      }

      const replyFooter = replyWrap.querySelector(':scope > .worker-reply-footer');
      replyWrap.insertBefore(workToggle, replyFooter);
      if (isTurnLogOpen) {
        replyWrap.insertBefore(buildWorkerInternalLogPanel(projectId, workerId, turnLogKey, logs, item), replyFooter);
      }
      turnGroup.appendChild(replyWrap);
      replyWrap.dataset.chatResponse = item.id;
      thread.appendChild(turnGroup);
    }
    arrangeChatTimeline(thread, reports.map(item => ({
      requestId: item.id, status: item.status, createdAt: item.sortKey, updatedAt: item.responseSortKey,
    })));
  }

  const lastReport = reports.at(-1);
  const reportHasUsageError = lastReport && (lastReport.status !== 'completed' ? usageNotice(lastReport.report) : structuredUsageLimit(lastReport.report));
  if (usageNotice(worker?.lastError) && !reportHasUsageError) {
    const notice = document.createElement('div');
    notice.className = 'assistant-error';
    notice.setAttribute('role', 'alert');
    setUsageAlert(notice, worker?.lastError, worker);
    thread.appendChild(notice);
  }
  slot.appendChild(thread);
  if (autoScroll && wasNearBottom) {
    thread.scrollTop = thread.scrollHeight;
  } else {
    thread.scrollTop = prevScrollTop;
  }
}

async function fetchWorkerLogs(projectId: string, workerId: string, silent = false): Promise<void> {
  const key = `${projectId}:${workerId}`;
  const reqSeq = (state.workerLogSeq.get(key) ?? 0) + 1;
  state.workerLogSeq.set(key, reqSeq);
  const capture = { reqSeq, progress: [] as ProgressLogEntry[] };
  state.workerLogCaptures.set(key, capture);
  const existing = state.workerLogs.get(key);
  if (!silent || !existing?.loadedAt) {
    state.workerLogs.set(key, {
      progress: existing?.progress ?? [],
      transcript: existing?.transcript ?? [],
      terminal: existing?.terminal ?? null,
      loading: true,
      error: null,
      loadedAt: existing?.loadedAt ?? null,
    });
    patchWorkerLogSlot(projectId, workerId);
  }
  try {
    const data = await api<{
      progress: ProgressLogEntry[];
      transcript: unknown;
      terminal: WorkerTerminalSnapshot | null;
    }>(`/api/projects/${encodeURIComponent(projectId)}/workers/${encodeURIComponent(workerId)}/logs?last=8`);
    if (state.workerLogCaptures.get(key)?.reqSeq === reqSeq) {
      state.workerLogCaptures.delete(key);
    }
    if (state.workerLogSeq.get(key) !== reqSeq) return;
    const mergedProgress = mergeSnapshotAndLiveProgress(data.progress ?? [], capture.progress, 120, 'worker');
    state.workerLogs.set(key, {
      progress: mergedProgress,
      transcript: data.transcript ?? [],
      terminal: data.terminal ?? null,
      loading: false,
      error: null,
      loadedAt: Date.now(),
    });
    const latestEntry = mergedProgress.at(-1);
    if (latestEntry) {
      state.workerLatestProgress.set(key, latestEntry);
    }
  } catch (error) {
    if (state.workerLogCaptures.get(key)?.reqSeq === reqSeq) {
      state.workerLogCaptures.delete(key);
    }
    if (state.workerLogSeq.get(key) !== reqSeq) return;
    if (silent && existing?.loadedAt) return;
    state.workerLogs.set(key, {
      progress: existing?.progress ?? [],
      transcript: existing?.transcript ?? [],
      terminal: existing?.terminal ?? null,
      loading: false,
      error: error instanceof Error ? error.message : String(error),
      loadedAt: Date.now(),
    });
  }
  patchWorkerLiveSlot(projectId, workerId);
  patchWorkerLogSlot(projectId, workerId);
  if (state.selectedProjectId === projectId && state.activeDetail) {
    for (const del of state.activeDetail.delegations) {
      if (del.workerId === workerId) {
        patchRequestGroup(del.requestId);
      }
    }
  }
}

function patchWorkerLiveSlot(projectId: string, workerId: string): void {
  if (state.selectedProjectId !== projectId) return;
  const key = `${projectId}:${workerId}`;
  const latest = state.workerLatestProgress.get(key);
  const slot = document.querySelector<HTMLElement>(`[data-worker-live-slot="${CSS.escape(workerId)}"]`);
  if (!slot) return;
  if (!latest) {
    slot.classList.add('hidden');
    return;
  }
  slot.classList.remove('hidden');
  const txt = slot.querySelector<HTMLElement>('.worker-live-text');
  if (txt) txt.textContent = latest.summary;
}

function patchWorkerLogSlot(projectId: string, workerId: string, autoScroll = true): void {
  if (state.selectedProjectId !== projectId) return;
  const slot = document.querySelector<HTMLElement>(`[data-worker-log-list="${CSS.escape(workerId)}"]`);
  if (!slot) return;
  populateWorkerReportAndLogs(slot, projectId, workerId, autoScroll);
}

function getCurrentWorkerRecord(projectId: string, workerId: string): WorkerRecord | undefined {
  if (state.activeDetail?.snapshot.project.projectId !== projectId) return undefined;
  return state.activeDetail.snapshot.workers.find(w => w.workerId === workerId);
}

function workerActionState(status: string): 'running' | 'starting' | 'stopped' {
  if (status === 'ready' || status === 'working' || status === 'needs_attention') return 'running';
  if (status === 'starting') return 'starting';
  return 'stopped';
}

function openWorkerModelPickerFor(projectId: string, worker: WorkerRecord, anchorEl: HTMLElement): void {
  const engine = getWorkerEngine(worker);
  openModelEffortPopover({
    anchor: anchorEl,
    source: engine,
    currentModel: worker.model,
    currentEffort: worker.reasoningEffort,
    preferAbove: false,
    onChange: next => {
      const latest = getCurrentWorkerRecord(projectId, worker.workerId) ?? worker;
      void handleUpdateWorkerSettings(projectId, worker.workerId, {
        model: next.model,
        reasoningEffort: next.effort,
        permissionMode: latest.permissionMode,
      });
    },
  });
}

function buildWorkerBodyElement(_projectId: string, worker: WorkerRecord): HTMLElement {
  const body = document.createElement('div');
  body.className = 'worker-body';
  body.dataset.role = 'worker-body';

  const err = document.createElement('div');
  err.className = 'error-text hidden';
  err.dataset.role = 'worker-error';
  body.appendChild(err);

  const actions = document.createElement('div');
  actions.className = 'worker-actions';
  actions.dataset.role = 'worker-actions';
  body.appendChild(actions);

  const reportAndLogsSlot = document.createElement('div');
  reportAndLogsSlot.className = 'worker-report-slot';
  reportAndLogsSlot.dataset.workerLogList = worker.workerId;
  body.appendChild(reportAndLogsSlot);

  return body;
}

function buildWorkerCardElement(projectId: string, worker: WorkerRecord): HTMLElement {
  const workerKey = `${projectId}:${worker.workerId}`;
  const card = document.createElement('div');
  card.className = 'worker-card';
  card.dataset.workerCard = worker.workerId;
  card.dataset.projectId = projectId;

  const headerBtn = document.createElement('div');
  headerBtn.setAttribute('role', 'button');
  headerBtn.tabIndex = 0;
  headerBtn.className = 'worker-card-header';
  headerBtn.dataset.role = 'worker-header';

  const toggleExpand = () => {
    const wasExpanded = state.expandedWorkers.has(workerKey);
    if (wasExpanded) {
      state.expandedWorkers.delete(workerKey);
      patchWorkerCard(projectId, worker.workerId, false);
    } else {
      state.expandedWorkers.add(workerKey);
      patchWorkerCard(projectId, worker.workerId, true);
      void fetchWorkerLogs(projectId, worker.workerId);
    }
  };
  headerBtn.addEventListener('click', toggleExpand);
  headerBtn.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      toggleExpand();
    }
  });

  const top = document.createElement('div');
  top.className = 'worker-card-top';
  const nameWrap = document.createElement('div');
  nameWrap.className = 'worker-name-wrap';
  const dot = document.createElement('span');
  dot.tabIndex = 0;
  dot.dataset.role = 'worker-dot';
  attachWorkerLedHover(dot);
  const nameText = document.createElement('span');
  nameText.className = 'truncate';
  nameText.dataset.role = 'worker-name';
  const renameBtn = document.createElement('button');
  renameBtn.type = 'button';
  renameBtn.className = 'rename-icon-btn';
  renameBtn.dataset.role = 'worker-rename-btn';
  renameBtn.title = t('워커 이름 바꾸기');
  renameBtn.setAttribute('aria-label', t('워커 이름 바꾸기'));
  renameBtn.appendChild(createEditIconSvg());
  renameBtn.addEventListener('click', event => {
    event.stopPropagation();
    const current = getCurrentWorkerRecord(projectId, worker.workerId) ?? worker;
    openRenameModal({ kind: 'worker', projectId, workerId: current.workerId, initialName: current.name });
  });
  nameWrap.append(dot, nameText, renameBtn);
  if (worker.isDefault) {
    const def = document.createElement('span');
    def.className = 'chip';
    def.textContent = t('기본');
    nameWrap.appendChild(def);
  }
  const engineChip = document.createElement('span');
  engineChip.className = 'worker-engine-chip';
  engineChip.dataset.role = 'worker-engine-chip';
  nameWrap.appendChild(engineChip);

  const rightWrap = document.createElement('div');
  rightWrap.className = 'worker-card-right';
  const chevron = document.createElement('span');
  chevron.className = 'worker-chevron';
  chevron.textContent = '▾';
  rightWrap.append(chevron);
  top.append(nameWrap, rightWrap);

  const compactSub = document.createElement('div');
  compactSub.className = 'worker-compact-sub';
  const modelSummaryBtn = document.createElement('button');
  modelSummaryBtn.type = 'button';
  modelSummaryBtn.className = 'worker-sub-picker';
  modelSummaryBtn.dataset.role = 'worker-model-btn';
  modelSummaryBtn.title = t('클릭하여 워커 모델·추론 강도 변경');
  modelSummaryBtn.addEventListener('click', event => {
    event.stopPropagation();
    const current = getCurrentWorkerRecord(projectId, worker.workerId);
    if (!current) return;
    openWorkerModelPickerFor(projectId, current, modelSummaryBtn);
  });
  const permBadge = document.createElement('button');
  permBadge.type = 'button';
  permBadge.className = 'worker-sub-picker';
  permBadge.dataset.role = 'worker-perm-badge';
  permBadge.title = t('클릭하여 워커 권한 수준 변경');
  permBadge.addEventListener('click', event => {
    event.stopPropagation();
    const current = getCurrentWorkerRecord(projectId, worker.workerId);
    if (!current) return;
    openOptionPopover({
      anchor: permBadge,
      title: t('워커 권한 수준'),
      options: workerPermissionOptions(getWorkerEngine(current)),
      currentValue: current.permissionMode,
      preferAbove: false,
      onSelect: nextPerm => {
        const latest = getCurrentWorkerRecord(projectId, worker.workerId) ?? current;
        void handleUpdateWorkerSettings(projectId, worker.workerId, {
          model: latest.model,
          reasoningEffort: latest.reasoningEffort,
          permissionMode: nextPerm as WorkerRecord['permissionMode'],
        }, true);
      },
    });
  });
  compactSub.append(modelSummaryBtn, permBadge);

  const liveLine = document.createElement('div');
  liveLine.className = 'worker-live-line hidden';
  liveLine.dataset.workerLiveSlot = worker.workerId;
  const liveTxt = document.createElement('span');
  liveTxt.className = 'truncate worker-live-text';
  liveLine.append(liveTxt);

  headerBtn.append(top, compactSub, liveLine);
  card.appendChild(headerBtn);
  return card;
}

function patchWorkerCardElement(
  card: HTMLElement,
  projectId: string,
  worker: WorkerRecord,
  refreshLogsSlot = false,
): void {
  const workerKey = `${projectId}:${worker.workerId}`;
  const isExpanded = state.expandedWorkers.has(workerKey);
  const latestProgress = state.workerLatestProgress.get(workerKey);
  const workerEngine = getWorkerEngine(worker);
  const workerCatalog = catalogForEngine(workerEngine);
  const modelLabelText = `${shortModelLabel(worker.model, workerCatalog)} · ${effortDisplay(worker.reasoningEffort, workerCatalog, worker.model)} ▾`;
  const permShort = t(PERMISSION_SHORT_LABELS[worker.permissionMode] ?? worker.permissionMode);

  card.classList.toggle('expanded', isExpanded);
  const headerBtn = card.querySelector<HTMLElement>('[data-role="worker-header"]');
  if (headerBtn) headerBtn.setAttribute('aria-expanded', String(isExpanded));

  const dot = card.querySelector<HTMLElement>('[data-role="worker-dot"]');
  if (dot) syncWorkerLedElement(dot, worker.status);

  const nameText = card.querySelector<HTMLElement>('[data-role="worker-name"]');
  if (nameText && nameText.textContent !== worker.name) nameText.textContent = worker.name;

  const engineChip = card.querySelector<HTMLElement>('[data-role="worker-engine-chip"]');
  const nextEngineBadge = engineShortBadge(workerEngine);
  if (engineChip && engineChip.textContent !== nextEngineBadge) engineChip.textContent = nextEngineBadge;

  const modelBtn = card.querySelector<HTMLElement>('[data-role="worker-model-btn"]');
  if (modelBtn && modelBtn.textContent !== modelLabelText) modelBtn.textContent = modelLabelText;

  const permBadge = card.querySelector<HTMLElement>('[data-role="worker-perm-badge"]');
  const permState = worker.permissionPending ? t('적용 대기') : worker.permissionConfirmationRequired ? t('권한 확인 필요')
    : worker.aiEngine === 'agy' && worker.permissionMode === 'ask' ? t('묻기 (미지원)') : permShort;
  const permBadgeText = `${permState} ▾`;
  if (permBadge && permBadge.textContent !== permBadgeText) permBadge.textContent = permBadgeText;

  const liveLine = card.querySelector<HTMLElement>(`[data-worker-live-slot="${CSS.escape(worker.workerId)}"]`);
  if (liveLine) {
    const showLive = Boolean(latestProgress && worker.status === 'working');
    liveLine.classList.toggle('hidden', !showLive);
    if (showLive && latestProgress) {
      const txt = liveLine.querySelector<HTMLElement>('.worker-live-text');
      if (txt && txt.textContent !== latestProgress.summary) txt.textContent = latestProgress.summary;
    }
  }

  let body = card.querySelector<HTMLElement>('[data-role="worker-body"]');
  if (!isExpanded) {
    if (body) body.remove();
    return;
  }

  let newlyMountedBody = false;
  if (!body) {
    body = buildWorkerBodyElement(projectId, worker);
    card.appendChild(body);
    newlyMountedBody = true;
  }

  const errEl = body.querySelector<HTMLElement>('[data-role="worker-error"]');
  if (errEl) {
    if (worker.lastError && !usageNotice(worker.lastError)) {
      errEl.textContent = worker.lastError;
      errEl.classList.remove('hidden');
    } else {
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }
  }

  const actions = body.querySelector<HTMLElement>('[data-role="worker-actions"]');
  const nextActState = workerActionState(worker.status);
  if (actions && actions.dataset.actionState !== nextActState) {
    actions.dataset.actionState = nextActState;
    clearChildren(actions);
    if (nextActState === 'running') {
      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.className = 'btn btn-subtle btn-xs';
      stopBtn.textContent = t('정지');
      stopBtn.addEventListener('click', () => { void runWorkerAction(projectId, worker.workerId, 'stop'); });
      actions.append(stopBtn);
    } else if (nextActState === 'starting') {
      const startingBtn = document.createElement('button');
      startingBtn.type = 'button';
      startingBtn.className = 'btn btn-outline btn-xs';
      startingBtn.textContent = t('시작 중');
      startingBtn.disabled = true;
      actions.appendChild(startingBtn);
    } else {
      const startBtn = document.createElement('button');
      startBtn.type = 'button';
      startBtn.className = 'btn btn-outline btn-xs';
      startBtn.textContent = t('시작');
      startBtn.addEventListener('click', () => { void runWorkerAction(projectId, worker.workerId, 'start'); });
      actions.appendChild(startBtn);
    }
  }

  if (newlyMountedBody || refreshLogsSlot) {
    const slot = body.querySelector<HTMLElement>(`[data-worker-log-list="${CSS.escape(worker.workerId)}"]`);
    if (slot) populateWorkerReportAndLogs(slot, projectId, worker.workerId, newlyMountedBody);
  }
}

function patchWorkerCard(projectId: string, workerId: string, refreshLogsSlot = false): void {
  const worker = getCurrentWorkerRecord(projectId, workerId);
  if (!worker) return;
  const workerList = el<HTMLDivElement>('workerList');
  const existing = workerList.querySelector<HTMLElement>(`[data-worker-card="${CSS.escape(workerId)}"]`);
  if (!existing || existing.dataset.projectId !== projectId) {
    renderWorkersPanel();
    return;
  }
  patchWorkerCardElement(existing, projectId, worker, refreshLogsSlot);
}

function renderWorkersPanel(): void {
  const workerList = el<HTMLDivElement>('workerList');
  const detail = state.activeDetail;
  if (!detail) {
    workerList.dataset.projectId = '';
    clearChildren(workerList);
    const empty = document.createElement('div');
    empty.className = 'muted-text';
    empty.style.fontSize = '12px';
    empty.textContent = t('프로젝트를 선택하면 워커가 표시됩니다.');
    workerList.appendChild(empty);
    return;
  }

  const projectId = detail.snapshot.project.projectId;
  const projectChanged = workerList.dataset.projectId !== projectId;
  if (projectChanged) {
    workerList.dataset.projectId = projectId;
    clearChildren(workerList);
  } else {
    for (const child of [...workerList.children]) {
      if (!(child instanceof HTMLElement) || !child.dataset.workerCard) child.remove();
    }
  }

  const existingById = new Map<string, HTMLElement>();
  for (const child of workerList.querySelectorAll<HTMLElement>(':scope > [data-worker-card]')) {
    const wid = child.dataset.workerCard;
    if (wid) existingById.set(wid, child);
  }

  const nextIds = new Set(detail.snapshot.workers.map(w => w.workerId));
  for (const [wid, node] of existingById.entries()) {
    if (!nextIds.has(wid)) node.remove();
  }

  const workers = detail.snapshot.workers;
  for (let i = 0; i < workers.length; i++) {
    const worker = workers[i]!;
    let card = existingById.get(worker.workerId);
    let created = false;
    if (!card) {
      card = buildWorkerCardElement(projectId, worker);
      created = true;
    }
    patchWorkerCardElement(card, projectId, worker, created || projectChanged);
    const currentAtIdx = workerList.children[i];
    if (currentAtIdx !== card) {
      workerList.insertBefore(card, currentAtIdx ?? null);
    }
  }
}

function renderAll(): void {
  renderProjectList();
  renderHeaderAndComposer();
  renderMessages();
  renderWorkersPanel();
  renderSideChatPanel();
}

function openRightSidebarIfCollapsed(): void {
  const rightPanel = document.getElementById('rightSidebar');
  if (rightPanel && rightPanel.classList.contains('collapsed')) {
    rightPanel.classList.remove('collapsed');
    document.getElementById('rightResizer')?.classList.remove('hidden');
    document.getElementById('railRightBtn')?.classList.add('is-active');
  }
}

function getProjectSideChats(projectId: string) {
  let list = state.sideChatsByProject.get(projectId);
  if (!list) {
    list = [];
    state.sideChatsByProject.set(projectId, list);
  }
  return list;
}

function renderSideChatPanel(focusThreadId?: string): void {
  const section = document.getElementById('sideChatSection');
  const resizer = document.getElementById('sideChatResizer');
  const listEl = document.getElementById('sideChatList');
  if (!section || !listEl) return;

  const projectId = state.selectedProjectId;
  const threads = projectId ? getProjectSideChats(projectId) : [];
  const empty = threads.length === 0;
  section.classList.toggle('is-empty', empty);
  resizer?.classList.toggle('is-empty', empty);

  if (!projectId || threads.length === 0) {
    listEl.replaceChildren();
    return;
  }

  const frag = document.createDocumentFragment();
  const nowMs = Date.now();
  for (const thread of threads) {
    const card = document.createElement('div');
    const isHighlighted = Boolean(thread.highlightUntil && thread.highlightUntil > nowMs);
    card.className = `sidechat-card${isHighlighted ? ' is-highlight' : ''}`;

    const head = document.createElement('div');
    head.className = 'sidechat-card-head';
    head.setAttribute('role', 'button');
    head.tabIndex = 0;
    head.addEventListener('click', () => {
      thread.expanded = !thread.expanded;
      renderSideChatPanel();
    });
    head.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        thread.expanded = !thread.expanded;
        renderSideChatPanel();
      }
    });

    const isPending = thread.messages.some(m => m.pending);
    const title = document.createElement('span');
    title.className = 'sidechat-card-title';
    title.textContent = thread.title === '새 사이드 채팅' || !thread.title ? t('새 사이드 채팅') : thread.title;

    const actions = document.createElement('div');
    actions.className = 'sidechat-card-actions';

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'icon-btn-sm';
    delBtn.title = t('사이드 채팅 닫기');
    delBtn.setAttribute('aria-label', t('사이드 채팅 닫기'));
    delBtn.textContent = '×';
    delBtn.disabled = Boolean(thread.closing);
    delBtn.addEventListener('click', ev => {
      ev.stopPropagation();
      void closeSideChat(projectId, thread.id);
    });

    actions.appendChild(delBtn);
    head.append(title, actions);
    card.appendChild(head);

    if (thread.expanded) {
      const body = document.createElement('div');
      body.className = 'sidechat-card-body';

      const controls = document.createElement('div');
      controls.className = 'sidechat-settings';
      const engineSelect = document.createElement('select');
      engineSelect.className = 'sidechat-engine-select';
      engineSelect.setAttribute('aria-label', t('사이드 채팅 AI'));
      engineSelect.disabled = isPending;
      for (const engine of ['codex', 'agy'] as const) {
        const option = document.createElement('option');
        option.value = engine;
        option.textContent = engineLabel(engine);
        engineSelect.appendChild(option);
      }
      engineSelect.value = thread.aiEngine;
      engineSelect.addEventListener('change', () => {
        thread.aiEngine = engineSelect.value === 'agy' ? 'agy' : 'codex';
        thread.model = null;
        thread.reasoningEffort = null;
        thread.serviceTier = null;
        closePopover();
        renderSideChatPanel();
      });

      const modelBtn = document.createElement('button');
      modelBtn.type = 'button';
      modelBtn.className = 'sidechat-model-btn';
      modelBtn.disabled = isPending;
      modelBtn.title = t('사이드 채팅 모델 및 추론 강도');
      modelBtn.setAttribute('aria-label', modelBtn.title);
      const syncModelLabel = () => {
        const catalog = catalogForEngine(thread.aiEngine);
        modelBtn.textContent = `${shortModelLabel(thread.model, catalog)} · ${effortDisplay(thread.reasoningEffort, catalog, thread.model)}${thread.serviceTier ? ' · Fast' : ''}`;
      };
      syncModelLabel();
      modelBtn.addEventListener('click', () => {
        openModelEffortPopover({
          anchor: modelBtn,
          source: thread.aiEngine,
          currentModel: thread.model,
          currentEffort: thread.reasoningEffort,
          currentFast: thread.serviceTier === 'priority',
          onChange: next => {
            thread.model = next.model;
            thread.reasoningEffort = next.effort;
            syncModelLabel();
          },
          ...(thread.aiEngine === 'codex' ? {
            onToggleFast: (fast: boolean) => {
              thread.serviceTier = fast ? 'priority' : null;
              syncModelLabel();
            },
          } : {}),
        });
      });
      const settingsHint = document.createElement('span');
      settingsHint.className = 'sidechat-settings-hint';
      settingsHint.textContent = t('이 사이드 채팅에만 적용됩니다.');
      controls.append(engineSelect, modelBtn, settingsHint);
      body.appendChild(controls);

      if (thread.messages.length > 0) {
        const msgsEl = document.createElement('div');
        msgsEl.className = 'sidechat-messages';
        for (const msg of thread.messages) {
          const turn = document.createElement('div');
          turn.className = 'sidechat-turn';

          const qEl = document.createElement('div');
          qEl.className = 'sidechat-q';
          qEl.textContent = msg.question;
          turn.appendChild(qEl);

          if (msg.pending) {
            const pEl = document.createElement('div');
            pEl.className = 'sidechat-pending';
            const spin = document.createElement('span');
            spin.className = 'sidechat-spinner';
            const elapsed = document.createElement('span');
            const startedAt = msg.startedAt ?? nowMs;
            elapsed.dataset.sidechatStarted = String(startedAt);
            const sec = Math.max(0, Math.floor((nowMs - startedAt) / 1000));
            elapsed.textContent = t('답변 생성 중 · {sec}초', { sec });
            pEl.append(spin, elapsed);
            turn.appendChild(pEl);
          } else if (msg.error) {
            const errRow = document.createElement('div');
            errRow.className = 'sidechat-error-row';
            const eEl = document.createElement('div');
            eEl.className = 'sidechat-error';
            eEl.textContent = msg.error;
            const retryBtn = document.createElement('button');
            retryBtn.type = 'button';
            retryBtn.className = 'sidechat-retry-btn';
            retryBtn.textContent = t('다시 시도');
            retryBtn.addEventListener('click', () => {
              const msgIdx = thread.messages.indexOf(msg);
              if (msgIdx >= 0) thread.messages.splice(msgIdx, 1);
              void askInSideChat(projectId, thread.id, msg.question);
            });
            errRow.append(eEl, retryBtn);
            turn.appendChild(errRow);
          } else if (msg.answer) {
            const aEl = document.createElement('div');
            aEl.className = 'sidechat-a';
            aEl.appendChild(renderMarkdownSafe(msg.answer));
            if (typeof msg.durationSec === 'number') {
              const meta = document.createElement('div');
              meta.className = 'sidechat-meta';
              meta.textContent = t('완료 · {sec}초', { sec: msg.durationSec });
              if (msg.engine) {
                meta.textContent += ` · ${engineLabel(msg.engine)} · ${msg.model ?? t('기본 모델')}`;
                if (msg.reasoningEffort) meta.textContent += ` · ${msg.reasoningEffort}`;
                if (msg.serviceTier) meta.textContent += ' · Fast';
              }
              aEl.appendChild(meta);
            }
            turn.appendChild(aEl);
          }
          msgsEl.appendChild(turn);
        }
        body.appendChild(msgsEl);
        window.requestAnimationFrame(() => {
          msgsEl.scrollTop = msgsEl.scrollHeight;
        });
      }

      const inputRow = document.createElement('div');
      inputRow.className = 'sidechat-input-row';
      const inputEl = document.createElement('input');
      inputEl.type = 'text';
      inputEl.className = 'sidechat-input';
      inputEl.dataset.sidechatInputId = thread.id;
      inputEl.placeholder = thread.messages.length === 0 ? t('사이드 질문 입력 후 Enter...') : t('추가 질문...');
      inputEl.value = thread.draft;
      inputEl.disabled = isPending;
      inputEl.addEventListener('input', () => {
        thread.draft = inputEl.value;
      });
      inputEl.addEventListener('keydown', ev => {
        if (ev.key === 'Enter' && !ev.isComposing) {
          ev.preventDefault();
          const q = inputEl.value.trim();
          if (q) void askInSideChat(projectId, thread.id, q);
        }
      });

      const sendBtn = document.createElement('button');
      sendBtn.type = 'button';
      sendBtn.className = 'sidechat-send-btn';
      sendBtn.textContent = t('전송');
      sendBtn.disabled = isPending;
      sendBtn.addEventListener('click', () => {
        const q = inputEl.value.trim();
        if (q) void askInSideChat(projectId, thread.id, q);
      });

      inputRow.append(inputEl, sendBtn);
      body.appendChild(inputRow);
      card.appendChild(body);
    }

    frag.appendChild(card);
  }

  listEl.replaceChildren(frag);
  if (focusThreadId) {
    const targetInput = listEl.querySelector<HTMLInputElement>(`input[data-sidechat-input-id="${focusThreadId}"]`);
    targetInput?.focus();
  }
}

async function closeSideChat(projectId: string, threadId: string): Promise<void> {
  const threads = getProjectSideChats(projectId);
  const thread = threads.find(item => item.id === threadId);
  if (!thread || thread.closing) return;
  thread.closing = true;
  thread.controller?.abort();
  renderSideChatPanel();
  try {
    await api(`/api/projects/${encodeURIComponent(projectId)}/btw/${encodeURIComponent(threadId)}`, { method: 'DELETE' });
    const index = threads.indexOf(thread);
    if (index >= 0) threads.splice(index, 1);
  } catch (error) {
    showNotice(t('사이드 채팅을 정리하지 못했습니다. 다시 닫아 주세요.'), true);
  } finally {
    thread.closing = false;
    if (state.selectedProjectId === projectId) renderSideChatPanel();
  }
}

async function askInSideChat(projectId: string, threadId: string, question: string): Promise<void> {
  const threads = getProjectSideChats(projectId);
  const thread = threads.find(t => t.id === threadId);
  if (!thread || thread.closing || thread.messages.some(message => message.pending)) return;
  const trimmed = question.trim();
  if (!trimmed) return;
  closePopover();
  const settings = {
    aiEngine: thread.aiEngine,
    model: thread.model,
    reasoningEffort: thread.reasoningEffort,
    serviceTier: thread.aiEngine === 'codex' ? thread.serviceTier : null,
  };

  const history = thread.messages
    .filter(m => !m.pending && !m.error && m.answer)
    .map(m => ({ question: m.question, answer: m.answer }));

  if (thread.messages.length === 0) {
    thread.title = trimmed.length > 32 ? `${trimmed.slice(0, 32)}…` : trimmed;
  }
  thread.draft = '';
  thread.expanded = true;
  thread.highlightUntil = Date.now() + 1200;
  const startedAt = Date.now();
  const entry: (typeof thread.messages)[number] = {
    question: trimmed,
    answer: '',
    pending: true,
    startedAt,
  };
  thread.messages.push(entry);
  const controller = new AbortController();
  thread.controller = controller;
  renderSideChatPanel();

  try {
    const res = await api<{
      answer?: string; engine: AiEngine; model: string | null;
      reasoningEffort: string | null; serviceTier: 'priority' | null;
    }>(`/api/projects/${encodeURIComponent(projectId)}/btw`, {
      method: 'POST',
      body: JSON.stringify({ chatId: threadId, question: trimmed, history, ...settings }),
      signal: controller.signal,
    });
    entry.pending = false;
    entry.answer = (res.answer ?? '').trim() || t('(응답 없음)');
    entry.engine = res.engine;
    entry.model = res.model;
    entry.reasoningEffort = res.reasoningEffort;
    entry.serviceTier = res.serviceTier;
    entry.durationSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
    thread.highlightUntil = Date.now() + 1200;
  } catch (error) {
    entry.pending = false;
    if (!controller.signal.aborted) entry.error = error instanceof Error ? error.message : String(error);
  }
  if (thread.controller === controller) thread.controller = undefined;
  if (state.selectedProjectId === projectId) {
    renderSideChatPanel();
  }
}

function createSideChat(projectId: string, initialQuestion?: string): void {
  openRightSidebarIfCollapsed();
  const threads = getProjectSideChats(projectId);
  const id = `btw-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const trimmed = initialQuestion?.trim() ?? '';
  const snapshot = state.activeDetail?.snapshot.project.projectId === projectId
    ? state.activeDetail.snapshot : state.projects.find(project => project.project.projectId === projectId);
  const codex = snapshot?.codex;
  const aiEngine = getOrchestratorEngine(codex);
  threads.unshift({
    id,
    title: trimmed ? (trimmed.length > 32 ? `${trimmed.slice(0, 32)}…` : trimmed) : '새 사이드 채팅',
    expanded: true,
    draft: '',
    aiEngine,
    model: codex?.model ?? null,
    reasoningEffort: codex?.reasoningEffort ?? null,
    serviceTier: aiEngine === 'codex' && (codex?.serviceTier === 'priority' || codex?.serviceTier === 'fast') ? 'priority' : null,
    messages: [],
  });
  if (trimmed) {
    void askInSideChat(projectId, id, trimmed);
  } else {
    renderSideChatPanel(id);
  }
}

/* ============================================================================
 * Incremental Partial Renderer & Zero-Refetch Delta SSE
 * ========================================================================== */

function flushPartialRenders(): void {
  state.partialRenderTimer = null;
  if (document.hidden) {
    state.dirtyWhileHidden = true;
    return;
  }
  const projectId = state.selectedProjectId;
  const reqGroupIds = [...state.dirtyRequestGroups];
  const reqThinkingIds = [...state.dirtyRequestThinking];
  const workerCards = [...state.dirtyWorkerCards];
  const workerSlots = [...state.dirtyWorkerSlots];
  const workersPanel = state.dirtyWorkersPanel;
  const header = state.dirtyHeader;

  state.dirtyRequestGroups.clear();
  state.dirtyRequestThinking.clear();
  state.dirtyWorkerCards.clear();
  state.dirtyWorkerSlots.clear();
  state.dirtyWorkersPanel = false;
  state.dirtyHeader = false;

  window.requestAnimationFrame(() => {
    for (const reqId of reqGroupIds) patchRequestGroup(reqId);
    for (const reqId of reqThinkingIds) {
      if (!reqGroupIds.includes(reqId)) patchRequestThinkingSlot(reqId);
    }
    if (workersPanel) {
      renderWorkersPanel();
      renderProjectList();
    } else if (projectId) {
      const slotSet = new Set(workerSlots);
      for (const workerId of workerCards) {
        patchWorkerCard(projectId, workerId, slotSet.has(workerId));
        slotSet.delete(workerId);
      }
      for (const workerId of slotSet) {
        patchWorkerLiveSlot(projectId, workerId);
        if (state.expandedWorkers.has(`${projectId}:${workerId}`)) {
          patchWorkerLogSlot(projectId, workerId);
        }
      }
      if (workerCards.length > 0) renderProjectList();
    }
    if (header) {
      renderHeaderAndComposer();
      renderProjectList();
    } else if (reqGroupIds.length > 0 || workerSlots.length > 0) {
      syncComposerSendButton();
    }
    const settingsModal = document.getElementById('settingsModal');
    if (settingsModal && !settingsModal.classList.contains('hidden')) {
      renderSettingsModal();
    }
  });
}

function schedulePartialRender(): void {
  if (document.hidden) {
    state.dirtyWhileHidden = true;
    return;
  }
  if (state.partialRenderTimer !== null) return;
  state.partialRenderTimer = window.setTimeout(flushPartialRenders, 120);
}

function scheduleProjectRefresh(projectId: string): void {
  if (document.hidden) {
    state.dirtyWhileHidden = true;
    return;
  }
  state.refreshQueuedProjectId = projectId;
  if (state.refreshTimer !== null) return;
  state.refreshTimer = window.setTimeout(() => {
    state.refreshTimer = null;
    const target = state.refreshQueuedProjectId;
    state.refreshQueuedProjectId = null;
    if (target && target === state.selectedProjectId) {
      void refreshActiveProject(target, false);
    }
  }, 150);
}

function applyEventDelta(projectId: string, delta: EventDelta): boolean {
  const detail = state.activeDetail;
  if (!detail || detail.snapshot.project.projectId !== projectId) return false;
  let applied = false;

  if (delta.project) {
    detail.snapshot = { ...detail.snapshot, project: delta.project };
    const welcomeTitle = document.querySelector<HTMLElement>('#messageFeed .welcome-placeholder h1');
    if (welcomeTitle) welcomeTitle.textContent = delta.project.name;
    state.dirtyHeader = true;
    applied = true;
  }

  if (delta.codex) {
    detail.snapshot = { ...detail.snapshot, codex: delta.codex };
    state.dirtyHeader = true;
    applied = true;
  }
  if (delta.compacting !== undefined) {
    detail.snapshot = { ...detail.snapshot, compacting: delta.compacting };
    state.dirtyHeader = true;
    applied = true;
  }

  if (delta.worker) {
    const workers = [...detail.snapshot.workers];
    const idx = workers.findIndex(w => w.workerId === delta.worker!.workerId);
    if (idx >= 0) {
      const prevStatus = workers[idx]!.status;
      const prevName = workers[idx]!.name;
      workers[idx] = delta.worker;
      state.dirtyWorkerCards.add(delta.worker.workerId);
      if (prevStatus !== delta.worker.status) {
        state.dirtyWorkerSlots.add(delta.worker.workerId);
      }
      if (prevName !== delta.worker.name) {
        for (const d of detail.delegations) {
          if (d.workerId === delta.worker.workerId) {
            state.dirtyRequestGroups.add(d.requestId);
          }
        }
      }
    } else {
      workers.push(delta.worker);
      state.dirtyWorkersPanel = true;
    }
    detail.snapshot = { ...detail.snapshot, workers };
    state.dirtyHeader = true;
    applied = true;
  }

  if (delta.request) {
    state.dirtyHeader = true;
    const req = delta.request;
    const idx = detail.requests.findIndex(r => r.requestId === req.requestId);
    if (idx >= 0) detail.requests[idx] = req;
    else {
      detail.requests.push(req);
      detail.totalRequests += 1;
    }
    if (req.progressSummary && req.progressSummary.length > 0 && !(detail.progressByRequest[req.requestId]?.length)) {
      detail.progressByRequest[req.requestId] = req.progressSummary;
    }
    if (delta.delegations) {
      const others = detail.delegations.filter(d => d.requestId !== req.requestId);
      detail.delegations = [...others, ...delta.delegations];
      for (const d of delta.delegations) {
        state.dirtyWorkerSlots.add(d.workerId);
      }
    }
    if (req.mode === 'direct_worker') {
      if (req.targetWorkerId) state.dirtyWorkerSlots.add(req.targetWorkerId);
    } else {
      state.dirtyRequestGroups.add(req.requestId);
    }
    applied = true;
  }

  if (delta.handoff) {
    detail.snapshot = { ...detail.snapshot, handoff: delta.handoff };
    state.dirtyHeader = true;
    applied = true;
  }

  if (applied) {
    const pIdx = state.projects.findIndex(p => p.project.projectId === projectId);
    if (pIdx >= 0) state.projects[pIdx] = detail.snapshot;
    schedulePartialRender();
  }
  return applied;
}

function closeSse(): void {
  projectSseDisconnected = false;
  state.activeSseMeta = null;
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
}

function isStreamProgressKind(kind: string): boolean {
  return kind === 'reasoning'
    || kind === 'answer_streaming'
    || kind === 'command_output'
    || kind === 'terminal_activity'
    || kind === 'liveness';
}

function appendRequestProgressEntry(list: ProgressLogEntry[], entry: ProgressLogEntry): void {
  const prev = list.at(-1);
  if (isStreamProgressKind(entry.kind) && prev && prev.source === entry.source && prev.kind === entry.kind && prev.workerId === entry.workerId) {
    list[list.length - 1] = entry;
  } else {
    list.push(entry);
    if (list.length > 200) list.splice(0, list.length - 200);
  }
}

function appendWorkerProgressEntry(list: ProgressLogEntry[], entry: ProgressLogEntry): void {
  const lastLog = list.at(-1);
  if (
    lastLog
    && (entry.kind === 'terminal_activity' || entry.kind === 'liveness')
    && lastLog.kind === entry.kind
  ) {
    list[list.length - 1] = entry;
  } else {
    list.push(entry);
    if (list.length > 120) list.splice(0, list.length - 120);
  }
}

function isSameProgressEntry(a: ProgressLogEntry, b: ProgressLogEntry): boolean {
  if (a.eventId !== undefined && b.eventId !== undefined && a.eventId === b.eventId) {
    return a.source === b.source && a.kind === b.kind && a.workerId === b.workerId;
  }
  return a.ts === b.ts
    && a.source === b.source
    && a.kind === b.kind
    && a.workerId === b.workerId
    && a.summary === b.summary
    && (a.detail ?? '') === (b.detail ?? '');
}

function mergeSnapshotAndLiveProgress(
  snapshot: readonly ProgressLogEntry[],
  captured: readonly ProgressLogEntry[] | undefined,
  maxEntries: number,
  mode: 'request' | 'worker',
): ProgressLogEntry[] {
  const merged = [...snapshot];
  if (!captured || captured.length === 0) return merged;
  for (const entry of captured) {
    if (merged.some(existing => isSameProgressEntry(existing, entry))) continue;
    const last = merged.at(-1);
    const shouldMergeInPlace = mode === 'request'
      ? isStreamProgressKind(entry.kind)
      : (entry.kind === 'terminal_activity' || entry.kind === 'liveness');
    if (
      shouldMergeInPlace
      && last
      && last.source === entry.source
      && last.kind === entry.kind
      && (mode === 'worker' || last.workerId === entry.workerId)
    ) {
      const lastLen = (last.detail ?? last.summary).length;
      const entryLen = (entry.detail ?? entry.summary).length;
      if (entry.ts > last.ts || (entry.ts === last.ts && entryLen > lastLen)) {
        merged[merged.length - 1] = entry;
      }
      continue;
    }
    // 이미 더 최신 스냅샷 항목이 뒤에 있으면 이전 진행 조각을 되살리지 않는다.
    if (last && entry.ts < last.ts) continue;
    merged.push(entry);
    if (merged.length > maxEntries) merged.splice(0, merged.length - maxEntries);
  }
  return merged;
}

let projectsListRefreshTimer: number | null = null;

function scheduleProjectsListRefresh(): void {
  if (projectsListRefreshTimer !== null) return;
  projectsListRefreshTimer = window.setTimeout(() => {
    projectsListRefreshTimer = null;
    void refreshProjectsList().then(() => {
      renderProjectList();
    }).catch(() => {});
  }, 220);
}

interface HeaderSseClient {
  onopen: (() => void) | null;
  onerror: (() => void) | null;
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void;
  close(): void;
}

// 포트 간 공유되는 인증 쿠키를 쓰지 않고 x-hcom-token 헤더로만 SSE를 연결한다.
function createHeaderEventSource(url: string | (() => string), getToken: () => string): HeaderSseClient {
  const listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();
  let closed = false;
  let controller: AbortController | null = null;
  let reconnectTimer: number | null = null;
  let lastEventId = '';

  const client: HeaderSseClient = {
    onopen: null,
    onerror: null,
    addEventListener(type, listener) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    close() {
      closed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      controller?.abort();
      controller = null;
    },
  };

  const dispatch = (eventName: string, data: string): void => {
    const targets = listeners.get(eventName);
    if (!targets || targets.length === 0) return;
    const evt = { data, type: eventName, lastEventId } as MessageEvent<string>;
    for (const fn of targets) {
      try { fn(evt); } catch {}
    }
  };

  const scheduleReconnect = (): void => {
    if (closed || reconnectTimer !== null) return;
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, 1500);
  };

  const connect = async (): Promise<void> => {
    if (closed) return;
    const ctrl = new AbortController();
    controller = ctrl;
    try {
      const headers: Record<string, string> = {
        'x-hcom-token': getToken(),
        accept: 'text/event-stream',
      };
      if (lastEventId) headers['last-event-id'] = lastEventId;
      const targetUrl = typeof url === 'function' ? url() : url;
      const res = await fetch(targetUrl, {
        method: 'GET',
        headers,
        cache: 'no-store',
        credentials: 'omit',
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);
      if (closed) return;
      client.onopen?.();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        buffer = buffer.replace(/\r\n/g, '\n');
        let sep = buffer.indexOf('\n\n');
        while (sep >= 0) {
          const rawBlock = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of rawBlock.split('\n')) {
            if (!line || line.startsWith(':')) continue;
            const colon = line.indexOf(':');
            const field = colon >= 0 ? line.slice(0, colon) : line;
            const val = colon >= 0 ? line.slice(colon + 1).replace(/^ /, '') : '';
            if (field === 'event' && val) eventName = val;
            else if (field === 'data') dataLines.push(val);
            else if (field === 'id') lastEventId = val;
          }
          if (dataLines.length > 0) dispatch(eventName, dataLines.join('\n'));
          sep = buffer.indexOf('\n\n');
        }
      }
      if (!closed) {
        client.onerror?.();
        scheduleReconnect();
      }
    } catch {
      if (!closed) {
        client.onerror?.();
        scheduleReconnect();
      }
    }
  };

  void connect();
  return client;
}

function connectGlobalSse(): void {
  if (state.globalEventSource) {
    state.globalEventSource.close();
    state.globalEventSource = null;
  }
  const url = `${state.config.baseUrl}/api/events`;
  const source = createHeaderEventSource(url, () => state.config.token);
  state.globalEventSource = source;
  let globalDisconnected = false;
  source.onerror = () => { globalDisconnected = true; };
  source.onopen = () => {
    if (globalDisconnected) {
      globalDisconnected = false;
      scheduleProjectsListRefresh();
    }
  };

  source.addEventListener('project.event', event => {
    try {
      const parsed = JSON.parse((event as MessageEvent<string>).data) as {
        projectId?: string;
        kind?: string;
        delta?: EventDelta;
      };
      const pid = parsed.projectId;
      if (!pid || pid === state.selectedProjectId) return;

      if (parsed.kind === 'request.finished' && (!parsed.delta?.request || parsed.delta.request.status === 'completed')) {
        state.unreadCompletedProjects.add(pid);
      }

      const idx = state.projects.findIndex(p => p.project.projectId === pid);
      if (idx >= 0 && parsed.delta && parsed.kind !== 'project.folder_assigned' && parsed.kind !== 'project.stopped') {
        const cur = state.projects[idx]!;
        let nextWorkers = cur.workers;
        if (parsed.delta.worker) {
          const wIdx = cur.workers.findIndex(w => w.workerId === parsed.delta!.worker!.workerId);
          nextWorkers = wIdx >= 0
            ? cur.workers.map((w, i) => (i === wIdx ? parsed.delta!.worker! : w))
            : [...cur.workers, parsed.delta.worker];
        }
        state.projects[idx] = {
          ...cur,
          ...(parsed.delta.project ? { project: parsed.delta.project } : {}),
          ...(parsed.delta.codex ? { codex: parsed.delta.codex } : {}),
          ...(parsed.delta.handoff ? { handoff: parsed.delta.handoff } : {}),
          ...(parsed.delta.compacting !== undefined ? { compacting: parsed.delta.compacting } : {}),
          workers: nextWorkers,
        };
        renderProjectList();
      } else {
        scheduleProjectsListRefresh();
      }
    } catch {}
  });
}

async function syncSseVisibility(projectId: string, hidden: boolean): Promise<void> {
  const meta = state.activeSseMeta;
  if (!meta || meta.projectId !== projectId) return;
  const revision = ++meta.visibilityRevision;
  try {
    await api(`/api/projects/${encodeURIComponent(projectId)}/events/visibility`, {
      method: 'POST',
      body: JSON.stringify({ streamId: meta.streamId, hidden, revision }),
    });
  } catch {}
}

async function syncRelevantWorkerLogs(projectId: string): Promise<void> {
  const detail = state.activeDetail;
  if (!detail || detail.snapshot.project.projectId !== projectId || document.hidden) return;
  const workerIds = new Set<string>();
  for (const w of detail.snapshot.workers) {
    const key = `${projectId}:${w.workerId}`;
    if (
      state.expandedWorkers.has(key)
      || state.workerLogs.has(key)
      || w.status === 'working'
      || w.status === 'needs_attention'
    ) {
      workerIds.add(w.workerId);
    }
  }
  for (const del of detail.delegations) {
    if (del.status === 'sent' || state.expandedInlineWorkerLogs.has(`del:${del.delegationId}`)) {
      workerIds.add(del.workerId);
    }
  }
  if (workerIds.size === 0) return;
  await Promise.allSettled([...workerIds].map(workerId => fetchWorkerLogs(projectId, workerId, true)));
}

async function handleWindowRestored(): Promise<void> {
  const syncSeq = ++state.visibilitySyncSeq;
  const projectId = state.selectedProjectId;
  const hadHidden = state.dirtyWhileHidden
    || Boolean(projectId && state.activeSseMeta?.projectId === projectId && state.activeSseMeta.hiddenWhileConnected);
  if (!projectId) {
    state.dirtyWhileHidden = false;
    renderAll();
    return;
  }
  if (state.activeSseMeta?.projectId === projectId) {
    await syncSseVisibility(projectId, false);
  }
  if (document.hidden || state.selectedProjectId !== projectId || state.visibilitySyncSeq !== syncSeq) {
    return;
  }
  state.dirtyWhileHidden = false;
  if (state.activeSseMeta?.projectId === projectId) {
    state.activeSseMeta.hiddenWhileConnected = false;
  }
  if (hadHidden) {
    if (state.refreshInFlight) {
      state.pendingRestoreWorkerSyncProjectId = projectId;
      await refreshActiveProject(projectId, false);
      return;
    }
    await refreshActiveProject(projectId, false);
    if (document.hidden || state.selectedProjectId !== projectId || state.visibilitySyncSeq !== syncSeq) {
      return;
    }
    await syncRelevantWorkerLogs(projectId);
  } else {
    renderAll();
  }
}

function connectSse(projectId: string, afterSeq: number): void {
  closeSse();
  const streamId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `sse-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let connectHidden = document.hidden;
  const buildUrl = () => {
    connectHidden = document.hidden;
    const current = state.activeSseMeta;
    const revision = current?.streamId === streamId ? current.visibilityRevision : 0;
    return `${state.config.baseUrl}/api/projects/${encodeURIComponent(projectId)}/events?afterSeq=${afterSeq}&streamId=${encodeURIComponent(streamId)}&minimized=${connectHidden ? '1' : '0'}&visibilityRevision=${revision}`;
  };
  const source = createHeaderEventSource(buildUrl, () => state.config.token);
  const meta = {
    projectId,
    streamId,
    source,
    visibilityRevision: 0,
    hiddenWhileConnected: connectHidden,
  };
  state.eventSource = source;
  state.activeSseMeta = meta;
  let sseDisconnected = false;
  source.onerror = () => { sseDisconnected = true; projectSseDisconnected = true; renderSessionActivity(); };
  source.onopen = () => {
    projectSseDisconnected = false;
    renderSessionActivity();
    if (state.activeSseMeta === meta) {
      if (connectHidden) meta.hiddenWhileConnected = true;
      if (document.hidden !== connectHidden) {
        void syncSseVisibility(projectId, document.hidden);
      }
    }
    if (sseDisconnected && state.selectedProjectId === projectId) {
      sseDisconnected = false;
      if (!document.hidden) {
        if (meta.hiddenWhileConnected) {
          meta.hiddenWhileConnected = false;
          state.pendingRestoreWorkerSyncProjectId = projectId;
        }
        scheduleProjectRefresh(projectId);
      } else {
        state.dirtyWhileHidden = true;
        meta.hiddenWhileConnected = true;
      }
    }
  };

  const structuralKinds = [
    'codex.session_imported',
    'codex.compaction',
    'project.registered',
    'project.renamed',
    'project.folder_assigned',
    'project.stopped',
    'codex.started',
    'codex.settings_updated',
    'codex.session_reset',
    'worker.added',
    'worker.started',
    'worker.stopped',
    'worker.status',
    'worker.settings_updated',
    'request.accepted',
    'request.codex_running',
    'request.worker_working',
    'request.codex_reviewing',
    'request.waiting_user',
    'request.waiting_approval',
    'request.approval_resolved',
    'request.user_replied',
    'request.steered',
    'request.cancelled',
    'request.finished',
    'request.failed',
    'handoff.updated',
    'hcom.db_reset',
  ];

  for (const kind of structuralKinds) {
    source.addEventListener(kind, event => {
      if (state.selectedProjectId !== projectId) return;
      try {
        const parsed = JSON.parse((event as MessageEvent<string>).data) as {
          seq?: number;
          projectId?: string;
          delta?: EventDelta;
        };
        if (parsed.projectId !== projectId) return;
        const needsFullRefresh = !parsed.delta
          || kind === 'project.stopped'
          || kind === 'project.folder_assigned'
          || kind === 'hcom.db_reset'
          || kind === 'codex.session_imported';
        if (state.activeRefreshCapture?.projectId === projectId) {
          state.activeRefreshCapture.structuralEvents.push({
            seq: typeof parsed.seq === 'number' ? parsed.seq : undefined,
            kind,
            delta: parsed.delta,
            needsFullRefresh,
          });
        }
        if (state.activeDetail && typeof parsed.seq === 'number' && parsed.seq > state.activeDetail.latestSeq) {
          state.activeDetail.latestSeq = parsed.seq;
        }
        if (!needsFullRefresh && parsed.delta) {
          if (applyEventDelta(projectId, parsed.delta)) return;
        }
      } catch {}
      scheduleProjectRefresh(projectId);
    });
  }

  source.addEventListener('request.progress', event => {
    if (state.selectedProjectId !== projectId || !state.activeDetail) return;
    try {
      const parsed = JSON.parse((event as MessageEvent<string>).data) as {
        projectId: string;
        requestId?: string;
        entry?: ProgressLogEntry;
      };
      if (parsed.projectId !== projectId || !parsed.requestId || !parsed.entry) return;
      const list = state.activeDetail.progressByRequest[parsed.requestId] ?? [];
      appendRequestProgressEntry(list, parsed.entry);
      state.activeDetail.progressByRequest[parsed.requestId] = list;
      if (state.activeRefreshCapture?.projectId === projectId) {
        const capturedList = state.activeRefreshCapture.requestProgress.get(parsed.requestId) ?? [];
        appendRequestProgressEntry(capturedList, parsed.entry);
        state.activeRefreshCapture.requestProgress.set(parsed.requestId, capturedList);
      }
      if (parsed.entry.kind === 'commentary' || parsed.entry.source === 'worker') {
        state.dirtyRequestGroups.add(parsed.requestId);
      } else {
        state.dirtyRequestThinking.add(parsed.requestId);
      }
      schedulePartialRender();
    } catch {}
  });

  source.addEventListener('worker.progress', event => {
    if (state.selectedProjectId !== projectId) return;
    try {
      const parsed = JSON.parse((event as MessageEvent<string>).data) as {
        projectId: string;
        workerId?: string;
        entry?: ProgressLogEntry;
      };
      if (parsed.projectId !== projectId || !parsed.workerId || !parsed.entry) return;
      const key = `${projectId}:${parsed.workerId}`;
      state.workerLatestProgress.set(key, parsed.entry);
      const logs = state.workerLogs.get(key);
      if (logs) {
        appendWorkerProgressEntry(logs.progress, parsed.entry);
      }
      const capture = state.workerLogCaptures.get(key);
      if (capture) {
        appendWorkerProgressEntry(capture.progress, parsed.entry);
      }
      state.dirtyWorkerSlots.add(parsed.workerId);
      if (state.activeDetail) {
        for (const del of state.activeDetail.delegations) {
          if (del.workerId === parsed.workerId && del.status === 'sent') {
            state.dirtyRequestGroups.add(del.requestId);
          }
        }
      }
      schedulePartialRender();
    } catch {}
  });

  source.addEventListener('usage.updated', event => {
    const detail = state.activeDetail;
    if (state.eventSource !== source || state.selectedProjectId !== projectId || detail?.snapshot.project.projectId !== projectId) return;
    try {
      const parsed = JSON.parse((event as MessageEvent<string>).data) as {
        projectId: string;
        sessionTokens?: Partial<Record<AiEngine, SessionTokenUsage>>;
        tokenUsage?: SessionTokenUsage;
      };
      if (parsed.projectId !== projectId) return;
      if (parsed.sessionTokens) {
        detail.sessionTokens = parsed.sessionTokens;
      } else if (parsed.tokenUsage) {
        detail.sessionTokens[parsed.tokenUsage.engine] = parsed.tokenUsage;
      } else {
        return;
      }
      renderUsage();
    } catch {}
  });
}

/* ============================================================================
 * API Actions
 * ========================================================================== */

async function refreshProjectsList(): Promise<void> {
  const data = await api<{
    projects: ProjectSnapshot[];
    sections?: ProjectSectionRecord[];
    selectedProjectId: string | null;
  }>('/api/projects');
  state.projects = data.projects;
  state.sections = data.sections ?? [];
  if (!state.selectedProjectId) {
    state.selectedProjectId = data.selectedProjectId ?? data.projects[0]?.project.projectId ?? null;
  }
}

async function refreshActiveProject(projectId: string, reconnectSse: boolean): Promise<void> {
  if (state.refreshInFlight && !reconnectSse) {
    state.refreshQueuedProjectId = projectId;
    return;
  }
  const reqSeq = ++state.activeRefreshSeq;
  state.refreshInFlight = true;
  state.activeRefreshCapture = !reconnectSse
    ? { projectId, reqSeq, structuralEvents: [], requestProgress: new Map<string, ProgressLogEntry[]>() }
    : null;
  try {
    const data = await api<{
      snapshot: ProjectSnapshot;
      requests: RequestRecord[];
      delegations: DelegationRecord[];
      progressByRequest?: Record<string, ProgressLogEntry[]>;
      latestSeq: number;
      hasMoreRequests?: boolean;
      totalRequests?: number;
    }>(`/api/projects/${encodeURIComponent(projectId)}?limit=${PAGE_LIMIT}`);
    if (state.selectedProjectId !== projectId || state.activeRefreshSeq !== reqSeq) return;

    const idx = state.projects.findIndex(p => p.project.projectId === projectId);
    if (idx >= 0) state.projects[idx] = data.snapshot;
    else await refreshProjectsList();
    if (state.selectedProjectId !== projectId || state.activeRefreshSeq !== reqSeq) return;

    const capture = state.activeRefreshCapture?.reqSeq === reqSeq ? state.activeRefreshCapture : null;
    if (capture) state.activeRefreshCapture = null;

    const prevSameDetail = state.activeDetail?.snapshot.project.projectId === projectId ? state.activeDetail : null;
    const mergedProgress: Record<string, ProgressLogEntry[]> = {};
    if (prevSameDetail) {
      for (const [reqId, prevEntries] of Object.entries(prevSameDetail.progressByRequest)) {
        mergedProgress[reqId] = [...prevEntries];
      }
    }
    for (const [reqId, snapshotEntries] of Object.entries(data.progressByRequest ?? {})) {
      mergedProgress[reqId] = mergeSnapshotAndLiveProgress(
        snapshotEntries,
        capture?.requestProgress.get(reqId),
        200,
        'request',
      );
    }
    if (capture) {
      for (const [reqId, liveEntries] of capture.requestProgress.entries()) {
        if (!Object.prototype.hasOwnProperty.call(data.progressByRequest ?? {}, reqId)) {
          mergedProgress[reqId] = mergeSnapshotAndLiveProgress(
            mergedProgress[reqId] ?? [],
            liveEntries,
            200,
            'request',
          );
        }
      }
    }

    const sessionTokens = prevSameDetail ? prevSameDetail.sessionTokens : {};
    const prevLatestSeq = prevSameDetail ? prevSameDetail.latestSeq : 0;
    state.activeDetail = {
      snapshot: data.snapshot,
      sessionTokens,
      requests: data.requests,
      delegations: data.delegations,
      progressByRequest: mergedProgress,
      latestSeq: Math.max(data.latestSeq, prevLatestSeq),
      hasMoreRequests: Boolean(data.hasMoreRequests),
      totalRequests: data.totalRequests ?? data.requests.length,
    };

    let needsFollowUpRefresh = false;
    if (capture) {
      for (const ev of capture.structuralEvents) {
        if (ev.seq !== undefined && ev.seq <= data.latestSeq) continue;
        if (ev.seq !== undefined && ev.seq > state.activeDetail.latestSeq) {
          state.activeDetail.latestSeq = ev.seq;
        }
        if (ev.needsFullRefresh || !ev.delta) {
          needsFollowUpRefresh = true;
        } else {
          applyEventDelta(projectId, ev.delta);
        }
      }
    }

    if (!document.hidden) renderAll();
    else state.dirtyWhileHidden = true;

    if (reconnectSse) connectSse(projectId, state.activeDetail.latestSeq);
    if (needsFollowUpRefresh && !document.hidden) {
      scheduleProjectRefresh(projectId);
    }
  } finally {
    if (state.activeRefreshCapture?.reqSeq === reqSeq) {
      state.activeRefreshCapture = null;
    }
    if (state.activeRefreshSeq === reqSeq) {
      state.refreshInFlight = false;
      const queued = state.refreshQueuedProjectId;
      if (queued && queued === state.selectedProjectId && !document.hidden) {
        state.refreshQueuedProjectId = null;
        void refreshActiveProject(queued, false);
      } else if (state.pendingRestoreWorkerSyncProjectId === projectId && state.selectedProjectId === projectId && !document.hidden) {
        state.pendingRestoreWorkerSyncProjectId = null;
        void syncRelevantWorkerLogs(projectId);
      }
    }
  }
}

async function handleLoadOlderRequests(): Promise<void> {
  const detail = state.activeDetail;
  if (!detail || !detail.hasMoreRequests) return;
  const oldest = detail.requests[0];
  if (!oldest) return;
  const projectId = detail.snapshot.project.projectId;
  if (state.loadingOlder.has(projectId)) return;
  const selectionSeq = state.projectSelectionSeq;
  state.loadingOlder.add(projectId);
  const loadBtn = el<HTMLButtonElement>('loadOlderBtn');
  loadBtn.disabled = true;
  loadBtn.textContent = t('불러오는 중...');

  const scroller = el<HTMLElement>('conversationScroll');
  const prevHeight = scroller.scrollHeight;
  try {
    const query = new URLSearchParams({
      limit: String(PAGE_LIMIT),
      beforeCreatedAt: oldest.createdAt,
      beforeRequestId: oldest.requestId,
    });
    const data = await api<{
      requests: RequestRecord[];
      delegations: DelegationRecord[];
      progressByRequest?: Record<string, ProgressLogEntry[]>;
      hasMoreRequests: boolean;
      totalRequests: number;
    }>(`/api/projects/${encodeURIComponent(projectId)}/requests?${query.toString()}`);

    if (state.selectedProjectId !== projectId || state.activeDetail !== detail || selectionSeq !== state.projectSelectionSeq) return;
    const existingIds = new Set(state.activeDetail.requests.map(r => r.requestId));
    const olderUnique = data.requests.filter(r => !existingIds.has(r.requestId));
    state.activeDetail.requests = [...olderUnique, ...state.activeDetail.requests];
    const existingDelIds = new Set(state.activeDetail.delegations.map(d => d.delegationId));
    state.activeDetail.delegations = [
      ...data.delegations.filter(d => !existingDelIds.has(d.delegationId)),
      ...state.activeDetail.delegations,
    ];
    state.activeDetail.progressByRequest = {
      ...(data.progressByRequest ?? {}),
      ...state.activeDetail.progressByRequest,
    };
    state.activeDetail.hasMoreRequests = data.hasMoreRequests;
    state.activeDetail.totalRequests = data.totalRequests;
    renderMessages();
    renderWorkersPanel();
    scroller.scrollTop += scroller.scrollHeight - prevHeight;
  } catch (error) {
    if (state.selectedProjectId === projectId && state.projectSelectionSeq === selectionSeq && state.activeDetail === detail) {
      showNotice(error instanceof Error ? error.message : String(error), true);
    }
  } finally {
    state.loadingOlder.delete(projectId);
    if (state.activeDetail?.snapshot.project.projectId !== projectId) return;
    loadBtn.disabled = false;
    if (state.activeDetail) {
      loadBtn.textContent = t('이전 대화 더 불러오기 ({loaded}/{total})', { loaded: state.activeDetail.requests.length, total: state.activeDetail.totalRequests });
    } else {
      loadBtn.textContent = t('이전 대화 더 불러오기');
    }
  }
}

async function selectProject(projectId: string): Promise<void> {
  const selectionSeq = ++state.projectSelectionSeq;
  const previousProjectId = state.activeDetail?.snapshot.project.projectId ?? null;
  const previousTarget = state.composerTarget;
  closePopover();
  closeComposerAutocomplete();
  hideLedTooltip();
  showNotice(null);
  state.visibilitySyncSeq += 1;
  state.pendingRestoreWorkerSyncProjectId = null;
  state.unreadCompletedProjects.delete(projectId);
  state.selectedProjectId = projectId;
  state.composerTarget = 'codex';
  attachmentComposer.render();
  const isCurrentSelection = () => state.projectSelectionSeq === selectionSeq && state.selectedProjectId === projectId;
  try {
    await api(`/api/projects/${encodeURIComponent(projectId)}/select`, { method: 'POST' });
    if (!isCurrentSelection()) return;
    await refreshActiveProject(projectId, true);
    if (!isCurrentSelection()) return;
    if (!document.hidden) {
      await syncRelevantWorkerLogs(projectId);
      if (!isCurrentSelection()) return;
    }
    scrollConversationToBottom(false);
  } catch (error) {
    if (!isCurrentSelection()) return;
    if (state.activeDetail?.snapshot.project.projectId !== projectId) {
      state.selectedProjectId = previousProjectId;
      state.composerTarget = previousTarget;
      attachmentComposer.render();
      if (previousProjectId && previousProjectId !== projectId) {
        await api(`/api/projects/${encodeURIComponent(previousProjectId)}/select`, { method: 'POST' }).catch(() => {});
      }
    }
    if (state.projectSelectionSeq !== selectionSeq) return;
    showNotice(error instanceof Error ? error.message : String(error), true);
  }
}

async function loadModels(refresh = false): Promise<void> {
  state.modelsLoading = true;
  try {
    const catalog = await api<ModelCatalog>(`/api/models${refresh ? '?refresh=1' : ''}`);
    if (Array.isArray(catalog.codex) && catalog.codex.length > 0) {
      state.models = catalog;
      renderHeaderAndComposer();
      renderWorkersPanel();
      state.activePopoverRerender?.();
    }
  } catch {
  } finally {
    state.modelsLoading = false;
    state.activePopoverRerender?.();
  }
}

function remainingSeverityClass(remainingPct: number): string {
  if (remainingPct <= 5) return 'is-danger';
  if (remainingPct <= 20) return 'is-warn';
  return '';
}

function formatWindowDuration(mins: number): string {
  if (mins >= 10080) return t('주간 한도');
  if (mins >= 1440) return t('{count}일 한도', { count: Math.round(mins / 1440) });
  if (mins >= 60) return t('{count}시간 한도', { count: Math.round(mins / 60) });
  return t('{count}분 한도', { count: mins });
}

function formatWindowShortLabel(mins: number): string {
  if (mins >= 10080) return t('주간 한도');
  if (mins >= 1440) return t('{count}일 한도', { count: Math.round(mins / 1440) });
  if (mins >= 60) return t('{count}시간 한도', { count: Math.round(mins / 60) });
  return t('{count}분 한도', { count: mins });
}

function formatResetCountdown(iso: string | null): string {
  if (!iso) return t('미사용');
  const target = new Date(iso);
  if (Number.isNaN(target.getTime())) return t('미사용');
  const diffMs = target.getTime() - Date.now();
  const clock = target.toLocaleString(getLanguage() === 'en' ? 'en-US' : 'ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  if (diffMs <= 0) return t('곧 초기화 ({clock})', { clock });
  const totalMins = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMins / 1440);
  const hours = Math.floor((totalMins % 1440) / 60);
  const mins = totalMins % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(t('{count}일', { count: days }));
  if (hours > 0) parts.push(t('{count}시간', { count: hours }));
  if (days === 0 && mins > 0) parts.push(t('{count}분', { count: mins }));
  return t('{time} 후 초기화 · {clock}', { time: parts.join(' ') || t('1분 미만'), clock });
}

function formatTokenCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return String(count);
}

const USAGE_TAB_ORDER: ProviderUsageSnapshot['id'][] = ['codex', 'agy', 'claude', 'gemini'];

function getConnectedUsageProviders(): ProviderUsageSnapshot[] {
  const usage = state.usage;
  if (!usage) return [];
  const raw = Array.isArray(usage.providers) && usage.providers.length > 0
    ? usage.providers.filter(p => p.connected && (p.id !== 'claude' && p.id !== 'gemini' || state.usageAccess[p.id]))
    : (usage.codex.available
      ? [{
        id: 'codex' as const,
        label: 'Codex',
        connected: true,
        planType: usage.codex.planType,
        primary: usage.codex.primary,
        secondary: usage.codex.secondary,
        creditsBalance: usage.codex.creditsBalance,
        creditsUnlimited: usage.codex.creditsUnlimited,
        resetCreditsAvailable: usage.codex.resetCreditsAvailable,
      }]
      : []);
  return [...raw].sort((a, b) => USAGE_TAB_ORDER.indexOf(a.id) - USAGE_TAB_ORDER.indexOf(b.id));
}

function getActiveSessionTokenUsage(providerId: ProviderUsageSnapshot['id']): SessionTokenUsage | undefined {
  const detail = state.activeDetail;
  if (detail?.snapshot.project.projectId !== state.selectedProjectId) return undefined;
  return providerId === 'codex' || providerId === 'agy' ? detail?.sessionTokens[providerId] : undefined;
}

function resolveActiveUsageProvider(connected: ProviderUsageSnapshot[]): ProviderUsageSnapshot | undefined {
  if (connected.length === 0) return undefined;
  if (state.usageActiveTab) {
    const pinned = connected.find(p => p.id === state.usageActiveTab);
    if (pinned) return pinned;
  }
  const activeEngine = getOrchestratorEngine(state.activeDetail?.snapshot.codex);
  return connected.find(p => p.id === activeEngine) ?? connected[0];
}

function buildUsageTabsBar(
  connected: ProviderUsageSnapshot[],
  activeId: ProviderUsageSnapshot['id'],
  onSelect: (id: ProviderUsageSnapshot['id']) => void,
): HTMLElement {
  const bar = document.createElement('div');
  bar.className = 'usage-tabs';
  bar.setAttribute('role', 'tablist');
  for (const p of connected) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `usage-tab-btn${p.id === activeId ? ' is-active' : ''}`;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(p.id === activeId));
    btn.textContent = p.label;
    btn.addEventListener('click', event => {
      event.stopPropagation();
      onSelect(p.id);
    });
    bar.appendChild(btn);
  }
  return bar;
}

function isWeeklyUsageBlocked(window: UsageWindowSnapshot | null | undefined, weekly: UsageWindowSnapshot | null | undefined): boolean {
  return window?.windowDurationMins === 300 && weekly?.windowDurationMins === 10080 && weekly.remainingPercent === 0;
}

function setUsageArcRemaining(arcId: string, remainingPercent: number | null): void {
  const path = document.getElementById(arcId);
  if (!path) return;
  // 기본은 100% 꽉 찬 상태로 표시하고, 사용할수록 남은 비율만큼 줄어든다.
  const pct = remainingPercent === null ? 100 : Math.max(0, Math.min(100, Math.round(remainingPercent)));
  path.setAttribute('stroke-dasharray', `${pct} 100`);
  path.setAttribute('stroke-linecap', pct === 0 ? 'butt' : 'round');
  const sev = remainingPercent === null ? '' : remainingSeverityClass(pct);
  path.setAttribute('class', sev ? `usage-arc-fill ${sev}` : 'usage-arc-fill');
}

function repositionUsageHoverPopover(preserveTop = false): void {
  const anchor = document.getElementById('usageBtn');
  const pop = document.getElementById('usageHoverPopover');
  if (!anchor || !pop || pop.classList.contains('hidden')) return;
  const aRect = anchor.getBoundingClientRect();
  const pRect = pop.getBoundingClientRect();
  const margin = 10;
  const left = Math.min(window.innerWidth - pRect.width - margin, aRect.right + 10);
  const currentTop = Number.parseFloat(pop.style.top);
  // 탭 전환 시 상단 위치(탭 바)를 고정해 짧은 탭으로 바뀔 때 팝오버가 아래로 내려가며 커서를 벗어나 닫히는 현상을 방지한다.
  const desiredTop = preserveTop && Number.isFinite(currentTop)
    ? currentTop
    : aRect.bottom - pRect.height;
  const top = Math.max(margin, Math.min(window.innerHeight - pRect.height - margin, desiredTop));
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
}

function renderUsageHoverPopover(): void {
  const pop = document.getElementById('usageHoverPopover');
  if (!pop) return;
  clearChildren(pop);

  const usage = state.usage;
  const connected = getConnectedUsageProviders();

  if (!usage) {
    const head = document.createElement('div');
    head.className = 'usage-hover-head';
    const title = document.createElement('span');
    title.className = 'usage-hover-title';
    title.textContent = t('남은 사용량');
    const badge = document.createElement('span');
    badge.className = 'usage-hover-badge';
    badge.textContent = state.usageRequest ? t('확인 중') : '-';
    head.append(title, badge);
    pop.appendChild(head);
    const note = document.createElement('div');
    note.className = 'usage-hover-sub';
    note.textContent = state.usageRequest ? t('연동된 AI 사용량을 불러오는 중...') : t('사용량 정보를 불러올 수 없습니다.');
    pop.appendChild(note);
  } else if (connected.length === 0) {
    const head = document.createElement('div');
    head.className = 'usage-hover-head';
    const title = document.createElement('span');
    title.className = 'usage-hover-title';
    title.textContent = t('남은 사용량');
    head.appendChild(title);
    pop.appendChild(head);
    const note = document.createElement('div');
    note.className = 'usage-hover-sub';
    note.textContent = t('연동된 AI 계정이 없습니다.');
    pop.appendChild(note);
  } else {
    const provider = resolveActiveUsageProvider(connected)!;
    if (connected.length > 1) {
      pop.appendChild(buildUsageTabsBar(connected, provider.id, nextId => {
        state.usageActiveTab = nextId;
        renderUsageHoverPopover();
        repositionUsageHoverPopover(true);
      }));
    }

    const sec = document.createElement('div');
    sec.className = 'usage-hover-provider';

    const head = document.createElement('div');
    head.className = 'usage-hover-head';
    const title = document.createElement('span');
    title.className = 'usage-hover-title';
    title.textContent = provider.label;
    const badge = document.createElement('span');
    badge.className = 'usage-hover-badge';
    badge.textContent = provider.planType ? provider.planType.toUpperCase() : t('연동됨');
    head.append(title, badge);
    sec.appendChild(head);

    const groups = provider.groups && provider.groups.length > 0
      ? provider.groups
      : (provider.primary || provider.secondary ? [{ name: '', primary: provider.primary, secondary: provider.secondary }] : []);

    if (groups.length > 0) {
      for (const group of groups) {
        if (group.name) {
          const gLbl = document.createElement('div');
          gLbl.className = 'usage-hover-sub';
          gLbl.style.fontWeight = '600';
          gLbl.style.color = 'var(--text-secondary)';
          gLbl.textContent = group.name;
          sec.appendChild(gLbl);
        }
        const windows = [group.primary, group.secondary].filter((w): w is UsageWindowSnapshot => Boolean(w));
        for (const win of windows) {
          const weeklyBlocked = isWeeklyUsageBlocked(win, group.secondary);
          const rem = weeklyBlocked ? 0 : win.remainingPercent;
          const sev = remainingSeverityClass(rem);
          const row = document.createElement('div');
          row.className = 'usage-hover-row';

          const top = document.createElement('div');
          top.className = 'usage-hover-row-top';
          const lbl = document.createElement('span');
          lbl.textContent = formatWindowShortLabel(win.windowDurationMins);
          const pct = document.createElement('span');
          pct.className = `mono-text ${sev}`.trim();
          pct.textContent = t('{rem}% 남음', { rem });
          top.append(lbl, pct);

          const track = document.createElement('div');
          track.className = 'usage-bar-track';
          const fill = document.createElement('div');
          fill.className = `usage-bar-fill ${sev}`.trim();
          fill.style.width = `${rem}%`;
          track.appendChild(fill);

          if (win.resetsAt || weeklyBlocked) {
            const sub = document.createElement('div');
            sub.className = 'usage-hover-sub';
            sub.textContent = weeklyBlocked ? t('주간 초기화 시 사용 가능') : formatResetCountdown(win.resetsAt);
            row.append(top, track, sub);
          } else {
            row.append(top, track);
          }
          sec.appendChild(row);
        }
      }
    } else {
      const tok = getActiveSessionTokenUsage(provider.id);
      const sub = document.createElement('div');
      sub.className = 'usage-hover-sub';
      sub.textContent = tok
        ? t('현재 세션 {tokens} tok 사용', { tokens: formatTokenCount(tok.totalTokens) })
        : (provider.note ?? t('연동됨 · 세션 토큰 대기 중'));
      sec.appendChild(sub);
    }
    pop.appendChild(sec);
  }

  const foot = document.createElement('div');
  foot.className = 'usage-hover-foot';
  const hint = document.createElement('span');
  hint.textContent = t('클릭하여 상세 보기');
  const time = document.createElement('span');
  time.textContent = usage?.fetchedAt ? shortTime(usage.fetchedAt) : '';
  foot.append(hint, time);
  pop.appendChild(foot);
}

function showUsageHoverPopover(): void {
  if (state.usageHoverHideTimer !== null) {
    window.clearTimeout(state.usageHoverHideTimer);
    state.usageHoverHideTimer = null;
  }
  const modal = document.getElementById('usageModal');
  if (modal && !modal.classList.contains('hidden')) return;
  const anchor = document.getElementById('usageBtn');
  const pop = document.getElementById('usageHoverPopover');
  if (!anchor || !pop) return;
  renderUsageHoverPopover();
  pop.classList.remove('hidden');
  repositionUsageHoverPopover();
}

function hideUsageHoverPopover(immediate = false): void {
  if (state.usageHoverHideTimer !== null) {
    window.clearTimeout(state.usageHoverHideTimer);
    state.usageHoverHideTimer = null;
  }
  const doHide = () => {
    document.getElementById('usageHoverPopover')?.classList.add('hidden');
  };
  if (immediate) {
    doHide();
    return;
  }
  state.usageHoverHideTimer = window.setTimeout(() => {
    state.usageHoverHideTimer = null;
    doHide();
  }, 150);
}

function renderUsage(): void {
  const connected = getConnectedUsageProviders();
  const activeEngine = getOrchestratorEngine(state.activeDetail?.snapshot.codex);
  const ringProvider = connected.find(p => p.id === activeEngine && (p.primary || p.secondary))
    ?? connected.find(p => p.primary || p.secondary);
  setUsageArcRemaining('usageArc5h', isWeeklyUsageBlocked(ringProvider?.primary, ringProvider?.secondary)
    ? 0 : ringProvider?.primary ? ringProvider.primary.remainingPercent : null);
  setUsageArcRemaining('usageArcWeek', ringProvider?.secondary ? ringProvider.secondary.remainingPercent : null);

  const hoverPop = document.getElementById('usageHoverPopover');
  if (hoverPop && !hoverPop.classList.contains('hidden')) {
    renderUsageHoverPopover();
    repositionUsageHoverPopover(true);
  }
  const modal = document.getElementById('usageModal');
  if (modal && !modal.classList.contains('hidden')) {
    renderUsageModal();
  }
}

function renderUsageModal(): void {
  const container = el<HTMLDivElement>('usageModalContent');
  clearChildren(container);
  const usage = state.usage;

  if (!usage) {
    const loading = document.createElement('div');
    loading.className = 'muted-text';
    loading.style.fontSize = '12.5px';
    loading.textContent = state.usageRequest ? t('실시간 사용량을 불러오는 중입니다...') : t('사용량 정보를 불러올 수 없습니다.');
    container.appendChild(loading);
    return;
  }

  const connected = getConnectedUsageProviders();
  if (connected.length === 0) {
    const emptyCard = document.createElement('div');
    emptyCard.className = 'settings-card';
    const note = document.createElement('div');
    note.className = 'settings-hint';
    note.textContent = t('연동된 AI 계정이 없습니다. 사용할 AI CLI에 로그인하면 실시간 사용량이 자동으로 표시됩니다.');
    emptyCard.appendChild(note);
    container.appendChild(emptyCard);
    return;
  }

  const provider = resolveActiveUsageProvider(connected)!;
  if (connected.length > 1) {
    container.appendChild(buildUsageTabsBar(connected, provider.id, nextId => {
      state.usageActiveTab = nextId;
      renderUsageModal();
    }));
  }

  {
    const group = document.createElement('div');
    group.className = 'settings-group';
    const gTitle = document.createElement('div');
    gTitle.className = 'settings-group-title';
    gTitle.textContent = provider.label;
    group.appendChild(gTitle);

    const card = document.createElement('div');
    card.className = 'settings-card';

    const head = document.createElement('div');
    head.className = 'settings-card-head';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'settings-card-name';
    const dot = document.createElement('span');
    dot.className = 'status-dot dot-ready';
    const nameTxt = document.createElement('span');
    nameTxt.textContent = provider.planType ? `${provider.label} (${provider.planType.toUpperCase()})` : provider.label;
    titleWrap.append(dot, nameTxt);
    const fetched = document.createElement('span');
    fetched.className = 'muted-text';
    fetched.style.fontSize = '11px';
    fetched.textContent = t('{time} 기준', { time: shortTime(usage.fetchedAt) });
    head.append(titleWrap, fetched);
    card.appendChild(head);

    const groups = provider.groups && provider.groups.length > 0
      ? provider.groups
      : (provider.primary || provider.secondary ? [{ name: '', primary: provider.primary, secondary: provider.secondary }] : []);

    for (const grp of groups) {
      if (grp.name) {
        const gSub = document.createElement('div');
        gSub.className = 'settings-row-label';
        gSub.style.fontWeight = '600';
        gSub.style.marginTop = '2px';
        gSub.textContent = grp.name;
        card.appendChild(gSub);
      }
      const windows = [grp.primary, grp.secondary].filter((w): w is UsageWindowSnapshot => Boolean(w));
      for (const win of windows) {
        const weeklyBlocked = isWeeklyUsageBlocked(win, grp.secondary);
        const rem = weeklyBlocked ? 0 : win.remainingPercent;
        const sev = remainingSeverityClass(rem);
        const block = document.createElement('div');
        block.className = 'usage-meter-block';

        const top = document.createElement('div');
        top.className = 'usage-meter-top';
        const lbl = document.createElement('span');
        lbl.className = 'usage-meter-title';
        lbl.textContent = formatWindowDuration(win.windowDurationMins);
        const pct = document.createElement('span');
        pct.className = `usage-meter-pct ${sev}`.trim();
        pct.textContent = t('{rem}% 남음', { rem });
        top.append(lbl, pct);

        const track = document.createElement('div');
        track.className = 'usage-bar-track is-lg';
        const fill = document.createElement('div');
        fill.className = `usage-bar-fill ${sev}`.trim();
        fill.style.width = `${rem}%`;
        track.appendChild(fill);

        const sub = document.createElement('div');
        sub.className = 'usage-meter-sub';
        const resetTxt = document.createElement('span');
        resetTxt.textContent = weeklyBlocked ? t('주간 초기화 시 사용 가능') : formatResetCountdown(win.resetsAt);
        const usedTxt = document.createElement('span');
        usedTxt.textContent = t('{pct}% 사용됨', { pct: win.usedPercent });
        sub.appendChild(resetTxt);
        if (!weeklyBlocked) sub.appendChild(usedTxt);

        block.append(top, track, sub);
        card.appendChild(block);
      }
    }

    if (provider.resetCreditsAvailable > 0 || provider.creditsUnlimited || (provider.creditsBalance && provider.creditsBalance !== '0')) {
      const creditHint = document.createElement('div');
      creditHint.className = 'settings-hint';
      const notes: string[] = [];
      if (provider.resetCreditsAvailable > 0) {
        notes.push(t('한도 초기화 크레딧 {count}회 보유', { count: provider.resetCreditsAvailable }));
      }
      if (provider.creditsUnlimited) {
        notes.push(t('추가 크레딧 무제한'));
      } else if (provider.creditsBalance && provider.creditsBalance !== '0') {
        notes.push(t('추가 크레딧 잔액: {balance}', { balance: provider.creditsBalance }));
      }
      creditHint.textContent = notes.join(' · ');
      card.appendChild(creditHint);
    }

    const tok = getActiveSessionTokenUsage(provider.id);
    if (tok) {
      const grid = document.createElement('div');
      grid.className = 'usage-token-grid';
      const cells: Array<[string, string]> = [
        [t('세션 합계'), formatTokenCount(tok.totalTokens)],
        [t('입력 토큰'), `${formatTokenCount(tok.inputTokens)}${tok.cachedInputTokens > 0 ? ` (${t('캐시 {count}', { count: formatTokenCount(tok.cachedInputTokens) })})` : ''}`],
        [t('출력 토큰'), formatTokenCount(tok.outputTokens)],
        [t('추론 토큰'), formatTokenCount(tok.reasoningTokens)],
      ];
      for (const [k, v] of cells) {
        const cell = document.createElement('div');
        cell.className = 'usage-token-cell';
        const kEl = document.createElement('span');
        kEl.className = 'usage-token-k';
        kEl.textContent = k;
        const vEl = document.createElement('span');
        vEl.className = 'usage-token-v';
        vEl.textContent = v;
        cell.append(kEl, vEl);
        grid.appendChild(cell);
      }
      card.appendChild(grid);

      if (tok.contextWindow && tok.contextWindow > 0) {
        const ctxRem = Math.max(0, Math.min(100, Math.round(((tok.contextWindow - tok.totalTokens) / tok.contextWindow) * 100)));
        const sev = remainingSeverityClass(ctxRem);
        const ctxBlock = document.createElement('div');
        ctxBlock.className = 'usage-meter-block';
        const ctxTop = document.createElement('div');
        ctxTop.className = 'usage-meter-sub';
        const ctxLbl = document.createElement('span');
        ctxLbl.textContent = `${t('컨텍스트 여유')} (${formatTokenCount(Math.max(0, tok.contextWindow - tok.totalTokens))} / ${formatTokenCount(tok.contextWindow)})`;
        const ctxVal = document.createElement('span');
        ctxVal.className = `mono-text ${sev}`.trim();
        ctxVal.textContent = t('{rem}% 남음', { rem: ctxRem });
        ctxTop.append(ctxLbl, ctxVal);
        const track = document.createElement('div');
        track.className = 'usage-bar-track';
        const fill = document.createElement('div');
        fill.className = `usage-bar-fill ${sev}`.trim();
        fill.style.width = `${ctxRem}%`;
        track.appendChild(fill);
        ctxBlock.append(ctxTop, track);
        card.appendChild(ctxBlock);
      }
    }

    if (provider.note) {
      const noteEl = document.createElement('div');
      noteEl.className = 'settings-hint';
      noteEl.textContent = provider.note;
      card.appendChild(noteEl);
    }

    group.appendChild(card);
    container.appendChild(group);
  }
}

function loadUsage(refresh = false): Promise<void> {
  if (state.usageRequest) return state.usageRequest;
  state.usageRequest = api<UsageSnapshot>(`/api/usage${refresh ? '?refresh=1' : ''}`)
    .then(usage => { state.usage = usage; })
    .catch(() => {})
    .finally(() => {
      state.usageRequest = null;
      renderUsage();
      refreshUsageAlerts();
    });
  renderUsage();
  return state.usageRequest;
}

interface CliSetupGuide {
  readonly key: 'codex' | 'agy' | 'hcom';
  readonly title: string;
  readonly roleTag: string;
  readonly installCmd: string;
  readonly loginCmd?: string;
  readonly altHint?: string;
  readonly docsUrl: string;
}

const CLI_SETUP_GUIDES: readonly CliSetupGuide[] = [
  {
    key: 'codex',
    title: 'Codex CLI',
    roleTag: 'AI CLI · 택 1 이상',
    installCmd: 'npm install -g @openai/codex',
    loginCmd: 'codex login',
    altHint: '설치 후 터미널에서 codex login으로 로그인',
    docsUrl: 'https://learn.chatgpt.com/docs/codex/cli',
  },
  {
    key: 'agy',
    title: 'Antigravity CLI (agy)',
    roleTag: 'AI CLI · 택 1 이상',
    installCmd: 'irm https://antigravity.google/cli/install.ps1 | iex',
    loginCmd: 'agy',
    altHint: '설치 후 터미널에서 agy 실행해 Google 로그인',
    docsUrl: 'https://antigravity.google/docs/getting-started?tab=cli',
  },
  {
    key: 'hcom',
    title: 'hcom CLI',
    roleTag: '워커 협업 필수',
    installCmd: 'irm https://github.com/aannoo/hcom/releases/latest/download/hcom-installer.ps1 | iex',
    altHint: '또는 uv tool install hcom',
    docsUrl: 'https://github.com/aannoo/hcom',
  },
];

function isCliReady(check: CliCheck): boolean {
  return check.ok && check.authenticated !== false;
}

function needsInitialCliSetup(diag: CliDiagnostics): boolean {
  const hasAnyAiCli = isCliReady(diag.codex) || isCliReady(diag.agy);
  return !diag.hcom.ok || !hasAnyAiCli;
}

function hasAnyOpenModal(): boolean {
  for (const id of ['cliSetupModal', 'fileDiffModal', 'renameModal', 'assignFolderModal', 'sectionNameModal', 'addWorkerModal', 'registerModal', 'usageModal', 'settingsModal']) {
    const modal = document.getElementById(id);
    if (modal && !modal.classList.contains('hidden')) return true;
  }
  return false;
}

function renderCliSetupModal(): void {
  const summaryEl = el<HTMLDivElement>('cliSetupSummary');
  const listEl = el<HTMLDivElement>('cliSetupList');
  const recheckBtn = el<HTMLButtonElement>('cliSetupRecheckBtn');
  const doneBtn = el<HTMLButtonElement>('cliSetupDoneBtn');

  recheckBtn.disabled = state.cliSetupChecking;
  recheckBtn.textContent = state.cliSetupChecking ? t('확인 중...') : t('다시 확인');

  const diag = state.diagnostics;
  listEl.innerHTML = '';

  if (!diag) {
    summaryEl.className = 'cli-setup-summary';
    summaryEl.textContent = t('로컬 PC의 CLI 설치 및 로그인 상태를 확인하는 중입니다...');
    doneBtn.textContent = t('나중에 하기');
    return;
  }

  const ready = !needsInitialCliSetup(diag);
  summaryEl.className = `cli-setup-summary${ready ? ' is-ready' : ''}`;
  if (ready) {
    summaryEl.textContent = t('필수 CLI 환경이 모두 준비되었습니다. 바로 프로젝트를 등록해 작업을 시작할 수 있습니다.');
    doneBtn.textContent = t('시작하기');
  } else {
    summaryEl.textContent = t('hcom_gui는 로컬에 설치된 AI CLI와 연동해 동작합니다. 아래에서 미설치·미로그인 항목을 PowerShell에서 준비한 뒤 “다시 확인”을 눌러 주세요. (Codex CLI 또는 Antigravity CLI 중 1개 이상과 hcom CLI 필요)');
    doneBtn.textContent = t('나중에 하기');
  }

  for (const guide of CLI_SETUP_GUIDES) {
    const check = diag[guide.key];
    const card = document.createElement('div');
    card.className = 'cli-setup-card';

    const head = document.createElement('div');
    head.className = 'cli-setup-card-head';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'cli-setup-title-wrap';
    const nameEl = document.createElement('strong');
    nameEl.textContent = guide.title;
    const roleTag = document.createElement('span');
    roleTag.className = 'cli-setup-role-tag';
    roleTag.textContent = t(guide.roleTag);
    titleWrap.append(nameEl, roleTag);

    const badge = document.createElement('span');
    if (isCliReady(check)) {
      badge.className = 'cli-setup-badge is-ready';
      badge.textContent = t('준비됨');
    } else if (check.ok && check.authenticated === false) {
      badge.className = 'cli-setup-badge is-auth';
      badge.textContent = t('로그인 필요');
    } else {
      badge.className = 'cli-setup-badge is-missing';
      badge.textContent = t('미설치');
    }

    head.append(titleWrap, badge);
    card.appendChild(head);

    const detail = document.createElement('div');
    detail.className = 'cli-setup-detail';
    if (isCliReady(check)) {
      detail.textContent = check.version ? t('버전: {version}', { version: check.version }) : t('연결 준비 완료');
    } else if (check.ok && check.authenticated === false) {
      detail.textContent = check.authReason || t('터미널에서 먼저 로그인해 주세요.');
    } else {
      detail.textContent = check.error || t('실행 파일을 찾을 수 없습니다. 아래 명령어로 설치해 주세요.');
    }
    card.appendChild(detail);

    if (!isCliReady(check)) {
      const cmdToRun = !check.ok ? guide.installCmd : (guide.loginCmd || guide.installCmd);
      const cmdRow = document.createElement('div');
      cmdRow.className = 'cli-setup-cmd-row';

      const codeEl = document.createElement('code');
      codeEl.className = 'cli-setup-cmd-code';
      codeEl.textContent = cmdToRun;

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-outline btn-xs';
      copyBtn.textContent = t('복사');
      copyBtn.addEventListener('click', () => { void copyText(cmdToRun, copyBtn); });

      cmdRow.append(codeEl, copyBtn);
      card.appendChild(cmdRow);

      const actions = document.createElement('div');
      actions.className = 'cli-setup-actions';
      const hintEl = document.createElement('span');
      hintEl.textContent = !check.ok && guide.altHint ? t(guide.altHint) : t('완료 후 하단의 다시 확인을 눌러 주세요.');
      const docsLink = document.createElement('a');
      docsLink.className = 'cli-setup-link';
      docsLink.href = guide.docsUrl;
      docsLink.target = '_blank';
      docsLink.rel = 'noopener noreferrer';
      docsLink.textContent = t('공식 안내 열기 ↗');
      actions.append(hintEl, docsLink);
      card.appendChild(actions);
    }

    listEl.appendChild(card);
  }
}

function openCliSetupModal(): void {
  renderCliSetupModal();
  openModal('cliSetupModal');
}

async function loadDiagnostics(refresh = false): Promise<void> {
  state.cliSetupChecking = true;
  if (!el<HTMLElement>('cliSetupModal').classList.contains('hidden')) {
    renderCliSetupModal();
  }
  try {
    state.diagnostics = await api<CliDiagnostics>(`/api/diagnostics${refresh ? '?refresh=1' : ''}`);
    renderDiagnostics();
    if (!el<HTMLElement>('settingsModal').classList.contains('hidden')) {
      renderSettingsModal();
    }
    if (!el<HTMLElement>('cliSetupModal').classList.contains('hidden')) {
      renderCliSetupModal();
    } else if (!state.cliSetupAutoShown && needsInitialCliSetup(state.diagnostics)) {
      state.cliSetupAutoShown = true;
      if (!hasAnyOpenModal()) {
        openCliSetupModal();
      }
    } else if (!state.cliSetupAutoShown) {
      state.cliSetupAutoShown = true;
    }
  } catch {
  } finally {
    state.cliSetupChecking = false;
    if (!el<HTMLElement>('cliSetupModal').classList.contains('hidden')) {
      renderCliSetupModal();
    }
  }
}

function isOrchestratorBusy(detail: NonNullable<typeof state.activeDetail>): boolean {
  const status = detail.snapshot.codex.status;
  if (status === 'running' || status === 'starting') return true;
  if (status === 'stopped') return false;
  return detail.requests.some(r => r.mode !== 'direct_worker' && ACTIVE_REQUEST_STATUSES.has(r.status));
}

function isWorkerBusy(_detail: NonNullable<typeof state.activeDetail>, worker: WorkerRecord): boolean {
  return worker.status === 'working' || worker.status === 'starting';
}

async function handleSwitchOrchestratorEngine(nextEngine: AiEngine): Promise<void> {
  const detail = state.activeDetail;
  if (!detail || state.settingsSwitching) return;
  const projectId = detail.snapshot.project.projectId;
  if (getOrchestratorEngine(detail.snapshot.codex) === nextEngine) return;
  const errBox = el<HTMLDivElement>('settingsError');
  errBox.classList.add('hidden');
  state.settingsSwitching = true;
  renderSettingsModal();
  try {
    const res = await api<{ codex: CodexRecord }>(`/api/projects/${encodeURIComponent(projectId)}/codex/settings`, {
      method: 'PATCH',
      body: JSON.stringify({ aiEngine: nextEngine }),
    });
    applyEventDelta(projectId, { codex: res.codex });
    showNotice(t('오케스트레이터 AI를 {engine}(으)로 변경했습니다.', { engine: engineLabel(nextEngine) }), false, 1800);
  } catch (error) {
    errBox.textContent = error instanceof Error ? error.message : String(error);
    errBox.classList.remove('hidden');
  } finally {
    state.settingsSwitching = false;
    renderSettingsModal();
  }
}

async function handleSwitchWorkerEngine(workerId: string, nextEngine: AiEngine): Promise<void> {
  const detail = state.activeDetail;
  if (!detail || state.settingsSwitching) return;
  const projectId = detail.snapshot.project.projectId;
  const worker = detail.snapshot.workers.find(w => w.workerId === workerId);
  if (!worker || getWorkerEngine(worker) === nextEngine) return;
  const errBox = el<HTMLDivElement>('settingsError');
  errBox.classList.add('hidden');
  state.settingsSwitching = true;
  renderSettingsModal();
  try {
    showNotice(t('워커({name}) AI를 {engine}(으)로 변경하는 중입니다...', { name: worker.name, engine: engineLabel(nextEngine) }));
    const res = await api<{ worker: WorkerRecord }>(`/api/projects/${encodeURIComponent(projectId)}/workers/${encodeURIComponent(workerId)}/settings`, {
      method: 'PATCH',
      body: JSON.stringify({ aiEngine: nextEngine, applyNow: true }),
    });
    applyEventDelta(projectId, { worker: res.worker });
    showNotice(t('워커({name}) AI가 {engine}(으)로 변경되었습니다.', { name: worker.name, engine: engineLabel(nextEngine) }), false, 1800);
  } catch (error) {
    showNotice(null);
    errBox.textContent = error instanceof Error ? error.message : String(error);
    errBox.classList.remove('hidden');
  } finally {
    state.settingsSwitching = false;
    renderSettingsModal();
  }
}

function buildAppearanceAndCliSettingsGroups(): HTMLElement[] {
  // 1. 화면 테마 (라이트 / 시스템 / 다크)
  const themeGroup = document.createElement('div');
  themeGroup.className = 'settings-group';
  const themeTitle = document.createElement('div');
  themeTitle.className = 'settings-group-title';
  themeTitle.textContent = t('화면 테마');
  themeGroup.appendChild(themeTitle);

  const themeCard = document.createElement('div');
  themeCard.className = 'settings-card';
  const themeRow = document.createElement('div');
  themeRow.className = 'settings-row';
  const themeLbl = document.createElement('span');
  themeLbl.className = 'settings-row-label';
  themeLbl.textContent = t('테마 모드');
  const themeSeg = document.createElement('div');
  themeSeg.className = 'engine-segmented';
  for (const [mode, label] of [['light', '라이트'], ['system', '시스템'], ['dark', '다크']] as const) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `engine-seg-btn${state.themeMode === mode ? ' is-active' : ''}`;
    btn.textContent = t(label);
    btn.addEventListener('click', () => {
      applyThemeMode(mode);
      renderSettingsModal();
    });
    themeSeg.appendChild(btn);
  }
  themeRow.append(themeLbl, themeSeg);
  themeCard.appendChild(themeRow);
  themeGroup.appendChild(themeCard);

  // 1-2. 앱 언어 (한국어 / English)
  const langGroup = document.createElement('div');
  langGroup.className = 'settings-group';
  const langTitle = document.createElement('div');
  langTitle.className = 'settings-group-title';
  langTitle.textContent = t('언어');
  langGroup.appendChild(langTitle);

  const langCard = document.createElement('div');
  langCard.className = 'settings-card';
  const langRow = document.createElement('div');
  langRow.className = 'settings-row';
  const langLbl = document.createElement('span');
  langLbl.className = 'settings-row-label';
  langLbl.textContent = t('앱 언어');
  const langSeg = document.createElement('div');
  langSeg.className = 'engine-segmented';
  const currentLang = getLanguage();
  for (const [langCode, label] of [['ko', '한국어'], ['en', 'English']] as const) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `engine-seg-btn${currentLang === langCode ? ' is-active' : ''}`;
    btn.dataset.languageOption = langCode;
    btn.textContent = label;
    btn.disabled = state.languageSaving;
    btn.setAttribute('aria-pressed', String(currentLang === langCode));
    btn.addEventListener('click', () => {
      if (getLanguage() === langCode) return;
      void applyLanguageChange(langCode);
    });
    langSeg.appendChild(btn);
  }
  langRow.append(langLbl, langSeg);
  const langHint = document.createElement('div');
  langHint.className = 'settings-hint';
  langHint.textContent = t('화면 언어를 변경합니다. AI 응답과 대화 내용은 변경하지 않습니다.');
  langCard.append(langRow, langHint);
  langGroup.appendChild(langCard);

  // 2. CLI 환경 진단
  const cliGroup = document.createElement('div');
  cliGroup.className = 'settings-group';
  const cliTitleRow = document.createElement('div');
  cliTitleRow.className = 'settings-card-head';
  const cliTitle = document.createElement('div');
  cliTitle.className = 'settings-group-title';
  cliTitle.textContent = t('로컬 CLI 연결 상태');
  const cliActions = document.createElement('div');
  cliActions.className = 'settings-cli-actions';
  const setupGuideBtn = document.createElement('button');
  setupGuideBtn.type = 'button';
  setupGuideBtn.className = 'btn btn-outline btn-xs';
  setupGuideBtn.textContent = t('설치 안내');
  setupGuideBtn.addEventListener('click', () => {
    closeModal('settingsModal');
    openCliSetupModal();
  });
  const recheckBtn = document.createElement('button');
  recheckBtn.type = 'button';
  recheckBtn.className = 'btn btn-outline btn-xs';
  recheckBtn.textContent = t('다시 확인');
  recheckBtn.addEventListener('click', () => {
    void loadDiagnostics(true);
    void loadCliUpdates(true);
  });
  cliActions.append(setupGuideBtn, recheckBtn);
  cliTitleRow.append(cliTitle, cliActions);
  cliGroup.appendChild(cliTitleRow);

  const cliCard = document.createElement('div');
  cliCard.className = 'settings-card';
  const diag = state.diagnostics;
  if (!diag) {
    const loading = document.createElement('div');
    loading.className = 'settings-hint';
    loading.textContent = t('CLI 연결 상태를 확인하는 중입니다...');
    cliCard.appendChild(loading);
  } else {
    for (const [key, label, check] of [
      ['codex', 'Codex CLI', diag.codex],
      ['hcom', 'hcom CLI', diag.hcom],
      ['agy', 'Antigravity (agy)', diag.agy],
    ] as const) {
      const row = document.createElement('div');
      row.className = 'settings-row';
      const left = document.createElement('div');
      left.className = 'settings-card-name';
      const dot = document.createElement('span');
      dot.className = `status-dot ${check.ok && check.authenticated !== false ? 'dot-ready' : 'dot-error'}`;
      const name = document.createElement('span');
      name.className = 'settings-row-label';
      name.textContent = label;
      left.append(dot, name);

      const rightWrap = document.createElement('div');
      rightWrap.className = 'cli-update-right';

      const verSpan = document.createElement('span');
      verSpan.className = 'mono-text truncate';
      verSpan.style.fontSize = '11.5px';
      verSpan.style.maxWidth = '220px';
      verSpan.title = check.path || check.error || check.authReason || '';
      verSpan.textContent = !check.ok
        ? (check.error || t('미설치'))
        : (check.authenticated === false
          ? (check.authReason || t('로그인 필요'))
          : (check.version || t('연결됨')));
      rightWrap.appendChild(verSpan);

      const upd = state.cliUpdates?.items?.[key];
      if (check.ok && upd?.updateAvailable && upd.latestVersion) {
        const pill = document.createElement('span');
        pill.className = 'cli-update-pill';
        pill.textContent = `→ v${upd.latestVersion}`;
        rightWrap.appendChild(pill);

        if (upd.canSelfUpdate) {
          const updating = state.cliUpdatingKeys.has(key);
          const updBtn = document.createElement('button');
          updBtn.type = 'button';
          updBtn.className = 'btn btn-primary btn-xs';
          updBtn.disabled = updating;
          updBtn.textContent = updating ? t('업데이트 중...') : t('업데이트');
          updBtn.addEventListener('click', () => { void handleRunCliUpdate(key, label); });
          rightWrap.appendChild(updBtn);
        } else if (upd.updateCommand) {
          const copyBtn = document.createElement('button');
          copyBtn.type = 'button';
          copyBtn.className = 'btn btn-outline btn-xs';
          copyBtn.title = upd.note || upd.updateCommand;
          copyBtn.textContent = t('명령 복사');
          copyBtn.addEventListener('click', () => {
            void navigator.clipboard?.writeText(upd.updateCommand!).then(() => {
              showNotice(t('{label} 업데이트 명령을 복사했습니다: {cmd}', { label, cmd: upd.updateCommand! }), false, 2600);
            });
          });
          rightWrap.appendChild(copyBtn);
        }
      } else if (check.ok && upd?.note) {
        const noteSpan = document.createElement('span');
        noteSpan.className = 'cli-update-note';
        noteSpan.textContent = t(upd.note);
        rightWrap.appendChild(noteSpan);
        if (upd.canSelfUpdate) {
          const updating = state.cliUpdatingKeys.has(key);
          const checkBtn = document.createElement('button');
          checkBtn.type = 'button';
          checkBtn.className = 'btn btn-outline btn-xs';
          checkBtn.disabled = updating;
          checkBtn.textContent = updating ? t('확인 중...') : t('업데이트 확인');
          checkBtn.addEventListener('click', () => { void handleRunCliUpdate(key, label); });
          rightWrap.appendChild(checkBtn);
        }
      }

      row.append(left, rightWrap);
      cliCard.appendChild(row);
    }
  }
  cliGroup.appendChild(cliCard);

  const deliveryGroup = document.createElement('div');
  deliveryGroup.className = 'settings-group';
  const deliveryTitle = document.createElement('div');
  deliveryTitle.className = 'settings-group-title';
  deliveryTitle.textContent = t('메시지 전송');
  const deliveryCard = document.createElement('div');
  deliveryCard.className = 'settings-card';
  const deliveryRow = document.createElement('div');
  deliveryRow.className = 'settings-row';
  const deliveryLabel = document.createElement('span');
  deliveryLabel.className = 'settings-row-label';
  deliveryLabel.textContent = t('작업 중 Enter 동작');
  const deliveryOptions = document.createElement('div');
  deliveryOptions.className = 'engine-segmented';
  for (const [value, label] of [['queue', '다음 메시지 예약'], ['steer', '현재 작업 조정']] as const) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `engine-seg-btn${state.messageDelivery === value ? ' is-active' : ''}`;
    button.dataset.deliveryOption = value;
    button.textContent = t(label);
    button.disabled = state.messageDeliverySaving;
    button.setAttribute('aria-pressed', String(state.messageDelivery === value));
    button.addEventListener('click', async () => {
      if (state.messageDeliverySaving || state.messageDelivery === value) return;
      state.messageDeliverySaving = true;
      renderSettingsModal();
      try {
        await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ messageDelivery: value }) });
        state.messageDelivery = value;
        syncComposerSendButton();
      } catch {
        showNotice(t('전송 설정을 저장하지 못했습니다. 다시 시도해 주세요.'), true);
      } finally {
        state.messageDeliverySaving = false;
        renderSettingsModal();
      }
    });
    deliveryOptions.appendChild(button);
  }
  const deliveryHint = document.createElement('div');
  deliveryHint.className = 'settings-hint';
  deliveryHint.textContent = t('기본은 다음 메시지 예약입니다. 현재 작업 조정은 Codex에서 지원하며, 지원하지 않는 상태에서는 예약합니다.');
  deliveryRow.append(deliveryLabel, deliveryOptions);
  deliveryCard.append(deliveryRow, deliveryHint);
  deliveryGroup.append(deliveryTitle, deliveryCard);
  const accessGroup = document.createElement('div');
  accessGroup.className = 'settings-group';
  const accessTitle = document.createElement('div');
  accessTitle.className = 'settings-group-title';
  accessTitle.textContent = t('로컬 인증 파일 사용 동의');
  accessGroup.appendChild(accessTitle);
  const accessCard = document.createElement('div');
  accessCard.className = 'settings-card';
  const accessHint = document.createElement('div');
  accessHint.className = 'settings-hint';
  accessHint.textContent = t('기본 OFF입니다. Claude는 로컬 토큰으로 공식 사용량 API를 조회하며, Gemini는 로컬 로그인 여부만 확인합니다.');
  accessCard.appendChild(accessHint);
  for (const provider of ['claude', 'gemini'] as const) {
    const row = document.createElement('label');
    row.className = 'settings-row';
    const text = document.createElement('span'); text.textContent = provider === 'claude' ? 'Claude' : 'Gemini';
    const checkbox = document.createElement('input'); checkbox.type = 'checkbox';
    checkbox.checked = state.usageAccess[provider]; checkbox.disabled = state.usageAccessSaving;
    checkbox.dataset.usageAccess = provider;
    checkbox.addEventListener('change', async () => {
      const next = { ...state.usageAccess, [provider]: checkbox.checked };
      state.usageAccessSaving = true; renderSettingsModal();
      try {
        await api('/api/usage/access', { method: 'PATCH', body: JSON.stringify(next) });
        state.usageAccess = next;
        renderUsage();
      } catch { showNotice(t('사용량 조회 동의를 저장하지 못했습니다.'), true); }
      finally { state.usageAccessSaving = false; renderSettingsModal(); }
    });
    row.append(text, checkbox); accessCard.appendChild(row);
  }
  accessGroup.appendChild(accessCard);
  return [themeGroup, langGroup, deliveryGroup, accessGroup, cliGroup];
}

function buildAppUpdateSettingsGroup(): HTMLElement {
  const group = document.createElement('div');
  group.className = 'settings-group';
  const title = document.createElement('div');
  title.className = 'settings-group-title';
  title.textContent = t('앱 정보 및 업데이트');
  group.appendChild(title);

  const card = document.createElement('div');
  card.className = 'settings-card';

  const verRow = document.createElement('div');
  verRow.className = 'settings-row';
  const verLbl = document.createElement('span');
  verLbl.className = 'settings-row-label';
  verLbl.textContent = t('현재 버전');
  const verVal = document.createElement('span');
  verVal.className = 'mono-text';
  verVal.style.fontSize = '12px';
  verVal.textContent = `v${state.config.version}`;
  verRow.append(verLbl, verVal);
  card.appendChild(verRow);

  const dirRow = document.createElement('div');
  dirRow.className = 'settings-row';
  const dirLbl = document.createElement('span');
  dirLbl.className = 'settings-row-label';
  dirLbl.textContent = t('사용자 데이터 경로');
  const dirVal = document.createElement('span');
  dirVal.className = 'mono-text truncate';
  dirVal.style.fontSize = '11.5px';
  dirVal.style.maxWidth = '320px';
  dirVal.title = state.config.dataDir || '-';
  dirVal.textContent = state.config.dataDir || '-';
  dirRow.append(dirLbl, dirVal);
  card.appendChild(dirRow);

  group.appendChild(card);
  return group;
}

function renderSettingsModal(): void {
  const detail = state.activeDetail;
  const projLabel = el<HTMLElement>('settingsProjectLabel');
  const content = el<HTMLDivElement>('settingsContent');
  clearChildren(content);

  if (!detail) {
    projLabel.textContent = t('선택된 프로젝트 없음');
    const empty = document.createElement('div');
    empty.className = 'muted-text';
    empty.style.fontSize = '12.5px';
    empty.textContent = t('왼쪽 목록에서 프로젝트를 선택하면 오케스트레이터와 워커의 AI를 설정할 수 있습니다.');
    content.appendChild(empty);
    for (const g of buildAppearanceAndCliSettingsGroups()) content.appendChild(g);
    content.appendChild(buildAppUpdateSettingsGroup());
    return;
  }

  const { project, codex, workers } = detail.snapshot;
  projLabel.textContent = project.name;
  const projectId = project.projectId;

  // 1. 오케스트레이터 AI 설정
  const orchGroup = document.createElement('div');
  orchGroup.className = 'settings-group';
  const orchTitle = document.createElement('div');
  orchTitle.className = 'settings-group-title';
  orchTitle.textContent = t('오케스트레이터');
  orchGroup.appendChild(orchTitle);

  const orchCard = document.createElement('div');
  orchCard.className = 'settings-card';
  const orchEngine = getOrchestratorEngine(codex);
  const orchBusy = isOrchestratorBusy(detail);
  const orchCatalog = catalogForEngine(orchEngine);

  const orchHead = document.createElement('div');
  orchHead.className = 'settings-card-head';
  const orchNameWrap = document.createElement('div');
  orchNameWrap.className = 'settings-card-name';
  const orchNameTxt = document.createElement('span');
  orchNameTxt.textContent = t('메인 오케스트레이터');
  orchNameWrap.append(orchNameTxt);
  orchHead.append(orchNameWrap);
  orchCard.appendChild(orchHead);
  if (codex.permissionPending) {
    const pending = document.createElement('div'); pending.className = 'settings-hint is-warn';
    pending.textContent = t('권한 적용 대기 중입니다. 다음 실행 전에 세션을 재시작하며, 현재 작업 조정은 차단됩니다.');
    orchCard.appendChild(pending);
  }
  if (codex.permissionConfirmationRequired) {
    const warning = document.createElement('div'); warning.className = 'settings-hint is-warn';
    warning.textContent = t('기존 전체 허용 권한의 확인이 필요합니다. 권한을 다시 선택한 뒤 실행하세요.');
    const safe = document.createElement('button'); safe.type = 'button'; safe.className = 'btn btn-outline btn-xs';
    safe.textContent = orchEngine === 'agy' ? t('파일 수정 허용으로 변경') : t('작업 폴더 쓰기로 변경');
    safe.addEventListener('click', () => { void handleUpdateCodexSettings({ sandboxMode: 'workspace-write' }); });
    orchCard.append(warning, safe);
  }

  const orchAiRow = document.createElement('div');
  orchAiRow.className = 'settings-row';
  const orchAiLbl = document.createElement('span');
  orchAiLbl.className = 'settings-row-label';
  orchAiLbl.textContent = t('AI 종류');
  const orchSeg = document.createElement('div');
  orchSeg.className = 'engine-segmented';
  const orchReasons: string[] = [];
  for (const engine of ['codex', 'agy'] as const) {
    const cap = getRoleCapability('orchestrator', engine);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `engine-seg-btn${orchEngine === engine ? ' is-active' : ''}`;
    btn.textContent = engineLabel(engine);
    btn.disabled = state.settingsSwitching || (orchEngine !== engine && (orchBusy || !cap.available));
    if (!cap.available && cap.reason) {
      btn.title = cap.reason;
      orchReasons.push(`${engineLabel(engine)}: ${cap.reason}`);
    }
    btn.addEventListener('click', () => { void handleSwitchOrchestratorEngine(engine); });
    orchSeg.appendChild(btn);
  }
  orchAiRow.append(orchAiLbl, orchSeg);
  orchCard.appendChild(orchAiRow);

  const orchModelRow = document.createElement('div');
  orchModelRow.className = 'settings-row';
  const orchModelLbl = document.createElement('span');
  orchModelLbl.className = 'settings-row-label';
  orchModelLbl.textContent = t('모델 · 추론');
  const orchModelBtn = document.createElement('button');
  orchModelBtn.type = 'button';
  orchModelBtn.className = 'worker-pill-btn';
  orchModelBtn.textContent = `${shortModelLabel(codex.model, orchCatalog)} · ${effortDisplay(codex.reasoningEffort, orchCatalog, codex.model)} ▾`;
  orchModelBtn.addEventListener('click', event => {
    event.stopPropagation();
    openModelEffortPopover({
      anchor: orchModelBtn,
      source: orchEngine,
      currentModel: codex.model,
      currentEffort: codex.reasoningEffort,
      currentFast: orchEngine === 'codex' && (codex.serviceTier === 'priority' || codex.serviceTier === 'fast'),
      preferAbove: false,
      onChange: next => {
        void handleUpdateCodexSettings({ model: next.model, reasoningEffort: next.effort }).then(() => renderSettingsModal());
      },
      ...(orchEngine === 'codex' ? {
        onToggleFast: (fast: boolean) => {
          void handleUpdateCodexSettings({ serviceTier: fast ? 'priority' : null }).then(() => renderSettingsModal());
        },
      } : {}),
    });
  });
  orchModelRow.append(orchModelLbl, orchModelBtn);
  orchCard.appendChild(orchModelRow);

  if (orchBusy) {
    const busyHint = document.createElement('div');
    busyHint.className = 'settings-hint is-warn';
    busyHint.textContent = t('작업 진행 중에는 오케스트레이터 AI를 변경할 수 없습니다. 작업 완료 후 변경해 주세요.');
    orchCard.appendChild(busyHint);
  } else {
    const otherEngine: AiEngine = orchEngine === 'codex' ? 'agy' : 'codex';
    const hasSavedOther = Boolean(codex.engineSessions?.[otherEngine]?.sessionId);
    const hint = document.createElement('div');
    hint.className = 'settings-hint';
    hint.textContent = hasSavedOther
      ? t('{engine}로 전환하면 해당 AI의 저장된 세션을 이어서 사용합니다. 다른 AI와 나눈 대화는 전송하지 않습니다.', { engine: engineLabel(otherEngine) })
      : t('AI를 전환하면 새 메시지만 전달합니다. 원래 AI로 돌아오면 해당 AI의 기존 세션을 이어서 사용합니다.');
    orchCard.appendChild(hint);
  }
  for (const reason of orchReasons) {
    const rEl = document.createElement('div');
    rEl.className = 'settings-hint is-warn';
    rEl.textContent = reason;
    orchCard.appendChild(rEl);
  }
  orchGroup.appendChild(orchCard);
  content.appendChild(orchGroup);

  // 2. 워커별 AI 설정
  const workersGroup = document.createElement('div');
  workersGroup.className = 'settings-group';
  const workersTitle = document.createElement('div');
  workersTitle.className = 'settings-group-title';
  workersTitle.textContent = t('워커 ({count})', { count: workers.length });
  workersGroup.appendChild(workersTitle);

  for (const worker of workers) {
    const card = document.createElement('div');
    card.className = 'settings-card';
    const wEngine = getWorkerEngine(worker);
    const wBusy = isWorkerBusy(detail, worker);
    const wCatalog = catalogForEngine(wEngine);

    const head = document.createElement('div');
    head.className = 'settings-card-head';
    const nameWrap = document.createElement('div');
    nameWrap.className = 'settings-card-name';
    const dot = document.createElement('span');
    dot.tabIndex = 0;
    syncWorkerLedElement(dot, worker.status);
    attachWorkerLedHover(dot);
    const nameTxt = document.createElement('span');
    nameTxt.className = 'truncate';
    nameTxt.textContent = worker.name;
    nameWrap.append(dot, nameTxt);
    if (worker.isDefault) {
      const def = document.createElement('span');
      def.className = 'chip';
      def.textContent = t('기본');
      nameWrap.appendChild(def);
    }
    head.append(nameWrap);
    card.appendChild(head);

    const aiRow = document.createElement('div');
    aiRow.className = 'settings-row';
    const aiLbl = document.createElement('span');
    aiLbl.className = 'settings-row-label';
    aiLbl.textContent = t('AI 종류');
    const seg = document.createElement('div');
    seg.className = 'engine-segmented';
    const wReasons: string[] = [];
    for (const engine of ['agy', 'codex'] as const) {
      const cap = getRoleCapability('worker', engine);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `engine-seg-btn${wEngine === engine ? ' is-active' : ''}`;
      btn.textContent = engineLabel(engine);
      btn.disabled = state.settingsSwitching || (wEngine !== engine && (wBusy || !cap.available));
      if (!cap.available && cap.reason) {
        btn.title = cap.reason;
        wReasons.push(`${engineLabel(engine)}: ${cap.reason}`);
      }
      btn.addEventListener('click', () => { void handleSwitchWorkerEngine(worker.workerId, engine); });
      seg.appendChild(btn);
    }
    aiRow.append(aiLbl, seg);
    card.appendChild(aiRow);

    const modelRow = document.createElement('div');
    modelRow.className = 'settings-row';
    const modelLbl = document.createElement('span');
    modelLbl.className = 'settings-row-label';
    modelLbl.textContent = t('모델 · 추론');
    const modelBtn = document.createElement('button');
    modelBtn.type = 'button';
    modelBtn.className = 'worker-pill-btn';
    modelBtn.textContent = `${shortModelLabel(worker.model, wCatalog)} · ${effortDisplay(worker.reasoningEffort, wCatalog, worker.model)} ▾`;
    modelBtn.addEventListener('click', event => {
      event.stopPropagation();
      openModelEffortPopover({
        anchor: modelBtn,
        source: wEngine,
        currentModel: worker.model,
        currentEffort: worker.reasoningEffort,
        preferAbove: false,
        onChange: next => {
          void handleUpdateWorkerSettings(projectId, worker.workerId, {
            model: next.model,
            reasoningEffort: next.effort,
            permissionMode: worker.permissionMode,
          }).then(() => renderSettingsModal());
        },
      });
    });
    modelRow.append(modelLbl, modelBtn);
    card.appendChild(modelRow);

    if (wBusy) {
      const busyHint = document.createElement('div');
      busyHint.className = 'settings-hint is-warn';
      busyHint.textContent = t('작업 진행 중에는 워커 AI를 변경할 수 없습니다. 작업 완료 후 변경해 주세요.');
      card.appendChild(busyHint);
    }
    for (const reason of wReasons) {
      const rEl = document.createElement('div');
      rEl.className = 'settings-hint is-warn';
      rEl.textContent = reason;
      card.appendChild(rEl);
    }
    workersGroup.appendChild(card);
  }
  content.appendChild(workersGroup);

  // 3. 화면 테마 · CLI 환경 · 앱 정보 및 업데이트
  for (const g of buildAppearanceAndCliSettingsGroups()) content.appendChild(g);
  content.appendChild(buildAppUpdateSettingsGroup());
}

async function handleUpdateCodexSettings(patch: {
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  sandboxMode?: CodexRecord['sandboxMode'];
}): Promise<void> {
  const projectId = state.selectedProjectId;
  if (!projectId) return;
  try {
    const res = await api<{ codex: CodexRecord }>(`/api/projects/${encodeURIComponent(projectId)}/codex/settings`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    applyEventDelta(projectId, { codex: res.codex });
  } catch (error) {
    showNotice(error instanceof Error ? error.message : String(error), true);
  }
}

async function handleUpdateWorkerSettings(
  projectId: string,
  workerId: string,
  payload: { model: string | null; reasoningEffort: string | null; permissionMode: WorkerRecord['permissionMode'] },
  confirmPermission = false,
): Promise<void> {
  try {
    const res = await api<{ worker: WorkerRecord }>(`/api/projects/${encodeURIComponent(projectId)}/workers/${encodeURIComponent(workerId)}/settings`, {
      method: 'PATCH',
      body: JSON.stringify({
        model: payload.model,
        reasoningEffort: payload.reasoningEffort,
        ...(confirmPermission || payload.permissionMode !== getCurrentWorkerRecord(projectId, workerId)?.permissionMode
          ? { permissionMode: payload.permissionMode } : {}),
        applyNow: true,
      }),
    });
    applyEventDelta(projectId, { worker: res.worker });
    showNotice(res.worker.permissionPending ? t('권한 적용 대기 중입니다. 재시작 후 새 작업을 실행합니다.')
      : res.worker.permissionConfirmationRequired ? t('기존 전체 허용 권한의 확인이 필요합니다. 권한을 다시 선택한 뒤 실행하세요.') : t('워커 설정을 저장했습니다.'), false, 2500);
  } catch (error) {
    showNotice(error instanceof Error ? error.message : String(error), true);
  }
}

async function handleWorkerTerminalInput(
  projectId: string,
  workerId: string,
  decision: 'approve' | 'deny',
  buttons: HTMLButtonElement[] = [],
): Promise<void> {
  const inputKey = `${projectId}:${workerId}`;
  if (state.submittingWorkerInputs.has(inputKey)) return;
  state.submittingWorkerInputs.add(inputKey);
  for (const btn of buttons) btn.disabled = true;
  try {
    showNotice(decision === 'approve' ? t('워커에게 승인(Enter)을 전달했습니다...') : t('워커에게 거절(Esc)을 전달했습니다...'));
    const res = await api<{ worker: WorkerRecord }>(`/api/projects/${encodeURIComponent(projectId)}/workers/${encodeURIComponent(workerId)}/input`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
    });
    state.submittingWorkerInputs.delete(inputKey);
    applyEventDelta(projectId, { worker: res.worker });
    window.setTimeout(() => {
      showNotice(null);
      void fetchWorkerLogs(projectId, workerId);
    }, 900);
  } catch (error) {
    state.submittingWorkerInputs.delete(inputKey);
    for (const btn of buttons) btn.disabled = false;
    if (state.selectedProjectId === projectId) patchWorkerLogSlot(projectId, workerId, false);
    showNotice(error instanceof Error ? error.message : String(error), true);
  }
}

async function runWorkerAction(projectId: string, workerId: string, action: 'start' | 'stop'): Promise<void> {
  try {
    showNotice(action === 'start' ? t('워커를 시작하는 중입니다...') : t('워커를 정지하는 중입니다...'));
    const res = await api<{ worker: WorkerRecord }>(`/api/projects/${encodeURIComponent(projectId)}/workers/${encodeURIComponent(workerId)}/${action}`, { method: 'POST' });
    showNotice(null);
    applyEventDelta(projectId, { worker: res.worker });
    if (state.expandedWorkers.has(`${projectId}:${workerId}`)) {
      void fetchWorkerLogs(projectId, workerId);
    }
  } catch (error) {
    showNotice(error instanceof Error ? error.message : String(error), true);
  }
}

function openModal(id: string): void {
  closePopover();
  hideLedTooltip();
  el<HTMLElement>(id).classList.remove('hidden');
}

let importSessionProjectId: string | null = null;
let importSessionCursor: string | null = null;
let importSessionBusy = false;
let importSessionGeneration = 0;

async function loadCodexSessionList(append = false): Promise<void> {
  if (!importSessionProjectId || importSessionBusy) return;
  const projectId = importSessionProjectId;
  const generation = importSessionGeneration;
  const status = el<HTMLElement>('importCodexSessionStatus');
  const list = el<HTMLElement>('importCodexSessionList');
  importSessionBusy = true;
  status.textContent = t('세션 목록을 불러오는 중…');
  if (!append) list.replaceChildren();
  try {
    const suffix = append && importSessionCursor ? `?cursor=${encodeURIComponent(importSessionCursor)}` : '';
    const data = await api<{ threads: Array<{ id: string; name?: string | null; preview?: string; updatedAt?: number }>; nextCursor: string | null }>(`/api/projects/${encodeURIComponent(projectId)}/codex/sessions${suffix}`);
    if (generation !== importSessionGeneration) return;
    importSessionCursor = data.nextCursor;
    for (const thread of data.threads) {
      const card = document.createElement('div'); card.className = 'codex-session-option';
      const title = document.createElement('strong'); title.textContent = thread.name || thread.preview?.split('\n')[0]?.slice(0, 100) || t('제목 없는 세션');
      const meta = document.createElement('small');
      meta.textContent = `${thread.updatedAt ? new Date(thread.updatedAt * 1000).toLocaleString() + ' · ' : ''}${thread.id}`;
      const preview = document.createElement('p'); preview.textContent = thread.preview?.slice(0, 240) || '';
      const button = document.createElement('button'); button.type = 'button'; button.className = 'btn btn-outline btn-sm';
      button.dataset.importThread = thread.id;
      const current = state.activeDetail?.snapshot.codex.threadId === thread.id;
      button.disabled = current; button.dataset.current = String(current);
      button.textContent = t(current ? '현재 연결된 세션' : '가져와 이어쓰기');
      button.addEventListener('click', () => { void importSelectedCodexSession(projectId, thread.id); });
      card.append(title, meta, preview, button); list.appendChild(card);
    }
    status.textContent = list.childElementCount ? '' : t('이 폴더의 Codex 세션이 없습니다. Desktop과 같은 Codex 저장소를 사용하는지 확인해 주세요.');
    el<HTMLElement>('moreCodexSessionsBtn').classList.toggle('hidden', !importSessionCursor);
  } catch (error) { status.textContent = readableChatError(error instanceof Error ? error.message : String(error)); }
  finally { if (generation === importSessionGeneration) importSessionBusy = false; }
}

async function importSelectedCodexSession(projectId: string, threadId: string): Promise<void> {
  if (importSessionBusy || state.selectedProjectId !== projectId) return;
  importSessionBusy = true;
  const status = el<HTMLElement>('importCodexSessionStatus');
  status.textContent = t('세션을 가져오는 중…');
  el<HTMLElement>('importCodexSessionList').querySelectorAll<HTMLButtonElement>('button').forEach(button => { button.disabled = true; });
  try {
    await api(`/api/projects/${encodeURIComponent(projectId)}/codex/sessions/import`, { method: 'POST', body: JSON.stringify({ threadId }) });
    closeModal('importCodexSessionModal');
    if (state.selectedProjectId === projectId) {
      await refreshActiveProject(projectId, true);
      showNotice(t('세션을 가져왔습니다. 기존 대화에서 계속할 수 있습니다.'), false, 3500);
    }
  } catch (error) { status.textContent = readableChatError(error instanceof Error ? error.message : String(error)); }
  finally {
    importSessionBusy = false;
    el<HTMLElement>('importCodexSessionList').querySelectorAll<HTMLButtonElement>('button').forEach(button => { button.disabled = button.dataset.current === 'true'; });
  }
}

function closeModal(id: string): void {
  closePopover();
  hideLedTooltip();
  el<HTMLElement>(id).classList.add('hidden');
}

function syncAddWorkerModalLabels(): void {
  const { aiEngine, model, effort, permissionMode } = state.addWorkerDraft;
  const catalog = catalogForEngine(aiEngine);
  el<HTMLButtonElement>('addWorkerEngineBtn').textContent = `${engineLabel(aiEngine)} ▾`;
  el<HTMLButtonElement>('addWorkerModelEffortBtn').textContent =
    `${shortModelLabel(model, catalog)} · ${effortDisplay(effort, catalog, model)}`;
  el<HTMLButtonElement>('addWorkerPermBtn').textContent =
    `${t(PERMISSION_SHORT_LABELS[permissionMode] ?? permissionMode)} ▾`;
}

function closeComposerAutocomplete(): void {
  if (state.acFileTimer !== null) {
    window.clearTimeout(state.acFileTimer);
    state.acFileTimer = null;
  }
  state.acOpen = false;
  state.acKind = null;
  state.acQuery = '';
  state.acItems = [];
  state.acActiveIndex = 0;
  state.acLoading = false;
  const box = document.getElementById('composerAutocomplete');
  if (box) {
    box.classList.add('hidden');
    box.replaceChildren();
  }
}

function detectComposerTrigger(value: string, cursorPos: number): { kind: 'slash' | 'mention'; query: string; start: number; end: number } | null {
  const before = value.slice(0, cursorPos);
  const slashMatch = before.match(/(?:^|\s)(\/([a-zA-Z0-9._-]*))$/);
  if (slashMatch) {
    const token = slashMatch[1] ?? '';
    const query = slashMatch[2] ?? '';
    return { kind: 'slash', query, start: cursorPos - token.length, end: cursorPos };
  }
  const mentionMatch = before.match(/(?:^|\s)(@([^\s@]*))$/);
  if (mentionMatch) {
    const token = mentionMatch[1] ?? '';
    const query = mentionMatch[2] ?? '';
    return { kind: 'mention', query, start: cursorPos - token.length, end: cursorPos };
  }
  return null;
}

function renderComposerAutocomplete(): void {
  const box = document.getElementById('composerAutocomplete');
  if (!box) return;
  if (!state.acOpen || !state.acKind) {
    box.classList.add('hidden');
    box.replaceChildren();
    return;
  }

  const header = document.createElement('div');
  header.className = 'composer-ac-header';
  const title = document.createElement('span');
  title.textContent = state.acKind === 'slash' ? t('슬래시 명령 · 스킬 (/)') : t('워커 · 프로젝트 파일 멘션 (@)');
  const hint = document.createElement('span');
  hint.className = 'composer-ac-hint';
  hint.textContent = t('↑↓ 이동 · Enter/Tab 선택 · Esc 닫기');
  header.append(title, hint);

  const list = document.createElement('div');
  list.className = 'composer-ac-list';

  if (state.acLoading && state.acItems.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'composer-ac-empty';
    empty.textContent = t('목록 불러오는 중...');
    list.append(empty);
  } else if (state.acItems.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'composer-ac-empty';
    empty.textContent = state.acKind === 'slash' ? t('일치하는 명령이나 스킬이 없습니다.') : t('일치하는 워커나 파일이 없습니다.');
    list.append(empty);
  } else {
    state.acItems.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `composer-ac-item${idx === state.acActiveIndex ? ' is-active' : ''}`;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', idx === state.acActiveIndex ? 'true' : 'false');
      btn.addEventListener('mousedown', event => {
        event.preventDefault();
        applyComposerAutocompleteItem(idx);
      });

      const main = document.createElement('div');
      main.className = 'composer-ac-main';
      const label = document.createElement('span');
      label.className = 'composer-ac-label';
      label.textContent = item.label;
      main.append(label);
      if (item.description) {
        const desc = document.createElement('span');
        desc.className = 'composer-ac-desc';
        desc.textContent = item.description;
        main.append(desc);
      }

      const badge = document.createElement('span');
      badge.className = `composer-ac-badge${item.kind === 'builtin' ? ' is-builtin' : item.kind === 'worker' ? ' is-worker' : ''}`;
      badge.textContent = item.badge;

      btn.append(main, badge);
      list.append(btn);
    });
  }

  box.replaceChildren(header, list);
  box.classList.remove('hidden');
  const activeEl = list.querySelector('.composer-ac-item.is-active') as HTMLElement | null;
  activeEl?.scrollIntoView({ block: 'nearest' });
}

function fetchProjectSlashCommands(projectId: string, engine: string): Promise<Array<{ name: string; description: string; source: 'builtin' | 'skill'; scope?: 'project' | 'user' }>> {
  const cacheKey = `${projectId}:${engine}`;
  const cached = state.slashCommandsCache.get(cacheKey);
  if (cached) return cached;
  const pending = api<{ commands?: Array<{ name: string; description: string; source: 'builtin' | 'skill'; scope?: 'project' | 'user' }> }>(
    `/api/projects/${encodeURIComponent(projectId)}/commands?refresh=1`,
  ).then(res => Array.isArray(res.commands) ? res.commands : []).catch(() => []);
  state.slashCommandsCache.set(cacheKey, pending);
  return pending;
}

function tokenizeComposerSkill(): void {
  const projectId = state.selectedProjectId;
  const input = el<ComposerInput>('promptInput');
  const value = input.value;
  const matches = Array.from(value.matchAll(/(?:^|\s)\/([a-zA-Z0-9._-]+)(?=\s)/g))
    .map(match => ({ name: match[1]!, start: match.index + match[0].length - match[1]!.length - 1 }))
    .filter(match => !input.hasSkillAt(match.start));
  if (!projectId || matches.length === 0) return;
  const engine = state.projects.find(p => p.project.projectId === projectId)?.codex.aiEngine ?? 'codex';
  void fetchProjectSlashCommands(projectId, engine).then(items => {
    if (state.selectedProjectId !== projectId || input.value !== value) return;
    const start = input.selectionStart, end = input.selectionEnd;
    let changed = false;
    for (const match of matches.reverse()) {
      const skill = items.find(item => item.source === 'skill' && item.name.toLowerCase() === match.name.toLowerCase());
      if (!skill) continue;
      input.insertSkill(match.start, match.start + match.name.length + 1, skill.name);
      changed = true;
    }
    if (changed) {
      input.setSelectionRange(start, end);
      closeComposerAutocomplete();
      autoResizePromptInput();
      syncComposerSendButton();
    }
  });
}

function setComposerModeChip(mode: 'btw' | 'plan' | 'fast' | 'review' | null): void {
  if (state.composerModeChip === mode) return;
  state.composerModeChip = mode;
  const chip = document.getElementById('composerBtwChip');
  if (chip) {
    chip.classList.remove('is-mode-plan', 'is-mode-fast', 'is-mode-review');
    if (mode) {
      chip.textContent = mode;
      chip.classList.remove('hidden');
      if (mode !== 'btw') chip.classList.add(`is-mode-${mode}`);
      chip.title = t('클릭하거나 Backspace로 {mode} 모드 해제', { mode });
    } else {
      chip.classList.add('hidden');
    }
  }
  renderHeaderAndComposer();
}

async function handleCompactProjectSession(projectId: string): Promise<void> {
  try {
    applyEventDelta(projectId, { compacting: true });
    const res = await api<{ snapshot: ProjectSnapshot; compactedCount: number }>(
      `/api/projects/${encodeURIComponent(projectId)}/compact`,
      { method: 'POST' },
    );
    if (!applyEventDelta(projectId, { codex: res.snapshot.codex, handoff: res.snapshot.handoff })) {
      const idx = state.projects.findIndex(p => p.project.projectId === projectId);
      if (idx >= 0) state.projects[idx] = res.snapshot;
      renderProjectList();
    }
    showNotice(t('기존 세션의 컨텍스트를 압축했습니다. 같은 대화에서 계속할 수 있습니다.'), false, 3200);
  } catch (error) {
    showNotice(readableChatError(error instanceof Error ? error.message : String(error)), true);
  } finally {
    applyEventDelta(projectId, { compacting: false });
  }
}

function executeBuiltinSlashCommand(commandName: string, projectId: string): boolean {
  const normalized = commandName.trim().toLowerCase();
  const input = el<ComposerInput>('promptInput');
  if (normalized === 'btw' || normalized === 'plan' || normalized === 'fast' || normalized === 'review') {
    input.value = '';
    setComposerModeChip(normalized);
    autoResizePromptInput();
    syncComposerSendButton();
    input.focus();
    return true;
  }
  if (normalized === 'compact') {
    input.value = '';
    setComposerModeChip(null);
    autoResizePromptInput();
    syncComposerSendButton();
    void handleCompactProjectSession(projectId);
    return true;
  }
  if (normalized === 'model') {
    input.value = '';
    autoResizePromptInput();
    syncComposerSendButton();
    window.setTimeout(() => { el<HTMLButtonElement>('codexModelEffortBtn').click(); }, 0);
    return true;
  }
  if (normalized === 'workers') {
    input.value = '';
    autoResizePromptInput();
    syncComposerSendButton();
    el<HTMLButtonElement>('openAddWorkerBtn').click();
    return true;
  }
  if (normalized === 'settings') {
    input.value = '';
    autoResizePromptInput();
    syncComposerSendButton();
    el<HTMLButtonElement>('settingsBtn').click();
    return true;
  }
  if (normalized === 'usage') {
    input.value = '';
    autoResizePromptInput();
    syncComposerSendButton();
    el<HTMLButtonElement>('usageBtn').click();
    return true;
  }
  return false;
}

function applyComposerAutocompleteItem(index: number): void {
  const item = state.acItems[index];
  const projectId = state.selectedProjectId;
  if (!item || !projectId) {
    closeComposerAutocomplete();
    return;
  }
  const input = el<ComposerInput>('promptInput');
  if (item.kind === 'builtin' && item.commandName) {
    closeComposerAutocomplete();
    executeBuiltinSlashCommand(item.commandName, projectId);
    return;
  }
  const before = input.value.slice(0, state.acStart);
  const after = input.value.slice(state.acEnd);
  if (item.kind === 'skill') {
    const name = item.insertText.trim().slice(1);
    input.insertSkill(state.acStart, state.acEnd, name);
    const cursor = state.acStart + name.length + 1;
    closeComposerAutocomplete();
    input.focus();
    input.setSelectionRange(cursor, cursor);
    if (/^\s/.test(after)) input.setSelectionRange(cursor + 1, cursor + 1);
    else input.insertText(' ');
    autoResizePromptInput();
    syncComposerSendButton();
    return;
  }
  const nextVal = `${before}${item.insertText}${after}`;
  const nextCursor = before.length + item.insertText.length;
  input.value = nextVal;
  input.setSelectionRange(nextCursor, nextCursor);
  closeComposerAutocomplete();
  autoResizePromptInput();
  syncComposerSendButton();
  input.focus();
}

function updateComposerAutocomplete(): void {
  const projectId = state.selectedProjectId;
  const input = document.getElementById('promptInput') as ComposerInput | null;
  if (!projectId || !input || input.disabled) {
    closeComposerAutocomplete();
    return;
  }
  const cursorPos = input.selectionStart ?? input.value.length;
  const trigger = detectComposerTrigger(input.value, cursorPos);
  if (!trigger) {
    closeComposerAutocomplete();
    return;
  }

  const openingSlash = trigger.kind === 'slash' && (!state.acOpen || state.acKind !== 'slash' || state.acStart !== trigger.start);
  state.acOpen = true;
  state.acKind = trigger.kind;
  state.acQuery = trigger.query;
  state.acStart = trigger.start;
  state.acEnd = trigger.end;

  const snap = state.projects.find(p => p.project.projectId === projectId);
  const needle = trigger.query.toLowerCase();

  if (trigger.kind === 'slash') {
    const engine = snap?.codex.aiEngine ?? 'codex';
    const seq = ++state.acReqSeq;
    const cacheKey = `${projectId}:${engine}`;
    if (openingSlash) state.slashCommandsCache.delete(cacheKey);
    const cached = state.slashCommandsCache.get(cacheKey);
    const buildSlashItems = (raw: Array<{ name: string; description: string; source: 'builtin' | 'skill'; scope?: 'project' | 'user' }>) => {
      const filtered = raw.filter(c => !needle || c.name.toLowerCase().includes(needle) || c.description.toLowerCase().includes(needle));
      state.acItems = filtered.map(c => ({
        kind: c.source,
        label: `/${c.name}`,
        description: c.description,
        badge: c.source === 'builtin' ? t('앱 명령') : (c.scope === 'project' ? t('프로젝트 스킬') : t('스킬')),
        insertText: `/${c.name} `,
        commandName: c.source === 'builtin' ? c.name : undefined,
      }));
      state.acActiveIndex = Math.min(state.acActiveIndex, Math.max(0, state.acItems.length - 1));
      state.acLoading = false;
      renderComposerAutocomplete();
    };
    if (!cached) {
      state.acItems = [];
      state.acLoading = true;
      renderComposerAutocomplete();
    }
    void fetchProjectSlashCommands(projectId, engine).then(raw => {
      if (state.acReqSeq !== seq || !state.acOpen || state.acKind !== 'slash') return;
      buildSlashItems(raw);
    });
    return;
  }

  // '@' 멘션: 현재 프로젝트 워커 + 프로젝트 파일 검색
  const workers = snap?.workers ?? [];
  const workerItems = workers
    .filter(w => !needle || w.name.toLowerCase().includes(needle) || (w.hcomName?.toLowerCase().includes(needle) ?? false))
    .map(w => ({
      kind: 'worker' as const,
      label: `@${w.name}`,
      description: `${t('{engine} 워커', { engine: w.aiEngine === 'codex' ? 'Codex' : 'Antigravity' })}${w.hcomName ? ` · ${w.hcomName}` : ''}`,
      badge: t('워커'),
      insertText: `@${w.name} `,
    }));

  const seq = ++state.acReqSeq;
  state.acItems = workerItems;
  state.acActiveIndex = Math.min(state.acActiveIndex, Math.max(0, state.acItems.length - 1));
  state.acLoading = true;
  renderComposerAutocomplete();

  if (state.acFileTimer !== null) window.clearTimeout(state.acFileTimer);
  state.acFileTimer = window.setTimeout(() => {
    state.acFileTimer = null;
    void api<{ files?: Array<{ path: string }> }>(
      `/api/projects/${encodeURIComponent(projectId)}/files?q=${encodeURIComponent(trigger.query)}&limit=20`,
    ).then(res => {
      if (state.acReqSeq !== seq || !state.acOpen || state.acKind !== 'mention') return;
      const fileItems = (res.files ?? []).map(f => ({
        kind: 'file' as const,
        label: `@${f.path}`,
        description: '',
        badge: t('파일'),
        insertText: `@${f.path} `,
      }));
      state.acItems = [...workerItems, ...fileItems];
      state.acActiveIndex = Math.min(state.acActiveIndex, Math.max(0, state.acItems.length - 1));
      state.acLoading = false;
      renderComposerAutocomplete();
    }).catch(() => {
      if (state.acReqSeq !== seq) return;
      state.acLoading = false;
      renderComposerAutocomplete();
    });
  }, 60);
}

async function handleSendPrompt(deliveryOverride?: 'queue' | 'steer'): Promise<void> {
  const projectId = state.selectedProjectId;
  if (!projectId || state.activeDetail?.snapshot.project.projectId !== projectId) return;
  closeComposerAutocomplete();
  const input = el<ComposerInput>('promptInput');
  let prompt = input.value.trim();
  const activeMode = state.composerModeChip;
  const hasAttachments = attachmentComposer.hasFiles(projectId);
  if (!prompt && activeMode !== 'review' && !hasAttachments) return;
  if (attachmentComposer.isBlocked(projectId)) {
    showNotice(t('첨부 준비가 끝나면 전송할 수 있습니다.'), true);
    return;
  }
  if (hasAttachments && (activeMode === 'btw' || /^\/(?:btw|compact|model|workers|settings|usage)(?:\s|$)/i.test(prompt))) {
    showNotice(t('첨부 파일은 기본 대화 또는 워커 채팅으로 보내세요.'), true);
    return;
  }

  // 인라인 칩 모드(btw / plan / fast / review) 처리
  if (activeMode === 'btw') {
    input.value = '';
    setComposerModeChip(null);
    autoResizePromptInput();
    syncComposerSendButton();
    createSideChat(projectId, prompt);
    return;
  }
  if (activeMode === 'plan') {
    setComposerModeChip(null);
    prompt = `[모드: /plan — 파일 수정·명령 실행·워커 위임 없이 현재 코드를 분석해 설계안, 수정 대상 파일, 워커 분배 계획만 먼저 제시하세요.]\n\n${prompt}`;
  } else if (activeMode === 'fast') {
    setComposerModeChip(null);
    prompt = `[모드: /fast — 이번 사용자 요청 1회에만 워커 위임(delegate_work) 없이 오케스트레이터가 직접 빠르고 간결하게 처리하세요. 이 모드는 다음 새 사용자 요청에는 적용하지 않습니다.]\n\n${prompt}`;
  } else if (activeMode === 'review') {
    setComposerModeChip(null);
    prompt = prompt
      ? `현재 작업트리의 변경 사항(git diff)을 검토하고 버그·회귀·보안·개선점을 정리해줘.\n\n집중 검토 요청: ${prompt}`
      : '현재 작업트리의 변경 사항(git diff)을 검토하고 버그·회귀·보안·개선점을 정리해줘.';
  } else {
    const btwMatch = prompt.match(/^\/btw(?:\s+([\s\S]+))?$/i);
    if (btwMatch) {
      input.value = '';
      autoResizePromptInput();
      syncComposerSendButton();
      createSideChat(projectId, btwMatch[1]?.trim());
      return;
    }
    const planMatch = prompt.match(/^\/plan\s+([\s\S]+)$/i);
    if (planMatch) {
      prompt = `[모드: /plan — 파일 수정·명령 실행·워커 위임 없이 현재 코드를 분석해 설계안, 수정 대상 파일, 워커 분배 계획만 먼저 제시하세요.]\n\n${planMatch[1]!.trim()}`;
    }
    const fastMatch = prompt.match(/^\/fast\s+([\s\S]+)$/i);
    if (fastMatch) {
      prompt = `[모드: /fast — 이번 사용자 요청 1회에만 워커 위임(delegate_work) 없이 오케스트레이터가 직접 빠르고 간결하게 처리하세요. 이 모드는 다음 새 사용자 요청에는 적용하지 않습니다.]\n\n${fastMatch[1]!.trim()}`;
    }
    const reviewArgMatch = prompt.match(/^\/review(?:\s+([\s\S]+))?$/i);
    if (reviewArgMatch) {
      const extra = reviewArgMatch[1]?.trim();
      prompt = extra
        ? `현재 작업트리의 변경 사항(git diff)을 검토하고 버그·회귀·보안·개선점을 정리해줘.\n\n집중 검토 요청: ${extra}`
        : '현재 작업트리의 변경 사항(git diff)을 검토하고 버그·회귀·보안·개선점을 정리해줘.';
    }
    // 단일 앱 내장 슬래시 명령(/compact, /model, /workers, /settings, /usage)은 즉시 로컬 액션으로 실행한다.
    const directBuiltin = prompt.match(/^\/(compact|model|workers|settings|usage)$/i);
    if (directBuiltin && executeBuiltinSlashCommand(directBuiltin[1]!, projectId)) {
      return;
    }
  }

  const target = state.composerTarget || 'codex';
  const deliveryState = composerDeliveryState();
  const delivery = deliveryOverride ?? deliveryState.delivery;
  if (deliveryState.busy && delivery === 'steer' && !deliveryState.supportsSteer) {
    showNotice(t('현재 상태에서는 예약만 가능합니다.'), true);
    return;
  }
  const attachmentIds = attachmentComposer.records(projectId).map(record => record.id);
  const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  attachmentComposer.setSending(projectId, true);
  input.value = '';
  autoResizePromptInput();
  syncComposerSendButton();
  try {
    showNotice(null);
    if (target.startsWith('worker:')) {
      const targetWorkerId = target.slice('worker:'.length);
      const workerKey = `${projectId}:${targetWorkerId}`;
      const rightPanel = el<HTMLElement>('rightSidebar');
      if (rightPanel.classList.contains('collapsed')) {
        rightPanel.classList.remove('collapsed');
        el<HTMLDivElement>('rightResizer').classList.remove('hidden');
        el<HTMLButtonElement>('railRightBtn').classList.add('is-active');
      }
      if (!state.expandedWorkers.has(workerKey)) {
        state.expandedWorkers.add(workerKey);
        renderWorkersPanel();
        void fetchWorkerLogs(projectId, targetWorkerId);
      }
      const res = await api<{ request?: RequestRecord }>(`/api/projects/${encodeURIComponent(projectId)}/workers/${encodeURIComponent(targetWorkerId)}/messages`, {
        method: 'POST',
        body: JSON.stringify({ requestId, prompt, attachmentIds }),
      });
      if (res.request) applyEventDelta(projectId, { request: res.request });
    } else if (deliveryState.busy && delivery === 'steer' && deliveryState.active) {
      const res = await api<{ request?: RequestRecord }>(`/api/projects/${encodeURIComponent(projectId)}/requests/${encodeURIComponent(deliveryState.active.requestId)}/steer`, {
        method: 'POST', body: JSON.stringify({ replyKey: requestId, prompt, attachmentIds }),
      });
      if (res.request) applyEventDelta(projectId, { request: res.request });
    } else {
      const res = await api<{ request?: RequestRecord }>(`/api/projects/${encodeURIComponent(projectId)}/requests`, {
        method: 'POST',
        body: JSON.stringify({ requestId, prompt, attachmentIds }),
      });
      if (res.request) applyEventDelta(projectId, { request: res.request });
    }
    attachmentComposer.clear(projectId);
  } catch (error) {
    if (!input.value.trim() && state.selectedProjectId === projectId) {
      input.value = prompt;
      autoResizePromptInput();
      syncComposerSendButton();
    }
    showNotice(error instanceof Error ? error.message : String(error), true);
  } finally {
    attachmentComposer.setSending(projectId, false);
  }
}

async function handleReplyToRequest(projectId: string, requestId: string, answer: string): Promise<void> {
  const replyKey = `reply-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    showNotice(null);
    const res = await api<{ request?: RequestRecord }>(`/api/projects/${encodeURIComponent(projectId)}/requests/${encodeURIComponent(requestId)}/reply`, {
      method: 'POST',
      body: JSON.stringify({ replyKey, answer }),
    });
    if (res.request) applyEventDelta(projectId, { request: res.request });
  } catch (error) {
    showNotice(error instanceof Error ? error.message : String(error), true);
  }
}

async function handleResolveApproval(
  projectId: string,
  requestId: string,
  decision: 'approve' | 'deny',
  approval: PendingApprovalRecord,
  buttons: HTMLButtonElement[] = [],
): Promise<void> {
  const approvalKey = `${projectId}:${requestId}:${approval.approvalId ?? ''}`;
  if (state.submittingApprovals.has(approvalKey)) return;
  state.submittingApprovals.add(approvalKey);
  for (const btn of buttons) btn.disabled = true;
  const isWorkerApproval = Boolean(approval.workerId?.trim());
  try {
    showNotice(isWorkerApproval
      ? (decision === 'approve' ? t('워커에게 승인을 전달하는 중입니다...') : t('워커 작업을 거절하는 중입니다...'))
      : t('Codex에 승인 결정을 전달하는 중입니다…'));
    const res = await api<{ request: RequestRecord }>(`/api/projects/${encodeURIComponent(projectId)}/requests/${encodeURIComponent(requestId)}/approval`, {
      method: 'POST',
      body: JSON.stringify({ decision, approvalId: approval.approvalId }),
    });
    state.submittingApprovals.delete(approvalKey);
    showNotice(null);
    applyEventDelta(projectId, { request: res.request });
  } catch (error) {
    state.submittingApprovals.delete(approvalKey);
    for (const btn of buttons) btn.disabled = false;
    if (state.selectedProjectId === projectId) patchRequestGroup(requestId);
    showNotice(error instanceof Error ? error.message : String(error), true);
  }
}

async function handleCancelRequest(projectId: string, requestId: string): Promise<void> {
  try {
    showNotice(t('요청을 취소하는 중입니다...'));
    const res = await api<{ request: RequestRecord }>(`/api/projects/${encodeURIComponent(projectId)}/requests/${encodeURIComponent(requestId)}/cancel`, {
      method: 'POST',
    });
    showNotice(null);
    applyEventDelta(projectId, { request: res.request });
  } catch (error) {
    showNotice(error instanceof Error ? error.message : String(error), true);
  }
}

function bindEvents(): void {
  attachmentComposer.mount();
  el<HTMLDivElement>('bannerNotice').addEventListener('click', () => { showNotice(null); });
  // Close custom popovers on outside click / Escape / resize
  el<HTMLDivElement>('popoverPortal').addEventListener('click', event => {
    event.stopPropagation();
  });
  document.addEventListener('click', event => {
    const portal = el<HTMLDivElement>('popoverPortal');
    if (portal.classList.contains('hidden')) return;
    const target = event.target as Node;
    if (portal.contains(target) || state.activePopoverAnchor?.contains(target)) return;
    closePopover();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') closePopover();
  });
  window.addEventListener('resize', closePopover);

  document.addEventListener('visibilitychange', () => {
    const projectId = state.selectedProjectId;
    if (document.hidden) {
      state.visibilitySyncSeq += 1;
      if (projectId && state.activeSseMeta?.projectId === projectId) {
        state.activeSseMeta.hiddenWhileConnected = true;
        void syncSseVisibility(projectId, true);
      }
      return;
    }
    void handleWindowRestored();
  });

  const toggleLeft = () => {
    const collapsed = el<HTMLElement>('leftSidebar').classList.toggle('collapsed');
    el<HTMLDivElement>('leftResizer').classList.toggle('hidden', collapsed);
    el<HTMLButtonElement>('toggleLeftBtn').classList.toggle('is-active', !collapsed);
  };
  el<HTMLButtonElement>('toggleLeftBtn').addEventListener('click', toggleLeft);
  el<HTMLButtonElement>('railHomeBtn').addEventListener('click', toggleLeft);

  const toggleRight = () => {
    const collapsed = el<HTMLElement>('rightSidebar').classList.toggle('collapsed');
    el<HTMLDivElement>('rightResizer').classList.toggle('hidden', collapsed);
    el<HTMLButtonElement>('railRightBtn').classList.toggle('is-active', !collapsed);
  };
  el<HTMLButtonElement>('toggleRightBtn').addEventListener('click', toggleRight);
  el<HTMLButtonElement>('railRightBtn').addEventListener('click', toggleRight);

  // 왼쪽 프로젝트 사이드바 & 오른쪽 워커 사이드바 드래그 너비 조절 (localStorage 저장)
  const bindResizer = (opts: {
    handle: HTMLElement;
    target: HTMLElement;
    side: 'left' | 'right';
    min: number;
    max: number;
    defaultWidth: number;
    storageKey: string;
  }) => {
    try {
      const saved = Number.parseInt(window.localStorage.getItem(opts.storageKey) ?? '', 10);
      if (Number.isFinite(saved) && saved >= opts.min && saved <= opts.max) {
        opts.target.style.width = `${saved}px`;
      }
    } catch {}

    opts.handle.addEventListener('dblclick', () => {
      opts.target.style.width = `${opts.defaultWidth}px`;
      try { window.localStorage.setItem(opts.storageKey, String(opts.defaultWidth)); } catch {}
    });

    opts.handle.addEventListener('pointerdown', event => {
      event.preventDefault();
      closePopover();
      const startX = event.clientX;
      const startWidth = opts.target.getBoundingClientRect().width;
      opts.handle.classList.add('is-dragging');
      document.body.classList.add('is-resizing');

      const onMove = (moveEvent: PointerEvent) => {
        const dx = moveEvent.clientX - startX;
        const nextWidth = Math.round(
          Math.max(opts.min, Math.min(opts.max, opts.side === 'left' ? startWidth + dx : startWidth - dx)),
        );
        opts.target.style.width = `${nextWidth}px`;
      };

      const onUp = () => {
        opts.handle.classList.remove('is-dragging');
        document.body.classList.remove('is-resizing');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        const finalWidth = Math.round(opts.target.getBoundingClientRect().width);
        try { window.localStorage.setItem(opts.storageKey, String(finalWidth)); } catch {}
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  };

  bindResizer({
    handle: el<HTMLDivElement>('leftResizer'),
    target: el<HTMLElement>('leftSidebar'),
    side: 'left',
    min: 180,
    max: 440,
    defaultWidth: 236,
    storageKey: 'hcom_gui_left_w',
  });

  bindResizer({
    handle: el<HTMLDivElement>('rightResizer'),
    target: el<HTMLElement>('rightSidebar'),
    side: 'right',
    min: 240,
    max: 680,
    defaultWidth: 300,
    storageKey: 'hcom_gui_right_w',
  });

  el<HTMLButtonElement>('toggleSearchBtn').addEventListener('click', () => {
    const wrap = el<HTMLDivElement>('projectSearchWrap');
    const hidden = wrap.classList.toggle('hidden');
    if (!hidden) {
      el<HTMLInputElement>('projectSearchInput').focus();
    } else {
      state.projectSearch = '';
      el<HTMLInputElement>('projectSearchInput').value = '';
      renderProjectList();
    }
  });

  el<HTMLInputElement>('projectSearchInput').addEventListener('input', event => {
    state.projectSearch = (event.target as HTMLInputElement).value;
    renderProjectList();
  });

  el<HTMLButtonElement>('loadOlderBtn').addEventListener('click', () => {
    void handleLoadOlderRequests();
  });

  const conversationScroll = el<HTMLElement>('conversationScroll');
  let previousConversationHeight = conversationScroll.clientHeight;
  let conversationResizeFrame = 0;
  const conversationResizeObserver = new ResizeObserver(() => {
    if (conversationResizeFrame) return;
    conversationResizeFrame = requestAnimationFrame(() => {
      conversationResizeFrame = 0;
      const height = conversationScroll.clientHeight;
      if (height === previousConversationHeight) return;
      const followBottom = isConversationNearBottom(conversationScroll, previousConversationHeight);
      previousConversationHeight = height;
      if (followBottom) scrollConversationToBottom(false);
      else updateScrollBottomBtn();
    });
  });
  conversationResizeObserver.observe(conversationScroll);
  conversationScroll.addEventListener('scroll', () => {
    updateScrollBottomBtn();
  }, { passive: true });
  el<HTMLButtonElement>('scrollToBottomBtn').addEventListener('click', () => {
    scrollConversationToBottom(true);
  });

  const openExternal = async (target: 'folder') => {
    const projectId = state.selectedProjectId;
    if (!projectId) return;
    try {
      await api(`/api/projects/${encodeURIComponent(projectId)}/open`, {
        method: 'POST',
        body: JSON.stringify({ target }),
      });
    } catch (error) {
      showNotice(error instanceof Error ? error.message : String(error), true);
    }
  };
  el<HTMLButtonElement>('openFolderBtn').addEventListener('click', () => { void openExternal('folder'); });
  el<HTMLButtonElement>('importCodexSessionBtn').addEventListener('click', () => {
    if (!state.selectedProjectId || importSessionBusy) return;
    importSessionProjectId = state.selectedProjectId;
    importSessionCursor = null;
    importSessionGeneration++;
    openModal('importCodexSessionModal');
    void loadCodexSessionList();
  });
  el<HTMLButtonElement>('refreshCodexSessionsBtn').addEventListener('click', () => { void loadCodexSessionList(); });
  el<HTMLButtonElement>('moreCodexSessionsBtn').addEventListener('click', () => { if (importSessionCursor) void loadCodexSessionList(true); });
  el<HTMLButtonElement>('renameProjectBtn').addEventListener('click', () => {
    const project = state.activeDetail?.snapshot.project;
    if (!project) return;
    openRenameModal({ kind: 'project', projectId: project.projectId, initialName: project.name });
  });

  for (const btn of document.querySelectorAll<HTMLElement>('.modal-close')) {
    btn.addEventListener('click', () => {
      const target = btn.dataset.close;
      if (target) closeModal(target);
    });
  }

  // Custom Composer Pickers (Zero native <select>)
  el<HTMLButtonElement>('targetPickerBtn').addEventListener('click', event => {
    event.stopPropagation();
    const detail = state.activeDetail;
    if (!detail) return;
    const orchEngine = getOrchestratorEngine(detail.snapshot.codex);
    const options: OptionChoice[] = [
      { value: 'codex', title: t('오케스트레이터 ({engine})', { engine: engineLabel(orchEngine) }), subtitle: t('위임·검수·직접 답변') },
      ...detail.snapshot.workers.map(w => ({
        value: `worker:${w.workerId}`,
        title: t('직접 · {name}', { name: w.name }),
        subtitle: `${t('{engine} 워커', { engine: engineLabel(getWorkerEngine(w)) })} (${workerLedTooltipText(w.status)})`,
      })),
    ];
    openOptionPopover({
      anchor: el<HTMLButtonElement>('targetPickerBtn'),
      title: t('메시지 전송 대상'),
      options,
      currentValue: state.composerTarget,
      preferAbove: true,
      onSelect: val => {
        state.composerTarget = val;
        renderHeaderAndComposer();
      },
    });
  });

  el<HTMLButtonElement>('orchEnginePickerBtn').addEventListener('click', event => {
    event.stopPropagation();
    const detail = state.activeDetail;
    if (!detail) return;
    const currentEngine = getOrchestratorEngine(detail.snapshot.codex);
    const busy = isOrchestratorBusy(detail);
    const options: OptionChoice[] = (['codex', 'agy'] as const).map(engine => {
      const cap = getRoleCapability('orchestrator', engine);
      const saved = Boolean(detail.snapshot.codex.engineSessions?.[engine]?.sessionId);
      const subtitle = busy && engine !== currentEngine
        ? t('작업 완료 후 전환 가능')
        : !cap.available
          ? (cap.reason ?? t('사용 불가'))
          : saved
            ? t('해당 AI의 저장된 세션 재개')
            : t('새 세션 시작 · 이전 대화 전송 안 함');
      return { value: engine, title: engineLabel(engine), subtitle };
    });
    openOptionPopover({
      anchor: el<HTMLButtonElement>('orchEnginePickerBtn'),
      title: t('오케스트레이터 AI'),
      options,
      currentValue: currentEngine,
      preferAbove: true,
      onSelect: val => {
        const nextEngine: AiEngine = val === 'agy' ? 'agy' : 'codex';
        if (nextEngine !== currentEngine) {
          void handleSwitchOrchestratorEngine(nextEngine);
        }
      },
    });
  });

  el<HTMLButtonElement>('codexPermPickerBtn').addEventListener('click', event => {
    event.stopPropagation();
    const codex = state.activeDetail?.snapshot.codex;
    if (!codex) return;
    openOptionPopover({
      anchor: el<HTMLButtonElement>('codexPermPickerBtn'),
      title: t('{engine} 권한 범위', { engine: engineLabel(getOrchestratorEngine(codex)) }),
      options: CODEX_PERMISSION_OPTIONS.map(option => getOrchestratorEngine(codex) === 'agy' && option.value === 'workspace-write'
        ? { ...option, title: t('파일 수정 허용'), subtitle: t('Antigravity accept-edits 모드 · Codex 작업 폴더 제한과 다릅니다.') }
        : { ...option, title: t(option.title), subtitle: option.subtitle ? t(option.subtitle) : undefined }),
      currentValue: codex.sandboxMode,
      preferAbove: true,
      onSelect: val => {
        void handleUpdateCodexSettings({ sandboxMode: val as CodexRecord['sandboxMode'] });
      },
    });
  });

  el<HTMLButtonElement>('codexModelEffortBtn').addEventListener('click', event => {
    event.stopPropagation();
    const codex = state.activeDetail?.snapshot.codex;
    if (!codex) return;
    const orchEngine = getOrchestratorEngine(codex);
    openModelEffortPopover({
      anchor: el<HTMLButtonElement>('codexModelEffortBtn'),
      source: orchEngine,
      currentModel: codex.model,
      currentEffort: codex.reasoningEffort,
      currentFast: orchEngine === 'codex' && (codex.serviceTier === 'priority' || codex.serviceTier === 'fast'),
      preferAbove: true,
      onChange: next => {
        void handleUpdateCodexSettings({ model: next.model, reasoningEffort: next.effort });
      },
      ...(orchEngine === 'codex' ? {
        onToggleFast: (fast: boolean) => {
          void handleUpdateCodexSettings({ serviceTier: fast ? 'priority' : null });
        },
      } : {}),
    });
  });

  const openRegister = () => {
    el<HTMLInputElement>('registerPathInput').value = '';
    el<HTMLInputElement>('registerNameInput').value = '';
    el<HTMLDivElement>('registerError').classList.add('hidden');
    openModal('registerModal');
    el<HTMLInputElement>('registerPathInput').focus();
  };
  el<HTMLButtonElement>('quickRegisterRowBtn').addEventListener('click', openRegister);
  el<HTMLButtonElement>('emptyRegisterBtn').addEventListener('click', openRegister);

  el<HTMLButtonElement>('browseFolderBtn').addEventListener('click', async () => {
    if (!window.hcomGui) {
      const errBox = el<HTMLDivElement>('registerError');
      errBox.textContent = t('브라우저 미리보기 모드에서는 로컬 폴더 절대 경로를 직접 입력해 주세요 (폴더 선택 대화상자는 Electron 앱에서 지원).');
      errBox.classList.remove('hidden');
      return;
    }
    const picked = await window.hcomGui.pickFolder();
    if (picked) el<HTMLInputElement>('registerPathInput').value = picked;
  });

  el<HTMLButtonElement>('confirmRegisterBtn').addEventListener('click', async () => {
    const folderPath = el<HTMLInputElement>('registerPathInput').value.trim();
    const name = el<HTMLInputElement>('registerNameInput').value.trim();
    const errBox = el<HTMLDivElement>('registerError');
    try {
      const created = await api<{ snapshot: ProjectSnapshot }>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({ folderPath, ...(name ? { name } : {}) }),
      });
      closeModal('registerModal');
      await refreshProjectsList();
      await selectProject(created.snapshot.project.projectId);
    } catch (error) {
      errBox.textContent = error instanceof Error ? error.message : String(error);
      errBox.classList.remove('hidden');
    }
  });

  // Add Worker Modal with Custom Pickers
  el<HTMLButtonElement>('openAddWorkerBtn').addEventListener('click', () => {
    if (!state.activeDetail) return;
    state.addWorkerDraft = {
      projectId: state.activeDetail.snapshot.project.projectId,
      aiEngine: 'agy',
      model: null,
      effort: null,
      permissionMode: 'read-only',
    };
    el<HTMLElement>('addWorkerProjectLabel').textContent = state.activeDetail.snapshot.project.name;
    el<HTMLInputElement>('addWorkerNameInput').value = '';
    el<HTMLDivElement>('addWorkerError').classList.add('hidden');
    syncAddWorkerModalLabels();
    openModal('addWorkerModal');
  });

  el<HTMLButtonElement>('addSideChatBtn').addEventListener('click', () => {
    if (!state.selectedProjectId) return;
    createSideChat(state.selectedProjectId);
  });

  // 워커 ↔ 사이드 채팅 수직 높이 조절 핸들
  const sideChatResizer = document.getElementById('sideChatResizer');
  const sideChatSection = document.getElementById('sideChatSection');
  const rightSidebarEl = document.getElementById('rightSidebar');
  if (sideChatResizer && sideChatSection && rightSidebarEl) {
    const SIDECHAT_HEIGHT_KEY = 'hcom_gui_sidechat_height';
    const savedHeight = Number.parseInt(window.localStorage.getItem(SIDECHAT_HEIGHT_KEY) ?? '', 10);
    if (Number.isFinite(savedHeight) && savedHeight >= 140) {
      sideChatSection.style.setProperty('--sidechat-height', `${savedHeight}px`);
    }
    sideChatResizer.addEventListener('dblclick', () => {
      sideChatSection.style.removeProperty('--sidechat-height');
      window.localStorage.removeItem(SIDECHAT_HEIGHT_KEY);
    });
    sideChatResizer.addEventListener('mousedown', event => {
      if (event.button !== 0 || sideChatSection.classList.contains('is-empty')) return;
      event.preventDefault();
      const startY = event.clientY;
      const startHeight = sideChatSection.getBoundingClientRect().height;
      const sidebarHeight = rightSidebarEl.getBoundingClientRect().height;
      const maxHeight = Math.max(160, sidebarHeight - 120);
      sideChatResizer.classList.add('is-dragging');
      sideChatSection.classList.add('is-resizing');
      document.body.style.cursor = 'row-resize';
      document.body.style.userSelect = 'none';

      let latestHeight = Math.round(startHeight);
      const onMove = (moveEvent: MouseEvent) => {
        const dy = startY - moveEvent.clientY;
        latestHeight = Math.max(140, Math.min(maxHeight, Math.round(startHeight + dy)));
        sideChatSection.style.setProperty('--sidechat-height', `${latestHeight}px`);
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        sideChatResizer.classList.remove('is-dragging');
        sideChatSection.classList.remove('is-resizing');
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        window.localStorage.setItem(SIDECHAT_HEIGHT_KEY, String(latestHeight));
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  }

  el<HTMLButtonElement>('addWorkerEngineBtn').addEventListener('click', event => {
    event.stopPropagation();
    const options: OptionChoice[] = (['agy', 'codex'] as const).map(engine => {
      const cap = getRoleCapability('worker', engine);
      return {
        value: engine,
        title: engineLabel(engine),
        subtitle: cap.available ? t('hcom 워커 실행 가능') : (cap.reason ?? t('사용 불가')),
      };
    });
    openOptionPopover({
      anchor: el<HTMLButtonElement>('addWorkerEngineBtn'),
      title: t('워커 AI 종류'),
      options,
      currentValue: state.addWorkerDraft.aiEngine,
      preferAbove: false,
      onSelect: val => {
        const nextEngine: AiEngine = val === 'codex' ? 'codex' : 'agy';
        const cap = getRoleCapability('worker', nextEngine);
        if (!cap.available) {
          const errBox = el<HTMLDivElement>('addWorkerError');
          errBox.textContent = cap.reason ?? t('{engine} 워커를 사용할 수 없습니다.', { engine: engineLabel(nextEngine) });
          errBox.classList.remove('hidden');
          return;
        }
        el<HTMLDivElement>('addWorkerError').classList.add('hidden');
        if (state.addWorkerDraft.aiEngine !== nextEngine) {
          state.addWorkerDraft.aiEngine = nextEngine;
          state.addWorkerDraft.model = null;
          state.addWorkerDraft.effort = null;
        }
        syncAddWorkerModalLabels();
      },
    });
  });

  el<HTMLButtonElement>('addWorkerModelEffortBtn').addEventListener('click', event => {
    event.stopPropagation();
    openModelEffortPopover({
      anchor: el<HTMLButtonElement>('addWorkerModelEffortBtn'),
      source: state.addWorkerDraft.aiEngine,
      currentModel: state.addWorkerDraft.model,
      currentEffort: state.addWorkerDraft.effort,
      preferAbove: false,
      onChange: next => {
        state.addWorkerDraft.model = next.model;
        state.addWorkerDraft.effort = next.effort;
        syncAddWorkerModalLabels();
      },
    });
  });

  el<HTMLButtonElement>('addWorkerPermBtn').addEventListener('click', event => {
    event.stopPropagation();
    openOptionPopover({
      anchor: el<HTMLButtonElement>('addWorkerPermBtn'),
      title: t('워커 권한 수준'),
      options: workerPermissionOptions(state.addWorkerDraft.aiEngine),
      currentValue: state.addWorkerDraft.permissionMode,
      preferAbove: false,
      onSelect: val => {
        state.addWorkerDraft.permissionMode = val as WorkerRecord['permissionMode'];
        syncAddWorkerModalLabels();
      },
    });
  });

  el<HTMLButtonElement>('confirmAddWorkerBtn').addEventListener('click', async () => {
    const targetProjectId = state.addWorkerDraft.projectId;
    if (!targetProjectId) return;
    const name = el<HTMLInputElement>('addWorkerNameInput').value.trim();
    const errBox = el<HTMLDivElement>('addWorkerError');
    const requestKey = `add-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      closeModal('addWorkerModal');
      showNotice(t('워커({name})를 추가하고 시작하는 중입니다...', { name: name || t('새 워커') }));
      const res = await api<{ worker: WorkerRecord }>(`/api/projects/${encodeURIComponent(targetProjectId)}/workers`, {
        method: 'POST',
        body: JSON.stringify({
          name,
          requestKey,
          aiEngine: state.addWorkerDraft.aiEngine,
          model: state.addWorkerDraft.model,
          reasoningEffort: state.addWorkerDraft.effort,
          permissionMode: state.addWorkerDraft.permissionMode,
          start: true,
        }),
      });
      showNotice(null);
      if (state.selectedProjectId === targetProjectId) {
        applyEventDelta(targetProjectId, { worker: res.worker });
      } else {
        await refreshProjectsList();
        renderProjectList();
      }
    } catch (error) {
      errBox.textContent = error instanceof Error ? error.message : String(error);
      errBox.classList.remove('hidden');
      showNotice(errBox.textContent, true);
    }
  });

  const promptInput = el<ComposerInput>('promptInput');
  document.getElementById('composerBtwChip')?.addEventListener('click', () => {
    setComposerModeChip(null);
    promptInput.focus();
  });
  promptInput.addEventListener('input', event => {
    if (!state.composerModeChip) {
      const chipTrigger = promptInput.value.match(/^\/(btw|plan|fast|review)\s+([\s\S]*)$/i);
      if (chipTrigger) {
        const mode = chipTrigger[1]!.toLowerCase() as 'btw' | 'plan' | 'fast' | 'review';
        promptInput.value = chipTrigger[2] ?? '';
        setComposerModeChip(mode);
        closeComposerAutocomplete();
      }
    }
    autoResizePromptInput();
    syncComposerSendButton();
    updateComposerAutocomplete();
    if (!(event instanceof InputEvent) || !event.isComposing) tokenizeComposerSkill();
  });
  promptInput.addEventListener('click', () => {
    updateComposerAutocomplete();
  });
  promptInput.addEventListener('blur', () => {
    window.setTimeout(() => { closeComposerAutocomplete(); }, 120);
  });
  promptInput.addEventListener('keydown', event => {
    if (event.altKey && !event.ctrlKey && !event.metaKey && event.key.toLowerCase() === 'm' && !event.isComposing) {
      event.preventDefault();
      const delivery = composerDeliveryState();
      void handleSendPrompt(delivery.busy && delivery.delivery === 'queue' ? 'steer' : 'queue');
      return;
    }
    if (
      state.composerModeChip
      && event.key === 'Backspace'
      && !event.isComposing
      && promptInput.selectionStart === 0
      && promptInput.selectionEnd === 0
    ) {
      event.preventDefault();
      setComposerModeChip(null);
      return;
    }
    if (state.acOpen && state.acItems.length > 0 && !event.isComposing) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        state.acActiveIndex = (state.acActiveIndex + 1) % state.acItems.length;
        renderComposerAutocomplete();
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        state.acActiveIndex = (state.acActiveIndex - 1 + state.acItems.length) % state.acItems.length;
        renderComposerAutocomplete();
        return;
      }
      if ((event.key === 'Tab' && !event.shiftKey) || (event.key === 'Enter' && !event.shiftKey)) {
        event.preventDefault();
        applyComposerAutocompleteItem(state.acActiveIndex);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        closeComposerAutocomplete();
        return;
      }
    } else if (state.acOpen && event.key === 'Escape') {
      event.preventDefault();
      closeComposerAutocomplete();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void handleSendPrompt();
    }
  });
  el<HTMLButtonElement>('sendBtn').addEventListener('click', () => {
    if (promptInput.value.trim().length > 0 || state.composerModeChip === 'review' || attachmentComposer.hasFiles(state.selectedProjectId)) {
      void handleSendPrompt();
      return;
    }
    const projectId = state.selectedProjectId;
    const activeReq = getActiveCancellableRequest();
    if (projectId && activeReq) {
      void handleCancelRequest(projectId, activeReq.requestId);
    }
  });

  // Real-time Usage Ring Icon (Hover Mini Popup + Click Detail Modal)
  const usageBtn = el<HTMLButtonElement>('usageBtn');
  const usageHoverPop = el<HTMLDivElement>('usageHoverPopover');
  usageBtn.addEventListener('mouseenter', () => { showUsageHoverPopover(); });
  usageBtn.addEventListener('focus', () => { showUsageHoverPopover(); });
  usageBtn.addEventListener('mouseleave', () => { hideUsageHoverPopover(false); });
  usageBtn.addEventListener('blur', () => { hideUsageHoverPopover(false); });
  usageHoverPop.addEventListener('mouseenter', () => {
    if (state.usageHoverHideTimer !== null) {
      window.clearTimeout(state.usageHoverHideTimer);
      state.usageHoverHideTimer = null;
    }
  });
  usageHoverPop.addEventListener('mouseleave', () => { hideUsageHoverPopover(false); });
  usageBtn.addEventListener('click', () => {
    hideUsageHoverPopover(true);
    renderUsageModal();
    openModal('usageModal');
  });
  el<HTMLButtonElement>('refreshUsageBtn').addEventListener('click', () => { void loadUsage(true); });

  // Settings Modal (Bottom-left Gear Icon)
  el<HTMLButtonElement>('settingsBtn').addEventListener('click', () => {
    el<HTMLDivElement>('settingsError').classList.add('hidden');
    renderSettingsModal();
    openModal('settingsModal');
    void loadDiagnostics(false);
    void loadCliUpdates(false);
  });
  el<HTMLButtonElement>('cliSetupRecheckBtn').addEventListener('click', () => {
    void loadDiagnostics(true);
  });

  // Project List Background Right-Click -> 섹션 만들기
  el<HTMLDivElement>('projectList').addEventListener('contextmenu', event => {
    event.preventDefault();
    openContextMenu(event.clientX, event.clientY, [
      {
        kind: 'item',
        label: t('섹션 만들기'),
        onClick: () => { openSectionNameModal('create'); },
      },
    ]);
  });

  el<HTMLButtonElement>('confirmSectionNameBtn').addEventListener('click', () => {
    void handleSaveSectionName();
  });
  el<HTMLInputElement>('sectionNameInput').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      void handleSaveSectionName();
    }
  });

  el<HTMLButtonElement>('confirmRenameBtn').addEventListener('click', () => {
    void handleSaveRename();
  });
  el<HTMLInputElement>('renameModalInput').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      void handleSaveRename();
    }
  });

  el<HTMLButtonElement>('browseAssignFolderBtn').addEventListener('click', async () => {
    if (!window.hcomGui) return;
    const picked = await window.hcomGui.pickFolder();
    if (picked) el<HTMLInputElement>('assignFolderInput').value = picked;
  });
  el<HTMLButtonElement>('confirmAssignFolderBtn').addEventListener('click', () => {
    void handleSaveAssignFolder();
  });
  el<HTMLInputElement>('assignFolderInput').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      void handleSaveAssignFolder();
    }
  });

  document.addEventListener('click', () => { closeContextMenu(); hideLedTooltip(); });
  window.addEventListener('scroll', hideLedTooltip, true);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      closeContextMenu();
      hideUsageHoverPopover(true);
      hideLedTooltip();
      for (const id of ['cliSetupModal', 'fileDiffModal', 'renameModal', 'assignFolderModal', 'sectionNameModal', 'addWorkerModal', 'registerModal', 'usageModal', 'settingsModal']) {
        const modal = document.getElementById(id);
        if (modal && !modal.classList.contains('hidden')) {
          closeModal(id);
          break;
        }
      }
      return;
    }

    const mod = event.ctrlKey || event.metaKey;
    if (!mod || event.altKey) return;
    const key = event.key.toLowerCase();

    if (key === 'b' && !event.shiftKey) {
      event.preventDefault();
      toggleLeft();
    } else if (key === 'b' && event.shiftKey) {
      event.preventDefault();
      toggleRight();
    } else if (key === 'k' && !event.shiftKey) {
      event.preventDefault();
      const leftPanel = el<HTMLElement>('leftSidebar');
      if (leftPanel.classList.contains('collapsed')) toggleLeft();
      el<HTMLDivElement>('projectSearchWrap').classList.remove('hidden');
      const searchInput = el<HTMLInputElement>('projectSearchInput');
      searchInput.focus();
      searchInput.select();
    } else if (event.key === ',' && !event.shiftKey) {
      event.preventDefault();
      el<HTMLDivElement>('settingsError').classList.add('hidden');
      renderSettingsModal();
      openModal('settingsModal');
      void loadDiagnostics(false);
      void loadCliUpdates(false);
    }
  });
  el<HTMLDivElement>('projectList').addEventListener('scroll', () => { closeContextMenu(); }, { passive: true });
}

function renderSettingsUpdateBadge(): void {
  const badge = document.getElementById('settingsUpdateBadge');
  const btn = document.getElementById('settingsBtn');
  const count = state.cliUpdates?.updateCount ?? 0;
  const hasUpdates = Boolean(state.cliUpdates?.hasUpdates && count > 0);
  badge?.classList.toggle('hidden', !hasUpdates);
  if (btn) {
    btn.title = hasUpdates ? t('설정 (Ctrl+,) · CLI 업데이트 {count}건 있음', { count }) : t('설정 (Ctrl+,)');
  }
}

async function loadCliUpdates(refresh = false): Promise<void> {
  try {
    const data = await api<NonNullable<typeof state.cliUpdates>>(`/api/cli-updates${refresh ? '?refresh=1' : ''}`);
    state.cliUpdates = data;
    renderSettingsUpdateBadge();
    const modal = document.getElementById('settingsModal');
    if (modal && !modal.classList.contains('hidden')) {
      renderSettingsModal();
    }
  } catch {}
}

async function handleRunCliUpdate(key: 'codex' | 'hcom' | 'agy', label: string): Promise<void> {
  if (state.cliUpdatingKeys.has(key)) return;
  const item = state.cliUpdates?.items?.[key];
  const targetVersion = item?.latestVersion ?? null;
  if (key === 'codex' && targetVersion) {
    const versionSummary = item?.currentVersion ? `v${item.currentVersion} → v${targetVersion}` : `v${targetVersion}`;
    const cmdText = item?.updateCommand ?? `codex update (v${targetVersion})`;
    const confirmed = window.confirm(`${label} 업데이트를 진행할까요?\n대상 버전: ${versionSummary}\n실행 명령: ${cmdText}`);
    if (!confirmed) return;
  }
  state.cliUpdatingKeys.add(key);
  renderSettingsModal();
  try {
    const res = await api<{ ok: boolean; message: string; updates?: NonNullable<typeof state.cliUpdates> }>(
      `/api/cli-updates/${encodeURIComponent(key)}/update`,
      {
        method: 'POST',
        ...(targetVersion ? { body: JSON.stringify({ targetVersion }) } : {}),
      },
    );
    if (res.updates) {
      state.cliUpdates = res.updates;
      renderSettingsUpdateBadge();
    }
    await loadDiagnostics(true);
    showNotice(res.message || t('{label} 업데이트 완료', { label }), !res.ok, 3500);
  } catch (error) {
    showNotice(error instanceof Error ? error.message : String(error), true, 4000);
  } finally {
    state.cliUpdatingKeys.delete(key);
    renderSettingsModal();
  }
}

async function bootstrap(): Promise<void> {
  window.addEventListener('offline', renderSessionActivity);
  window.addEventListener('online', () => {
    renderSessionActivity();
    if (state.selectedProjectId) scheduleProjectRefresh(state.selectedProjectId);
  });
  window.addEventListener('pagehide', () => {
    for (const [projectId, threads] of state.sideChatsByProject) {
      for (const thread of threads) {
        thread.controller?.abort();
        void api(`/api/projects/${encodeURIComponent(projectId)}/btw/${encodeURIComponent(thread.id)}`, { method: 'DELETE', keepalive: true }).catch(() => {});
      }
    }
  });
  applyThemeMode(state.themeMode);
  applyStaticTranslations(document);
  try {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (state.themeMode === 'system') applyThemeMode('system');
    });
  } catch {}

  bindEvents();
  if (window.hcomGui) {
    state.config = await window.hcomGui.getConfig();
  } else {
    // URL 쿼리·해시의 토큰 입력을 허용하지 않고 주소창에 남은 값만 즉시 정리한다.
    if (window.location.search || window.location.hash) {
      history.replaceState(null, '', window.location.pathname);
    }
    state.config.token = (window.prompt(t('웹 서버 인증 토큰을 입력하세요.')) ?? '').trim();
    try {
      const health = await api<{ version?: string; dataDir?: string }>('/api/health');
      if (health.version) state.config.version = health.version;
      if (health.dataDir) state.config.dataDir = health.dataDir;
    } catch {}
  }

  try { state.usageAccess = await api<{ claude: boolean; gemini: boolean }>('/api/usage/access'); } catch {}
  void loadUsage();
  window.setInterval(() => { void loadUsage(); }, 60_000);
  try {
    const settings = await api<{ language: 'ko' | 'en'; messageDelivery?: 'queue' | 'steer' }>('/api/settings');
    if (settings.language === 'ko' || settings.language === 'en') setLanguage(settings.language);
    state.messageDelivery = settings.messageDelivery === 'steer' ? 'steer' : 'queue';
  } catch {}
  applyStaticTranslations(document);
  await refreshProjectsList();
  connectGlobalSse();
  if (state.selectedProjectId) {
    await refreshActiveProject(state.selectedProjectId, true);
  } else {
    renderAll();
  }
  void loadDiagnostics(false);
  void loadCliUpdates(false);
  void loadModels(false);
  window.setInterval(() => {
    if (!document.hidden) {
      tickLiveElapsedTimers();
      refreshUsageAlerts();
    }
  }, 1000);
}

void bootstrap();
