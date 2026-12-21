import { usageLimit } from '../web/usage-limit.ts';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { AgyOrchestratorSession, isPendingAgyThreadId, type AgyOrchestratorOptions } from '../agy/index.ts';
import { AttachmentStore, type AttachmentRecord } from '../attachments/index.ts';
import { CodexSession, type CodexApproval, type CodexStoredThread, type CodexSandboxMode, type DynamicTool, type Progress, type SessionOptions, type ToolOutput, type ToolResult, type TurnInput, type TurnResult } from '../codex/index.ts';
import { codexErrorMessage, isConnectionError } from '../codex/errors.ts';
import { defaultAgyCandidates, resolveExecutable } from '../server/diagnostics.ts';
import type { SessionTokenUsage } from '../server/usage.ts';
import {
  HcomAdapter,
  isWorkerReply,
  type ActiveParticipant,
  type HcomEvent,
  type Participant,
  type ProjectScope,
  type Receipt,
  type StoppedParticipant,
  type TerminalState,
  type WorkerBinding,
  type WorkerLaunch,
  type WorkerLaunchOptions,
} from '../hcom/index.ts';
import {
  captureWorkingTreeStatsAsync,
  computeWorkingTreeDelta,
  defaultGitInspector,
  normalizePathKey,
  readFileDiffPreview,
  readFileDiffPreviewAsync,
  validateRelativeDocPath,
  type GitInspector,
  type WorkingFileStat,
} from '../projects/git.ts';
import {
  extractTerminalActivityLine,
  formatCodexItemProgress,
  formatWorkerHcomEvent,
} from './progress-format.ts';
export { extractTerminalActivityLine } from './progress-format.ts';
import {
  buildOrchestratorDeveloperInstructions,
  buildRequestModeInstructions,
  formatWorkspaceChangesForReview,
  isFastRequestPrompt,
} from './orchestrator-prompt.ts';
import {
  ProjectStore,
  type AiEngine,
  type CodexSessionRecord,
  type DelegationRecord,
  type HandoffRecord,
  type PendingApprovalRecord,
  type ProgressLogEntry,
  type ProjectEventRecord,
  type ProjectRecord,
  type ProjectSectionRecord,
  type RequestFileChange,
  type RequestRecord,
  type StoredCodexSandboxMode,
  type WorkerPermissionMode,
  type WorkerRecord,
  type WorkerSessionStatus,
} from '../store/index.ts';
import { KeyedLock } from './locks.ts';

export interface CodexClient {
  startThread(): Promise<string>;
  resumeThread(threadId: string): Promise<string>;
  runTurn(input: TurnInput, signal?: AbortSignal): Promise<TurnResult>;
  steerTurn?(input: TurnInput): Promise<void>;
  isAlive?(): boolean;
  compactThread?(): Promise<void>;
  deleteThread?(threadId: string): Promise<void>;
  listThreads?(options: { cwd: string; cursor?: string }): Promise<{ threads: CodexStoredThread[]; nextCursor: string | null }>;
  readThread?(threadId: string): Promise<CodexStoredThread>;
  setThreadName?(threadId: string, name: string): Promise<void>;
  setRuntimeConfig?(patch: { model?: string | null; effort?: string | null; serviceTier?: string | null; sandbox?: CodexSandboxMode }): void;
  close(): Promise<void>;
}

export interface HcomClient {
  readonly scope: Readonly<ProjectScope>;
  initialize(): Promise<void>;
  startCodex(threadId: string): Promise<Participant>;
  stopCodex(participant: Participant): Promise<void>;
  launchWorker(options?: WorkerLaunchOptions): Promise<WorkerLaunch>;
  resumeWorker(worker: WorkerBinding, options?: WorkerLaunchOptions): Promise<WorkerLaunch>;
  probeWorker(name: string, expectedCwd?: string): Promise<WorkerBinding>;
  verifyResumedWorker(worker: WorkerBinding, expectedCwd?: string): Promise<WorkerBinding>;
  stopWorker(worker: WorkerBinding): Promise<void>;
  stopWorkerByName(name: string, expectedSessionId?: string, expectedCwd?: string | null): Promise<void>;
  stopLaunch(launch: WorkerLaunch, expectedSessionId?: string, expectedCwd?: string): Promise<void>;
  listParticipants(): Promise<ActiveParticipant[]>;
  getStoppedWorker(name: string): Promise<StoppedParticipant | undefined>;
  settleWorker(name: string, timeoutMs?: number, engine?: AiEngine): Promise<boolean>;
  readTerminal(name: string): Promise<TerminalState>;
  injectInput?(name: string, text: string): Promise<void>;
  readTranscript?(name: string, last?: number): Promise<unknown>;
  listEvents?(last?: number): Promise<HcomEvent[]>;
  send(sender: Participant, target: Participant, text: string): Promise<Receipt>;
  follow(afterId: number, onEvent: (event: HcomEvent) => void, onError: (error: Error) => void): () => Promise<void>;
}

export interface LiveProgressEvent {
  readonly projectId: string;
  readonly kind: 'request.progress' | 'worker.progress' | 'usage.updated';
  readonly requestId?: string;
  readonly workerId?: string;
  readonly entry?: ProgressLogEntry;
  readonly totalEntries?: number;
  readonly tokenUsage?: SessionTokenUsage;
  readonly sessionTokens?: Partial<Record<AiEngine, SessionTokenUsage>>;
}

export interface ProjectManagerOptions {
  readonly dataDir: string;
  readonly store?: ProjectStore;
  readonly codexCommand: string;
  readonly agyCommand?: string;
  readonly model?: string;
  readonly codexEffort?: string;
  readonly codexSandbox?: CodexSandboxMode;
  readonly env?: NodeJS.ProcessEnv;
  readonly workerSettings?: Record<string, unknown>;
  readonly replyTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly approvalDebounceMs?: number;
  readonly workerStallRecoveryMs?: number;
  readonly workerIdleProbeMs?: number;
  readonly workerFrozenRecheckMs?: number;
  readonly agyWorkerMode?: 'native' | 'hcom';
  readonly maxDelegationRounds?: number;
  readonly git?: GitInspector;
  readonly createCodex?: (options: SessionOptions) => Promise<CodexClient>;
  readonly createAgyOrchestrator?: (options: AgyOrchestratorOptions) => Promise<CodexClient>;
  readonly createHcom?: (scope: ProjectScope) => HcomClient;
}

export interface ProjectSnapshot {
  readonly compacting?: boolean;
  readonly project: ProjectRecord;
  readonly codex: CodexSessionRecord;
  readonly workers: WorkerRecord[];
  readonly handoff: HandoffRecord;
  readonly selected: boolean;
}

export interface AddWorkerInput {
  readonly name: string;
  readonly requestKey: string;
  readonly cwd?: string;
  readonly aiEngine?: AiEngine;
  readonly model?: string | null;
  readonly reasoningEffort?: string | null;
  readonly permissionMode?: WorkerPermissionMode;
  readonly start?: boolean;
}

export interface UpdateCodexSettingsInput {
  readonly aiEngine?: AiEngine;
  readonly model?: string | null;
  readonly reasoningEffort?: string | null;
  readonly serviceTier?: string | null;
  readonly sandboxMode?: StoredCodexSandboxMode;
}

export interface SideQuestionSettings {
  readonly aiEngine?: AiEngine;
  readonly model?: string | null;
  readonly reasoningEffort?: string | null;
  readonly serviceTier?: 'priority' | null;
}

interface SideQuestionSession {
  projectId: string;
  signature: string;
  client: Promise<CodexClient>;
  controller: AbortController;
  initialized: boolean;
  busy: boolean;
  closing?: Promise<void>;
}

export interface ProjectEventDelta {
  readonly compacting?: boolean;
  readonly project?: ProjectRecord;
  readonly codex?: CodexSessionRecord;
  readonly worker?: WorkerRecord;
  readonly request?: RequestRecord;
  readonly delegations?: DelegationRecord[];
  readonly handoff?: HandoffRecord;
}

export interface EnrichedProjectEvent extends ProjectEventRecord {
  readonly delta?: ProjectEventDelta;
}

export interface UpdateWorkerSettingsInput {
  readonly name?: string;
  readonly aiEngine?: AiEngine;
  readonly model?: string | null;
  readonly reasoningEffort?: string | null;
  readonly permissionMode?: WorkerPermissionMode;
  readonly applyNow?: boolean;
}

export interface HandoffUpdateInput {
  readonly goal?: string;
  readonly designDocs?: string[];
  readonly testCommand?: string | null;
  readonly testResult?: string;
  readonly nextSteps?: string;
}

interface PendingDelegation {
  readonly delegation: DelegationRecord;
  readonly worker: WorkerRecord;
  readonly target: Participant;
  readonly receipt: Receipt;
  readonly toolName: string;
  readonly nativeAgy?: boolean;
  readonly nativeAgyPromise?: Promise<{ replyText: string; conversationId: string | null }>;
}

interface PendingUserQuestion {
  readonly question: string;
  readonly options: string[];
}

interface ActiveRequestState {
  readonly requestId: string;
  round: number;
  readonly abortController: AbortController;
  readonly delegatingWorkerIds: Set<string>;
  delegations: PendingDelegation[];
  pendingQuestion?: PendingUserQuestion;
  codexApproval?: { id: string; finish: (decision: 'approve' | 'deny') => void };
}

class RequestCancelledError extends Error {
  constructor(message = '사용자 요청에 의해 작업이 취소되었습니다.') {
    super(message);
    this.name = 'RequestCancelledError';
  }
}

class WorkerTimeoutError extends Error {
  constructor(message = '워커 결과 회신 시간 초과') {
    super(message);
    this.name = 'WorkerTimeoutError';
  }
}

export function summarizeWorkerReplyForCodex(rawText: string, maxChars = 3200): string {
  const cleaned = rawText
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;

  const lines = cleaned.split('\n');
  const keyPattern = /(?:결과|변경\s*파일|수정|생성|삭제|테스트|검증|통과|실패|오류|에러|경고|result|summary|changed\s*files?|modified|test|pass|fail|error)/i;
  const highlighted = lines.filter(line => keyPattern.test(line));
  const headBudget = Math.floor(maxChars * 0.45);
  const tailBudget = Math.floor(maxChars * 0.25);
  const keyBlock = highlighted.join('\n').slice(0, Math.floor(maxChars * 0.4));
  const head = cleaned.slice(0, headBudget).trimEnd();
  const tail = cleaned.slice(-tailBudget).trimStart();
  const parts = keyBlock.length > 0 && !head.includes(keyBlock.slice(0, 60))
    ? [`[핵심 요약 추출]\n${keyBlock}`, `[앞부분]\n${head}`, `[뒷부분]\n${tail}`]
    : [head, tail];
  return `${parts.join('\n...\n')}\n\n[원문 일부 생략 · 전체 회신은 앱 위임 기록에 저장됨]`.slice(0, maxChars + 120);
}

interface ProjectRuntime {
  readonly projectId: string;
  readonly hcom: HcomClient;
  readonly settingsPath: string;
  codex?: CodexClient;
  codexCwd?: string;
  codexEngine?: AiEngine;
  codexTurnRunning?: boolean;
  codexParticipant?: Participant;
  codexParticipantVerifiedAt?: number;
  readonly launches: Map<string, WorkerLaunch>;
  readonly bindings: Map<string, WorkerBinding>;
  readonly workerVerifiedReadyAt: Map<string, number>;
  readonly nativeAgyWorkers: Map<string, { client: CodexClient; cwd: string; permissionMode: WorkerPermissionMode }>;
  readonly events: HcomEvent[];
  readonly eventWaiters: Set<() => void>;
  participantsCache?: { items: ActiveParticipant[]; cachedAt: number };
  eventError?: Error;
  stopFollow?: () => Promise<void>;
  followReconnectTimer?: NodeJS.Timeout;
  followFailures?: number;
  activeRequest?: ActiveRequestState;
  reconciled: boolean;
}

function buildDelegateTools(workers: readonly WorkerRecord[]): DynamicTool[] {
  const roster = workers.length > 0
    ? workers.map(w => `${w.name}(workerId=${w.workerId}, AI=${w.aiEngine}${w.model ? `, model=${w.model}` : ''})`).join(', ')
    : '없음';
  return [
    {
      type: 'function',
      name: 'list_workers',
      description: `현재 프로젝트의 워커(Antigravity/Codex) 목록과 실시간 상태를 조회한다. 등록된 워커: [${roster}]. 워커 위임은 선택 사항이며 오케스트레이터가 직접 모든 작업을 완수할 수 있다.`,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      type: 'function',
      name: 'delegate_work',
      description: `현재 프로젝트 워커에게 hcom으로 작업을 위임한다(선택 사항). 위임 전 담당 파일/경로(비중첩)·인터페이스 계약·완료 기준을 먼저 확정해 구체적으로 지시하고, 회신 도착 후에는 실제 파일/diff 확인 및 통합·검증을 오케스트레이터가 직접 마무리한다. 단순 작업은 위임 없이 직접 처리해도 된다. 서로 다른 워커에게 병렬 호출이 가능하고 정지(stopped) 워커도 호출 시 자동 시작된다. 등록된 워커: [${roster}] (최신 목록은 list_workers로 확인 가능).`,
      inputSchema: {
        type: 'object',
        properties: {
          workerId: { type: 'string', description: '위임할 현재 프로젝트 소속 워커 ID' },
          task: { type: 'string', description: '담당 경로·인터페이스 계약·완료 기준이 명시된 구체적 작업 지시' },
        },
        required: ['workerId', 'task'],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'ask_user',
      description: '요구사항이나 설계 선택 등 사용자의 명시적 판단이 꼭 필요할 때 질문을 표시하고 답변을 기다린다. 답변이 도착하면 같은 요청에서 이어서 진행한다.',
      inputSchema: {
        type: 'object',
        properties: {
          question: { type: 'string', description: '사용자에게 확인할 구체적 질문' },
          options: {
            type: 'array',
            items: { type: 'string' },
            description: '선택지가 있을 때 제시할 짧은 후보 목록(선택)',
          },
        },
        required: ['question'],
        additionalProperties: false,
      },
    },
  ];
}

function mapHcomWorkerStatus(status: string): WorkerSessionStatus {
  if (status === 'blocked') return 'needs_attention';
  if (status === 'active') return 'working';
  if (status === 'stopped') return 'stopped';
  return 'ready';
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export class ProjectManager {
  readonly dataDir: string;
  readonly store: ProjectStore;
  readonly attachments: AttachmentStore;
  private readonly ownsStore: boolean;
  private storeClosed = false;
  private readonly options: ProjectManagerOptions;
  private readonly agyCommand: string;
  private readonly agyWorkerMode: 'native' | 'hcom';
  private nativeAgyEventSeq = 1;
  private readonly git: GitInspector;
  private readonly createCodex: (options: SessionOptions) => Promise<CodexClient>;
  private readonly createAgyOrchestrator: (options: AgyOrchestratorOptions) => Promise<CodexClient>;
  private readonly createHcom: (scope: ProjectScope) => HcomClient;
  private readonly locks = new KeyedLock();
  private readonly runtimes = new Map<string, ProjectRuntime>();
  private readonly compactingProjects = new Set<string>();
  private readonly sideQuestions = new Map<string, SideQuestionSession>();
  private readonly closedSideQuestions = new Set<string>();
  private readonly eventSubscribers = new Set<(event: EnrichedProjectEvent) => void>();
  private readonly liveSubscribers = new Set<(event: LiveProgressEvent) => void>();
  private readonly requestProgress = new Map<string, ProgressLogEntry[]>();
  private readonly workerProgress = new Map<string, ProgressLogEntry[]>();
  private readonly tokenUsageByProject = new Map<string, Partial<Record<AiEngine, SessionTokenUsage>>>();
  private readonly lastLiveEmitAt = new Map<string, number>();

  constructor(options: ProjectManagerOptions) {
    this.dataDir = options.dataDir;
    this.ownsStore = !options.store;
    this.store = options.store ?? new ProjectStore(join(options.dataDir, 'state.sqlite'));
    this.attachments = new AttachmentStore(this.dataDir);
    this.options = options;
    this.agyCommand = options.agyCommand ?? resolveExecutable(undefined, 'agy', defaultAgyCandidates()) ?? 'agy';
    this.agyWorkerMode = options.agyWorkerMode ?? (options.createHcom ? 'hcom' : 'native');
    this.git = options.git ?? defaultGitInspector;
    this.createCodex = options.createCodex ?? (sessionOptions => CodexSession.connect(sessionOptions));
    this.createAgyOrchestrator = options.createAgyOrchestrator ?? (agyOptions => AgyOrchestratorSession.connect(agyOptions));
    this.createHcom = options.createHcom ?? (scope => new HcomAdapter(scope));
  }

  registerProject(folderPath: string, options?: { name?: string; defaultWorkerName?: string }): ProjectSnapshot {
    const info = this.git.resolveProject(folderPath);
    const snapshot = this.git.readSnapshot(info.rootPath);
    const existing = this.store.findProjectByCommonDir(info.gitCommonDirKey) ?? this.store.findProjectByRootPath(info.rootPath);
    if (existing) {
      throw new Error(`이미 같은 프로젝트 폴더가 등록되어 있습니다 (${existing.name}, projectId=${existing.projectId}).`);
    }
    const projectId = randomUUID();
    const hcomDir = ProjectStore.projectHcomDir(this.dataDir, projectId);
    const created = this.store.registerProject({
      projectId,
      name: options?.name?.trim() || info.defaultName,
      rootPath: info.rootPath,
      gitCommonDir: info.gitCommonDir,
      gitCommonDirKey: info.gitCommonDirKey,
      hcomDir,
      branchStatus: snapshot.branchStatus,
      commitStatus: snapshot.commitStatus,
      defaultWorkerName: options?.defaultWorkerName,
    });
    if (!this.store.getSelectedProjectId()) this.store.selectProject(created.project.projectId);
    this.emitEvent(created.project.projectId, 'project.registered', { rootPath: info.rootPath });
    return this.getProjectSnapshot(created.project.projectId);
  }

  listSections(): ProjectSectionRecord[] {
    return this.store.listSections();
  }

  createSection(name: string): ProjectSectionRecord {
    return this.store.createSection(name);
  }

  updateSection(sectionId: string, patch: { name?: string; collapsed?: boolean; sortOrder?: number }): ProjectSectionRecord {
    return this.store.updateSection(sectionId, patch);
  }

  deleteSection(sectionId: string): void {
    this.store.deleteSection(sectionId);
  }

  setProjectSection(projectId: string, sectionId: string | null): ProjectSnapshot {
    this.store.setProjectSection(projectId, sectionId);
    return this.getProjectSnapshot(projectId);
  }

  async renameProject(projectId: string, name: string): Promise<ProjectSnapshot> {
    const updated = this.store.updateProject(projectId, { name });
    this.emitEvent(projectId, 'project.renamed', { name: updated.name });
    const session = this.store.getCodexSession(projectId);
    const threadId = session?.engineSessions.codex?.sessionId;
    if (threadId) {
      this.store.queueCodexTitle(projectId, threadId);
      await this.syncCodexTitle(projectId, threadId);
    }
    return this.getProjectSnapshot(projectId);
  }

  private async syncCodexTitle(projectId: string, threadId: string, connected?: CodexClient): Promise<void> {
    await this.locks.run(`codex-title:${projectId}`, async () => {
      if (this.store.pendingCodexTitle(projectId) !== threadId) return;
      const session = this.store.getCodexSession(projectId);
      const project = this.store.getProject(projectId);
      if (!project || !session || session.engineSessions.codex?.sessionId !== threadId) {
        this.store.clearCodexTitle(projectId, threadId);
        return;
      }
      const runtime = this.runtimes.get(projectId);
      let temporary: CodexClient | undefined;
      try {
        const client = connected ?? (runtime?.codexEngine === 'codex' ? runtime.codex : undefined)
          ?? (temporary = await this.createCodex({ command: this.options.codexCommand, cwd: session.cwd, env: this.options.env ?? process.env }));
        if (!client.setThreadName) return;
        if (this.store.getCodexSession(projectId)?.engineSessions.codex?.sessionId !== threadId) return;
        await client.setThreadName(threadId, project.name);
        if (this.store.getProject(projectId)?.name === project.name) this.store.clearCodexTitle(projectId, threadId);
      } catch {
        // 프로젝트명은 이미 저장됐으므로 같은 세션에 재연결할 때 다시 반영한다.
      } finally {
        await temporary?.close().catch(() => {});
      }
    });
  }

  async assignProjectFolder(projectId: string, folderPath: string): Promise<ProjectSnapshot> {
    const assertIdle = () => {
      if (
        this.store.hasActiveRequest(projectId)
        || this.store.hasActiveDelegation(projectId)
        || this.compactingProjects.has(projectId)
        || this.store.listWorkers(projectId).some(w => w.status === 'working' || w.status === 'starting')
      ) {
        throw new Error('진행 중인 작업이 끝난 뒤 작업 폴더를 변경할 수 있습니다.');
      }
    };

    this.requireProject(projectId);
    assertIdle();
    return this.locks.run(`request:${projectId}`, () => this.locks.run(`codex:${projectId}`, async () => {
      const project = this.requireProject(projectId);
      assertIdle();
      const info = this.git.resolveProject(folderPath);
      const gitSnap = this.git.readSnapshot(info.rootPath);
      const folderChanged = normalizePathKey(project.rootPath) !== normalizePathKey(info.rootPath);

      if (folderChanged) {
        const dupByCommon = info.gitCommonDirKey ? this.store.findProjectByCommonDir(info.gitCommonDirKey) : undefined;
        const dupByRoot = this.store.findProjectByRootPath(info.rootPath);
        const conflict = dupByCommon && dupByCommon.projectId !== projectId
          ? dupByCommon
          : (dupByRoot && dupByRoot.projectId !== projectId ? dupByRoot : undefined);
        if (conflict) {
          throw new Error(`이미 같은 프로젝트 폴더가 등록되어 있습니다 (${conflict.name}, projectId=${conflict.projectId}).`);
        }

        for (const worker of this.store.listWorkers(projectId)) {
          if (worker.status === 'ready' || worker.status === 'needs_attention' || worker.hcomName) {
            await this.stopWorker(projectId, worker.workerId);
          }
        }
        await this.detachProject(projectId);
      }

      this.store.updateProject(projectId, {
        rootPath: info.rootPath,
        gitCommonDir: info.gitCommonDirKey,
        gitCommonDirRaw: info.gitCommonDir,
      });
      this.store.updateHandoff(projectId, {
        branchStatus: gitSnap.branchStatus,
        commitStatus: gitSnap.commitStatus,
      });
      if (folderChanged) {
        this.emitEvent(projectId, 'project.folder_assigned', { rootPath: info.rootPath });
      }
      this.emitEvent(projectId, 'handoff.updated', { rootPath: info.rootPath });
      return this.getProjectSnapshot(projectId);
    }));
  }

  /**
   * 기존 스레드 안에서 압축하며 세션 ID와 대화 이력을 유지한다.
   */
  async listCodexSessions(projectId: string, cursor?: string): Promise<{ threads: CodexStoredThread[]; nextCursor: string | null }> {
    const project = this.requireProject(projectId);
    const cwd = this.store.getCodexSession(projectId)?.cwd ?? project.rootPath;
    const client = await this.createCodex({ command: this.options.codexCommand, cwd, env: this.options.env ?? process.env });
    try {
      if (!client.listThreads) throw new Error('현재 CLI는 세션 목록을 지원하지 않습니다.');
      const result = await client.listThreads({ cwd, cursor });
      return { ...result, threads: result.threads.filter(thread => normalizePathKey(thread.cwd) === normalizePathKey(cwd))
        .map(({ id, cwd, name, preview, createdAt, updatedAt }) => ({ id, cwd, name, preview, createdAt, updatedAt })) };
    } finally { await client.close(); }
  }

  async importCodexSession(projectId: string, threadId: string): Promise<{ snapshot: ProjectSnapshot; importedCount: number }> {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(threadId)) throw new Error('유효하지 않은 Codex 세션 ID입니다.');
    return this.locks.run(`request:${projectId}`, () => this.locks.run(`codex:${projectId}`, async () => {
      const project = this.requireProject(projectId);
      if (this.store.hasActiveRequest(projectId) || this.store.hasActiveDelegation(projectId) || this.compactingProjects.has(projectId)) throw new Error('진행 중인 작업이 끝난 뒤 세션을 가져올 수 있습니다.');
      const current = this.store.getCodexSession(projectId)!;
      if (current.aiEngine !== 'codex') throw new Error('오케스트레이터 AI를 Codex로 선택한 뒤 가져와 주세요.');
      const owner = this.store.findCodexByThreadId(threadId);
      if (owner && owner.projectId !== projectId) throw new Error('다른 프로젝트에 연결된 세션입니다.');
      const runtime = await this.ensureRuntime(projectId);
      if (current.threadId === threadId && runtime.codex) return { snapshot: this.getProjectSnapshot(projectId), importedCount: 0 };
      const client = await this.connectCodexForCwd(project, runtime, current.cwd);
      try {
        if (!client.readThread) throw new Error('현재 CLI는 세션 가져오기를 지원하지 않습니다.');
        const thread = await client.readThread(threadId);
        if (normalizePathKey(thread.cwd) !== normalizePathKey(current.cwd)) throw new Error('현재 프로젝트 폴더의 세션만 가져올 수 있습니다.');
        // 기존 연결은 새 세션의 점유 여부를 확인한 뒤 교체한다.
        await client.resumeThread(threadId);
        const date = (seconds: number | null | undefined, fallback: number) => new Date((seconds ?? fallback) * 1000).toISOString();
        const messages = (thread.turns ?? []).flatMap(turn => {
          const prompts = turn.items.filter(item => item.type === 'userMessage').map(item =>
            (Array.isArray(item.content) ? item.content : []).map(content => {
              const value = content as Record<string, unknown>;
              return typeof value.text === 'string' ? value.text : value.type === 'image' || value.type === 'localImage' ? '[이미지 첨부]' : '';
            }).filter(Boolean).join('\n'));
          if (!prompts.some(text => text.trim())) return [];
          const answers = turn.items.filter(item => item.type === 'agentMessage' && item.phase !== 'commentary').map(item => typeof item.text === 'string' ? item.text : '');
          const fallback = thread.createdAt ?? Math.floor(Date.now() / 1000);
          return [{ turnId: turn.id, prompt: prompts.join('\n\n'), answer: answers.filter(Boolean).join('\n\n'),
            status: (turn.status === 'completed' ? 'completed' : turn.status === 'failed' ? 'failed' : 'interrupted') as RequestRecord['status'],
            createdAt: date(turn.startedAt, fallback), updatedAt: date(turn.completedAt ?? turn.startedAt, fallback) }];
        });
        const importedCount = this.store.importCodexMessages(projectId, threadId, messages);
        this.store.updateCodexSession(projectId, { threadId, hcomName: null, needsContextHandoff: false,
          lastSeenRequestId: messages.length ? `codex-import:${threadId}:${messages.at(-1)!.turnId}` : current.engineSessions.codex?.lastSeenRequestId ?? null,
          status: 'ready', lastError: null });
        if (!this.store.listCodexThreadLinks(projectId).some(link => link.threadId === threadId)) this.store.linkCodexThread(projectId, threadId, false);
        await runtime.codex?.close().catch(() => {});
        if (runtime.codexParticipant) await runtime.hcom.stopCodex(runtime.codexParticipant).catch(() => {});
        runtime.codex = client;
        runtime.codexEngine = 'codex';
        runtime.codexCwd = current.cwd;
        runtime.codexParticipant = undefined;
        runtime.codexParticipantVerifiedAt = undefined;
        this.emitEvent(projectId, 'codex.session_imported', { threadId, importedCount });
        return { snapshot: this.getProjectSnapshot(projectId), importedCount };
      } catch (error) {
        await client.close().catch(() => {});
        if (/already has an active writer/i.test(String(error))) throw new Error('이 세션을 다른 앱에서 사용 중입니다. Codex Desktop의 해당 세션을 닫은 뒤 다시 가져와 주세요.');
        throw error;
      }
    }));
  }

  async compactProjectSession(projectId: string): Promise<{ snapshot: ProjectSnapshot; compactedCount: number; summary: string }> {
    this.requireProject(projectId);
    if (this.store.hasActiveRequest(projectId) || this.store.hasActiveDelegation(projectId)) {
      throw new Error('진행 중인 작업이 끝난 뒤 대화를 압축할 수 있습니다.');
    }
    const history = this.store.listRequests(projectId).filter(
      req => req.mode === 'codex' && (req.status === 'completed' || Boolean(req.finalText?.trim())),
    );
    if (history.length === 0) {
      throw new Error('압축할 이전 대화가 없습니다.');
    }

    const recent = history.slice(-6);
    const clip = (text: string, max: number): string => {
      const normalized = text.replace(/\r\n/g, '\n').trim();
      return normalized.length <= max ? normalized : `${normalized.slice(0, max - 12).trimEnd()} ...(생략)`;
    };
    const summaryLines = recent.map((req, idx) =>
      `${idx + 1}. 요청: ${clip(req.prompt, 120)} → 결과: ${clip(req.finalText ?? '(완료)', 180)}`,
    );
    const summary = `[압축 요약 · 최근 ${recent.length}턴]\n${summaryLines.join('\n')}`;

    return this.locks.run(`request:${projectId}`, async () => {
      if (this.store.hasActiveRequest(projectId) || this.store.hasActiveDelegation(projectId)) throw new Error('진행 중인 작업이 끝난 뒤 대화를 압축할 수 있습니다.');
      if (this.store.getCodexSession(projectId)?.aiEngine !== 'codex') throw new Error('현재 AI는 세션 내 압축을 지원하지 않습니다. 기존 세션을 유지합니다.');
      const client = await this.ensureCodexSession(projectId);
      if (!client.compactThread) throw new Error('현재 CLI는 세션 내 압축을 지원하지 않습니다.');
      this.compactingProjects.add(projectId);
      this.emitEvent(projectId, 'codex.compaction', { active: true });
      try {
        await client.compactThread();
        this.store.updateHandoff(projectId, { lastCodexReview: summary });
        this.tokenUsageByProject.delete(projectId);
        this.emitProjectTokenUsage(projectId);
      } finally {
        this.compactingProjects.delete(projectId);
        this.emitEvent(projectId, 'codex.compaction', { active: false });
      }
      return { snapshot: this.getProjectSnapshot(projectId), compactedCount: recent.length, summary };
    });
  }

  async deleteProject(projectId: string): Promise<{ deletedProjectId: string; nextSelectedProjectId: string | null }> {
    const project = this.requireProject(projectId);
    await this.closeSideQuestions(projectId);
    const workers = this.store.listWorkers(projectId);
    if (
      this.store.hasActiveRequest(projectId)
      || this.store.hasActiveDelegation(projectId)
      || workers.some(w => w.status === 'working' || w.status === 'starting')
    ) {
      throw new Error('진행 중인 작업이 끝난 뒤 프로젝트를 삭제할 수 있습니다.');
    }
    const codexRec = this.store.getCodexSession(projectId);
    const codexThreadIds = new Set<string>();
    const links = this.store.listCodexThreadLinks(projectId);
    for (const link of links) if (link.owned) codexThreadIds.add(link.threadId);
    const hasPersistedSessions = workers.some(w => Boolean(w.hcomName) || (w.status !== 'stopped' && w.status !== 'disconnected'))
      || Boolean(codexRec?.hcomName)
      || existsSync(project.hcomDir);
    let runtime = this.runtimes.get(projectId);
    if (!runtime && hasPersistedSessions) {
      runtime = await this.ensureRuntime(projectId, false).catch(() => undefined);
    }
    if (runtime) {
      for (const worker of workers) {
        if (worker.status === 'ready' || worker.status === 'needs_attention' || worker.status === 'error' || worker.hcomName) {
          await this.stopWorker(projectId, worker.workerId).catch(() => {});
        }
      }
      if (runtime.codexParticipant) {
        await runtime.hcom.stopCodex(runtime.codexParticipant).catch(() => {});
        runtime.codexParticipant = undefined;
        runtime.codexParticipantVerifiedAt = undefined;
      } else if (codexRec?.hcomName) {
        await runtime.hcom.stopCodex({
          projectId,
          name: codexRec.hcomName,
          sessionId: codexRec.threadId ?? '',
          tool: codexRec.aiEngine,
          status: codexRec.status,
        }).catch(() => {});
      }
      // DB 기록과 무관하게 해당 프로젝트 격리 hcomDir에 남아 있는 잔류 참가자까지 일괄 종료한다.
      const remaining = await runtime.hcom.listParticipants().catch(() => [] as ActiveParticipant[]);
      for (const part of remaining) {
        if (part.tool === 'adhoc' || part.name === codexRec?.hcomName) {
          await runtime.hcom.stopCodex({
            projectId,
            name: part.name,
            sessionId: part.sessionId,
            tool: part.tool,
            status: part.status,
          }).catch(() => {});
        } else {
          await runtime.hcom.stopWorkerByName(part.name, part.sessionId || undefined, null).catch(() => {});
        }
      }
      await this.detachProject(projectId);
    }
    if (codexThreadIds.size > 0) {
      const cleaner = await this.createCodex({ command: this.options.codexCommand, cwd: codexRec?.cwd ?? project.rootPath, env: this.options.env ?? process.env });
      try {
        for (const id of codexThreadIds) await cleaner.deleteThread?.(id);
      } finally { await cleaner.close(); }
    }
    for (const key of [...this.requestProgress.keys()]) {
      if (key.startsWith(`${projectId}:`)) this.requestProgress.delete(key);
    }
    for (const key of [...this.workerProgress.keys()]) {
      if (key.startsWith(`${projectId}:`)) this.workerProgress.delete(key);
    }
    for (const key of [...this.lastLiveEmitAt.keys()]) {
      if (key.includes(`:${projectId}:`)) this.lastLiveEmitAt.delete(key);
    }
    this.tokenUsageByProject.delete(projectId);
    try {
      await this.cleanupDeletedProjectDir(project);
    } catch (error) {
      const message = `프로젝트 정리 대기: 첨부 파일 삭제에 실패해 프로젝트 기록을 보존했습니다. 삭제를 다시 요청해 재시도해 주세요. (${error instanceof Error ? error.message : String(error)})`;
      this.store.updateCodexSession(projectId, { lastError: message });
      throw new Error(message);
    }
    return this.store.deleteProject(projectId);
  }

  private async cleanupDeletedProjectDir(project: ProjectRecord): Promise<void> {
    const projectsRoot = resolve(this.dataDir, 'projects');
    const targetDir = resolve(projectsRoot, project.projectId);
    if (dirname(targetDir) !== projectsRoot || resolve(project.hcomDir) !== join(targetDir, 'hcom')) {
      throw new Error('프로젝트 정리 경로가 앱 데이터 디렉터리와 일치하지 않습니다.');
    }
    // 정션을 따라 앱 외부의 첨부나 원본 프로젝트를 지우지 않는다.
    for (const path of [projectsRoot, targetDir]) {
      try {
        const stat = await lstat(path);
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('프로젝트 정리 경로가 디렉터리가 아니거나 링크입니다.');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
    }
    await rm(targetDir, { recursive: true, force: true });
  }

  listProjects(): ProjectSnapshot[] {
    const selectedId = this.store.getSelectedProjectId();
    return this.store.listProjects().map(project => ({
      project,
      codex: this.store.getCodexSession(project.projectId)!,
      workers: this.store.listWorkers(project.projectId),
      handoff: this.store.getHandoff(project.projectId)!,
      compacting: this.compactingProjects.has(project.projectId),
      selected: project.projectId === selectedId,
    }));
  }

  getSelectedProjectId(): string | null {
    return this.store.getSelectedProjectId();
  }

  selectProject(projectId: string): ProjectSnapshot {
    this.store.selectProject(projectId);
    return this.getProjectSnapshot(projectId);
  }

  getProjectSnapshot(projectId: string): ProjectSnapshot {
    const project = this.requireProject(projectId);
    return {
      project,
      codex: this.store.getCodexSession(projectId)!,
      workers: this.store.listWorkers(projectId),
      handoff: this.store.getHandoff(projectId)!,
      compacting: this.compactingProjects.has(projectId),
      selected: this.store.getSelectedProjectId() === projectId,
    };
  }

  getHandoff(projectId: string): HandoffRecord {
    this.requireProject(projectId);
    return this.store.getHandoff(projectId)!;
  }

  updateHandoff(projectId: string, patch: HandoffUpdateInput): HandoffRecord {
    const project = this.requireProject(projectId);
    const designDocs = patch.designDocs?.map(doc => validateRelativeDocPath(project.rootPath, doc));
    const updated = this.store.updateHandoff(projectId, {
      ...(patch.goal !== undefined ? { goal: patch.goal } : {}),
      ...(designDocs !== undefined ? { designDocs } : {}),
      ...(patch.testCommand !== undefined ? { testCommand: patch.testCommand } : {}),
      ...(patch.testResult !== undefined ? { testResult: patch.testResult } : {}),
      ...(patch.nextSteps !== undefined ? { nextSteps: patch.nextSteps } : {}),
    });
    this.emitEvent(projectId, 'handoff.updated', { updatedAt: updated.updatedAt });
    return updated;
  }

  refreshHandoffGitState(projectId: string, cwd?: string): HandoffRecord {
    const project = this.requireProject(projectId);
    const targetCwd = cwd ?? this.store.getCodexSession(projectId)?.cwd ?? project.rootPath;
    const snap = this.git.readSnapshot(targetCwd);
    return this.store.updateHandoff(projectId, {
      branchStatus: snap.branchStatus,
      commitStatus: snap.commitStatus,
    });
  }

  subscribeEvents(listener: (event: EnrichedProjectEvent) => void): () => void {
    this.eventSubscribers.add(listener);
    return () => { this.eventSubscribers.delete(listener); };
  }

  subscribeLive(listener: (event: LiveProgressEvent) => void): () => void {
    this.liveSubscribers.add(listener);
    return () => { this.liveSubscribers.delete(listener); };
  }

  private buildEventDelta(projectId: string, kind: string, payload: Record<string, unknown>): ProjectEventDelta | undefined {
    const delta: {
      compacting?: boolean;
      project?: ProjectRecord;
      codex?: CodexSessionRecord;
      worker?: WorkerRecord;
      request?: RequestRecord;
      delegations?: DelegationRecord[];
      handoff?: HandoffRecord;
    } = {};

    const requestId = typeof payload.requestId === 'string' ? payload.requestId : undefined;
    const workerId = typeof payload.workerId === 'string' ? payload.workerId : undefined;
    if (kind === 'codex.compaction') delta.compacting = this.compactingProjects.has(projectId);

    if (kind.startsWith('project.')) {
      const project = this.store.getProject(projectId);
      if (project) delta.project = project;
    }
    if (kind.startsWith('request.') && requestId) {
      const req = this.store.getRequest(projectId, requestId);
      if (req) {
        delta.request = req;
        delta.delegations = this.store.listDelegations(projectId, requestId);
      }
      const codex = this.store.getCodexSession(projectId);
      if (codex) delta.codex = codex;
    }
    if ((kind.startsWith('worker.') || workerId) && workerId) {
      const worker = this.store.getWorker(projectId, workerId);
      if (worker) delta.worker = worker;
    }
    if (kind.startsWith('codex.') || kind === 'project.stopped' || kind === 'project.folder_assigned') {
      const codex = this.store.getCodexSession(projectId);
      if (codex) delta.codex = codex;
    }
    if (kind === 'handoff.updated' || kind === 'project.folder_assigned') {
      const handoff = this.store.getHandoff(projectId);
      if (handoff) delta.handoff = handoff;
    }
    return Object.keys(delta).length > 0 ? delta : undefined;
  }

  private emitEvent(projectId: string, kind: string, payload: Record<string, unknown>): ProjectEventRecord {
    const saved = this.store.appendEvent(projectId, kind, payload);
    const delta = this.buildEventDelta(projectId, kind, payload);
    const enriched: EnrichedProjectEvent = delta ? { ...saved, delta } : saved;
    for (const listener of this.eventSubscribers) {
      try { listener(enriched); } catch {}
    }
    return saved;
  }

  private pushRequestProgress(projectId: string, requestId: string, entry: ProgressLogEntry, mergeSameKind = false): void {
    const key = `${projectId}:${requestId}`;
    let list = this.requestProgress.get(key);
    if (!list) {
      list = [];
      this.requestProgress.set(key, list);
      if (this.requestProgress.size > 30) {
        const oldestKey = this.requestProgress.keys().next().value;
        if (oldestKey && oldestKey !== key) this.requestProgress.delete(oldestKey);
      }
    }
    const last = list.at(-1);
    if (
      mergeSameKind
      && last
      && last.source === entry.source
      && last.kind === entry.kind
      && last.workerId === entry.workerId
    ) {
      if (entry.kind === 'terminal_activity' || entry.kind === 'liveness') {
        list[list.length - 1] = entry;
      } else {
        const mergedDetail = `${last.detail ?? last.summary}${entry.detail ?? entry.summary}`.slice(-6000);
        const firstLine = mergedDetail.split('\n').map(s => s.trim()).filter(Boolean).at(-1) ?? entry.summary;
        list[list.length - 1] = {
          ...last,
          ts: entry.ts,
          summary: firstLine.slice(0, 140),
          detail: mergedDetail,
        };
      }
    } else {
      list.push(entry);
      if (list.length > 200) list.splice(0, list.length - 200);
    }
    const now = Date.now();
    const throttleKey = `req:${key}`;
    const prevAt = this.lastLiveEmitAt.get(throttleKey) ?? 0;
    if (mergeSameKind && now - prevAt < 80) return;
    this.lastLiveEmitAt.set(throttleKey, now);
    if (this.lastLiveEmitAt.size > 60) {
      const oldestThrottle = this.lastLiveEmitAt.keys().next().value;
      if (oldestThrottle && oldestThrottle !== throttleKey) this.lastLiveEmitAt.delete(oldestThrottle);
    }
    const currentEntry = list.at(-1)!;
    const liveEvent: LiveProgressEvent = {
      projectId,
      kind: 'request.progress',
      requestId,
      entry: currentEntry,
      totalEntries: list.length,
    };
    for (const listener of this.liveSubscribers) {
      try { listener(liveEvent); } catch {}
    }
  }

  private pushWorkerProgress(projectId: string, workerId: string, entry: ProgressLogEntry): void {
    const taggedEntry: ProgressLogEntry = entry.workerId ? entry : { ...entry, workerId };
    const key = `${projectId}:${workerId}`;
    let list = this.workerProgress.get(key);
    if (!list) {
      list = [];
      this.workerProgress.set(key, list);
    }
    const last = list.at(-1);
    if (last && last.kind === taggedEntry.kind && last.summary === taggedEntry.summary && last.detail === taggedEntry.detail) return;
    if (
      last
      && (taggedEntry.kind === 'terminal_activity' || taggedEntry.kind === 'liveness')
      && last.kind === taggedEntry.kind
    ) {
      list[list.length - 1] = taggedEntry;
    } else {
      list.push(taggedEntry);
      if (list.length > 120) list.splice(0, list.length - 120);
    }
    const liveEvent: LiveProgressEvent = {
      projectId,
      kind: 'worker.progress',
      workerId,
      entry: taggedEntry,
      totalEntries: list.length,
    };
    for (const listener of this.liveSubscribers) {
      try { listener(liveEvent); } catch {}
    }
  }

  getRequestProgress(projectId: string, requestId: string): ProgressLogEntry[] {
    const mem = this.requestProgress.get(`${projectId}:${requestId}`);
    if (mem && mem.length > 0) return [...mem];
    return this.store.getRequest(projectId, requestId)?.progressSummary ?? [];
  }

  validateWorkerTarget(projectId: string, workerId: string): WorkerRecord {
    this.requireProject(projectId);
    return this.assertWorkerBelongsToProject(projectId, workerId);
  }

  async getWorkerLogs(
    projectId: string,
    workerId: string,
    last = 8,
  ): Promise<{
    progress: ProgressLogEntry[];
    transcript: unknown;
    terminal: { ready: boolean; blocked: boolean; status: string; lines: string[] } | null;
  }> {
    this.requireProject(projectId);
    const worker = this.assertWorkerBelongsToProject(projectId, workerId);
    const liveProgress = [...(this.workerProgress.get(`${projectId}:${workerId}`) ?? [])];
    let persistedProgress: ProgressLogEntry[] = [];
    let transcript: unknown = [];
    let terminal: { ready: boolean; blocked: boolean; status: string; lines: string[] } | null = null;
    if (worker.hcomName && !this.usesNativeAgyWorker(worker)) {
      const runtime = this.runtimes.get(projectId) ?? await this.ensureRuntime(projectId, false);
      const [transcriptRes, termRes, participants, rawEvents] = await Promise.all([
        runtime.hcom.readTranscript ? runtime.hcom.readTranscript(worker.hcomName, last).catch(() => []) : Promise.resolve([]),
        runtime.hcom.readTerminal(worker.hcomName).catch(() => undefined),
        runtime.hcom.listParticipants().catch(() => [] as ActiveParticipant[]),
        runtime.hcom.listEvents ? runtime.hcom.listEvents(160).catch(() => [] as HcomEvent[]) : Promise.resolve([] as HcomEvent[]),
      ]);
      transcript = transcriptRes;
      persistedProgress = rawEvents
        .filter(ev => ev.instance === worker.hcomName)
        .map(ev => formatWorkerHcomEvent(ev, workerId))
        .filter((item): item is ProgressLogEntry => item !== null);
      const part = participants.find(p => p.name === worker.hcomName);
      if (termRes) {
        const lines = termRes.lines
          .map(l => l.replace(/\s+$/g, ''))
          .filter(l => l.trim().length > 0)
          .slice(-30);
        const promptLooksBlocked = lines.some(l => /Run this command\?|Requesting permission|Allow\?/i.test(l));
        terminal = {
          ready: termRes.ready,
          blocked: part?.status === 'blocked' || promptLooksBlocked,
          status: part?.status ?? worker.status,
          lines,
        };
      }
    }

    // persisted hcom 이벤트(도구/명령/파일 변경) + live 메모리 로그 병합 (eventId 기준 중복 제거)
    const seenIds = new Set<number>();
    const merged: ProgressLogEntry[] = [];
    for (const item of persistedProgress) {
      if (typeof item.eventId === 'number') {
        if (seenIds.has(item.eventId)) continue;
        seenIds.add(item.eventId);
      }
      merged.push(item);
    }
    for (const item of liveProgress) {
      if (typeof item.eventId === 'number') {
        if (seenIds.has(item.eventId)) continue;
        seenIds.add(item.eventId);
      }
      merged.push(item);
    }
    return { progress: merged.slice(-80), transcript, terminal };
  }

  async injectWorkerInput(projectId: string, workerId: string, decision: 'approve' | 'deny'): Promise<WorkerRecord> {
    this.requireProject(projectId);
    const worker = this.assertWorkerBelongsToProject(projectId, workerId);
    if (!worker.hcomName) {
      throw new Error('실행 중인 hcom 워커가 아닙니다.');
    }
    const runtime = this.runtimes.get(projectId) ?? await this.ensureRuntime(projectId, false);
    if (this.store.hasActiveDelegation(projectId, workerId)) {
      throw new Error('진행 중인 위임은 요청 카드의 승인 버튼을 사용해 주세요.');
    }
    if (!runtime.hcom.injectInput) {
      throw new Error('터미널 입력 주입을 지원하지 않는 어댑터입니다.');
    }
    await runtime.hcom.injectInput(worker.hcomName, decision === 'approve' ? '\r' : '\x1b');
    this.pushWorkerProgress(projectId, workerId, {
      ts: new Date().toISOString(),
      source: 'worker',
      kind: 'approval',
      summary: decision === 'approve' ? '워커 터미널에 승인(Enter) 전달됨' : '워커 터미널에 거절(Esc) 전달됨',
    });
    const updated = this.store.updateWorker(projectId, workerId, { status: 'working', lastError: null });
    this.emitEvent(projectId, 'worker.status', { workerId, status: updated.status });
    this.notifyEventWaiters(runtime);
    return updated;
  }

  private snapshotRequestProgress(projectId: string, requestId: string): ProgressLogEntry[] {
    const key = `${projectId}:${requestId}`;
    const mem = this.requestProgress.get(key);
    if (!mem || mem.length === 0) return this.store.getRequest(projectId, requestId)?.progressSummary ?? [];
    const snapshot = mem.slice(-40).map(entry => ({
      ...entry,
      ...(entry.detail && entry.detail.length > 1500 ? { detail: `${entry.detail.slice(0, 1500)}…` } : {}),
    }));
    this.lastLiveEmitAt.delete(`req:${key}`);
    if (this.requestProgress.size > 40) {
      const oldestKey = this.requestProgress.keys().next().value;
      if (oldestKey && oldestKey !== key) this.requestProgress.delete(oldestKey);
    }
    return snapshot;
  }

  async switchOrchestratorEngine(projectId: string, nextEngine: AiEngine): Promise<CodexSessionRecord> {
    this.requireProject(projectId);
    return this.locks.run(`codex:${projectId}`, async () => {
      const current = this.store.getCodexSession(projectId)!;
      if (current.aiEngine === nextEngine) return current;
      const runtime = this.runtimes.get(projectId);
      const liveBusy = Boolean(runtime?.activeRequest)
        || current.status === 'running'
        || current.status === 'starting';
      if (liveBusy) {
        throw new Error('진행 중인 작업이 끝난 뒤 오케스트레이터 AI를 변경할 수 있습니다.');
      }
      if (runtime?.codex) {
        await runtime.codex.close().catch(() => {});
        runtime.codex = undefined;
        runtime.codexCwd = undefined;
        runtime.codexEngine = undefined;
      }
      if (runtime?.codexParticipant) {
        await runtime.hcom.stopCodex(runtime.codexParticipant).catch(() => {});
        runtime.codexParticipant = undefined;
        runtime.codexParticipantVerifiedAt = undefined;
      }
      const outgoingLastSeen = this.latestCompletedOrchestratorRequestId(projectId);
      const updated = this.store.updateCodexSession(projectId, {
        aiEngine: nextEngine,
        outgoingLastSeenRequestId: outgoingLastSeen,
        needsContextHandoff: false,
      });
      this.emitEvent(projectId, 'codex.settings_updated', {
        aiEngine: updated.aiEngine,
        model: updated.model,
        reasoningEffort: updated.reasoningEffort,
        serviceTier: updated.serviceTier,
        sandboxMode: updated.sandboxMode,
      });
      return updated;
    });
  }

  updateCodexSettings(projectId: string, input: UpdateCodexSettingsInput): CodexSessionRecord {
    this.requireProject(projectId);
    const updated = this.store.updateCodexSession(projectId, {
      ...(input.model !== undefined ? { model: input.model?.trim() || null } : {}),
      ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort?.trim() || null } : {}),
      ...(input.serviceTier !== undefined ? { serviceTier: input.serviceTier?.trim() || null } : {}),
      ...(input.sandboxMode !== undefined ? { sandboxMode: input.sandboxMode, permissionPending: true } : {}),
    });
    const runtime = this.runtimes.get(projectId);
    runtime?.codex?.setRuntimeConfig?.({
      model: updated.model ?? (updated.aiEngine === 'codex' ? this.options.model ?? null : null),
      effort: updated.reasoningEffort ?? (updated.aiEngine === 'codex' ? this.options.codexEffort ?? null : null),
      serviceTier: updated.aiEngine === 'codex' ? (updated.serviceTier ?? null) : null,
      ...(!updated.permissionPending ? { sandbox: updated.sandboxMode } : {}),
    });
    this.emitEvent(projectId, 'codex.settings_updated', {
      aiEngine: updated.aiEngine,
      model: updated.model,
      reasoningEffort: updated.reasoningEffort,
      serviceTier: updated.serviceTier,
      sandboxMode: updated.sandboxMode,
    });
    return updated;
  }

  async updateWorkerSettings(projectId: string, workerId: string, input: UpdateWorkerSettingsInput): Promise<WorkerRecord> {
    this.requireProject(projectId);
    const before = this.assertWorkerBelongsToProject(projectId, workerId);
    const nextName = input.name !== undefined ? input.name.trim() : undefined;
    if (input.name !== undefined && !nextName) {
      throw new Error('워커 이름이 비어 있습니다.');
    }
    const engineChanging = input.aiEngine !== undefined && input.aiEngine !== before.aiEngine;
    if (engineChanging) {
      const runtime = this.runtimes.get(projectId);
      const activeReq = runtime?.activeRequest;
      const activeTargetsThisWorker = Boolean(
        activeReq && (
          activeReq.delegations.some(d => d.worker.workerId === workerId)
          || activeReq.delegatingWorkerIds.has(workerId)
          || this.store.getRequest(projectId, activeReq.requestId)?.targetWorkerId === workerId
        ),
      );
      if (before.status === 'working' || before.status === 'starting' || activeTargetsThisWorker) {
        throw new Error('진행 중인 워커 작업이 끝난 뒤 워커 AI를 변경할 수 있습니다.');
      }
      const wasRunning = before.status === 'ready' || before.status === 'needs_attention';
      if (wasRunning) {
        await this.stopWorker(projectId, workerId);
      }
      const switched = this.store.updateWorker(projectId, workerId, {
        ...(nextName !== undefined ? { name: nextName } : {}),
        aiEngine: input.aiEngine,
        ...(input.model !== undefined ? { model: input.model?.trim() || null } : {}),
        ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort?.trim() || null } : {}),
        ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode, permissionPending: true } : {}),
      });
      this.emitEvent(projectId, 'worker.settings_updated', {
        workerId,
        name: switched.name,
        aiEngine: switched.aiEngine,
        model: switched.model,
        reasoningEffort: switched.reasoningEffort,
        permissionMode: switched.permissionMode,
      });
      if (wasRunning && input.applyNow !== false) {
        return this.startWorker(projectId, workerId);
      }
      return switched;
    }

    const updated = this.store.updateWorker(projectId, workerId, {
      ...(nextName !== undefined ? { name: nextName } : {}),
      ...(input.model !== undefined ? { model: input.model?.trim() || null } : {}),
      ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort?.trim() || null } : {}),
      ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode, permissionPending: true } : {}),
    });
    const runtime = this.runtimes.get(projectId);
    if (runtime && updated.aiEngine === 'agy' && !updated.permissionPending) {
      await this.writeWorkerSettingsFile(projectId, this.workerSettingsPathFor(projectId, updated), [updated.cwd], updated.permissionMode);
    }
    this.emitEvent(projectId, 'worker.settings_updated', {
      workerId,
      name: updated.name,
      aiEngine: updated.aiEngine,
      model: updated.model,
      reasoningEffort: updated.reasoningEffort,
      permissionMode: updated.permissionMode,
    });
    if (input.applyNow && (before.status === 'ready' || before.status === 'needs_attention')) {
      if (!updated.permissionPending) await this.stopWorker(projectId, workerId);
      return this.startWorker(projectId, workerId);
    }
    return updated;
  }

  private async requestCodexApproval(runtime: ProjectRuntime, approval: CodexApproval, signal: AbortSignal): Promise<boolean> {
    const active = runtime.activeRequest;
    if (!active || !runtime.codexTurnRunning || active.codexApproval || signal.aborted) return false;
    const { projectId } = runtime;
    const { requestId } = active;
    const request = this.store.getRequest(projectId, requestId);
    if (!request || (request.status !== 'codex_running' && request.status !== 'codex_reviewing')) return false;
    const previousStatus = request.status;
    const id = randomUUID();
    const pendingApproval: PendingApprovalRecord = {
      approvalId: id, workerId: '', workerName: 'Codex', hcomName: '', detail: approval.detail,
      context: approval.kind === 'network' ? '네트워크 접근'
        : approval.kind === 'file' ? '보호된 파일 변경' : '샌드박스 밖 명령 실행',
      detectedAt: new Date().toISOString(),
    };
    return new Promise(resolve => {
      const onAbort = () => finish();
      const finish = (decision?: 'approve' | 'deny') => {
        if (active.codexApproval?.id !== id) return;
        active.codexApproval = undefined;
        signal.removeEventListener('abort', onAbort);
        if (!this.storeClosed && !active.abortController.signal.aborted
          && this.store.getRequest(projectId, requestId)?.pendingApproval?.approvalId === id) {
          this.store.updateRequest(projectId, requestId, { status: previousStatus, pendingApproval: null });
          this.emitEvent(projectId, 'request.approval_resolved', { requestId, approvalId: id, decision: decision ?? 'cancel' });
        }
        resolve(decision === 'approve' && !signal.aborted && !active.abortController.signal.aborted);
      };
      active.codexApproval = { id, finish };
      signal.addEventListener('abort', onAbort, { once: true });
      this.store.updateRequest(projectId, requestId, { status: 'waiting_approval', pendingApproval });
      this.emitEvent(projectId, 'request.waiting_approval', { requestId, ...pendingApproval });
    });
  }

  async resolveWorkerApproval(projectId: string, requestId: string, decision: 'approve' | 'deny', approvalId?: string): Promise<RequestRecord> {
    this.requireProject(projectId);
    const req = this.store.getRequest(projectId, requestId);
    if (!req) throw new Error(`요청을 찾을 수 없습니다: ${projectId}/${requestId}`);
    if (req.status !== 'waiting_approval' || !req.pendingApproval) {
      throw new Error(`승인 대기 상태가 아닌 요청입니다 (${req.status}).`);
    }
    const approval = req.pendingApproval;
    if (!approval.workerId) {
      const active = this.runtimes.get(projectId)?.activeRequest;
      if (!approvalId || approvalId !== approval.approvalId || active?.requestId !== requestId
        || active.codexApproval?.id !== approvalId || active.abortController.signal.aborted) {
        throw new Error('유효하지 않은 승인입니다. 현재 실행 중인 승인 요청을 확인해 주세요.');
      }
      active.codexApproval.finish(decision);
      return this.store.getRequest(projectId, requestId)!;
    }
    const runtime = this.runtimes.get(projectId) ?? await this.ensureRuntime(projectId, false);
    if (!approvalId || approvalId !== approval.approvalId
      || this.store.getRequest(projectId, requestId)?.pendingApproval?.approvalId !== approvalId
      || this.store.getWorker(projectId, approval.workerId)?.hcomName !== approval.hcomName) {
      throw new Error('유효하지 않은 승인입니다. 현재 실행 중인 승인 요청을 확인해 주세요.');
    }
    if (!runtime.hcom.injectInput) throw new Error('터미널 입력 주입을 지원하지 않는 어댑터입니다.');
    this.store.updateRequest(projectId, requestId, { status: 'worker_working', pendingApproval: null, error: null });
    try {
      await runtime.hcom.injectInput(approval.hcomName, decision === 'approve' ? '\r' : '\x1b');
    } catch (error) {
      const message = '승인 입력 전달 여부를 확인할 수 없습니다. 워커에서 명령 실행 여부를 확인해 주세요.';
      if (this.store.getRequest(projectId, requestId)?.status === 'worker_working') {
        this.store.updateRequest(projectId, requestId, { status: 'needs_verification', error: message });
      }
      this.emitEvent(projectId, 'request.approval_resolved', { requestId, approvalId, decision: 'unknown' });
      this.notifyEventWaiters(runtime);
      throw new Error(message, { cause: error });
    }
    if (this.store.getRequest(projectId, requestId)?.status === 'worker_working') {
      this.store.updateWorker(projectId, approval.workerId, { status: 'working', lastError: null });
    }
    this.pushRequestProgress(projectId, requestId, {
      ts: new Date().toISOString(),
      source: 'worker',
      kind: 'approval',
      summary: decision === 'approve' ? `워커(${approval.workerName}) 작업 승인됨` : `워커(${approval.workerName}) 작업 거절됨`,
      detail: approval.detail,
    });
    this.emitEvent(projectId, 'request.approval_resolved', {
      requestId,
      workerId: approval.workerId,
      decision,
    });
    this.notifyEventWaiters(runtime);
    return this.store.getRequest(projectId, requestId)!;
  }

  listRequests(projectId: string): RequestRecord[] {
    this.requireProject(projectId);
    return this.store.listRequests(projectId);
  }

  listRequestsPage(
    projectId: string,
    options?: { limit?: number; beforeCreatedAt?: string; beforeRequestId?: string },
  ): { requests: RequestRecord[]; hasMore: boolean; total: number } {
    this.requireProject(projectId);
    return this.store.listRequestsPage(projectId, options);
  }

  getRequest(projectId: string, requestId: string): RequestRecord | undefined {
    this.requireProject(projectId);
    return this.store.getRequest(projectId, requestId);
  }

  listDelegations(projectId: string, requestId?: string): DelegationRecord[] {
    this.requireProject(projectId);
    return this.store.listDelegations(projectId, requestId);
  }

  listDelegationsForRequests(projectId: string, requestIds: readonly string[]): DelegationRecord[] {
    this.requireProject(projectId);
    return this.store.listDelegationsForRequests(projectId, requestIds);
  }

  getProgressForRequests(projectId: string, requestIds: readonly string[]): Record<string, ProgressLogEntry[]> {
    const out: Record<string, ProgressLogEntry[]> = {};
    for (const requestId of requestIds) {
      const entries = this.getRequestProgress(projectId, requestId);
      if (entries.length > 0) out[requestId] = entries;
    }
    return out;
  }

  getLatestEventSeq(projectId: string): number {
    this.requireProject(projectId);
    return this.store.getLatestEventSeq(projectId);
  }

  listProjectEvents(projectId: string, afterSeq = 0): ProjectEventRecord[] {
    this.requireProject(projectId);
    return this.store.listEvents(projectId, afterSeq);
  }

  async listProjectWorkers(projectId: string): Promise<WorkerRecord[]> {
    this.requireProject(projectId);
    const runtime = this.runtimes.get(projectId);
    if (runtime) await this.syncStatusesFromHcom(projectId, runtime);
    return this.store.listWorkers(projectId);
  }

  async listProjectHcomParticipants(projectId: string, forceRefresh = true): Promise<ActiveParticipant[]> {
    const runtime = await this.ensureRuntime(projectId);
    if (!forceRefresh && runtime.participantsCache && Date.now() - runtime.participantsCache.cachedAt < 5000) {
      return runtime.participantsCache.items;
    }
    const items = await runtime.hcom.listParticipants();
    runtime.participantsCache = { items, cachedAt: Date.now() };
    return items;
  }

  getProjectTokenUsage(projectId: string): Partial<Record<AiEngine, SessionTokenUsage>> {
    return { ...(this.tokenUsageByProject.get(projectId) ?? {}) };
  }

  private emitProjectTokenUsage(projectId: string, tokenUsage?: SessionTokenUsage): void {
    const event: LiveProgressEvent = {
      projectId,
      kind: 'usage.updated',
      ...(tokenUsage ? { tokenUsage } : { sessionTokens: this.getProjectTokenUsage(projectId) }),
    };
    for (const listener of this.liveSubscribers) {
      try { listener(event); } catch {}
    }
  }

  getCachedHcomParticipants(projectId: string): ActiveParticipant[] {
    return this.runtimes.get(projectId)?.participantsCache?.items ?? [];
  }

  async startProject(projectId: string): Promise<ProjectSnapshot> {
    this.requireProject(projectId);
    const defaultWorker = this.store.getDefaultWorker(projectId);
    if (!defaultWorker) throw new Error(`기본 워커가 등록되어 있지 않습니다: ${projectId}`);
    await this.ensureRuntime(projectId);
    await this.ensureCodexSession(projectId);
    await this.startWorker(projectId, defaultWorker.workerId);
    return this.getProjectSnapshot(projectId);
  }

  async reconcileProject(projectId: string): Promise<ProjectSnapshot> {
    const runtime = await this.ensureRuntime(projectId, false);
    await this.reconcileRuntime(projectId, runtime);
    return this.getProjectSnapshot(projectId);
  }

  async addWorker(projectId: string, input: AddWorkerInput): Promise<WorkerRecord> {
    const project = this.requireProject(projectId);
    const targetCwd = input.cwd ? this.assertSameProjectWorktree(project, input.cwd) : project.rootPath;
    return this.locks.run(`add-worker:${projectId}:${input.requestKey}`, async () => {
      const { worker, created } = this.store.createAdditionalWorker({
        projectId,
        name: input.name,
        requestKey: input.requestKey,
        cwd: targetCwd,
        aiEngine: input.aiEngine ?? 'agy',
        model: input.model ?? null,
        reasoningEffort: input.reasoningEffort ?? null,
        permissionMode: input.permissionMode ?? 'read-only',
      });
      if (created) {
        this.emitEvent(projectId, 'worker.added', { workerId: worker.workerId, name: worker.name, cwd: worker.cwd });
      }
      if (input.start !== false) {
        return this.startWorker(projectId, worker.workerId);
      }
      return worker;
    });
  }

  private usesNativeAgyWorker(worker: Pick<WorkerRecord, 'aiEngine'>): boolean {
    return this.agyWorkerMode === 'native' && worker.aiEngine === 'agy';
  }

  private nextNativeEventId(): number {
    this.nativeAgyEventSeq = (this.nativeAgyEventSeq % 900) + 1;
    return Date.now() * 1000 + this.nativeAgyEventSeq;
  }

  private handleNativeAgyWorkerProgress(
    projectId: string,
    runtime: ProjectRuntime,
    workerId: string,
    event: Progress,
  ): void {
    const method = event.method;
    const params = event.params;
    const now = new Date().toISOString();
    let entry: ProgressLogEntry | null = null;
    let mergeSameKind = false;

    if (method === 'item/started' || method === 'item/completed') {
      const item = params.item && typeof params.item === 'object' && !Array.isArray(params.item)
        ? params.item as Record<string, unknown>
        : undefined;
      if (item) {
        const formatted = formatCodexItemProgress(method, item, now);
        if (formatted) entry = { ...formatted, source: 'worker', workerId };
      }
    } else if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      const cleaned = delta.replace(/\s+/g, ' ').trim();
      if (cleaned) {
        entry = { ts: now, source: 'worker', workerId, kind: 'reasoning', summary: cleaned.slice(0, 120), detail: delta };
        mergeSameKind = true;
      }
    } else if (method === 'item/commandExecution/outputDelta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      const line = delta.split('\n').map(s => s.trim()).filter(Boolean).at(-1);
      if (line) {
        entry = { ts: now, source: 'worker', workerId, kind: 'command_output', summary: line.slice(0, 120), detail: delta };
        mergeSameKind = true;
      }
    } else if (method === 'item/agentMessage/delta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      const line = delta.split('\n').map(s => s.trim()).filter(Boolean).at(-1);
      if (line) {
        entry = { ts: now, source: 'worker', workerId, kind: 'answer_streaming', summary: line.slice(0, 120), detail: delta };
        mergeSameKind = true;
      }
    }

    if (!entry) return;
    this.pushWorkerProgress(projectId, workerId, entry);
    if (runtime.activeRequest) {
      this.pushRequestProgress(projectId, runtime.activeRequest.requestId, entry, mergeSameKind);
    }
  }

  private async closeNativeAgyWorkerClient(runtime: ProjectRuntime, workerId: string): Promise<void> {
    const existing = runtime.nativeAgyWorkers.get(workerId);
    if (!existing) return;
    await existing.client.close();
    runtime.nativeAgyWorkers.delete(workerId);
  }

  private assertWorkerPermission(worker: WorkerRecord): void {
    if (worker.permissionConfirmationRequired) throw new Error('기존 워커 권한의 선택 이력을 확인할 수 없습니다. 실행 전에 권한을 다시 선택해 주세요.');
    if (worker.aiEngine === 'agy' && worker.permissionMode === 'ask') {
      throw new Error('Antigravity 승인 요청의 사용자 연결을 검증하지 못해 ask 실행을 차단했습니다. 읽기 전용 또는 항상 진행을 명시적으로 선택해 주세요.');
    }
  }

  private async ensureNativeAgyWorkerClient(
    projectId: string,
    runtime: ProjectRuntime,
    worker: WorkerRecord,
  ): Promise<CodexClient> {
    worker = this.store.getWorker(projectId, worker.workerId) ?? worker;
    this.assertWorkerPermission(worker);
    const existing = runtime.nativeAgyWorkers.get(worker.workerId);
    if (
      existing
      && !worker.permissionPending
      && existing.client.isAlive?.() !== false
      && normalizePathKey(existing.cwd) === normalizePathKey(worker.cwd)
      && existing.permissionMode === worker.permissionMode
    ) {
      existing.client.setRuntimeConfig?.({
        model: worker.model ?? null,
        effort: worker.reasoningEffort ?? null,
        sandbox: worker.permissionMode === 'read-only' ? 'read-only' : 'danger-full-access',
      });
      return existing.client;
    }

    await this.closeNativeAgyWorkerClient(runtime, worker.workerId);
    const project = this.requireProject(projectId);
    const settingsPath = this.workerSettingsPathFor(projectId, worker);
    await mkdir(project.hcomDir, { recursive: true });
    await this.writeWorkerSettingsFile(projectId, settingsPath, [worker.cwd], worker.permissionMode);

    const client = await this.createAgyOrchestrator({
      command: this.agyCommand,
      cwd: worker.cwd,
      settingsPath,
      model: worker.model ?? undefined,
      effort: worker.reasoningEffort ?? undefined,
      sandbox: worker.permissionMode === 'read-only' ? 'read-only' : 'danger-full-access',
      env: this.options.env ?? process.env,
      hcomDir: project.hcomDir,
      onProgress: event => this.handleNativeAgyWorkerProgress(projectId, runtime, worker.workerId, event),
    });

    try {
      if (worker.conversationId && !isPendingAgyThreadId(worker.conversationId)) {
        await client.resumeThread(worker.conversationId);
      } else {
        await client.startThread();
      }
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }

    runtime.nativeAgyWorkers.set(worker.workerId, {
      client,
      cwd: worker.cwd,
      permissionMode: worker.permissionMode,
    });
    const latest = this.store.getWorker(projectId, worker.workerId)!;
    if (latest.permissionMode !== worker.permissionMode || latest.aiEngine !== worker.aiEngine) {
      throw new Error('시작 중 권한 설정이 변경되었습니다. 새 작업을 다시 요청해 주세요.');
    }
    this.store.updateWorker(projectId, worker.workerId, { permissionPending: false });
    return client;
  }

  private async runNativeAgyWorkerTurn(
    projectId: string,
    runtime: ProjectRuntime,
    worker: WorkerRecord,
    prompt: string,
    signal?: AbortSignal,
  ): Promise<{ replyText: string; conversationId: string | null }> {
    const client = await this.ensureNativeAgyWorkerClient(projectId, runtime, worker);
    const records = runtime.activeRequest ? this.store.getRequest(projectId, runtime.activeRequest.requestId)?.attachments ?? [] : [];
    const input = await this.attachments.turnInput(projectId, prompt || '첨부한 파일을 확인해 주세요.', records);
    const turn = await client.runTurn(input, signal);
    const realConvId = turn.threadId && !isPendingAgyThreadId(turn.threadId) ? turn.threadId : null;
    if (realConvId && realConvId !== worker.conversationId) {
      this.assertConversationUnowned(projectId, worker.workerId, realConvId);
      this.store.updateWorker(projectId, worker.workerId, { conversationId: realConvId });
    }
    if (turn.status !== 'completed' && !turn.finalText?.trim()) {
      throw new Error(turn.reason || `Antigravity 워커(${worker.name}) 실행 실패`);
    }
    const replyText = (turn.finalText ?? '').trim() || '(작업 완료)';
    this.pushWorkerProgress(projectId, worker.workerId, {
      ts: new Date().toISOString(),
      source: 'worker',
      workerId: worker.workerId,
      kind: 'message',
      summary: `회신 전송: ${replyText.replace(/\s+/g, ' ').slice(0, 120)}`,
      detail: replyText,
    });
    return { replyText, conversationId: realConvId ?? worker.conversationId ?? null };
  }

  async startWorker(projectId: string, workerId: string): Promise<WorkerRecord> {
    this.requireProject(projectId);
    this.assertWorkerBelongsToProject(projectId, workerId);
    return this.locks.run(`worker:${projectId}:${workerId}`, async () => {
      const runtime = await this.ensureRuntime(projectId);
      let worker = this.assertWorkerBelongsToProject(projectId, workerId);
      this.assertWorkerPermission(worker);
      if (worker.permissionPending) {
        if (worker.status === 'working' || worker.status === 'starting' || this.isWorkerLocallyWorking(projectId, workerId)) {
          throw new Error('권한 변경을 적용할 때까지 새 작업을 시작할 수 없습니다. 현재 작업이 끝난 뒤 다시 시도해 주세요.');
        }
        await this.closeNativeAgyWorkerClient(runtime, workerId);
        const binding = runtime.bindings.get(workerId);
        const launch = runtime.launches.get(workerId);
        if (binding) await runtime.hcom.stopWorker(binding);
        else if (launch) await runtime.hcom.stopLaunch(launch, worker.conversationId ?? undefined, worker.cwd);
        else if (worker.hcomName && !this.usesNativeAgyWorker(worker)) await runtime.hcom.stopWorkerByName(worker.hcomName, worker.conversationId ?? undefined, null);
        runtime.bindings.delete(workerId);
        runtime.launches.delete(workerId);
        runtime.workerVerifiedReadyAt.delete(workerId);
        worker = this.store.updateWorker(projectId, workerId, { status: 'stopped' });
      }

      // Antigravity 워커는 Windows ConPTY TUI 충돌을 피하기 위해 stdin stream-json으로 직접 실행한다.
      if (this.usesNativeAgyWorker(worker)) {
        if (worker.hcomName && !worker.hcomName.startsWith('agy-')) {
          await runtime.hcom.stopWorkerByName(worker.hcomName, worker.conversationId ?? undefined, null).catch(() => {});
        }
        await this.ensureNativeAgyWorkerClient(projectId, runtime, worker);
        const hcomLabel = worker.hcomName && worker.hcomName.startsWith('agy-')
          ? worker.hcomName
          : `agy-${workerId.slice(0, 6)}`;
        const updated = this.store.updateWorker(projectId, workerId, {
          hcomName: hcomLabel,
          status: 'ready',
          lastError: null,
        });
        this.emitEvent(projectId, 'worker.started', { workerId, hcomName: hcomLabel, conversationId: updated.conversationId });
        return updated;
      }

      // 이미 살아 있는 프로세스인지 hcom 목록과 대조한다.
      if (worker.hcomName && !this.usesNativeAgyWorker(worker) && !worker.permissionPending) {
        const active = (await runtime.hcom.listParticipants()).find(item => item.name === worker.hcomName);
        if (active) {
          if (active.processBound && normalizePathKey(active.directory) === normalizePathKey(worker.cwd)
            && (!worker.conversationId || !active.sessionId || active.sessionId === worker.conversationId)) {
            if (active.hooksBound && active.sessionId) {
              this.assertConversationUnowned(projectId, workerId, active.sessionId);
              const binding: WorkerBinding = {
                projectId,
                name: active.name,
                sessionId: active.sessionId,
                status: active.status,
                tool: active.tool,
                directory: active.directory,
                hooksBound: true,
                processBound: true,
                evidence: 'hcom-managed-binding',
              };
              runtime.bindings.set(workerId, binding);
              return this.store.updateWorker(projectId, workerId, {
                conversationId: active.sessionId,
                status: mapHcomWorkerStatus(active.status),
                lastError: null,
              });
            }
            return this.store.updateWorker(projectId, workerId, {
              status: mapHcomWorkerStatus(active.status),
              lastError: null,
            });
          }
          const reason = '워커 프로세스의 세션 ID 또는 작업 경로가 저장된 기록과 일치하지 않습니다.';
          this.store.updateWorker(projectId, workerId, { status: 'needs_attention', lastError: reason });
          throw new Error(reason);
        }
      }

      worker = this.store.updateWorker(projectId, workerId, { status: 'starting', lastError: null });
      this.emitEvent(projectId, 'worker.status', { workerId, status: 'starting' });
      let launch: WorkerLaunch | undefined;
      let launchedFresh = false;
      try {
        const settingsPath = this.workerSettingsPathFor(projectId, worker);
        if (worker.aiEngine === 'agy') {
          await this.writeWorkerSettingsFile(projectId, settingsPath, [worker.cwd], worker.permissionMode);
          if (!worker.isDefault) {
            // 기본 agy-settings.json에도 추가 worktree 경로를 trustedWorkspaces로 동기화한다.
            await this.writeWorkerSettingsFile(projectId, runtime.settingsPath, [worker.cwd]);
          }
        }
        const launchOpts: WorkerLaunchOptions = {
          ...(worker.aiEngine === 'agy' ? { settingsPath } : {}),
          cwd: worker.cwd,
          engine: worker.aiEngine,
          permissionMode: worker.permissionMode,
          ...(worker.model ? { model: worker.model } : {}),
          ...(worker.reasoningEffort ? { effort: worker.reasoningEffort } : {}),
        };
        if (worker.conversationId && worker.hcomName) {
          this.assertConversationUnowned(projectId, workerId, worker.conversationId);
          const stopped = await runtime.hcom.getStoppedWorker(worker.hcomName).catch(() => undefined);
          if (stopped && stopped.sessionId === worker.conversationId) {
            const binding: WorkerBinding = {
              projectId,
              name: worker.hcomName,
              sessionId: worker.conversationId,
              status: 'stopped',
              tool: stopped.tool,
              directory: stopped.directory,
              hooksBound: true,
              processBound: true,
              evidence: 'hcom-managed-binding',
            };
            try {
              launch = await runtime.hcom.resumeWorker(binding, launchOpts);
            } catch {
              // 저장된 중지 세션 재개가 불가하면 새 워커 세션으로 깔끔히 폴백해 영구 고착을 막는다.
              launch = await runtime.hcom.launchWorker(launchOpts);
              launchedFresh = true;
            }
          } else {
            launch = await runtime.hcom.launchWorker(launchOpts);
            launchedFresh = true;
          }
        } else {
          launch = await runtime.hcom.launchWorker(launchOpts);
          launchedFresh = true;
        }
        runtime.launches.set(workerId, launch);
        await this.prepareWorkerLaunch(runtime.hcom, launch, worker.aiEngine);
      } catch (error) {
        if (launch) {
          await runtime.hcom.stopLaunch(launch, launchedFresh ? undefined : (worker.conversationId ?? undefined), worker.cwd).catch(() => {});
          runtime.launches.delete(workerId);
        }
        const message = error instanceof Error ? error.message : String(error);
        const status: WorkerSessionStatus = /로컬 확인/.test(message) ? 'needs_attention' : 'error';
        this.store.updateWorker(projectId, workerId, { status, lastError: message });
        this.emitEvent(projectId, 'worker.status', { workerId, status, lastError: message });
        throw error;
      }

      const active = (await runtime.hcom.listParticipants()).find(item => item.name === launch.name);
      let conversationId = launchedFresh ? null : worker.conversationId;
      if (active?.hooksBound && active.sessionId) {
        if (!launchedFresh && worker.conversationId && active.sessionId !== worker.conversationId) {
          const reason = '재개된 워커의 대화 ID가 저장된 ID와 다릅니다.';
          this.store.updateWorker(projectId, workerId, { status: 'needs_attention', lastError: reason });
          throw new Error(reason);
        }
        this.assertConversationUnowned(projectId, workerId, active.sessionId);
        conversationId = active.sessionId;
        runtime.bindings.set(workerId, {
          projectId,
          name: active.name,
          sessionId: active.sessionId,
          status: active.status,
          tool: active.tool,
          directory: active.directory,
          hooksBound: true,
          processBound: true,
          evidence: 'hcom-managed-binding',
        });
      }
      if (launchedFresh && worker.aiEngine === 'codex' && conversationId) this.store.linkCodexThread(projectId, conversationId, true);
      const latest = this.store.getWorker(projectId, workerId)!;
      if (latest.permissionMode !== worker.permissionMode || latest.aiEngine !== worker.aiEngine) {
        this.store.updateWorker(projectId, workerId, { hcomName: launch.name, conversationId, status: 'ready' });
        throw new Error('시작 중 권한 설정이 변경되었습니다. 새 작업을 다시 요청해 주세요.');
      }
      const updated = this.store.updateWorker(projectId, workerId, {
        permissionPending: false,
        hcomName: launch.name,
        conversationId,
        status: 'ready',
        lastError: null,
      });
      runtime.workerVerifiedReadyAt.set(workerId, Date.now());
      runtime.participantsCache = undefined;
      this.emitEvent(projectId, 'worker.started', { workerId, hcomName: launch.name, conversationId });
      return updated;
    });
  }

  async stopWorker(projectId: string, workerId: string): Promise<WorkerRecord> {
    this.requireProject(projectId);
    this.assertWorkerBelongsToProject(projectId, workerId);
    return this.locks.run(`worker:${projectId}:${workerId}`, async () => {
      const runtime = await this.ensureRuntime(projectId);
      const worker = this.assertWorkerBelongsToProject(projectId, workerId);
      const binding = runtime.bindings.get(workerId);
      const launch = runtime.launches.get(workerId);

      await this.closeNativeAgyWorkerClient(runtime, workerId);
      if (this.usesNativeAgyWorker(worker)) {
        if (worker.hcomName && !worker.hcomName.startsWith('agy-')) {
          await runtime.hcom.stopWorkerByName(worker.hcomName, worker.conversationId ?? undefined, null).catch(() => {});
        }
      } else if (binding) {
        try {
          await runtime.hcom.stopWorker(binding);
        } catch (stopErr) {
          const stillActive = (await runtime.hcom.listParticipants().catch(() => [])).some(p => p.name === binding.name);
          if (stillActive) throw stopErr;
        }
      } else if (worker.hcomName && worker.conversationId) {
        const current = await runtime.hcom.probeWorker(worker.hcomName, worker.cwd).catch(() => undefined);
        if (current) await runtime.hcom.stopWorker(current);
        else await runtime.hcom.stopWorkerByName(worker.hcomName, worker.conversationId, null);
      } else if (launch) {
        await runtime.hcom.stopLaunch(launch, worker.conversationId ?? undefined, worker.cwd);
      } else if (worker.hcomName) {
        await runtime.hcom.stopWorkerByName(worker.hcomName, worker.conversationId ?? undefined, null);
      }

      runtime.bindings.delete(workerId);
      runtime.launches.delete(workerId);
      runtime.workerVerifiedReadyAt.delete(workerId);
      // 워커 정지 시 이 워커를 기다리던 진행 중 위임·직접 요청도 함께 정리한다.
      const activeReq = runtime.activeRequest;
      if (activeReq) {
        const reqRecord = this.store.getRequest(projectId, activeReq.requestId);
        if (
          activeReq.delegations.some(d => d.worker.workerId === workerId)
          || activeReq.delegatingWorkerIds.has(workerId)
          || reqRecord?.targetWorkerId === workerId
        ) {
          activeReq.abortController.abort();
        }
      }
      const { cancelledRequestIds } = this.store.cancelActiveWorkerWork(projectId, workerId);
      for (const cancelledId of cancelledRequestIds) {
        this.emitEvent(projectId, 'request.cancelled', { requestId: cancelledId, status: 'cancelled' });
      }
      const updated = this.store.updateWorker(projectId, workerId, { status: 'stopped', lastError: null });
      this.emitEvent(projectId, 'worker.stopped', { workerId, hcomName: worker.hcomName, conversationId: worker.conversationId });
      return updated;
    });
  }

  async bindWorkerConversation(projectId: string, workerId: string, conversationId: string): Promise<WorkerRecord> {
    this.requireProject(projectId);
    this.assertWorkerBelongsToProject(projectId, workerId);
    this.assertConversationUnowned(projectId, workerId, conversationId);
    return this.store.updateWorker(projectId, workerId, { conversationId });
  }

  async switchWorktree(projectId: string, target: 'codex' | { workerId: string }, worktreePath: string): Promise<ProjectSnapshot> {
    const project = this.requireProject(projectId);
    const nextCwd = this.assertSameProjectWorktree(project, worktreePath);

    if (target === 'codex') {
      await this.locks.run(`codex:${projectId}`, async () => {
        if (this.store.hasActiveRequest(projectId) || this.store.hasActiveDelegation(projectId)) {
          throw new Error('진행 중인 Codex 턴 또는 위임 작업이 끝난 뒤 작업 경로를 변경할 수 있습니다.');
        }
        const runtime = await this.ensureRuntime(projectId);
        const current = this.store.getCodexSession(projectId)!;
        const prevCwd = current.cwd;
        const wasConnected = Boolean(runtime.codex);
        if (!wasConnected) {
          this.store.updateCodexSession(projectId, { cwd: nextCwd, lastError: null });
          this.refreshHandoffGitState(projectId, nextCwd);
          return;
        }
        try {
          await runtime.codex!.close();
          runtime.codex = undefined;
          runtime.codexCwd = undefined;
          const nextCodex = await this.connectCodexForCwd(project, runtime, nextCwd);
          if (current.threadId) {
            await nextCodex.resumeThread(current.threadId);
          } else {
            const threadId = await nextCodex.startThread();
            this.store.updateCodexSession(projectId, { threadId });
          }
          runtime.codex = nextCodex;
          runtime.codexCwd = nextCwd;
          runtime.codexEngine = current.aiEngine;
          this.store.updateCodexSession(projectId, { cwd: nextCwd, status: 'ready', lastError: null });
          this.refreshHandoffGitState(projectId, nextCwd);
          this.emitEvent(projectId, 'codex.worktree_switched', { cwd: nextCwd, threadId: current.threadId });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.store.updateCodexSession(projectId, { cwd: prevCwd, status: 'needs_attention', lastError: `worktree 전환 실패: ${message}` });
          throw error;
        }
      });
      return this.getProjectSnapshot(projectId);
    }

    const { workerId } = target;
    this.assertWorkerBelongsToProject(projectId, workerId);
    await this.locks.run(`worker:${projectId}:${workerId}`, async () => {
      if (this.store.hasActiveDelegation(projectId, workerId)) {
        throw new Error('진행 중인 위임 작업이 끝난 뒤 워커 작업 경로를 변경할 수 있습니다.');
      }
      const runtime = await this.ensureRuntime(projectId);
      const worker = this.assertWorkerBelongsToProject(projectId, workerId);
      const prevCwd = worker.cwd;
      if (!worker.hcomName || !worker.conversationId) {
        if (runtime.launches.has(workerId)) {
          throw new Error('워커의 초기 대화가 바인딩된 뒤 작업 경로를 변경할 수 있습니다.');
        }
        this.store.updateWorker(projectId, workerId, { cwd: nextCwd, lastError: null });
        this.emitEvent(projectId, 'worker.worktree_switched', { workerId, cwd: nextCwd, conversationId: null });
        return;
      }

      const active = (await runtime.hcom.listParticipants()).find(item => item.name === worker.hcomName);
      if (active) {
        const binding = runtime.bindings.get(workerId) ?? await runtime.hcom.probeWorker(worker.hcomName, prevCwd);
        await runtime.hcom.stopWorker(binding);
        runtime.bindings.delete(workerId);
        runtime.launches.delete(workerId);
      }

      const stopped = await runtime.hcom.getStoppedWorker(worker.hcomName);
      if (!stopped || stopped.sessionId !== worker.conversationId) {
        const reason = 'worktree 전환을 위한 중지된 워커 세션을 확인할 수 없습니다.';
        this.store.updateWorker(projectId, workerId, { cwd: prevCwd, status: 'needs_attention', lastError: reason });
        throw new Error(reason);
      }

      const binding: WorkerBinding = {
        projectId,
        name: worker.hcomName,
        sessionId: worker.conversationId,
        status: 'stopped',
        tool: stopped.tool,
        directory: stopped.directory,
        hooksBound: true,
        processBound: true,
        evidence: 'hcom-managed-binding',
      };
      await this.writeWorkerSettingsFile(projectId, runtime.settingsPath, [nextCwd]);

      let launch: WorkerLaunch | undefined;
      try {
        launch = await runtime.hcom.resumeWorker(binding, {
          ...(worker.aiEngine === 'agy' ? { settingsPath: runtime.settingsPath } : {}),
          cwd: nextCwd,
          engine: worker.aiEngine,
          permissionMode: worker.permissionMode,
          ...(worker.model ? { model: worker.model } : {}),
          ...(worker.reasoningEffort ? { effort: worker.reasoningEffort } : {}),
        });
        runtime.launches.set(workerId, launch);
        await this.prepareWorkerLaunch(runtime.hcom, launch, worker.aiEngine);
        const verified = await runtime.hcom.verifyResumedWorker(binding, nextCwd);
        runtime.bindings.set(workerId, verified);
        this.store.updateWorker(projectId, workerId, { cwd: nextCwd, status: 'ready', lastError: null });
        this.emitEvent(projectId, 'worker.worktree_switched', { workerId, cwd: nextCwd, conversationId: worker.conversationId });
      } catch (error) {
        if (launch) {
          await runtime.hcom.stopWorkerByName(launch.name, worker.conversationId, null).catch(() => {});
          runtime.launches.delete(workerId);
        }
        const message = error instanceof Error ? error.message : String(error);
        this.store.updateWorker(projectId, workerId, { cwd: prevCwd, status: 'needs_attention', lastError: `worktree 전환 실패: ${message}` });
        throw error;
      }
    });
    return this.getProjectSnapshot(projectId);
  }

  async sendTaskToWorker(projectId: string, workerId: string, task: string): Promise<{ receipt: Receipt; reply: HcomEvent; binding: WorkerBinding }> {
    this.requireProject(projectId);
    const worker = this.assertWorkerBelongsToProject(projectId, workerId);
    const runtime = await this.ensureRuntime(projectId);
    const sender = await this.ensureCodexParticipant(projectId, runtime);
    const readyWorker = await this.ensureWorkerLiveForSend(projectId, runtime, worker);
    if (!readyWorker.hcomName) throw new Error('워커의 hcom 참가자 이름이 없습니다.');
    const target: Participant = {
      projectId,
      name: readyWorker.hcomName,
      sessionId: readyWorker.conversationId ?? '',
      tool: readyWorker.aiEngine,
      status: readyWorker.status,
    };
    this.store.updateWorker(projectId, workerId, { status: 'working', lastError: null });
    const receipt = await runtime.hcom.send(sender, target, task);
    try {
      const reply = await this.waitForWorkerReply(projectId, runtime, sender, target, receipt.eventId);
      const binding = await this.bindAfterReply(projectId, workerId, readyWorker, runtime);
      this.store.updateWorker(projectId, workerId, { status: 'ready', lastError: null });
      return { receipt, reply, binding };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.store.updateWorker(projectId, workerId, {
        status: /대기 상태/.test(message) ? 'needs_attention' : 'error',
        lastError: message,
      });
      throw error;
    }
  }

  async submitRequest(projectId: string, requestId: string, prompt: string, attachments: readonly AttachmentRecord[] = []): Promise<RequestRecord> {
    this.requireProject(projectId);
    const accepted = this.store.acceptRequest({ projectId, requestId, prompt, attachments, mode: 'codex' });
    if (!accepted.created) return accepted.request;
    this.emitEvent(projectId, 'request.accepted', { requestId, prompt, mode: 'codex' });

    return this.locks.run(`request:${projectId}`, async () => {
      try {
        // 앞선 요청의 인계 완료와 기존 세션 연결을 확인한 뒤 입력을 구성한다.
        if (this.store.getRequest(projectId, requestId)?.status === 'cancelled') return this.store.getRequest(projectId, requestId)!;
        await this.ensureCodexSession(projectId);
        const modeInstructions = buildRequestModeInstructions(prompt);
        const userText = prompt.trim() || '첨부한 파일을 확인해 주세요.';
        const turnText = [modeInstructions, userText]
          .filter(Boolean).join('\n\n');
        const input = await this.attachments.turnInput(projectId, turnText, attachments);
        return this.runCodexRequestLoop(projectId, requestId, input);
      } catch (error) {
        this.handleRequestFailure(projectId, requestId, error);
        throw error;
      }
    });
  }

  /**
   * 메인 대화 스레드·DB 이력을 오염시키지 않는 비차단 읽기 전용 사이드 질문(/btw)을 실행한다.
   * 메인 요청이 진행 중일 때도 락을 잡지 않고 독립적으로 응답한다.
   */
  async askSideQuestion(
    projectId: string,
    question: string,
    history: ReadonlyArray<{ question: string; answer: string }> = [],
    settings: SideQuestionSettings = {},
    chatId?: string,
  ): Promise<{ answer: string; engine: AiEngine; model: string | null; reasoningEffort: string | null; serviceTier: 'priority' | null }> {
    const project = this.requireProject(projectId);
    const trimmed = question.trim();
    if (!trimmed) throw new Error('사이드 질문 내용이 비어 있습니다.');
    const sideId = chatId ?? randomUUID();
    const key = `${projectId}:${sideId}`;
    if (this.closedSideQuestions.has(key)) throw new Error('이미 닫힌 사이드 채팅입니다.');

    const codexRec = this.store.getCodexSession(projectId);
    const engine: AiEngine = settings.aiEngine ?? codexRec?.aiEngine ?? 'codex';
    const cwd = codexRec?.cwd ?? project.rootPath;
    const sameEngine = engine === (codexRec?.aiEngine ?? 'codex');
    const inheritedModel = sameEngine ? codexRec?.model ?? (engine === 'codex' ? this.options.model ?? null : null) : null;
    const inheritedEffort = sameEngine ? codexRec?.reasoningEffort ?? (engine === 'codex' ? this.options.codexEffort ?? null : null) : null;
    const model = settings.model !== undefined ? settings.model : inheritedModel;
    const reasoningEffort = settings.reasoningEffort !== undefined ? settings.reasoningEffort : inheritedEffort;
    const inheritedTier = sameEngine && (codexRec?.serviceTier === 'priority' || codexRec?.serviceTier === 'fast') ? 'priority' : null;
    const serviceTier = engine === 'codex' ? (settings.serviceTier !== undefined ? settings.serviceTier : inheritedTier) : null;

    const clip = (text: string, max: number): string => {
      const normalized = text.replace(/\r\n/g, '\n').trim();
      return normalized.length <= max ? normalized : `${normalized.slice(0, max - 12).trimEnd()} ...(생략)`;
    };

    const recentMain = this.store.listRequests(projectId)
      .filter(r => r.mode === 'codex' && Boolean(r.finalText?.trim()))
      .slice(-4);
    const handoff = this.store.getHandoff(projectId);

    const contextSections: string[] = [
      `[프로젝트 컨텍스트] 이름: ${project.name} / 경로: ${cwd}`,
    ];
    if (handoff?.branchStatus && handoff.branchStatus !== 'Git 없음') {
      contextSections.push(`브랜치/상태: ${clip(handoff.branchStatus, 160)}`);
    }
    if (recentMain.length > 0) {
      contextSections.push(
        '[최근 메인 대화 요약]',
        ...recentMain.map((req, idx) => `(${idx + 1}) Q: ${clip(req.prompt, 240)}\n    A: ${clip(req.finalText ?? '', 420)}`),
      );
    }
    const cleanHistory = history
      .filter(h => h && typeof h.question === 'string' && h.question.trim() && typeof h.answer === 'string' && h.answer.trim())
      .slice(-6);
    if (cleanHistory.length > 0) {
      contextSections.push(
        '[이 사이드 채팅 이전 대화]',
        ...cleanHistory.map((h, idx) => `(${idx + 1}) Q: ${clip(h.question, 300)}\n    A: ${clip(h.answer, 500)}`),
      );
    }
    contextSections.push(`[현재 사이드 질문 (/btw)]\n${trimmed}`);

    const devInst = [
      `[hcom_gui 사이드 채팅 (/btw) — 프로젝트: ${project.name}]`,
      '당신은 메인 작업을 방해하거나 대화 맥락을 오염시키지 않는 읽기 전용 사이드 질문 도우미입니다.',
      '파일 수정·명령 실행·워커 위임 없이 현재 프로젝트 맥락과 코드 지식을 바탕으로 핵심만 간결하고 정확하게 한국어로 답변하세요.',
    ].join('\n');

    const signature = JSON.stringify({ engine, cwd, model, reasoningEffort, serviceTier });
    let session = this.sideQuestions.get(key);
    if (session?.busy) throw new Error('사이드 채팅의 이전 응답을 기다려 주세요.');
    if (session && (session.signature !== signature || session.controller.signal.aborted)) {
      session.busy = true;
      await this.closeSideQuestion(projectId, sideId, false);
      session = undefined;
    }
    if (!session) {
      const controller = new AbortController();
      const creating = (async () => {
        let client: CodexClient | undefined;
        try {
          if (engine === 'agy') {
            const btwSettingsPath = join(project.hcomDir, 'agy-btw-settings.json');
            await mkdir(project.hcomDir, { recursive: true });
            await this.writeWorkerSettingsFile(projectId, btwSettingsPath, [cwd], 'read-only');
            client = await this.createAgyOrchestrator({
              command: this.agyCommand,
              cwd,
              settingsPath: btwSettingsPath,
              model: model ?? undefined,
              effort: reasoningEffort ?? undefined,
              sandbox: 'read-only',
              env: this.options.env ?? process.env,
              hcomDir: project.hcomDir,
              developerInstructions: devInst,
              ephemeral: true,
            });
          } else {
            client = await this.createCodex({
              command: this.options.codexCommand,
              cwd,
              model: model ?? undefined,
              effort: reasoningEffort ?? undefined,
              serviceTier: serviceTier ?? undefined,
              sandbox: 'read-only',
              env: this.options.env ?? process.env,
              hcomDir: project.hcomDir,
              developerInstructions: devInst,
              ephemeral: true,
            });
          }
          await client.startThread();
          if (controller.signal.aborted) throw new Error('사이드 채팅이 닫혔습니다.');
          return client;
        } catch (error) {
          await client?.close();
          throw error;
        }
      })();
      session = { projectId, signature, client: creating, controller, initialized: false, busy: false };
      this.sideQuestions.set(key, session);
    }
    session.busy = true;
    try {
      const client = await session.client;
      if (session.controller.signal.aborted) throw new Error('사이드 채팅이 닫혔습니다.');
      const turn = await client.runTurn({ text: session.initialized ? trimmed : contextSections.join('\n\n') }, session.controller.signal);
      if (session.controller.signal.aborted) throw new Error('사이드 채팅이 닫혔습니다.');
      if (turn.status !== 'completed' && !turn.finalText?.trim()) {
        throw new Error(turn.reason || '사이드 질문 응답을 생성하지 못했습니다.');
      }
      session.initialized = true;
      return {
        answer: (turn.finalText ?? '').trim() || '(응답 없음)',
        engine,
        model,
        reasoningEffort,
        serviceTier,
      };
    } catch (error) {
      await this.closeSideQuestion(projectId, sideId, false);
      throw error;
    } finally {
      session.busy = false;
      if (!chatId) await this.closeSideQuestion(projectId, sideId, false);
    }
  }

  async closeSideQuestion(projectId: string, chatId: string, rememberClosed = true): Promise<void> {
    const key = `${projectId}:${chatId}`;
    if (rememberClosed) {
      if (this.closedSideQuestions.size >= 1000) this.closedSideQuestions.delete(this.closedSideQuestions.values().next().value!);
      this.closedSideQuestions.add(key);
    }
    const session = this.sideQuestions.get(key);
    if (!session) return;
    if (!session.closing) {
      session.controller.abort();
      session.closing = (async () => {
        const client = await session.client.catch(() => undefined);
        await client?.close();
        if (this.sideQuestions.get(key) === session) this.sideQuestions.delete(key);
      })();
    }
    try { await session.closing; }
    finally { session.closing = undefined; }
  }

  private async closeSideQuestions(projectId?: string): Promise<void> {
    const sessions = Array.from(this.sideQuestions.entries()).filter(([, session]) => !projectId || session.projectId === projectId);
    await Promise.all(sessions.map(([key, session]) => this.closeSideQuestion(session.projectId, key.slice(session.projectId.length + 1))));
  }

  async steerRequest(projectId: string, requestId: string, replyKey: string, prompt: string, attachments: readonly AttachmentRecord[] = []): Promise<{ request: RequestRecord; deduplicated: boolean }> {
    this.requireProject(projectId);
    if (!replyKey.trim() || (!prompt.trim() && !attachments.length)) throw new Error('replyKey와 메시지가 필요합니다.');
    // 요청 실행 잠금과 분리하여 현재 턴이 끝나기 전에 전달한다.
    return this.locks.run(`steer:${projectId}:${requestId}`, async () => {
      const existing = this.store.getRequest(projectId, requestId);
      if (!existing) throw new Error('요청을 찾을 수 없습니다.');
      if (existing.userReplies.some(entry => entry.replyKey === replyKey)) return { request: existing, deduplicated: true };
      const permission = this.store.getCodexSession(projectId)!;
      if (permission.permissionPending || permission.permissionConfirmationRequired) {
        throw new Error('권한 확인과 안전한 재시작이 완료될 때까지 현재 작업에 새 메시지를 보낼 수 없습니다. 다음 메시지로 예약해 주세요.');
      }
      const runtime = this.runtimes.get(projectId);
      if (runtime?.activeRequest?.requestId !== requestId || runtime.activeRequest.abortController.signal.aborted
        || !['codex_running', 'codex_reviewing'].includes(existing.status)) {
        throw new Error('현재 조정할 수 있는 작업이 없습니다. 다음 메시지로 예약해 주세요.');
      }
      if (!runtime.codex?.steerTurn) throw new Error('이 AI는 현재 작업 조정을 지원하지 않습니다. 다음 메시지로 예약해 주세요.');
      const input = await this.attachments.turnInput(projectId, prompt.trim() || '첨부한 파일을 확인해 주세요.', attachments);
      const latestPermission = this.store.getCodexSession(projectId)!;
      if (latestPermission.permissionPending || latestPermission.permissionConfirmationRequired) {
        throw new Error('권한 확인과 안전한 재시작이 완료될 때까지 현재 작업에 새 메시지를 보낼 수 없습니다. 다음 메시지로 예약해 주세요.');
      }
      await runtime.codex.steerTurn(input);
      const latest = this.store.getRequest(projectId, requestId)!;
      const request = this.store.updateRequest(projectId, requestId, { userReplies: [
        ...latest.userReplies,
        { replyKey, question: '', answer: prompt.trim(), createdAt: new Date().toISOString(), kind: 'steer', attachments: [...attachments] },
      ] });
      this.emitEvent(projectId, 'request.steered', { requestId, replyKey });
      return { request, deduplicated: false };
    });
  }

  async replyToRequest(projectId: string, requestId: string, replyKey: string, answer: string): Promise<{ request: RequestRecord; deduplicated: boolean }> {
    this.requireProject(projectId);
    const trimmedKey = replyKey.trim();
    const trimmedAnswer = answer.trim();
    if (!trimmedKey || !trimmedAnswer) {
      throw new Error('replyKey와 답변 내용(answer)이 필요합니다.');
    }
    const existing = this.store.getRequest(projectId, requestId);
    if (!existing) throw new Error(`요청을 찾을 수 없습니다: ${projectId}/${requestId}`);
    if (existing.userReplies.some(entry => entry.replyKey === trimmedKey)) {
      return { request: existing, deduplicated: true };
    }
    if (existing.status !== 'waiting_user') {
      throw new Error(`사용자 답변 대기 상태가 아닌 요청입니다 (${existing.status}).`);
    }
    const question = existing.pendingQuestion ?? '';
    const nextReplies = [
      ...existing.userReplies,
      { replyKey: trimmedKey, question, answer: trimmedAnswer, createdAt: new Date().toISOString() },
    ];
    this.store.updateRequest(projectId, requestId, {
      status: 'codex_running',
      pendingQuestion: null,
      pendingQuestionOptions: [],
      userReplies: nextReplies,
      error: null,
    });
    this.emitEvent(projectId, 'request.user_replied', { requestId, replyKey: trimmedKey, question, answer: trimmedAnswer });

    const modeInstructions = buildRequestModeInstructions(existing.prompt);
    const followup = [modeInstructions, `[사용자 답변]\n질문: ${question || '(질문 기록 없음)'}\n답변: ${trimmedAnswer}`].filter(Boolean).join('\n\n');
    const result = await this.locks.run(`request:${projectId}`, async () => {
      return this.runCodexRequestLoop(projectId, requestId, { text: followup });
    });
    return { request: result, deduplicated: false };
  }

  async cancelRequest(projectId: string, requestId: string): Promise<RequestRecord> {
    this.requireProject(projectId);
    const current = this.store.getRequest(projectId, requestId);
    if (!current) throw new Error(`요청을 찾을 수 없습니다: ${projectId}/${requestId}`);
    if (['completed', 'failed', 'timed_out', 'cancelled'].includes(current.status)) {
      return current;
    }

    const runtime = this.runtimes.get(projectId);
    if (runtime?.activeRequest?.requestId === requestId) {
      runtime.activeRequest.abortController.abort();
    }

    for (const del of this.store.listDelegations(projectId, requestId)) {
      if (del.status === 'sent') {
        this.store.updateDelegation(projectId, del.delegationId, { status: 'cancelled' });
        this.store.updateWorker(projectId, del.workerId, { status: 'ready', lastError: null });
      }
    }
    const updated = this.store.updateRequest(projectId, requestId, {
      status: 'cancelled',
      pendingQuestion: null,
      pendingQuestionOptions: [],
      pendingApproval: null,
      error: '사용자 요청에 의해 취소되었습니다.',
    });
    if ((!runtime?.activeRequest || runtime.activeRequest.requestId === requestId)
      && this.store.getCodexSession(projectId)?.status === 'running') {
      this.store.updateCodexSession(projectId, { status: 'ready', lastError: null });
    }
    this.emitEvent(projectId, 'request.cancelled', { requestId, status: 'cancelled' });
    return updated;
  }

  async sendDirectWorkerMessage(
    projectId: string,
    workerId: string,
    requestId: string,
    prompt: string,
    attachments: readonly AttachmentRecord[] = [],
  ): Promise<{ request: RequestRecord; deduplicated: boolean }> {
    this.requireProject(projectId);
    this.assertWorkerBelongsToProject(projectId, workerId);
    const accepted = this.store.acceptRequest({ projectId, requestId, prompt, attachments, mode: 'direct_worker', targetWorkerId: workerId });
    if (!accepted.created) return { request: accepted.request, deduplicated: true };
    this.emitEvent(projectId, 'request.accepted', { requestId, prompt, mode: 'direct_worker', targetWorkerId: workerId });

    const completed = await this.locks.run(`request:${projectId}`, async () => {
      let runtime: ProjectRuntime | undefined;
      try {
        const abortController = new AbortController();
        if (this.store.getRequest(projectId, requestId)?.status === 'cancelled') {
          throw new RequestCancelledError();
        }
        runtime = await this.ensureRuntime(projectId);
        runtime.activeRequest = { requestId, round: 1, abortController, delegations: [], delegatingWorkerIds: new Set() };
        const worker = this.assertWorkerBelongsToProject(projectId, workerId);
        const beforeWorkStats = await captureWorkingTreeStatsAsync(worker.cwd);
        if (this.storeClosed || runtime?.activeRequest?.abortController.signal.aborted) throw new RequestCancelledError();

        if (this.usesNativeAgyWorker(worker)) {
          const readyWorker = await this.startWorker(projectId, workerId);
          if (abortController.signal.aborted || this.store.getRequest(projectId, requestId)?.status === 'cancelled') {
            throw new RequestCancelledError();
          }
          const reqEventId = this.nextNativeEventId();
          this.store.updateWorker(projectId, workerId, { status: 'working', lastError: null });
          this.emitEvent(projectId, 'worker.status', { workerId, status: 'working' });
          const delegation = this.store.createDelegation({
            projectId,
            requestId,
            workerId,
            round: 1,
            toolCallId: `direct:${requestId}`,
            requestEventId: reqEventId,
            prompt,
          });
          this.store.updateRequest(projectId, requestId, { status: 'worker_working', round: 1 });
          this.emitEvent(projectId, 'request.worker_working', {
            requestId,
            round: 1,
            workerId,
            workerName: readyWorker.name,
            requestEventId: reqEventId,
          });

          const { replyText } = await this.runNativeAgyWorkerTurn(
            projectId,
            runtime,
            readyWorker,
            prompt,
            abortController.signal,
          );
          const summaryText = summarizeWorkerReplyForCodex(replyText);
          const replyEventId = this.nextNativeEventId();
          const claimed = this.store.claimDelegationReply(projectId, delegation.delegationId, replyEventId, replyText, summaryText);
          if (!claimed.claimed) {
            return this.store.getRequest(projectId, requestId)!;
          }
          this.store.updateDelegation(projectId, delegation.delegationId, { status: 'reviewed', reviewedAt: new Date().toISOString() });
          this.store.updateWorker(projectId, workerId, { status: 'ready', lastError: null });
          this.emitEvent(projectId, 'worker.status', { workerId, status: 'ready' });
          const progressSummary = this.snapshotRequestProgress(projectId, requestId);
          const fileChanges = await this.collectRequestFileChanges(readyWorker.cwd, beforeWorkStats, progressSummary);
          const finalRecord = this.store.updateRequest(projectId, requestId, {
            status: 'completed',
            pendingApproval: null,
            progressSummary,
            fileChanges,
            finalText: replyText,
            error: null,
          });
          const gitSnap = this.git.readSnapshot(readyWorker.cwd);
          this.store.updateHandoff(projectId, {
            branchStatus: gitSnap.branchStatus,
            commitStatus: gitSnap.commitStatus,
            lastWorkerReport: replyText,
          });
          this.emitEvent(projectId, 'handoff.updated', { requestId });
          this.emitEvent(projectId, 'request.finished', { requestId, status: 'completed', finalText: replyText });
          return finalRecord;
        }

        const readyWorker = await this.ensureWorkerLiveForSend(projectId, runtime, worker);
        if (abortController.signal.aborted || this.store.getRequest(projectId, requestId)?.status === 'cancelled') {
          throw new RequestCancelledError();
        }
        if (!readyWorker.hcomName) throw new Error('워커가 hcom에 등록되지 않았습니다.');

        const target: Participant = {
          projectId,
          name: readyWorker.hcomName,
          sessionId: readyWorker.conversationId ?? '',
          tool: readyWorker.aiEngine,
          status: readyWorker.status,
        };

        this.store.updateWorker(projectId, workerId, { status: 'working', lastError: null });
        const taskInput = await this.attachments.turnInput(projectId, prompt || '첨부한 파일을 확인해 주세요.', attachments);
        const { sender, receipt } = await this.sendTaskWithRetry(projectId, runtime, target, taskInput.text);
        const delegation = this.store.createDelegation({
          projectId,
          requestId,
          workerId,
          round: 1,
          toolCallId: `direct:${requestId}`,
          requestEventId: receipt.eventId,
          prompt,
        });
        this.store.updateRequest(projectId, requestId, { status: 'worker_working', round: 1 });
        this.emitEvent(projectId, 'request.worker_working', {
          requestId,
          round: 1,
          workerId,
          workerName: readyWorker.name,
          requestEventId: receipt.eventId,
        });

        const reply = await this.waitForWorkerReply(
          projectId,
          runtime,
          sender,
          target,
          receipt.eventId,
          abortController.signal,
          { requestId, workerId, workerName: readyWorker.name },
          () => this.recoverStalledWorkerAndResend(projectId, runtime!, workerId, taskInput.text, requestId, delegation.delegationId),
        );
        const replyText = String(reply.data.text).trim();
        const summaryText = summarizeWorkerReplyForCodex(replyText);
        const claimed = this.store.claimDelegationReply(projectId, delegation.delegationId, reply.id, replyText, summaryText);
        if (!claimed.claimed) {
          return this.store.getRequest(projectId, requestId)!;
        }
        const latestWorkerForBind = this.store.getWorker(projectId, workerId) ?? readyWorker;
        await this.bindAfterReply(projectId, workerId, latestWorkerForBind, runtime);
        runtime.workerVerifiedReadyAt.set(workerId, Date.now());
        this.store.updateDelegation(projectId, delegation.delegationId, { status: 'reviewed', reviewedAt: new Date().toISOString() });
        this.store.updateWorker(projectId, workerId, { status: 'ready', lastError: null });
        const progressSummary = this.snapshotRequestProgress(projectId, requestId);
        const fileChanges = await this.collectRequestFileChanges(readyWorker.cwd, beforeWorkStats, progressSummary);
        const finalRecord = this.store.updateRequest(projectId, requestId, {
          status: 'completed',
          pendingApproval: null,
          progressSummary,
          fileChanges,
          finalText: replyText,
          error: null,
        });
        const gitSnap = this.git.readSnapshot(readyWorker.cwd);
        this.store.updateHandoff(projectId, {
          branchStatus: gitSnap.branchStatus,
          commitStatus: gitSnap.commitStatus,
          lastWorkerReport: replyText,
        });
        this.emitEvent(projectId, 'handoff.updated', { requestId });
        this.emitEvent(projectId, 'request.finished', { requestId, status: 'completed', finalText: replyText });
        return finalRecord;
      } catch (error) {
        return this.handleRequestFailure(projectId, requestId, error, workerId);
      } finally {
        if (runtime?.activeRequest?.requestId === requestId) runtime.activeRequest = undefined;
      }
    });
    return { request: completed, deduplicated: false };
  }

  async resumePendingRequest(projectId: string, requestId: string): Promise<RequestRecord> {
    this.requireProject(projectId);
    return this.locks.run(`request:${projectId}`, async () => {
      const req = this.store.getRequest(projectId, requestId);
      if (!req) throw new Error(`요청을 찾을 수 없습니다: ${projectId}/${requestId}`);
      if (['completed', 'failed', 'timed_out', 'cancelled', 'waiting_user', 'needs_verification'].includes(req.status)) {
        return req;
      }
      if (req.pendingApproval?.approvalId && !req.pendingApproval.workerId && !this.runtimes.get(projectId)?.activeRequest?.codexApproval) {
        const updated = this.store.updateRequest(projectId, requestId, {
          status: 'needs_verification', pendingApproval: null,
          error: '이전 Codex 승인 연결이 종료됐습니다. 명령의 실행 여부를 확인한 뒤 새 요청으로 진행해 주세요.',
        });
        this.emitEvent(projectId, 'request.failed', { requestId, status: updated.status, error: updated.error });
        return updated;
      }
      const delegations = this.store.listDelegations(projectId, requestId);
      if (delegations.length === 0) return req;
      const latestRound = Math.max(...delegations.map(d => d.round));
      const roundDels = delegations.filter(d => d.round === latestRound && !d.reviewedAt);
      // 이미 검수 완료된 회신이면 중복 실행하지 않는다.
      if (roundDels.length === 0) return this.store.getRequest(projectId, requestId)!;

      const sentDels = roundDels.filter(d => d.status === 'sent' && d.requestEventId !== null);
      const repliedDels = roundDels.filter(d => d.status === 'replied' && d.replyEventId !== null);
      const interruptedDels = roundDels.filter(d => d.status === 'failed' && d.summaryText);

      // 이미 같은 라운드의 모든 회신이 저장되었으나 검수 턴이 끝나지 않은 경우 바로 검수 턴으로 이어간다.
      if (sentDels.length === 0 && repliedDels.length > 0) {
        const replyItems: Array<{ workerName: string; round: number; summaryText: string }> = [];
        for (const del of repliedDels) {
          const worker = this.store.getWorker(projectId, del.workerId);
          if (!worker) {
            return this.store.updateRequest(projectId, requestId, {
              status: 'needs_verification',
              error: '재접속 복구 중 대상 워커 정보를 찾지 못했습니다.',
            });
          }
          const summary = del.summaryText ?? summarizeWorkerReplyForCodex(del.replyText ?? '');
          replyItems.push({ workerName: worker.name, round: del.round, summaryText: summary });
        }
        const reviewInput = this.buildBatchReviewTurnInput([...replyItems, ...interruptedDels.map(del => this.interruptedWorkerReviewItem(projectId, del))]);
        return this.runCodexRequestLoop(projectId, requestId, reviewInput, repliedDels);
      }

      // 워커 회신 대기 중(sent)에 백엔드가 재시작된 경우 같은 라운드의 모든 미완료 위임을 병렬로 이어서 대기한다.
      if (sentDels.length > 0) {
        const pendings: PendingDelegation[] = [];
        for (const del of sentDels) {
          const worker = this.store.getWorker(projectId, del.workerId);
          if (!worker || !worker.hcomName) {
            return this.store.updateRequest(projectId, requestId, {
              status: 'needs_verification',
              error: '재접속 복구 중 대상 워커의 hcom 참가자 정보를 찾지 못했습니다.',
            });
          }
          const nativeAgy = this.usesNativeAgyWorker(worker);
          if (nativeAgy) {
            const summaryText = '앱 재시작으로 네이티브 워커 연결이 종료됐습니다. 이 워커의 작업 결과를 확인해 주세요.';
            interruptedDels.push(this.store.updateDelegation(projectId, del.delegationId, { status: 'failed', summaryText }));
            this.store.updateWorker(projectId, worker.workerId, { status: 'stopped', lastError: summaryText });
            this.emitEvent(projectId, 'worker.status', { workerId: worker.workerId, status: 'stopped', lastError: summaryText });
            continue;
          }
          const target: Participant = {
            projectId,
            name: worker.hcomName,
            sessionId: worker.conversationId ?? '',
            tool: worker.aiEngine,
            status: worker.status,
          };
          pendings.push({
            delegation: del,
            worker,
            target,
            receipt: { eventId: del.requestEventId!, deliveredTo: [worker.hcomName] },
            toolName: 'delegate_work',
          });
        }
        if (pendings.length === 0 && repliedDels.length > 0) {
          const replies = repliedDels.map(del => ({
            workerName: this.store.getWorker(projectId, del.workerId)?.name ?? '워커',
            round: del.round,
            summaryText: del.summaryText ?? summarizeWorkerReplyForCodex(del.replyText ?? ''),
          }));
          const reviewInput = this.buildBatchReviewTurnInput([...replies, ...interruptedDels.map(del => this.interruptedWorkerReviewItem(projectId, del))]);
          return this.runCodexRequestLoop(projectId, requestId, reviewInput, repliedDels);
        }
        if (pendings.length > 0) {
          return this.runCodexRequestLoop(projectId, requestId, undefined, repliedDels, pendings, interruptedDels);
        }
      }
      if (interruptedDels.length > 0) {
        const updated = this.store.updateRequest(projectId, requestId, {
          status: 'needs_verification',
          error: '재시작으로 네이티브 워커 실행 연결이 종료됐습니다. 작업 결과를 확인해 주세요.',
        });
        this.emitEvent(projectId, 'request.failed', { requestId, status: updated.status, error: updated.error });
        return updated;
      }
      return req;
    });
  }

  private interruptedWorkerReviewItem(projectId: string, delegation: DelegationRecord) {
    const summaryText = delegation.summaryText ?? '워커 실행이 중단됐습니다.';
    return {
      workerName: this.store.getWorker(projectId, delegation.workerId)?.name ?? '워커',
      round: delegation.round,
      summaryText,
      replyText: summaryText,
      delegation,
      markReviewed: false,
    };
  }

  async resumePendingRequests(projectId: string): Promise<RequestRecord[]> {
    this.requireProject(projectId);
    const pending = this.store.listRequests(projectId).filter(req =>
      req.mode === 'codex' && ['worker_working', 'codex_reviewing', 'codex_running'].includes(req.status),
    );
    const results: RequestRecord[] = [];
    for (const req of pending) {
      results.push(await this.resumePendingRequest(projectId, req.requestId));
    }
    return results;
  }

  recoverInterruptedRequests(): void {
    for (const project of this.store.listProjects()) {
      void this.resumePendingRequests(project.projectId).catch(() => {});
    }
  }

  private formatDelegationWireTask(task: string, senderName: string): string {
    if (/--intent\s+inform/i.test(task)) return task;
    return `${task}\n\n[hcom 회신] 완료 후 결과를 hcom send "@${senderName}" --intent inform --reply-to <요청ID> 형식으로 회신하세요.`;
  }

  private buildReviewTurnInput(
    workerName: string,
    round: number,
    summaryText: string,
    workspaceChanges?: readonly RequestFileChange[],
  ): { toolOutput: ToolOutput } {
    const sections = [`워커(${workerName}, ${round}차) 회신:\n${summaryText}`];
    if (workspaceChanges) {
      sections.push(formatWorkspaceChangesForReview(workspaceChanges));
    }
    return {
      toolOutput: {
        name: 'delegate_work',
        output: sections.join('\n\n'),
      },
    };
  }

  private buildBatchReviewTurnInput(
    replies: ReadonlyArray<{ workerName: string; round: number; summaryText: string }>,
    workspaceChanges?: readonly RequestFileChange[],
  ): { toolOutput: ToolOutput } {
    if (replies.length === 1) {
      const only = replies[0]!;
      return this.buildReviewTurnInput(only.workerName, only.round, only.summaryText, workspaceChanges);
    }
    const body = replies
      .map(item => `[워커(${item.workerName}, ${item.round}차) 회신]\n${item.summaryText}`)
      .join('\n\n---\n\n');
    const output = workspaceChanges
      ? `${body}\n\n${formatWorkspaceChangesForReview(workspaceChanges)}`
      : body;
    return {
      toolOutput: {
        name: 'delegate_work',
        output,
      },
    };
  }

  private handleRequestFailure(projectId: string, requestId: string, error: unknown, fallbackWorkerId?: string): RequestRecord {
    const runtime = this.runtimes.get(projectId);
    if (runtime?.codex && runtime.codex.isAlive?.() === false) {
      runtime.codex = undefined;
      runtime.codexCwd = undefined;
      runtime.codexEngine = undefined;
    }

    const existing = this.store.getRequest(projectId, requestId);
    if (existing?.status === 'cancelled' || error instanceof RequestCancelledError) {
      const cancelled = this.store.updateRequest(projectId, requestId, {
        status: 'cancelled',
        pendingQuestion: null,
        pendingQuestionOptions: [],
        error: '사용자 요청에 의해 취소되었습니다.',
      });
      if (existing?.mode !== 'direct_worker') {
        this.store.updateCodexSession(projectId, { status: runtime?.codex ? 'ready' : 'stopped', lastError: null });
      }
      for (const del of this.store.listDelegations(projectId, requestId)) {
        if (del.status === 'sent') {
          this.store.updateDelegation(projectId, del.delegationId, { status: 'failed' });
        }
        const curW = this.store.getWorker(projectId, del.workerId);
        if (curW && curW.status === 'working') {
          this.store.updateWorker(projectId, del.workerId, { status: 'ready', lastError: null });
          this.emitEvent(projectId, 'worker.status', { workerId: del.workerId, status: 'ready' });
        }
      }
      if (fallbackWorkerId) {
        const curW = this.store.getWorker(projectId, fallbackWorkerId);
        if (curW && curW.status !== 'stopped' && curW.status !== 'disconnected' && curW.status !== 'error') {
          this.store.updateWorker(projectId, fallbackWorkerId, { status: 'ready', lastError: null });
        }
      }
      return cancelled;
    }

    const message = isConnectionError(error) ? codexErrorMessage(error) : error instanceof Error ? error.message : String(error);
    const status: RequestRecord['status'] = error instanceof WorkerTimeoutError
      ? 'timed_out'
      : /대기 상태/.test(message)
        ? 'needs_attention'
        : /확인/.test(message)
          ? 'needs_verification'
          : 'failed';
    for (const del of this.store.listDelegations(projectId, requestId)) {
      if (del.status === 'sent' || del.status === 'replied') {
        const delStatus = status === 'timed_out' ? 'timed_out' : status === 'needs_attention' ? 'needs_attention' : 'failed';
        this.store.updateDelegation(projectId, del.delegationId, { status: delStatus });
        const curWorker = this.store.getWorker(projectId, del.workerId);
        const keepDeadStatus = curWorker && (curWorker.status === 'stopped' || curWorker.status === 'disconnected' || curWorker.status === 'error');
        const nextWorkerStatus: WorkerSessionStatus = usageLimit(message) === 'quota' ? 'error' : status === 'needs_attention'
          ? 'needs_attention'
          : keepDeadStatus
            ? curWorker.status
            : 'ready';
        this.store.updateWorker(projectId, del.workerId, {
          status: nextWorkerStatus,
          lastError: message,
        });
        this.emitEvent(projectId, 'worker.status', { workerId: del.workerId, status: nextWorkerStatus, lastError: message });
      }
    }
    const updated = this.store.updateRequest(projectId, requestId, {
      status,
      pendingQuestion: null,
      pendingQuestionOptions: [],
      pendingApproval: null,
      progressSummary: this.snapshotRequestProgress(projectId, requestId),
      error: message,
    });
    const codexConnected = Boolean(this.runtimes.get(projectId)?.codex);
    const codexNextStatus: CodexSessionRecord['status'] = status === 'needs_attention'
      ? 'needs_attention'
      : codexConnected
        ? 'ready'
        : (this.store.getCodexSession(projectId)?.status === 'error' ? 'error' : 'stopped');
    if (existing?.mode !== 'direct_worker') {
      this.store.updateCodexSession(projectId, { status: codexNextStatus, lastError: message });
    }
    this.emitEvent(projectId, 'request.failed', { requestId, status, error: message });
    return updated;
  }

  private async runCodexRequestLoop(
    projectId: string,
    requestId: string,
    initialInput?: TurnInput,
    reviewingDelegations?: DelegationRecord | DelegationRecord[],
    resumedPendings?: PendingDelegation | PendingDelegation[],
    interruptedDelegations: DelegationRecord[] = [],
  ): Promise<RequestRecord> {
    let runtime: ProjectRuntime | undefined;
    let active: ActiveRequestState | undefined;
    const maxRounds = this.options.maxDelegationRounds ?? 8;
    const currentReq = this.store.getRequest(projectId, requestId)!;
    const abortController = new AbortController();
    const projectRootCwd = this.store.getCodexSession(projectId)?.cwd ?? this.requireProject(projectId).rootPath;
    const beforeWorkStats = await captureWorkingTreeStatsAsync(projectRootCwd);
    if (this.storeClosed || runtime?.activeRequest?.abortController.signal.aborted) throw new RequestCancelledError();

    let nextInput = initialInput;
    const initialReviewList = Array.isArray(reviewingDelegations)
      ? reviewingDelegations
      : (reviewingDelegations ? [reviewingDelegations] : []);
    const initialResumedList = Array.isArray(resumedPendings)
      ? resumedPendings
      : (resumedPendings ? [resumedPendings] : []);
    let pendingReviewDelegations: DelegationRecord[] = initialResumedList.length === 0 ? [...initialReviewList] : [];
    let preRepliedForResumedRound: DelegationRecord[] = initialResumedList.length > 0 ? [...initialReviewList] : [];
    let lastWorkerReplyText: string | null = initialReviewList.at(-1)?.replyText ?? null;

    try {
      if (this.store.getRequest(projectId, requestId)?.status === 'cancelled') {
        throw new RequestCancelledError();
      }
      runtime = await this.ensureRuntime(projectId);
      active = {
        requestId,
        round: currentReq.round,
        abortController,
        delegatingWorkerIds: new Set(),
        delegations: initialResumedList,
      };
      runtime.activeRequest = active;
      let codex = await this.ensureCodexSession(projectId);
      if (abortController.signal.aborted || this.store.getRequest(projectId, requestId)?.status === 'cancelled') {
        throw new RequestCancelledError();
      }
      while (true) {
        if (abortController.signal.aborted || this.store.getRequest(projectId, requestId)?.status === 'cancelled') {
          throw new RequestCancelledError();
        }

        // 1. 대기 중인 워커 위임이 없으면 Codex 턴(판단 또는 검수)을 실행한다.
        if (active.delegations.length === 0) {
          if (!nextInput) {
            throw new Error('Codex 다음 턴 입력을 구성할 수 없습니다.');
          }
          if (codex.isAlive?.() === false || this.store.getCodexSession(projectId)?.permissionPending) {
            codex = await this.ensureCodexSession(projectId);
          }
          const isReview = 'toolOutput' in nextInput;
          this.store.updateRequest(projectId, requestId, {
            status: isReview ? 'codex_reviewing' : 'codex_running',
            round: active.round,
            error: null,
          });
          this.store.updateCodexSession(projectId, { status: 'running', lastError: null });
          if (!isReview) {
            this.emitEvent(projectId, 'request.codex_running', { requestId, round: active.round });
          }

          active.delegations = [];
          active.pendingQuestion = undefined;
          runtime.codexTurnRunning = true;
          let turn: TurnResult;
          try { turn = await codex.runTurn(nextInput, abortController.signal); }
          finally { runtime.codexTurnRunning = false; }

          // Antigravity 오케스트레이터는 첫 턴의 init/result에서 실제 conversation_id가 확정된다.
          // 또한 현재 턴이 AI에 정상 전달되었으므로 이 엔진의 마지막 확인 요청 ID와 맥락 인계 완료 상태를 갱신한다.
          {
            const savedCodex = this.store.getCodexSession(projectId);
            const threadPatch = turn.threadId && !isPendingAgyThreadId(turn.threadId) && savedCodex && savedCodex.threadId !== turn.threadId
              ? { threadId: turn.threadId }
              : {};
            if (savedCodex) {
              this.store.updateCodexSession(projectId, {
                ...threadPatch,
                lastSeenRequestId: requestId,
                needsContextHandoff: false,
              });
            }
          }

          if (abortController.signal.aborted || this.store.getRequest(projectId, requestId)?.status === 'cancelled') {
            throw new RequestCancelledError();
          }

          // codex.runTurn 내부 onToolCall 콜백이 active 상태를 갱신하므로 명시적으로 다시 읽는다.
          const asked = active.pendingQuestion as PendingUserQuestion | undefined;
          const delegatedList = [...active.delegations];
          const turnSucceededForTool = turn.status === 'completed' || (turn.status === 'needs_final_answer' && Boolean(delegatedList.length > 0 || asked));

          if (pendingReviewDelegations.length > 0) {
            const reviewedAt = new Date().toISOString();
            for (const reviewedDel of pendingReviewDelegations) {
              this.store.updateDelegation(projectId, reviewedDel.delegationId, {
                status: turnSucceededForTool ? 'reviewed' : 'failed',
                reviewedAt,
              });
            }
            pendingReviewDelegations = [];
          }

          // 1-A. 사용자 판단 필요(ask_user) => 질문 저장 후 대기 상태로 일시 정지 (토큰 소모 0)
          if (asked && turnSucceededForTool) {
            const waitingRecord = this.store.updateRequest(projectId, requestId, {
              status: 'waiting_user',
              codexTurnId: isReview ? currentReq.codexTurnId : turn.turnId,
              reviewTurnId: isReview ? turn.turnId : currentReq.reviewTurnId,
              pendingQuestion: asked.question,
              pendingQuestionOptions: asked.options,
              pendingApproval: null,
              progressSummary: this.snapshotRequestProgress(projectId, requestId),
              error: null,
            });
            this.store.updateCodexSession(projectId, { status: 'ready', lastError: null });
            this.emitEvent(projectId, 'request.waiting_user', {
              requestId,
              round: active.round,
              question: asked.question,
              options: asked.options,
            });
            return waitingRecord;
          }

          // 1-B. 추가 위임이 없으면 Codex가 직접 답변했거나 검수를 통과한 최종 완료
          if (delegatedList.length === 0) {
            const finalStatus: RequestRecord['status'] = turn.status === 'completed'
              ? 'completed'
              : turn.status === 'needs_final_answer'
                ? 'needs_verification'
                : turn.status;
            const progressSummary = this.snapshotRequestProgress(projectId, requestId);
            const sessionCwd = this.store.getCodexSession(projectId)!.cwd;
            const fileChanges = finalStatus === 'completed'
              ? await this.collectRequestFileChanges(sessionCwd, beforeWorkStats, progressSummary)
              : [];
            const finalRecord = this.store.updateRequest(projectId, requestId, {
              status: finalStatus,
              round: active.round,
              codexTurnId: isReview ? this.store.getRequest(projectId, requestId)?.codexTurnId ?? turn.turnId : turn.turnId,
              reviewTurnId: isReview ? turn.turnId : this.store.getRequest(projectId, requestId)?.reviewTurnId ?? null,
              pendingQuestion: null,
              pendingQuestionOptions: [],
              pendingApproval: null,
              progressSummary,
              fileChanges,
              finalText: turn.finalText ?? null,
              error: turn.reason ?? null,
            });
            this.store.updateCodexSession(projectId, { status: 'ready', lastError: null });
            if (finalStatus === 'completed') {
              const gitSnap = this.git.readSnapshot(this.store.getCodexSession(projectId)!.cwd);
              this.store.updateHandoff(projectId, {
                branchStatus: gitSnap.branchStatus,
                commitStatus: gitSnap.commitStatus,
                ...(lastWorkerReplyText ? { lastWorkerReport: lastWorkerReplyText } : {}),
                lastCodexReview: turn.finalText ?? null,
              });
              this.emitEvent(projectId, 'handoff.updated', { requestId });
            }
            this.emitEvent(projectId, 'request.finished', {
              requestId,
              status: finalRecord.status,
              round: finalRecord.round,
              finalText: finalRecord.finalText,
              error: finalRecord.error,
            });
            return finalRecord;
          }

          // 1-C. 위임 도구를 호출했으나 Codex 턴 자체가 비정상 종료된 경우 (중간 위임 턴의 final_answer 생략은 정상)
          if (!turnSucceededForTool) {
            abortController.abort();
            const inflightNative = delegatedList.map(p => p.nativeAgyPromise).filter((p): p is Promise<{ replyText: string; conversationId: string | null }> => Boolean(p));
            if (inflightNative.length > 0) {
              await Promise.race([Promise.allSettled(inflightNative), new Promise(resolve => setTimeout(resolve, 3000))]);
            }
            const failReason = turn.reason ?? '위임 턴이 완료되지 않았습니다.';
            for (const pending of delegatedList) {
              this.store.updateDelegation(projectId, pending.delegation.delegationId, { status: 'failed' });
              const curW = this.store.getWorker(projectId, pending.worker.workerId);
              if (curW && curW.status === 'working') {
                this.store.updateWorker(projectId, pending.worker.workerId, { status: 'ready', lastError: null });
                this.emitEvent(projectId, 'worker.status', { workerId: pending.worker.workerId, status: 'ready' });
              }
            }
            active.delegations = [];
            const failStatus: RequestRecord['status'] = turn.status === 'needs_final_answer' ? 'needs_verification' : turn.status;
            const record = this.store.updateRequest(projectId, requestId, {
              status: failStatus,
              codexTurnId: turn.turnId,
              error: failReason,
            });
            this.store.updateCodexSession(projectId, { status: 'ready' });
            this.emitEvent(projectId, 'request.finished', { requestId, status: record.status, error: record.error });
            return record;
          }

          const batchRound = Math.max(...delegatedList.map(d => d.delegation.round));
          if (batchRound > maxRounds) {
            throw new Error(`최대 위임 라운드(${maxRounds}회)를 초과했습니다.`);
          }
          this.store.updateRequest(projectId, requestId, {
            codexTurnId: this.store.getRequest(projectId, requestId)?.codexTurnId ?? turn.turnId,
            round: batchRound,
          });
        }

        // 2. 워커 작업 병렬 대기 단계 (대기 중 Codex 턴 없음 → 토큰 소모 0)
        const pendings = [...active.delegations];
        active.round = Math.max(active.round, ...pendings.map(p => p.delegation.round));
        this.store.updateRequest(projectId, requestId, { status: 'worker_working', round: active.round });
        this.store.updateCodexSession(projectId, { status: 'ready', lastError: null });
        for (const pending of pendings) {
          this.emitEvent(projectId, 'request.worker_working', {
            requestId,
            round: active.round,
            workerId: pending.worker.workerId,
            workerName: pending.worker.name,
            requestEventId: pending.receipt.eventId,
          });
        }

        const hasHcomPending = pendings.some(p => !p.nativeAgy);
        const sender = hasHcomPending ? await this.ensureCodexParticipant(projectId, runtime) : undefined;
        type BatchItemResult =
          | {
            kind: 'replied';
            claimed: boolean;
            pending: PendingDelegation;
            replyText: string;
            summaryText: string;
            delegation: DelegationRecord;
          }
          | {
            kind: 'failed';
            pending: PendingDelegation;
            isTimeout: boolean;
            errorMessage: string;
            delegation: DelegationRecord;
          };

        const settled = await Promise.allSettled(pendings.map(async (pending): Promise<BatchItemResult> => {
          try {
            if (pending.nativeAgy) {
              const { replyText, conversationId } = await (
                pending.nativeAgyPromise ?? this.runNativeAgyWorkerTurn(
                  projectId,
                  runtime!,
                  pending.worker,
                  pending.delegation.prompt,
                  abortController.signal,
                )
              );
              const summaryText = summarizeWorkerReplyForCodex(replyText);
              const replyEventId = this.nextNativeEventId();
              const claimed = this.store.claimDelegationReply(projectId, pending.delegation.delegationId, replyEventId, replyText, summaryText);
              if (!claimed.claimed) {
                return { kind: 'replied', claimed: false, pending, replyText, summaryText, delegation: claimed.delegation };
              }
              this.store.updateWorker(projectId, pending.worker.workerId, { status: 'ready', lastError: null });
              this.emitEvent(projectId, 'worker.status', { workerId: pending.worker.workerId, status: 'ready' });
              this.emitEvent(projectId, 'request.worker_working', {
                requestId,
                round: active!.round,
                workerId: pending.worker.workerId,
                workerName: pending.worker.name,
                replyEventId,
                replyText,
                summaryText,
                conversationId: conversationId ?? '',
              });
              return { kind: 'replied', claimed: true, pending, replyText, summaryText, delegation: claimed.delegation };
            }

            const reply = await this.waitForWorkerReply(
              projectId,
              runtime!,
              sender!,
              pending.target,
              pending.receipt.eventId,
              abortController.signal,
              { requestId, workerId: pending.worker.workerId, workerName: pending.worker.name },
              () => this.recoverStalledWorkerAndResend(projectId, runtime!, pending.worker.workerId, pending.delegation.prompt, requestId, pending.delegation.delegationId),
            );
            const replyText = String(reply.data.text).trim();
            const summaryText = summarizeWorkerReplyForCodex(replyText);

            // 같은 회신 이벤트가 중복 도착하거나 재접속 재생돼도 검수/재지시는 한 번만 실행한다.
            const claimed = this.store.claimDelegationReply(projectId, pending.delegation.delegationId, reply.id, replyText, summaryText);
            if (!claimed.claimed) {
              return { kind: 'replied', claimed: false, pending, replyText, summaryText, delegation: claimed.delegation };
            }

            const latestWorkerForBind = this.store.getWorker(projectId, pending.worker.workerId) ?? pending.worker;
            const binding = await this.bindAfterReply(projectId, pending.worker.workerId, latestWorkerForBind, runtime!);
            runtime!.workerVerifiedReadyAt.set(pending.worker.workerId, Date.now());
            this.store.updateWorker(projectId, pending.worker.workerId, { status: 'ready', lastError: null });
            this.emitEvent(projectId, 'worker.status', { workerId: pending.worker.workerId, status: 'ready' });
            this.emitEvent(projectId, 'request.worker_working', {
              requestId,
              round: active!.round,
              workerId: pending.worker.workerId,
              workerName: pending.worker.name,
              replyEventId: reply.id,
              replyText,
              summaryText,
              conversationId: binding.sessionId,
            });
            return { kind: 'replied', claimed: true, pending, replyText, summaryText, delegation: claimed.delegation };
          } catch (workerErr) {
            if (workerErr instanceof RequestCancelledError || abortController.signal.aborted) {
              throw workerErr;
            }
            const isTimeout = workerErr instanceof WorkerTimeoutError;
            const errorMessage = workerErr instanceof Error ? workerErr.message : String(workerErr);
            const updatedDel = this.store.updateDelegation(projectId, pending.delegation.delegationId, {
              status: isTimeout ? 'timed_out' : 'failed',
            });
            const curWorker = this.store.getWorker(projectId, pending.worker.workerId);
            const keepDead = curWorker && (curWorker.status === 'stopped' || curWorker.status === 'disconnected' || curWorker.status === 'error');
            const nextWorkerStatus: WorkerSessionStatus = usageLimit(errorMessage) === 'quota' ? 'error' : keepDead ? curWorker.status : 'ready';
            this.store.updateWorker(projectId, pending.worker.workerId, { status: nextWorkerStatus, lastError: errorMessage });
            this.emitEvent(projectId, 'worker.status', { workerId: pending.worker.workerId, status: nextWorkerStatus, lastError: errorMessage });
            this.emitEvent(projectId, 'request.worker_working', {
              requestId,
              round: active!.round,
              workerId: pending.worker.workerId,
              workerName: pending.worker.name,
              error: errorMessage,
            });
            return { kind: 'failed', pending, isTimeout, errorMessage, delegation: updatedDel };
          }
        }));

        if (abortController.signal.aborted || settled.some(item => item.status === 'rejected')) {
          abortController.abort();
          const firstRejected = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected');
          throw firstRejected?.reason ?? new RequestCancelledError();
        }

        const batchResults = settled
          .filter((item): item is PromiseFulfilledResult<BatchItemResult> => item.status === 'fulfilled')
          .map(item => item.value);

        const claimedReplies = batchResults.filter(
          (r): r is Extract<BatchItemResult, { kind: 'replied' }> => r.kind === 'replied' && r.claimed,
        );
        const failedDelegations = batchResults.filter(
          (r): r is Extract<BatchItemResult, { kind: 'failed' }> => r.kind === 'failed',
        );
        const preReplied = preRepliedForResumedRound;
        preRepliedForResumedRound = [];
        if (claimedReplies.length === 0 && failedDelegations.length === 0 && preReplied.length === 0 && interruptedDelegations.length === 0) {
          active.delegations = [];
          return this.store.getRequest(projectId, requestId)!;
        }

        const reviewReplyItems = [
          ...interruptedDelegations.splice(0).map(del => this.interruptedWorkerReviewItem(projectId, del)),
          ...preReplied.map(del => ({
            workerName: this.store.getWorker(projectId, del.workerId)?.name ?? '워커',
            round: del.round,
            summaryText: del.summaryText ?? summarizeWorkerReplyForCodex(del.replyText ?? ''),
            replyText: del.replyText ?? del.summaryText ?? '',
            delegation: del,
            markReviewed: true,
          })),
          ...claimedReplies.map(r => ({
            workerName: r.pending.worker.name,
            round: active!.round,
            summaryText: r.summaryText,
            replyText: r.replyText,
            delegation: r.delegation,
            markReviewed: true,
          })),
          ...failedDelegations.map(f => {
            const label = f.isTimeout ? '시간 초과' : '실패';
            const notice = `[워커 실행 ${label}: ${f.errorMessage}]\n이 워커가 응답하지 못했습니다. 오케스트레이터가 직접 작업을 완수하거나 필요 시 다른 워커에 위임해 주세요.`;
            return {
              workerName: f.pending.worker.name,
              round: active!.round,
              summaryText: notice,
              replyText: notice,
              delegation: f.delegation,
              markReviewed: false,
            };
          }),
        ];

        this.store.updateRequest(projectId, requestId, { status: 'codex_reviewing', round: active.round });
        this.emitEvent(projectId, 'request.codex_reviewing', {
          requestId,
          round: active.round,
          workerCount: reviewReplyItems.length,
        });
        lastWorkerReplyText = reviewReplyItems
          .map(r => (reviewReplyItems.length > 1 ? `[${r.workerName}]\n${r.replyText}` : r.replyText))
          .join('\n\n');
        pendingReviewDelegations = reviewReplyItems.filter(r => r.markReviewed).map(r => r.delegation);
        const afterDelegationStats = await captureWorkingTreeStatsAsync(projectRootCwd);
        const workspaceChanges = computeWorkingTreeDelta(beforeWorkStats, afterDelegationStats);
        nextInput = this.buildBatchReviewTurnInput(
          reviewReplyItems.map(r => ({
            workerName: r.workerName,
            round: r.round,
            summaryText: r.summaryText,
          })),
          workspaceChanges,
        );
        active.delegations = [];
      }
    } catch (error) {
      abortController.abort();
      const inflightNative = (active?.delegations ?? [])
        .map(p => p.nativeAgyPromise)
        .filter((p): p is Promise<{ replyText: string; conversationId: string | null }> => Boolean(p));
      if (inflightNative.length > 0) {
        await Promise.race([Promise.allSettled(inflightNative), new Promise(resolve => setTimeout(resolve, 3000))]);
      }
      const updated = this.handleRequestFailure(projectId, requestId, error);
      if (error instanceof RequestCancelledError || error instanceof WorkerTimeoutError) {
        return updated;
      }
      throw error;
    } finally {
      if (runtime && active && runtime.activeRequest === active) runtime.activeRequest = undefined;
      if (this.compactingProjects.delete(projectId)) this.emitEvent(projectId, 'codex.compaction', { active: false });
    }
  }

  async detachProject(projectId: string): Promise<void> {
    let sideError: unknown;
    try { await this.closeSideQuestions(projectId); } catch (error) { sideError = error; }
    const runtime = this.runtimes.get(projectId);
    if (!runtime) { if (sideError) throw sideError; return; }
    this.runtimes.delete(projectId);
    if (runtime.followReconnectTimer) {
      clearTimeout(runtime.followReconnectTimer);
      runtime.followReconnectTimer = undefined;
    }
    const stopFollow = runtime.stopFollow;
    runtime.stopFollow = undefined;
    await Promise.allSettled([
      stopFollow ? stopFollow() : Promise.resolve(),
      runtime.codex ? runtime.codex.close() : Promise.resolve(),
      ...[...runtime.nativeAgyWorkers.values()].map(entry => entry.client.close()),
    ]);
    runtime.nativeAgyWorkers.clear();
    if (sideError) throw sideError;
  }

  async detachAll(): Promise<void> {
    const results = await Promise.allSettled([this.closeSideQuestions(), ...[...this.runtimes.keys()].map(projectId => this.detachProject(projectId))]);
    if (this.ownsStore && !this.storeClosed) {
      this.storeClosed = true;
      this.store.close();
    }
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, '전체 세션 연결 종료 정리 확인 필요');
  }

  async shutdownProject(projectId: string): Promise<void> {
    const errors: unknown[] = [];
    try { await this.closeSideQuestions(projectId); } catch (error) { errors.push(error); }
    const runtime = this.runtimes.get(projectId) ?? (this.store.getProject(projectId) ? await this.ensureRuntime(projectId, true) : undefined);
    if (!runtime) { if (errors.length) throw new AggregateError(errors, '사이드채팅 종료 정리 확인 필요'); return; }
    if (runtime.followReconnectTimer) {
      clearTimeout(runtime.followReconnectTimer);
      runtime.followReconnectTimer = undefined;
    }
    const stopFollow = runtime.stopFollow;
    runtime.stopFollow = undefined;
    for (const settled of await Promise.allSettled([
      stopFollow ? stopFollow() : Promise.resolve(),
      runtime.codex ? runtime.codex.close() : Promise.resolve(),
    ])) {
      if (settled.status === 'rejected') errors.push(settled.reason);
    }
    runtime.codex = undefined;
    runtime.codexCwd = undefined;

    for (const worker of this.store.listWorkers(projectId)) {
      try {
        await this.stopWorker(projectId, worker.workerId);
      } catch (error) {
        errors.push(error);
      }
    }

    if (runtime.codexParticipant) {
      try {
        await runtime.hcom.stopCodex(runtime.codexParticipant);
      } catch (error) {
        errors.push(error);
      }
      runtime.codexParticipant = undefined;
    }

    this.store.updateCodexSession(projectId, { status: 'stopped', lastError: null });
    this.emitEvent(projectId, 'project.stopped', { projectId });
    this.runtimes.delete(projectId);
    if (errors.length) {
      throw new AggregateError(errors, `프로젝트 종료 정리 확인 필요 (${projectId})`);
    }
  }

  async shutdownAll(): Promise<void> {
    if (this.storeClosed) return;
    const errors: unknown[] = [];
    try { await this.closeSideQuestions(); } catch (error) { errors.push(error); }
    const ids = new Set<string>([...this.runtimes.keys(), ...this.store.listProjects().map(project => project.projectId)]);
    for (const projectId of ids) {
      const hasRuntime = this.runtimes.has(projectId);
      const hasKnownSessions = this.store.listWorkers(projectId).some(w => Boolean(w.hcomName))
        || Boolean(this.store.getCodexSession(projectId)?.hcomName);
      if (!hasRuntime && !hasKnownSessions) continue;
      try {
        await this.shutdownProject(projectId);
      } catch (error) {
        errors.push(error);
      }
    }
    if (this.ownsStore && !this.storeClosed) {
      this.storeClosed = true;
      this.store.close();
    }
    if (errors.length) {
      throw new AggregateError(errors, '전체 프로젝트 종료 정리 확인 필요');
    }
  }

  private requireProject(projectId: string): ProjectRecord {
    const project = this.store.getProject(projectId);
    if (!project) throw new Error(`등록되지 않은 프로젝트입니다: ${projectId}`);
    return project;
  }

  private assertWorkerBelongsToProject(projectId: string, workerId: string): WorkerRecord {
    const worker = this.store.getWorker(projectId, workerId);
    if (worker) return worker;
    const foreign = this.store.findWorkerByIdGlobal(workerId);
    if (foreign) throw new Error(`다른 프로젝트(${foreign.projectId}) 소속 워커에 접근할 수 없습니다.`);
    throw new Error(`워커를 찾을 수 없습니다: ${workerId}`);
  }

  private assertConversationUnowned(projectId: string, workerId: string, conversationId: string): void {
    const owner = this.store.findWorkerByConversationId(conversationId);
    if (owner && (owner.projectId !== projectId || owner.workerId !== workerId)) {
      throw new Error(`다른 프로젝트 또는 워커(${owner.projectId}/${owner.workerId})에 귀속된 대화 ID는 재사용할 수 없습니다.`);
    }
  }

  private assertSameProjectWorktree(project: ProjectRecord, worktreePath: string): string {
    if (project.gitCommonDirKey.startsWith('dir:')) {
      if (normalizePathKey(worktreePath) === normalizePathKey(project.rootPath)) {
        return project.rootPath;
      }
      throw new Error('Git 저장소가 아닌 일반 폴더 프로젝트에서는 worktree 전환을 지원하지 않습니다.');
    }
    const info = this.git.resolveProject(worktreePath);
    if (info.gitCommonDirKey !== project.gitCommonDirKey) {
      throw new Error(`다른 Git 저장소의 작업 경로는 이 프로젝트에 지정할 수 없습니다 (${worktreePath}).`);
    }
    return info.rootPath;
  }

  private async ensureRuntime(projectId: string, reconcile = true): Promise<ProjectRuntime> {
    const existing = this.runtimes.get(projectId);
    if (existing) {
      if (reconcile && !existing.reconciled) await this.reconcileRuntime(projectId, existing);
      return existing;
    }
    return this.locks.run(`runtime:${projectId}`, async () => {
      const cached = this.runtimes.get(projectId);
      if (cached) {
        if (reconcile && !cached.reconciled) await this.reconcileRuntime(projectId, cached);
        return cached;
      }
      const project = this.requireProject(projectId);
      await mkdir(project.hcomDir, { recursive: true });
      const settingsPath = join(project.hcomDir, 'agy-settings.json');
      await this.writeWorkerSettingsFile(projectId, settingsPath);

      const hcom = this.createHcom({ projectId, cwd: project.rootPath, hcomDir: project.hcomDir });
      await hcom.initialize();

      const runtime: ProjectRuntime = {
        projectId,
        hcom,
        settingsPath,
        launches: new Map(),
        bindings: new Map(),
        workerVerifiedReadyAt: new Map(),
        nativeAgyWorkers: new Map(),
        events: [],
        eventWaiters: new Set(),
        reconciled: false,
      };
      this.runtimes.set(projectId, runtime);
      this.startFollowLoop(projectId, runtime);
      if (reconcile) await this.reconcileRuntime(projectId, runtime);
      return runtime;
    });
  }

  private startFollowLoop(projectId: string, runtime: ProjectRuntime): void {
    if (runtime.followReconnectTimer) {
      clearTimeout(runtime.followReconnectTimer);
      runtime.followReconnectTimer = undefined;
    }
    const savedCursor = this.store.getCursor(projectId)?.lastEventId ?? 0;
    const pendingSentIds = this.store.listDelegations(projectId)
      .filter(d => d.status === 'sent' && d.requestEventId !== null)
      .map(d => d.requestEventId as number);
    const cursor = pendingSentIds.length > 0
      ? Math.max(0, Math.min(savedCursor, Math.min(...pendingSentIds) - 1))
      : savedCursor;
    const seenEventIds = new Set<number>(runtime.events.map(e => e.id));
    runtime.eventError = undefined;
    runtime.stopFollow = runtime.hcom.follow(
      cursor,
      event => {
        runtime.followFailures = 0;
        runtime.eventError = undefined;
        if (seenEventIds.has(event.id)) return;
        seenEventIds.add(event.id);
        if (seenEventIds.size > 1000) {
          const oldest = seenEventIds.values().next().value;
          if (typeof oldest === 'number') seenEventIds.delete(oldest);
        }
        runtime.events.push(event);
        if (runtime.events.length > 500) {
          runtime.events.splice(0, runtime.events.length - 500);
        }
        this.store.updateCursor(projectId, event.id);
        this.handleHcomEvent(projectId, runtime, event);
        this.notifyEventWaiters(runtime);
      },
      error => {
        if (/DB가 교체/.test(error.message)) {
          runtime.eventError = error;
          this.notifyEventWaiters(runtime);
          this.store.markDbReset(projectId);
          this.emitEvent(projectId, 'hcom.db_reset', { error: error.message });
          return;
        }
        // 런타임이 살아 있는 동안 일시 단절은 최대 3회까지 자동 재구독하고, 연속 실패 시에만 오류를 전파한다.
        const failures = (runtime.followFailures ?? 0) + 1;
        runtime.followFailures = failures;
        if (failures >= 3) {
          runtime.eventError = error;
          this.notifyEventWaiters(runtime);
        }
        if (this.runtimes.get(projectId) === runtime && !runtime.followReconnectTimer) {
          const delayMs = Math.min(2000, 400 * failures);
          runtime.followReconnectTimer = setTimeout(() => {
            runtime.followReconnectTimer = undefined;
            if (this.runtimes.get(projectId) !== runtime) return;
            try {
              this.startFollowLoop(projectId, runtime);
            } catch (reconnectErr) {
              runtime.eventError = reconnectErr instanceof Error ? reconnectErr : new Error(String(reconnectErr));
              this.notifyEventWaiters(runtime);
            }
          }, delayMs);
          runtime.followReconnectTimer.unref();
        }
      },
    );
  }

  private notifyEventWaiters(runtime: ProjectRuntime): void {
    for (const wake of runtime.eventWaiters) {
      try { wake(); } catch {}
    }
    runtime.eventWaiters.clear();
  }

  private handleHcomEvent(projectId: string, runtime: ProjectRuntime, event: HcomEvent): void {
    if (event.type === 'message' && typeof event.data.from === 'string' && typeof event.data.text === 'string') {
      const senderKind = typeof event.data.sender_kind === 'string' ? event.data.sender_kind : '';
      if (senderKind === 'instance') {
        this.emitEvent(projectId, 'hcom.message', {
          eventId: event.id,
          from: event.data.from,
          intent: typeof event.data.intent === 'string' ? event.data.intent : null,
          replyTo: typeof event.data.reply_to === 'string' ? event.data.reply_to : null,
          deliveredTo: Array.isArray(event.data.delivered_to) ? event.data.delivered_to : [],
          text: event.data.text,
        });
        const senderWorker = this.store.findWorkerByHcomName(projectId, event.data.from);
        if (senderWorker) {
          const preview = event.data.text.replace(/\s+/g, ' ').trim().slice(0, 120);
          this.pushWorkerProgress(projectId, senderWorker.workerId, {
            ts: new Date().toISOString(),
            source: 'worker',
            kind: 'message',
            summary: `회신 전송: ${preview}`,
            detail: event.data.text,
          });
        }
      }
      return;
    }
    if (event.type !== 'status' || !event.instance) return;
    runtime.participantsCache = undefined;
    const rawStatus = typeof event.data.status === 'string' ? event.data.status : '';
    if (runtime.codexParticipant && event.instance === runtime.codexParticipant.name && (rawStatus === 'inactive' || rawStatus === 'stopped')) {
      runtime.codexParticipant = undefined;
      runtime.codexParticipantVerifiedAt = undefined;
    }
    const worker = this.store.findWorkerByHcomName(projectId, event.instance);
    if (!worker) return;
    if (!rawStatus) return;
    const mapped = mapHcomWorkerStatus(rawStatus);
    const resolvedStatus = mapped === 'ready' && this.isWorkerLocallyWorking(projectId, worker.workerId)
      ? 'working'
      : mapped;
    const session = typeof event.data.session === 'string' && event.data.session ? event.data.session : undefined;
    if (session) {
      const owner = this.store.findWorkerByConversationId(session);
      if (owner && (owner.projectId !== projectId || owner.workerId !== worker.workerId)) {
        this.store.updateWorker(projectId, worker.workerId, {
          status: 'needs_attention',
          lastError: '다른 프로젝트에 귀속된 대화 ID 충돌이 감지되었습니다.',
        });
        this.emitEvent(projectId, 'worker.status', { workerId: worker.workerId, status: 'needs_attention' });
        return;
      }
    }
    const context = typeof event.data.context === 'string' ? event.data.context : '';
    const detail = typeof event.data.detail === 'string' ? event.data.detail : '';
    const entry = formatWorkerHcomEvent(event, worker.workerId);
    if (entry) {
      this.pushWorkerProgress(projectId, worker.workerId, entry);
      if (runtime.activeRequest) {
        this.pushRequestProgress(projectId, runtime.activeRequest.requestId, entry);
      }
    }

    const updated = this.store.updateWorker(projectId, worker.workerId, {
      status: resolvedStatus,
      ...(session && !worker.conversationId ? { conversationId: session } : {}),
      lastError: resolvedStatus === 'needs_attention' ? String(detail || context || 'blocked') : null,
    });
    if (updated.status !== worker.status || updated.conversationId !== worker.conversationId) {
      this.emitEvent(projectId, 'worker.status', {
        workerId: worker.workerId,
        status: updated.status,
        conversationId: updated.conversationId,
      });
    }
  }

  private async reconcileRuntime(projectId: string, runtime: ProjectRuntime): Promise<void> {
    const active = await runtime.hcom.listParticipants();
    const workers = this.store.listWorkers(projectId);
    for (const worker of workers) {
      if (this.usesNativeAgyWorker(worker)) {
        if (worker.hcomName && !worker.hcomName.startsWith('agy-')) {
          const legacy = active.find(item => item.name === worker.hcomName);
          if (legacy) {
            await runtime.hcom.stopWorkerByName(legacy.name, legacy.sessionId || undefined, null).catch(() => {});
          }
        }
        if (!runtime.nativeAgyWorkers.has(worker.workerId) && worker.status !== 'stopped') {
          this.store.updateWorker(projectId, worker.workerId, { status: 'stopped', lastError: null });
        }
        continue;
      }
      if (!worker.hcomName) continue;
      const found = active.find(item => item.name === worker.hcomName);
      if (found) {
        const cwdMatches = normalizePathKey(found.directory) === normalizePathKey(worker.cwd);
        const idMatches = !worker.conversationId || !found.sessionId || found.sessionId === worker.conversationId;
        if (found.processBound && cwdMatches && idMatches) {
          if (found.hooksBound && found.sessionId) {
            this.assertConversationUnowned(projectId, worker.workerId, found.sessionId);
            runtime.bindings.set(worker.workerId, {
              projectId,
              name: found.name,
              sessionId: found.sessionId,
              status: found.status,
              tool: found.tool,
              directory: found.directory,
              hooksBound: true,
              processBound: true,
              evidence: 'hcom-managed-binding',
            });
          }
          this.store.updateWorker(projectId, worker.workerId, {
            conversationId: found.sessionId || worker.conversationId,
            status: mapHcomWorkerStatus(found.status),
            lastError: null,
          });
        } else {
          this.store.updateWorker(projectId, worker.workerId, {
            status: 'needs_attention',
            lastError: '재연결 중 워커 세션 또는 작업 경로 불일치가 감지되었습니다.',
          });
        }
      } else {
        this.store.updateWorker(projectId, worker.workerId, { status: 'stopped', lastError: null });
      }
    }

    const codexRec = this.store.getCodexSession(projectId)!;
    if (codexRec.hcomName && codexRec.threadId) {
      const activeCodex = active.find(item => item.name === codexRec.hcomName && item.sessionId === codexRec.threadId && item.tool === 'adhoc');
      if (activeCodex) {
        runtime.codexParticipant = {
          projectId,
          name: activeCodex.name,
          sessionId: activeCodex.sessionId,
          tool: activeCodex.tool,
          status: activeCodex.status,
        };
      }
    }
    if (!runtime.codex && codexRec.status !== 'stopped') {
      this.store.updateCodexSession(projectId, { status: 'stopped' });
    }
    runtime.reconciled = true;
  }

  private isWorkerLocallyWorking(projectId: string, workerId: string): boolean {
    if (this.store.hasActiveDelegation(projectId, workerId)) return true;
    const activeReqId = this.runtimes.get(projectId)?.activeRequest?.requestId;
    if (!activeReqId) return false;
    const req = this.store.getRequest(projectId, activeReqId);
    return Boolean(req && req.mode === 'direct_worker' && req.targetWorkerId === workerId && req.status === 'worker_working');
  }

  private async syncStatusesFromHcom(projectId: string, runtime: ProjectRuntime): Promise<void> {
    const active = await runtime.hcom.listParticipants().catch(() => undefined);
    if (!active) return;
    for (const worker of this.store.listWorkers(projectId)) {
      if (this.usesNativeAgyWorker(worker)) continue;
      if (!worker.hcomName) continue;
      const found = active.find(item => item.name === worker.hcomName);
      if (found) {
        const mapped = mapHcomWorkerStatus(found.status);
        const nextStatus = mapped === 'ready' && this.isWorkerLocallyWorking(projectId, worker.workerId)
          ? 'working'
          : mapped;
        this.store.updateWorker(projectId, worker.workerId, { status: nextStatus });
      } else if (worker.status === 'ready' || worker.status === 'working') {
        this.store.updateWorker(projectId, worker.workerId, { status: 'stopped' });
      }
    }
  }

  private async ensureCodexSession(projectId: string): Promise<CodexClient> {
    return this.locks.run(`codex:${projectId}`, async () => {
      const project = this.requireProject(projectId);
      const runtime = await this.ensureRuntime(projectId);
      const codexRec = this.store.getCodexSession(projectId)!;
      if (codexRec.permissionConfirmationRequired) throw new Error('기존 오케스트레이터 권한의 선택 이력을 확인할 수 없습니다. 실행 전에 권한을 다시 선택해 주세요.');
      if (codexRec.permissionPending && runtime.codexTurnRunning) {
        throw new Error('진행 중인 턴이 끝난 뒤 권한 변경을 적용할 수 있습니다. 다음 메시지로 예약해 주세요.');
      }
      if (codexRec.permissionPending && runtime.codex) {
        await runtime.codex.close();
        runtime.codex = undefined;
        runtime.codexCwd = undefined;
        runtime.codexEngine = undefined;
      }
      if (runtime.codex && runtime.codex.isAlive?.() === false) {
        await runtime.codex.close().catch(() => {});
        runtime.codex = undefined;
        runtime.codexCwd = undefined;
        runtime.codexEngine = undefined;
      }
      if (runtime.codex && runtime.codexEngine === codexRec.aiEngine) {
        if (codexRec.threadId && !isPendingAgyThreadId(codexRec.threadId)) {
          await this.ensureCodexParticipant(projectId, runtime, { allowStartSession: false }).catch(() => undefined);
        }
        if (codexRec.aiEngine === 'codex' && codexRec.threadId) await this.syncCodexTitle(projectId, codexRec.threadId, runtime.codex);
        return runtime.codex;
      }
      if (runtime.codex && runtime.codexEngine !== codexRec.aiEngine) {
        await runtime.codex.close().catch(() => {});
        runtime.codex = undefined;
        runtime.codexCwd = undefined;
        runtime.codexEngine = undefined;
      }

      this.store.updateCodexSession(projectId, { status: 'starting', lastError: null });
      let client: CodexClient | undefined;
      try {
        client = await this.connectCodexForCwd(project, runtime, codexRec.cwd);
        let threadId: string;
        if (codexRec.threadId && !isPendingAgyThreadId(codexRec.threadId)) {
          try {
            threadId = await client.resumeThread(codexRec.threadId);
          } catch (resumeErr) {
            const msg = resumeErr instanceof Error ? resumeErr.message : String(resumeErr);
            if (/not found|does not exist|no such thread|unknown thread/i.test(msg)) {
              throw new Error(`기존 세션(${codexRec.threadId})을 찾을 수 없어 대화를 재개하지 못했습니다. 새 세션은 생성하지 않았습니다. (${msg})`);
            } else {
              throw resumeErr;
            }
          }
        } else {
          threadId = await client.startThread();
          if (codexRec.aiEngine === 'codex') this.store.linkCodexThread(projectId, threadId, true);
        }
        // hcom 참가자 등록이 일시 실패해도 오케스트레이터 단독 작업은 중단하지 않는다(위임 시 재시도).
        const participant = await runtime.hcom.startCodex(threadId).catch(() => undefined);
        const latest = this.store.getCodexSession(projectId)!;
        if (latest.sandboxMode !== codexRec.sandboxMode || latest.aiEngine !== codexRec.aiEngine) {
          throw new Error('시작 중 권한 설정이 변경되었습니다. 새 작업을 다시 요청해 주세요.');
        }
        runtime.codex = client;
        runtime.codexCwd = codexRec.cwd;
        runtime.codexEngine = codexRec.aiEngine;
        runtime.codexParticipant = participant;
        runtime.codexParticipantVerifiedAt = participant ? Date.now() : undefined;
        this.store.updateCodexSession(projectId, {
          threadId,
          permissionPending: false,
          ...(participant ? { hcomName: participant.name } : {}),
          status: 'ready',
          lastError: null,
        });
        if (codexRec.aiEngine === 'codex') {
          if (!codexRec.threadId) this.store.queueCodexTitle(projectId, threadId);
          await this.syncCodexTitle(projectId, threadId, client);
        }
        this.emitEvent(projectId, 'codex.started', { aiEngine: codexRec.aiEngine, threadId, hcomName: participant?.name ?? null, cwd: codexRec.cwd });
        return client;
      } catch (error) {
        if (client) {
          await client.close().catch(() => {});
        }
        const rawMessage = error instanceof Error ? error.message : String(error);
        const message = /already has an active writer/i.test(rawMessage)
          ? `다른 hcom_gui 또는 Codex 세션이 이 스레드를 점유 중입니다. 중복 실행된 앱/세션을 종료한 뒤 다시 시도해 주세요. (${rawMessage})`
          : rawMessage;
        this.store.updateCodexSession(projectId, { status: 'error', lastError: message });
        throw message !== rawMessage ? new Error(message) : error;
      }
    });
  }

  private async ensureCodexParticipant(
    projectId: string,
    runtime: ProjectRuntime,
    options?: { allowStartSession?: boolean },
  ): Promise<Participant> {
    if (runtime.codexParticipant) {
      const stale = !runtime.codexParticipantVerifiedAt || Date.now() - runtime.codexParticipantVerifiedAt > 30_000;
      if (!stale) return runtime.codexParticipant;
      const active = await runtime.hcom.listParticipants().catch(() => undefined);
      if (!active || active.some(p => p.name === runtime.codexParticipant!.name)) {
        runtime.codexParticipantVerifiedAt = Date.now();
        return runtime.codexParticipant;
      }
      runtime.codexParticipant = undefined;
      runtime.codexParticipantVerifiedAt = undefined;
    }
    const codexRec = this.store.getCodexSession(projectId)!;
    if (!codexRec.threadId) {
      if (options?.allowStartSession === false) {
        throw new Error('오케스트레이터 스레드 ID가 없어 hcom 참가자를 등록할 수 없습니다.');
      }
      await this.ensureCodexSession(projectId);
      return runtime.codexParticipant!;
    }
    const participant = await runtime.hcom.startCodex(codexRec.threadId);
    runtime.codexParticipant = participant;
    runtime.codexParticipantVerifiedAt = Date.now();
    this.store.updateCodexSession(projectId, { hcomName: participant.name });
    return participant;
  }

  private async sendTaskWithRetry(
    projectId: string,
    runtime: ProjectRuntime,
    target: Participant,
    task: string,
  ): Promise<{ sender: Participant; receipt: Receipt }> {
    let sender = await this.ensureCodexParticipant(projectId, runtime);
    try {
      const wireTask = this.formatDelegationWireTask(task, sender.name);
      const receipt = await runtime.hcom.send(sender, target, wireTask);
      return { sender, receipt };
    } catch (firstErr) {
      // hcom 유휴 정리(inactive_cleanup) 등으로 오케스트레이터 참가자가 만료된 경우 1회 재등록 후 재시도
      runtime.codexParticipant = undefined;
      runtime.codexParticipantVerifiedAt = undefined;
      try {
        sender = await this.ensureCodexParticipant(projectId, runtime);
        const wireTask = this.formatDelegationWireTask(task, sender.name);
        const receipt = await runtime.hcom.send(sender, target, wireTask);
        return { sender, receipt };
      } catch {
        throw firstErr;
      }
    }
  }

  private workerSettingsPathFor(projectId: string, worker: WorkerRecord): string {
    const project = this.requireProject(projectId);
    return worker.isDefault
      ? join(project.hcomDir, 'agy-settings.json')
      : join(project.hcomDir, `agy-settings-${worker.workerId}.json`);
  }

  private async writeWorkerSettingsFile(
    projectId: string,
    settingsPath: string,
    extraPaths: readonly string[] = [],
    permissionMode?: WorkerPermissionMode,
  ): Promise<void> {
    const project = this.requireProject(projectId);
    const effectivePermission = permissionMode ?? this.store.getDefaultWorker(projectId)?.permissionMode ?? 'read-only';
    const base: Record<string, unknown> = { agentMode: '', ...(this.options.workerSettings ?? {}) };
    if (effectivePermission === 'always-proceed') {
      base.agentMode = '';
      base.toolPermission = 'always-proceed';
    } else if (effectivePermission === 'read-only') {
      base.agentMode = 'plan';
      delete base.toolPermission;
    } else {
      base.agentMode = '';
      delete base.toolPermission;
    }
    const rawTrusted = base.trustedWorkspaces;
    const existingTrusted = Array.isArray(rawTrusted)
      ? rawTrusted.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];
    const seen = new Set<string>();
    const trustedWorkspaces: string[] = [];
    for (const candidate of [
      ...existingTrusted,
      project.rootPath,
      ...this.store.listWorkers(projectId).map(w => w.cwd),
      ...extraPaths,
    ]) {
      const key = normalizePathKey(candidate);
      if (seen.has(key)) continue;
      seen.add(key);
      trustedWorkspaces.push(candidate);
    }
    const payload = JSON.stringify({ ...base, trustedWorkspaces });
    await writeFile(settingsPath, payload, 'utf8');
  }

  private handleCodexProgress(projectId: string, runtime: ProjectRuntime, event: Progress): void {
    const method = event.method;
    const params = event.params;
    const now = new Date().toISOString();

    if (method === 'thread/tokenUsage/updated') {
      const tu = params.tokenUsage && typeof params.tokenUsage === 'object' && !Array.isArray(params.tokenUsage)
        ? params.tokenUsage as Record<string, unknown>
        : {};
      const total = tu.total && typeof tu.total === 'object' && !Array.isArray(tu.total)
        ? tu.total as Record<string, unknown>
        : (tu.last && typeof tu.last === 'object' && !Array.isArray(tu.last) ? tu.last as Record<string, unknown> : {});
      const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0;
      const inputTokens = num(total.inputTokens);
      const cachedInputTokens = num(total.cachedInputTokens);
      const outputTokens = num(total.outputTokens);
      const reasoningTokens = num(total.reasoningOutputTokens);
      const totalTokens = num(total.totalTokens) || (inputTokens + outputTokens + reasoningTokens);
      const ctxRaw = typeof tu.modelContextWindow === 'number' && Number.isFinite(tu.modelContextWindow)
        ? Math.floor(tu.modelContextWindow)
        : null;
      const engine: AiEngine = params.engine === 'agy' || runtime.codexEngine === 'agy' ? 'agy' : 'codex';
      if (totalTokens > 0) {
        const snapshot: SessionTokenUsage = {
          engine,
          inputTokens,
          cachedInputTokens,
          outputTokens,
          reasoningTokens,
          totalTokens,
          contextWindow: ctxRaw,
          updatedAt: now,
        };
        const cur = this.tokenUsageByProject.get(projectId) ?? {};
        cur[engine] = snapshot;
        this.tokenUsageByProject.set(projectId, cur);
        this.emitProjectTokenUsage(projectId, snapshot);
      }
      return;
    }

    if ((method === 'item/started' || method === 'item/completed') && (params.item as Record<string, unknown> | undefined)?.type === 'contextCompaction') {
      if (method === 'item/started') this.compactingProjects.add(projectId);
      else this.compactingProjects.delete(projectId);
      this.emitEvent(projectId, 'codex.compaction', { active: method === 'item/started' });
    }
    if (method === 'turn/completed' && this.compactingProjects.delete(projectId)) this.emitEvent(projectId, 'codex.compaction', { active: false });
    const active = runtime.activeRequest;
    if (!active) return;

    if (method === 'connection/retrying') {
      this.pushRequestProgress(projectId, active.requestId, { ts: now, source: 'codex', kind: 'connection', summary: '연결 중… 네트워크 복구를 기다리고 있습니다.' });
      return;
    }

    if (method === 'turn/started') {
      return;
    }

    if (method === 'turn/plan/updated') {
      const explanation = typeof params.explanation === 'string' ? params.explanation.trim() : '';
      const plan = Array.isArray(params.plan) ? params.plan : [];
      const inProgress = plan.find(
        (step): step is Record<string, unknown> => Boolean(step && typeof step === 'object' && (step as Record<string, unknown>).status === 'inProgress'),
      );
      const stepText = typeof inProgress?.step === 'string' ? inProgress.step.trim() : '';
      const summary = (stepText || explanation).replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!summary) return;
      this.pushRequestProgress(projectId, active.requestId, {
        ts: now,
        source: 'codex',
        kind: 'reasoning',
        summary,
        ...(explanation ? { detail: explanation } : {}),
      });
      return;
    }

    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      const cleaned = delta.replace(/\s+/g, ' ').trim();
      if (!cleaned) return;
      this.pushRequestProgress(projectId, active.requestId, {
        ts: now,
        source: 'codex',
        kind: 'reasoning',
        summary: cleaned.slice(0, 120),
        detail: delta,
      }, true);
      return;
    }

    if (method === 'item/agentMessage/delta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      const line = delta.split('\n').map(s => s.trim()).filter(Boolean).at(-1) ?? '';
      if (!line) return;
      this.pushRequestProgress(projectId, active.requestId, {
        ts: now,
        source: 'codex',
        kind: 'answer_streaming',
        summary: line.slice(0, 120),
        detail: delta,
      }, true);
      return;
    }

    if (method === 'item/commandExecution/outputDelta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (!delta) return;
      const line = delta.split('\n').map(s => s.trim()).filter(Boolean).at(-1);
      if (!line) return;
      this.pushRequestProgress(projectId, active.requestId, {
        ts: now,
        source: 'codex',
        kind: 'command_output',
        summary: line.slice(0, 120),
        detail: delta,
      }, true);
      return;
    }

    if (method === 'item/started' || method === 'item/completed') {
      const item = params.item && typeof params.item === 'object' && !Array.isArray(params.item)
        ? params.item as Record<string, unknown>
        : undefined;
      if (!item) return;
      const entry = formatCodexItemProgress(method, item, now);
      if (entry) {
        this.pushRequestProgress(projectId, active.requestId, entry);
      }
    }
  }

  private async connectCodexForCwd(project: ProjectRecord, runtime: ProjectRuntime, cwd: string): Promise<CodexClient> {
    const codexRec = this.store.getCodexSession(project.projectId);
    const engine: AiEngine = codexRec?.aiEngine ?? 'codex';
    const workers = this.store.listWorkers(project.projectId);
    const tools = buildDelegateTools(workers);
    const developerInstructions = buildOrchestratorDeveloperInstructions(project.name, workers);
    if (engine === 'agy') {
      const orchSettingsPath = join(project.hcomDir, 'agy-orchestrator-settings.json');
      const permMode: WorkerPermissionMode = codexRec?.sandboxMode === 'danger-full-access'
        ? 'always-proceed'
        : 'read-only';
      await this.writeWorkerSettingsFile(project.projectId, orchSettingsPath, [cwd], permMode);
      return this.createAgyOrchestrator({
        command: this.agyCommand,
        cwd,
        settingsPath: orchSettingsPath,
        model: codexRec?.model ?? undefined,
        effort: codexRec?.reasoningEffort ?? undefined,
        sandbox: codexRec?.sandboxMode ?? this.options.codexSandbox ?? 'workspace-write',
        env: this.options.env ?? process.env,
        hcomDir: project.hcomDir,
        developerInstructions,
        dynamicTools: tools,
        onToolCall: params => this.handleCodexToolCall(project.projectId, runtime, params),
        onProgress: event => this.handleCodexProgress(project.projectId, runtime, event),
      });
    }
    return this.createCodex({
      command: this.options.codexCommand,
      cwd,
      model: codexRec?.model ?? this.options.model,
      effort: codexRec?.reasoningEffort ?? this.options.codexEffort,
      serviceTier: codexRec?.serviceTier ?? undefined,
      sandbox: codexRec?.sandboxMode ?? this.options.codexSandbox ?? 'workspace-write',
      env: this.options.env ?? process.env,
      hcomDir: project.hcomDir,
      developerInstructions,
      dynamicTools: tools,
      onToolCall: params => this.handleCodexToolCall(project.projectId, runtime, params),
      onApproval: (approval, signal) => this.requestCodexApproval(runtime, approval, signal),
      onProgress: event => this.handleCodexProgress(project.projectId, runtime, event),
    });
  }

  private latestCompletedOrchestratorRequestId(projectId: string): string | null {
    const requests = this.store.listRequests(projectId);
    for (let i = requests.length - 1; i >= 0; i -= 1) {
      const req = requests[i]!;
      if (req.mode !== 'codex') continue;
      if (req.status === 'completed' || Boolean(req.finalText?.trim()) || req.userReplies.length > 0) {
        return req.requestId;
      }
    }
    return null;
  }

  readProjectFileDiff(projectId: string, relPath: string): { path: string; diff: string } {
    const project = this.requireProject(projectId);
    const cwd = this.store.getCodexSession(projectId)?.cwd ?? project.rootPath;
    return readFileDiffPreview(cwd, relPath);
  }

  async readProjectFileDiffAsync(projectId: string, relPath: string): Promise<{ path: string; diff: string }> {
    const project = this.requireProject(projectId);
    const cwd = this.store.getCodexSession(projectId)?.cwd ?? project.rootPath;
    return readFileDiffPreviewAsync(cwd, relPath);
  }

  private async collectRequestFileChanges(
    cwd: string,
    beforeStats: Map<string, WorkingFileStat> | null,
    progressSummary: ProgressLogEntry[],
  ): Promise<RequestFileChange[]> {
    const afterStats = await captureWorkingTreeStatsAsync(cwd);
    const gitDelta = computeWorkingTreeDelta(beforeStats, afterStats);
    if (gitDelta.length > 0) return gitDelta;

    // Git 저장소가 아니거나 Git diff가 없는 경우 도구 file_change 로그에서 변경 파일 목록을 보완 추출한다.
    const fallback = new Map<string, RequestFileChange>();
    for (const entry of progressSummary) {
      if (entry.kind !== 'file_change' || !entry.detail) continue;
      try {
        const parsed = JSON.parse(entry.detail) as unknown;
        if (!Array.isArray(parsed)) continue;
        for (const ch of parsed) {
          if (!ch || typeof ch !== 'object') continue;
          const obj = ch as Record<string, unknown>;
          const rawPath = typeof obj.path === 'string' ? obj.path.trim() : '';
          if (!rawPath) continue;
          const kindStr = typeof obj.kind === 'string' ? obj.kind.toLowerCase() : '';
          const status: RequestFileChange['status'] = kindStr === 'add' || kindStr === 'create'
            ? 'added'
            : kindStr === 'delete'
              ? 'deleted'
              : 'modified';
          fallback.set(rawPath, { path: rawPath, status, additions: 0, deletions: 0 });
        }
      } catch {}
    }
    return [...fallback.values()].slice(0, 40);
  }

  private async recycleFrozenWorker(
    projectId: string,
    runtime: ProjectRuntime,
    worker: WorkerRecord,
    reason: string,
    requestId?: string,
  ): Promise<WorkerRecord> {
    const workerId = worker.workerId;
    const noticeEntry: ProgressLogEntry = {
      ts: new Date().toISOString(),
      source: 'worker',
      workerId,
      kind: 'liveness',
      summary: `워커(${worker.name}) ${reason} → 기존 대화 유지 상태로 자동 재시작`,
    };
    this.pushWorkerProgress(projectId, workerId, noticeEntry);
    if (requestId) {
      this.pushRequestProgress(projectId, requestId, noticeEntry, true);
    }

    await this.locks.run(`worker:${projectId}:${workerId}`, async () => {
      const current = this.assertWorkerBelongsToProject(projectId, workerId);
      const binding = runtime.bindings.get(workerId);
      const launch = runtime.launches.get(workerId);
      if (binding) {
        await runtime.hcom.stopWorker(binding).catch(() => {});
      } else if (current.hcomName && current.conversationId) {
        const probed = await runtime.hcom.probeWorker(current.hcomName, current.cwd).catch(() => undefined);
        if (probed) await runtime.hcom.stopWorker(probed).catch(() => {});
        else await runtime.hcom.stopWorkerByName(current.hcomName, current.conversationId, null).catch(() => {});
      } else if (launch) {
        await runtime.hcom.stopLaunch(launch, current.conversationId ?? undefined, current.cwd).catch(() => {});
      } else if (current.hcomName) {
        await runtime.hcom.stopWorkerByName(current.hcomName, current.conversationId ?? undefined, null).catch(() => {});
      }
      runtime.bindings.delete(workerId);
      runtime.launches.delete(workerId);
      runtime.workerVerifiedReadyAt.delete(workerId);
      runtime.participantsCache = undefined;
      this.store.updateWorker(projectId, workerId, { status: 'stopped', lastError: null });
    });

    return this.startWorker(projectId, workerId);
  }

  private async recoverStalledWorkerAndResend(
    projectId: string,
    runtime: ProjectRuntime,
    workerId: string,
    task: string,
    requestId: string,
    delegationId: string,
  ): Promise<{ sender: Participant; target: Participant; requestEventId: number } | null> {
    const latest = this.store.getWorker(projectId, workerId);
    if (!latest) return null;
    const restarted = await this.recycleFrozenWorker(
      projectId,
      runtime,
      latest,
      '대기 상태(listening) 고착 감지',
      requestId,
    );
    if (!restarted.hcomName) return null;
    const nextTarget: Participant = {
      projectId,
      name: restarted.hcomName,
      sessionId: restarted.conversationId ?? '',
      tool: restarted.aiEngine,
      status: restarted.status,
    };
    this.store.updateWorker(projectId, workerId, { status: 'working', lastError: null });
    const { sender, receipt } = await this.sendTaskWithRetry(projectId, runtime, nextTarget, task);
    this.store.updateDelegation(projectId, delegationId, { requestEventId: receipt.eventId });
    const resendEntry: ProgressLogEntry = {
      ts: new Date().toISOString(),
      source: 'worker',
      workerId,
      kind: 'liveness',
      summary: `워커(${restarted.name}) 자동 재시작 완료 · 작업 재전송 (#${receipt.eventId})`,
    };
    this.pushWorkerProgress(projectId, workerId, resendEntry);
    this.pushRequestProgress(projectId, requestId, resendEntry, true);
    return { sender, target: nextTarget, requestEventId: receipt.eventId };
  }

  private async ensureWorkerLiveForSend(
    projectId: string,
    runtime: ProjectRuntime,
    worker: WorkerRecord,
  ): Promise<WorkerRecord> {
    const latest = this.store.getWorker(projectId, worker.workerId) ?? worker;
    this.assertWorkerPermission(latest);
    if (latest.permissionPending) return this.startWorker(projectId, latest.workerId);
    if (!latest.hcomName || (latest.status !== 'ready' && latest.status !== 'working')) {
      return this.startWorker(projectId, latest.workerId);
    }
    const active = await runtime.hcom.listParticipants().catch(() => undefined);
    const activePart = active?.find(p => p.name === latest.hcomName);
    if (active && !activePart) {
      const stopped = await runtime.hcom.getStoppedWorker(latest.hcomName).catch(() => undefined);
      if (stopped) {
        runtime.bindings.delete(latest.workerId);
        runtime.launches.delete(latest.workerId);
        runtime.workerVerifiedReadyAt.delete(latest.workerId);
        this.store.updateWorker(projectId, latest.workerId, { status: 'stopped' });
        return this.startWorker(projectId, latest.workerId);
      }
    }
    // 이전 앱 세션에서 이어졌거나 오래 유휴 상태였던 Antigravity 워커는 전송 전 PTY ready 상태를 점검해 고착(ready=false) 시 자동 재시작한다.
    // 작업 중(esc to cancel)·신뢰 확인 화면·진행 중 위임이 있는 워커는 절대 재시작하지 않으며, 일시적 화면 갱신 오판을 피하려 2회 연속 확인한다.
    const idleProbeMs = this.options.workerIdleProbeMs ?? 60_000;
    const lastVerifiedAt = runtime.workerVerifiedReadyAt.get(latest.workerId) ?? 0;
    const shouldProbeTerminal = latest.aiEngine === 'agy'
      && Boolean(activePart && activePart.status === 'listening')
      && !this.isWorkerLocallyWorking(projectId, latest.workerId)
      && (!runtime.launches.has(latest.workerId) || (Date.now() - lastVerifiedAt >= idleProbeMs));
    if (shouldProbeTerminal) {
      const looksFrozen = (term: TerminalState | undefined): boolean => Boolean(
        term
        && !term.ready
        && (term.lines.length > 0 || term.promptEmpty !== null)
        && !term.lines.some(l => /\besc to cancel\b|Do you trust the contents of this project\?/i.test(l)),
      );
      const firstTerm = await runtime.hcom.readTerminal(latest.hcomName).catch(() => undefined);
      if (looksFrozen(firstTerm)) {
        await new Promise(resolve => setTimeout(resolve, this.options.workerFrozenRecheckMs ?? 800));
        const secondTerm = await runtime.hcom.readTerminal(latest.hcomName).catch(() => undefined);
        if (looksFrozen(secondTerm)) {
          return this.recycleFrozenWorker(
            projectId,
            runtime,
            latest,
            '터미널 입력 고착(ready=false) 감지',
            runtime.activeRequest?.requestId,
          );
        }
      } else if (firstTerm?.ready) {
        runtime.workerVerifiedReadyAt.set(latest.workerId, Date.now());
      }
    }
    return latest;
  }

  private async handleCodexToolCall(projectId: string, runtime: ProjectRuntime, params: Record<string, unknown>): Promise<ToolResult> {
    const tool = asNonEmptyString(params.tool);
    if (tool === 'list_workers') {
      await this.syncStatusesFromHcom(projectId, runtime);
      const workers = this.store.listWorkers(projectId).map(worker => ({
        workerId: worker.workerId,
        name: worker.name,
        tool: worker.aiEngine,
        status: worker.status,
        ...(worker.isDefault ? { isDefault: true } : {}),
        ...(worker.hcomName ? { hcomName: worker.hcomName } : {}),
        ...(worker.model ? { model: worker.model } : {}),
        ...(worker.reasoningEffort ? { effort: worker.reasoningEffort } : {}),
        ...(worker.permissionMode !== 'always-proceed' ? { permissionMode: worker.permissionMode } : {}),
        cwd: worker.cwd,
      }));
      return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(workers) }] };
    }

    if (tool === 'ask_user') {
      const active = runtime.activeRequest;
      const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? params.arguments as Record<string, unknown>
        : {};
      const question = asNonEmptyString(args.question);
      const options = Array.isArray(args.options)
        ? args.options.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(item => item.trim())
        : [];
      if (!active || !question) {
        return { success: false, contentItems: [{ type: 'inputText', text: '질문 내용(question)이 필요합니다.' }] };
      }
      if (active.delegations.length > 0 || active.delegatingWorkerIds.size > 0 || active.pendingQuestion) {
        return { success: false, contentItems: [{ type: 'inputText', text: '한 턴에는 위임 또는 사용자 질문 중 하나만 요청할 수 있습니다.' }] };
      }
      active.pendingQuestion = { question, options };
      return {
        success: true,
        contentItems: [{ type: 'inputText', text: '사용자에게 질문을 전달하고 답변을 대기합니다. 답변이 도착하면 같은 요청에서 이어집니다.' }],
      };
    }

    if (tool === 'delegate_work') {
      const active = runtime.activeRequest;
      const callId = asNonEmptyString(params.callId);
      const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? params.arguments as Record<string, unknown>
        : {};
      const workerId = asNonEmptyString(args.workerId);
      let task = asNonEmptyString(args.task);
      if (!active || !callId || !workerId || !task) {
        return { success: false, contentItems: [{ type: 'inputText', text: '유효하지 않은 위임 요청 인자입니다.' }] };
      }
      const currentRequestPrompt = this.store.getRequest(projectId, active.requestId)?.prompt ?? '';
      if (isFastRequestPrompt(currentRequestPrompt)) {
        return {
          success: false,
          contentItems: [{
            type: 'inputText',
            text: '거절됨: 현재 요청은 /fast 모드(이번 요청 1회 한정)이므로 워커에게 위임할 수 없습니다. 오케스트레이터가 직접 처리해 완료하세요.',
          }],
        };
      }
      if (active.pendingQuestion) {
        return { success: false, contentItems: [{ type: 'inputText', text: '한 턴에는 위임 또는 사용자 질문 중 하나만 요청할 수 있습니다.' }] };
      }
      if (active.delegatingWorkerIds.has(workerId) || active.delegations.some(d => d.worker.workerId === workerId)) {
        return { success: false, contentItems: [{ type: 'inputText', text: '한 턴에 같은 워커에게는 하나의 작업만 위임할 수 있습니다. 회신을 검수한 뒤 다음 라운드에서 재지시하세요.' }] };
      }
      const nextRound = active.round + 1;
      const maxRounds = this.options.maxDelegationRounds ?? 8;
      if (nextRound > maxRounds) {
        return { success: false, contentItems: [{ type: 'inputText', text: `최대 위임 라운드(${maxRounds}회)에 도달했습니다. 현재 결과로 정리하거나 ask_user로 사용자 판단을 요청하세요.` }] };
      }

      const worker = this.store.getWorker(projectId, workerId);
      if (!worker) {
        const foreign = this.store.findWorkerByIdGlobal(workerId);
        const reason = foreign
          ? `거절됨: 워커(${workerId})는 다른 프로젝트(${foreign.projectId}) 소속입니다.`
          : `거절됨: 현재 프로젝트에 워커(${workerId})가 없습니다.`;
        return { success: false, contentItems: [{ type: 'inputText', text: reason }] };
      }

      active.delegatingWorkerIds.add(workerId);
      try {
        if (!this.usesNativeAgyWorker(worker)) {
          const records = this.store.getRequest(projectId, active.requestId)?.attachments ?? [];
          task = (await this.attachments.turnInput(projectId, task, records)).text;
        }
        if (this.usesNativeAgyWorker(worker)) {
          let readyWorker: WorkerRecord;
          try {
            readyWorker = await this.startWorker(projectId, workerId);
          } catch (startErr) {
            const msg = startErr instanceof Error ? startErr.message : String(startErr);
            return {
              success: false,
              contentItems: [{ type: 'inputText', text: `워커(${worker.name}) 시작 실패: ${msg}. 오케스트레이터가 직접 처리하거나 다른 워커에 위임할 수 있습니다.` }],
            };
          }
          const reqEventId = this.nextNativeEventId();
          const workerLabel = readyWorker.hcomName ?? `agy-${workerId.slice(0, 6)}`;
          const target: Participant = {
            projectId,
            name: workerLabel,
            sessionId: readyWorker.conversationId ?? '',
            tool: readyWorker.aiEngine,
            status: readyWorker.status,
          };
          this.store.updateWorker(projectId, readyWorker.workerId, { status: 'working', lastError: null });
          this.emitEvent(projectId, 'worker.status', { workerId: readyWorker.workerId, status: 'working' });
          const delegation = this.store.createDelegation({
            projectId,
            requestId: active.requestId,
            workerId: readyWorker.workerId,
            round: nextRound,
            toolCallId: callId,
            requestEventId: reqEventId,
            prompt: task,
          });
          const receipt: Receipt = { eventId: reqEventId, deliveredTo: [workerLabel] };
          // delegate_work 즉시 네이티브 Antigravity 워커를 병렬 시작해 오케스트레이터 턴 종료를 기다리지 않게 한다.
          const nativeAgyPromise = this.runNativeAgyWorkerTurn(
            projectId,
            runtime,
            readyWorker,
            task,
            active.abortController.signal,
          );
          nativeAgyPromise.catch(() => {});
          active.delegations.push({
            delegation,
            worker: readyWorker,
            target,
            receipt,
            toolName: tool,
            nativeAgy: true,
            nativeAgyPromise,
          });
          this.emitEvent(projectId, 'request.worker_working', {
            requestId: active.requestId,
            round: nextRound,
            workerId: readyWorker.workerId,
            workerName: readyWorker.name,
            requestEventId: reqEventId,
          });
          return {
            success: true,
            contentItems: [{ type: 'inputText', text: `위임 완료 (${readyWorker.name}, ${nextRound}차, #${reqEventId})` }],
          };
        }

        let readyWorker: WorkerRecord;
        try {
          readyWorker = await this.ensureWorkerLiveForSend(projectId, runtime, worker);
        } catch (startErr) {
          const msg = startErr instanceof Error ? startErr.message : String(startErr);
          return {
            success: false,
            contentItems: [{ type: 'inputText', text: `워커(${worker.name}) 시작 실패: ${msg}. 오케스트레이터가 직접 처리하거나 다른 워커에 위임할 수 있습니다.` }],
          };
        }
        if (!readyWorker.hcomName) {
          return { success: false, contentItems: [{ type: 'inputText', text: '워커가 아직 hcom에 등록되지 않았습니다.' }] };
        }

        const target: Participant = {
          projectId,
          name: readyWorker.hcomName,
          sessionId: readyWorker.conversationId ?? '',
          tool: readyWorker.aiEngine,
          status: readyWorker.status,
        };
        this.store.updateWorker(projectId, readyWorker.workerId, { status: 'working', lastError: null });
        let receipt: Receipt;
        try {
          const sent = await this.sendTaskWithRetry(projectId, runtime, target, task);
          receipt = sent.receipt;
        } catch (sendError) {
          const msg = sendError instanceof Error ? sendError.message : String(sendError);
          this.store.updateWorker(projectId, readyWorker.workerId, { status: 'ready', lastError: msg });
          this.emitEvent(projectId, 'worker.status', { workerId: readyWorker.workerId, status: 'ready', lastError: msg });
          return { success: false, contentItems: [{ type: 'inputText', text: `워커 전달 실패: ${msg}` }] };
        }
        const delegation = this.store.createDelegation({
          projectId,
          requestId: active.requestId,
          workerId: readyWorker.workerId,
          round: nextRound,
          toolCallId: callId,
          requestEventId: receipt.eventId,
          prompt: task,
        });
        active.delegations.push({ delegation, worker: readyWorker, target, receipt, toolName: tool });
        this.emitEvent(projectId, 'request.worker_working', {
          requestId: active.requestId,
          round: nextRound,
          workerId: readyWorker.workerId,
          workerName: readyWorker.name,
          requestEventId: receipt.eventId,
        });
        return {
          success: true,
          contentItems: [{ type: 'inputText', text: `위임 완료 (${readyWorker.name}, ${nextRound}차, #${receipt.eventId})` }],
        };
      } finally {
        active.delegatingWorkerIds.delete(workerId);
      }
    }

    return { success: false, contentItems: [{ type: 'inputText', text: `지원하지 않는 도구입니다: ${String(params.tool)}` }] };
  }

  private async prepareWorkerLaunch(hcom: HcomClient, launch: WorkerLaunch, engine: AiEngine = 'agy'): Promise<void> {
    if (launch.readiness === 'needs_attention') {
      throw new Error(`워커 실행에 로컬 확인이 필요합니다 (${launch.name})`);
    }
    // Codex headless 워커는 launch.readiness === 'ready'면 즉시 통과하고,
    // Antigravity(agy) PTY 워커는 부팅 배너 출력 중 조기 메시지 주입(충돌)을 막기 위해 settleWorker로 프롬프트 준비(term.ready)를 확인한다.
    if (launch.readiness === 'ready' && engine !== 'agy') return;
    if (await hcom.settleWorker(launch.name, undefined, engine)) return;
    const active = (await hcom.listParticipants().catch(() => [])).find(item => item.name === launch.name);
    if (active && active.processBound && (active.status === 'listening' || active.status === 'active')) {
      if (active.status === 'listening') {
        const term = await hcom.readTerminal(launch.name).catch(() => undefined);
        if (term && !term.ready && (term.lines.length > 0 || term.promptEmpty !== null)) {
          throw new Error(`워커 터미널 입력 프롬프트 준비 실패 (${launch.name})`);
        }
      }
      return;
    }
    throw new Error(`워커 입력 준비 시간 초과 (${launch.name})`);
  }

  private async bindAfterReply(projectId: string, workerId: string, worker: WorkerRecord, runtime: ProjectRuntime): Promise<WorkerBinding> {
    const hcomName = worker.hcomName!;
    let current: WorkerBinding;
    try {
      current = await runtime.hcom.probeWorker(hcomName, worker.cwd);
    } catch {
      // 이미 회신이 도착한 뒤 워커가 일시 종료/유휴 전환된 경우에도 회신 결과를 버리지 않는다.
      return runtime.bindings.get(workerId) ?? {
        projectId,
        name: hcomName,
        sessionId: worker.conversationId ?? '',
        status: worker.status,
        tool: worker.aiEngine,
        directory: worker.cwd,
        hooksBound: true,
        processBound: true,
        evidence: 'hcom-managed-binding',
      };
    }
    if (worker.conversationId && current.sessionId !== worker.conversationId) {
      this.store.updateWorker(projectId, workerId, {
        status: 'needs_attention',
        lastError: '워커의 native 대화 ID가 저장된 ID와 달라졌습니다.',
      });
      throw new Error('워커의 native 대화 ID가 저장된 ID와 달라졌습니다.');
    }
    this.assertConversationUnowned(projectId, workerId, current.sessionId);
    runtime.bindings.set(workerId, current);
    this.store.updateWorker(projectId, workerId, { conversationId: current.sessionId, hcomName: current.name });
    return current;
  }

  private async waitForWorkerReply(
    projectId: string,
    runtime: ProjectRuntime,
    sender: Participant,
    target: Participant,
    requestEventId: number,
    signal?: AbortSignal,
    requestContext?: { requestId: string; workerId: string; workerName: string },
    onStallRecover?: () => Promise<{ sender: Participant; target: Participant; requestEventId: number } | null>,
  ): Promise<HcomEvent> {
    const timeoutMs = this.options.replyTimeoutMs ?? 180_000;
    const maxTotalMs = Math.max(timeoutMs * 4, timeoutMs);
    const approvalDebounceMs = this.options.approvalDebounceMs ?? 2500;
    const basePollMs = this.options.pollIntervalMs ?? 2500;
    const stallRecoveryMs = this.options.workerStallRecoveryMs ?? 25_000;
    const livenessIntervalMs = Math.min(10_000, Math.max(40, Math.floor(stallRecoveryMs / 2)));
    let curSender = sender;
    let curTarget = target;
    let curRequestEventId = requestEventId;
    const startedAt = Date.now();
    let attemptStartedAt = startedAt;
    const hardDeadline = startedAt + maxTotalMs;
    let deadline = startedAt + timeoutMs;
    let lastWorkerEventId = curRequestEventId;
    let lastActivityAt = startedAt;
    let workerEverActive = false;
    let recoveryAttempted = false;
    let lastTerminalLine: string | null = null;
    let terminalBaseline: string | null | undefined;
    const presentedApprovalKeys = new Set<string>();
    let lastLivenessNotice = '';
    let blockedSince: number | undefined;
    let nextLivenessCheckAt = startedAt + livenessIntervalMs;
    let nextActivitySyncAt = startedAt + 3_000;
    const autoApprovedKeys = new Set<string>();

    // 요청 전송 이전부터 이미 이전 승인 프롬프트에 막혀 있던 워커인지 초기 1회 확인
    let preExistingBlocked: { key: string; context: string; detail: string } | undefined;
    const currentParts = await runtime.hcom.listParticipants().catch(() => [] as ActiveParticipant[]);
    const currentPart = currentParts.find(p => p.name === curTarget.name);
    if (currentPart?.status === 'blocked') {
      const term = await runtime.hcom.readTerminal(curTarget.name).catch(() => undefined);
      const detail = term?.lines.map(l => l.trim()).filter(Boolean).slice(-8).join('\n') ?? '이전 명령 승인 대기 중';
      preExistingBlocked = { key: `pre:${curRequestEventId}`, context: 'pty:approval', detail };
    }

    while (Date.now() < deadline) {
      if (signal?.aborted) throw new RequestCancelledError();
      const request = requestContext && this.store.getRequest(projectId, requestContext.requestId);
      if (request?.status === 'needs_verification') throw new Error(request.error ?? '실행 결과를 확인해 주세요.');
      if (runtime.eventError) throw runtime.eventError;
      const found = runtime.events.find(event => isWorkerReply(event, projectId, curSender, curTarget, curRequestEventId));
      if (found) {
        if (requestContext) {
          const req = this.store.getRequest(projectId, requestContext.requestId);
          if (req?.status === 'waiting_approval' && req.pendingApproval?.workerId === requestContext.workerId) {
            this.store.updateRequest(projectId, requestContext.requestId, { status: 'worker_working', pendingApproval: null });
          }
        }
        return found;
      }

      // 워커에서 새 활동 이벤트가 들어오면 유휴 타임아웃을 연장한다(최대 hardDeadline 이내).
      const latestWorkerEv = runtime.events.findLast(
        event => event.id > lastWorkerEventId && event.instance === curTarget.name,
      );
      if (latestWorkerEv) {
        lastWorkerEventId = latestWorkerEv.id;
        lastActivityAt = Date.now();
        const evStatus = typeof latestWorkerEv.data.status === 'string' ? latestWorkerEv.data.status : '';
        const evAction = typeof latestWorkerEv.data.action === 'string' ? latestWorkerEv.data.action : '';
        // listening 외의 상태/도구 이벤트가 오면 워커가 요청을 받아 처리 중인 것으로 본다.
        if (
          evStatus === 'active' || evStatus === 'working' || evStatus === 'blocked'
          || (latestWorkerEv.type !== 'status' && latestWorkerEv.type !== 'life')
        ) {
          workerEverActive = true;
          lastLivenessNotice = '';
        }
        if (
          (latestWorkerEv.type === 'status' && (evStatus === 'stopped' || evStatus === 'inactive'))
          || (latestWorkerEv.type === 'life' && evAction === 'stopped')
        ) {
          if (requestContext) {
            this.store.updateWorker(projectId, requestContext.workerId, { status: 'stopped' });
          }
          throw new Error(`워커(${curTarget.name}) 프로세스가 종료되어 회신할 수 없습니다. 워커를 다시 시작한 뒤 재시도해 주세요.`);
        }
        deadline = Math.min(hardDeadline, Math.max(deadline, Date.now() + timeoutMs));
      }

      const status = runtime.events.findLast(event => event.id > curRequestEventId && event.type === 'status' && event.instance === curTarget.name);
      if (status && status.data.status !== 'blocked') {
        preExistingBlocked = undefined;
      }

      const activeBlock = status?.data.status === 'blocked'
        ? {
          key: `ev:${status.id}`,
          context: String(status.data.context ?? 'blocked'),
          detail: String(status.data.detail ?? ''),
        }
        : preExistingBlocked;

      if (activeBlock) {
        const { key: blockKey, context, detail } = activeBlock;
        const workerRec = requestContext ? this.store.getWorker(projectId, requestContext.workerId) : undefined;
        const canAutoApprove = workerRec?.permissionMode === 'always-proceed'
          && context === 'pty:approval'
          && Boolean(runtime.hcom.injectInput)
          && !autoApprovedKeys.has(blockKey);

        if (canAutoApprove && runtime.hcom.injectInput) {
          autoApprovedKeys.add(blockKey);
          preExistingBlocked = undefined;
          blockedSince = undefined;
          await runtime.hcom.injectInput(curTarget.name, '\r').catch(() => {});
          if (requestContext) {
            this.pushWorkerProgress(projectId, requestContext.workerId, {
              ts: new Date().toISOString(),
              source: 'worker',
              kind: 'approval',
              summary: '자동 진행 모드: 명령 승인 프롬프트 자동 통과',
              detail: detail.slice(0, 400),
            });
            this.pushRequestProgress(projectId, requestContext.requestId, {
              ts: new Date().toISOString(),
              source: 'worker',
              kind: 'approval',
              summary: `워커(${requestContext.workerName}) 자동 진행 모드 승인 통과`,
            });
          }
        } else if (!requestContext) {
          throw new Error(`워커가 대기 상태로 중단됐습니다 (${context}): ${detail}`);
        } else {
          blockedSince ??= Date.now();
          if (Date.now() - blockedSince >= approvalDebounceMs) {
            const req = this.store.getRequest(projectId, requestContext.requestId);
            if (req && ['worker_working', 'codex_running'].includes(req.status) && !presentedApprovalKeys.has(blockKey)) {
              presentedApprovalKeys.add(blockKey);
              const pendingApproval: PendingApprovalRecord = {
                approvalId: randomUUID(),
                workerId: requestContext.workerId,
                workerName: requestContext.workerName,
                hcomName: curTarget.name,
                context,
                detail,
                detectedAt: new Date().toISOString(),
              };
              this.store.updateRequest(projectId, requestContext.requestId, {
                status: 'waiting_approval',
                pendingApproval,
                error: null,
              });
              this.emitEvent(projectId, 'request.waiting_approval', {
                requestId: requestContext.requestId,
                ...pendingApproval,
              });
            }
          }
        }
      } else {
        blockedSince = undefined;
        if (requestContext) {
          const req = this.store.getRequest(projectId, requestContext.requestId);
          if (req?.status === 'waiting_approval' && req.pendingApproval?.workerId === requestContext.workerId) {
            this.store.updateRequest(projectId, requestContext.requestId, {
              status: 'worker_working',
              pendingApproval: null,
            });
          }
        }
      }

      const now = Date.now();
      // hcom 구조화 이벤트가 비는 구간에는 작업 중인 워커 터미널의 최신 진행 한 줄을 경량 동기화한다.
      if (requestContext && now >= nextActivitySyncAt && now - lastActivityAt >= 2_500 && !blockedSince) {
        nextActivitySyncAt = now + 3_000;
        const term = await runtime.hcom.readTerminal(curTarget.name).catch(() => undefined);
        if (term?.lines.some(l => /\besc to cancel\b/i.test(l))) {
          workerEverActive = true;
        }
        const line = term ? extractTerminalActivityLine(term.lines) : null;
        if (term && terminalBaseline === undefined) {
          terminalBaseline = line;
        } else if (line && line !== terminalBaseline) {
          workerEverActive = true;
        }
        if (line && line !== lastTerminalLine) {
          lastTerminalLine = line;
          lastActivityAt = Date.now();
          lastLivenessNotice = '';
          const actEntry: ProgressLogEntry = {
            ts: new Date().toISOString(),
            source: 'worker',
            workerId: requestContext.workerId,
            kind: 'terminal_activity',
            summary: line,
          };
          this.pushWorkerProgress(projectId, requestContext.workerId, actEntry);
          this.pushRequestProgress(projectId, requestContext.requestId, actEntry, true);
        }
      }

      // 주기적으로 워커 프로세스 생존 및 무활동 고착을 확인하고, listening 고착 시 1회 자동 재시작·재전송 복구를 수행한다.
      if (now >= nextLivenessCheckAt) {
        nextLivenessCheckAt = now + livenessIntervalMs;
        const liveParts = await runtime.hcom.listParticipants().catch(() => undefined);
        const livePart = liveParts?.find(p => p.name === curTarget.name);
        if (liveParts && !livePart) {
          const stopped = await runtime.hcom.getStoppedWorker(curTarget.name).catch(() => undefined);
          if (stopped) {
            if (requestContext) {
              this.store.updateWorker(projectId, requestContext.workerId, { status: 'stopped' });
            }
            throw new Error(`워커(${curTarget.name}) 프로세스가 종료되어 회신할 수 없습니다. 워커를 다시 시작한 뒤 재시도해 주세요.`);
          }
        } else if (livePart) {
          if (livePart.status === 'active') {
            workerEverActive = true;
          }
          if (
            !blockedSince
            && !workerEverActive
            && livePart.status === 'listening'
            && stallRecoveryMs < timeoutMs
            && now - attemptStartedAt >= stallRecoveryMs
            && now - lastActivityAt >= stallRecoveryMs
          ) {
            if (!recoveryAttempted && onStallRecover) {
              recoveryAttempted = true;
              const recovered = await onStallRecover().catch(() => null);
              if (recovered) {
                curSender = recovered.sender;
                curTarget = recovered.target;
                curRequestEventId = recovered.requestEventId;
                lastWorkerEventId = recovered.requestEventId;
                attemptStartedAt = Date.now();
                lastActivityAt = attemptStartedAt;
                lastTerminalLine = null;
                terminalBaseline = undefined;
                lastLivenessNotice = '';
                nextLivenessCheckAt = attemptStartedAt + livenessIntervalMs;
                deadline = Math.min(hardDeadline, Math.max(deadline, attemptStartedAt + timeoutMs));
                continue;
              }
              throw new WorkerTimeoutError(`워커(${curTarget.name})가 대기 상태(listening)에 고착되어 자동 재시작 복구에 실패했습니다.`);
            }
            if (recoveryAttempted) {
              throw new WorkerTimeoutError(`워커(${curTarget.name})가 자동 재시작 후에도 대기 상태(listening)에서 응답하지 않았습니다.`);
            }
          }
          if (requestContext && !blockedSince) {
            const idleSec = Math.floor((now - lastActivityAt) / 1000);
            let notice = '';
            if (!workerEverActive && livePart.status === 'listening' && now - attemptStartedAt >= 15_000) {
              notice = `워커(${requestContext.workerName})가 대기 상태(listening)에 머물러 있습니다 · 터미널 확인 권장`;
            } else if (idleSec >= 30) {
              notice = `워커(${requestContext.workerName}) 응답 지연 (${idleSec}초간 새 활동 없음 · 터미널 확인 권장)`;
            }
            if (notice && notice !== lastLivenessNotice) {
              lastLivenessNotice = notice;
              const liveEntry: ProgressLogEntry = {
                ts: new Date().toISOString(),
                source: 'worker',
                workerId: requestContext.workerId,
                kind: 'liveness',
                summary: notice,
              };
              this.pushWorkerProgress(projectId, requestContext.workerId, liveEntry);
              this.pushRequestProgress(projectId, requestContext.requestId, liveEntry, true);
            }
          }
        }
      }

      const waitBudget = Math.min(
        Math.max(10, deadline - Date.now()),
        blockedSince !== undefined ? Math.min(200, Math.max(20, approvalDebounceMs - (Date.now() - blockedSince))) : basePollMs,
      );
      await new Promise<void>(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          runtime.eventWaiters.delete(finish);
          signal?.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, waitBudget);
        runtime.eventWaiters.add(finish);
        signal?.addEventListener('abort', finish, { once: true });
      });
    }
    throw new WorkerTimeoutError('워커 결과 회신 시간 초과');
  }
}
