import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AttachmentRecord } from '../attachments/index.ts';
import { normalizePathKey } from '../projects/git.ts';

export type AiEngine = 'codex' | 'agy';
export type CodexSessionStatus = 'stopped' | 'starting' | 'ready' | 'running' | 'needs_attention' | 'disconnected' | 'error';
export type WorkerSessionStatus = 'stopped' | 'starting' | 'ready' | 'working' | 'needs_attention' | 'disconnected' | 'error';
export type WorkerPermissionMode = 'always-proceed' | 'ask' | 'read-only';
export type StoredCodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export interface OrchestratorEngineState {
  readonly sessionId: string | null;
  readonly hcomName: string | null;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  readonly serviceTier: string | null;
  readonly lastSeenRequestId?: string | null;
  readonly needsContextHandoff?: boolean;
}

export interface WorkerEngineState {
  readonly conversationId: string | null;
  readonly hcomName: string | null;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
}

export interface ProjectSectionRecord {
  readonly sectionId: string;
  readonly name: string;
  readonly collapsed: boolean;
  readonly sortOrder: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}
export type RequestMode = 'codex' | 'direct_worker';
export type RequestStatus =
  | 'accepted'
  | 'codex_running'
  | 'worker_working'
  | 'codex_reviewing'
  | 'waiting_user'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'interrupted'
  | 'needs_attention'
  | 'needs_verification';
export type DelegationStatus = 'sent' | 'replied' | 'reviewed' | 'failed' | 'timed_out' | 'cancelled' | 'needs_attention';

export interface UserReplyEntry {
  readonly replyKey: string;
  readonly question: string;
  readonly answer: string;
  readonly createdAt: string;
  readonly kind?: 'steer';
  readonly attachments?: AttachmentRecord[];
}

export interface PendingApprovalRecord {
  readonly approvalId?: string;
  readonly workerId: string;
  readonly workerName: string;
  readonly hcomName: string;
  readonly context: string;
  readonly detail: string;
  readonly detectedAt: string;
}

export interface ProgressLogEntry {
  readonly ts: string;
  readonly source: 'codex' | 'worker';
  readonly kind: string;
  readonly summary: string;
  readonly detail?: string;
  readonly eventId?: number;
  readonly workerId?: string;
}

export interface ProjectRecord {
  readonly projectId: string;
  readonly name: string;
  readonly rootPath: string;
  readonly gitCommonDir: string;
  readonly gitCommonDirKey: string;
  readonly hcomDir: string;
  readonly sectionId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CodexSessionRecord {
  readonly projectId: string;
  readonly cwd: string;
  readonly aiEngine: AiEngine;
  readonly threadId: string | null;
  readonly hcomName: string | null;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  readonly serviceTier: string | null;
  readonly sandboxMode: StoredCodexSandboxMode;
  readonly permissionConfirmationRequired?: boolean;
  readonly permissionPending?: boolean;
  readonly engineSessions: Partial<Record<AiEngine, OrchestratorEngineState>>;
  readonly status: CodexSessionStatus;
  readonly lastError: string | null;
  readonly updatedAt: string;
}

export interface WorkerRecord {
  readonly workerId: string;
  readonly projectId: string;
  readonly requestKey: string | null;
  readonly name: string;
  readonly isDefault: boolean;
  readonly cwd: string;
  readonly aiEngine: AiEngine;
  readonly hcomName: string | null;
  readonly conversationId: string | null;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  readonly permissionMode: WorkerPermissionMode;
  readonly permissionConfirmationRequired?: boolean;
  readonly permissionPending?: boolean;
  readonly engineSessions: Partial<Record<AiEngine, WorkerEngineState>>;
  readonly status: WorkerSessionStatus;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RequestFileChange {
  readonly path: string;
  readonly status: 'added' | 'modified' | 'deleted';
  readonly additions: number;
  readonly deletions: number;
}

export interface RequestRecord {
  readonly projectId: string;
  readonly requestId: string;
  readonly mode: RequestMode;
  readonly targetWorkerId: string | null;
  readonly prompt: string;
  readonly attachments?: AttachmentRecord[];
  readonly status: RequestStatus;
  readonly round: number;
  readonly codexTurnId: string | null;
  readonly reviewTurnId: string | null;
  readonly pendingQuestion: string | null;
  readonly pendingQuestionOptions: string[];
  readonly pendingApproval: PendingApprovalRecord | null;
  readonly userReplies: UserReplyEntry[];
  readonly progressSummary: ProgressLogEntry[];
  readonly fileChanges: RequestFileChange[];
  readonly finalText: string | null;
  readonly error: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DelegationRecord {
  readonly delegationId: string;
  readonly projectId: string;
  readonly requestId: string;
  readonly workerId: string;
  readonly round: number;
  readonly toolCallId: string;
  readonly requestEventId: number | null;
  readonly replyEventId: number | null;
  readonly prompt: string;
  readonly replyText: string | null;
  readonly summaryText: string | null;
  readonly reviewedAt: string | null;
  readonly status: DelegationStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface HcomCursorRecord {
  readonly projectId: string;
  readonly lastEventId: number;
  readonly dbResetRequired: boolean;
  readonly updatedAt: string;
}

export interface HandoffRecord {
  readonly projectId: string;
  readonly goal: string;
  readonly designDocs: string[];
  readonly branchStatus: string;
  readonly commitStatus: string;
  readonly testCommand: string | null;
  readonly testResult: string;
  readonly nextSteps: string;
  readonly lastWorkerReport: string | null;
  readonly lastCodexReview: string | null;
  readonly updatedAt: string;
}

export interface ProjectEventRecord {
  readonly seq: number;
  readonly projectId: string;
  readonly kind: string;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
}

export interface RegisterProjectInput {
  readonly projectId?: string;
  readonly name: string;
  readonly rootPath: string;
  readonly gitCommonDir: string;
  readonly gitCommonDirKey: string;
  readonly hcomDir: string;
  readonly branchStatus: string;
  readonly commitStatus: string;
  readonly defaultWorkerName?: string;
}

type Row = Record<string, unknown>;
const nowIso = () => new Date().toISOString();
const asString = (value: unknown): string => typeof value === 'string' ? value : '';
const asNullableString = (value: unknown): string | null => typeof value === 'string' ? value : null;
const asNumber = (value: unknown): number => typeof value === 'number' ? value : Number(value);
const asNullableNumber = (value: unknown): number | null => value === null || value === undefined ? null : asNumber(value);

function parseAiEngine(raw: unknown, fallback: AiEngine): AiEngine {
  return raw === 'codex' || raw === 'agy' ? raw : fallback;
}

function parseOrchestratorEngineSessions(raw: unknown): Partial<Record<AiEngine, OrchestratorEngineState>> {
  try {
    const parsed: unknown = JSON.parse(asString(raw) || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Partial<Record<AiEngine, OrchestratorEngineState>> = {};
    for (const key of ['codex', 'agy'] as const) {
      const entry = (parsed as Record<string, unknown>)[key];
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const obj = entry as Record<string, unknown>;
        out[key] = {
          sessionId: asNullableString(obj.sessionId),
          hcomName: asNullableString(obj.hcomName),
          model: asNullableString(obj.model),
          reasoningEffort: asNullableString(obj.reasoningEffort),
          serviceTier: asNullableString(obj.serviceTier),
          ...(obj.lastSeenRequestId !== undefined ? { lastSeenRequestId: asNullableString(obj.lastSeenRequestId) } : {}),
          ...(obj.needsContextHandoff === true ? { needsContextHandoff: true } : {}),
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function parseWorkerEngineSessions(raw: unknown): Partial<Record<AiEngine, WorkerEngineState>> {
  try {
    const parsed: unknown = JSON.parse(asString(raw) || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Partial<Record<AiEngine, WorkerEngineState>> = {};
    for (const key of ['codex', 'agy'] as const) {
      const entry = (parsed as Record<string, unknown>)[key];
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const obj = entry as Record<string, unknown>;
        out[key] = {
          conversationId: asNullableString(obj.conversationId),
          hcomName: asNullableString(obj.hcomName),
          model: asNullableString(obj.model),
          reasoningEffort: asNullableString(obj.reasoningEffort),
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function mapSection(row: Row): ProjectSectionRecord {
  return {
    sectionId: asString(row.section_id),
    name: asString(row.name),
    collapsed: asNumber(row.collapsed) === 1,
    sortOrder: row.sort_order === undefined || row.sort_order === null ? 0 : asNumber(row.sort_order),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapProject(row: Row): ProjectRecord {
  return {
    projectId: asString(row.project_id),
    name: asString(row.name),
    rootPath: asString(row.root_path),
    gitCommonDir: asString(row.git_common_dir_raw),
    gitCommonDirKey: asString(row.git_common_dir),
    hcomDir: asString(row.hcom_dir),
    sectionId: asNullableString(row.section_id),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapCodex(row: Row): CodexSessionRecord {
  const rawSandbox = asString(row.sandbox_mode);
  const sandboxMode: StoredCodexSandboxMode = rawSandbox === 'read-only' || rawSandbox === 'workspace-write' || rawSandbox === 'danger-full-access'
    ? rawSandbox
    : 'workspace-write';
  const aiEngine = parseAiEngine(row.ai_engine, 'codex');
  const threadId = asNullableString(row.thread_id);
  const hcomName = asNullableString(row.hcom_name);
  const model = asNullableString(row.model);
  const reasoningEffort = asNullableString(row.reasoning_effort);
  const serviceTier = asNullableString(row.service_tier);
  const engineSessions = parseOrchestratorEngineSessions(row.engine_sessions_json);
  if (!engineSessions[aiEngine]) {
    engineSessions[aiEngine] = { sessionId: threadId, hcomName, model, reasoningEffort, serviceTier };
  }
  return {
    projectId: asString(row.project_id),
    cwd: asString(row.cwd),
    aiEngine,
    threadId,
    hcomName,
    model,
    reasoningEffort,
    serviceTier,
    sandboxMode,
    permissionConfirmationRequired: row.permission_confirmation_required === 1,
    permissionPending: row.permission_pending === 1,
    engineSessions,
    status: asString(row.status) as CodexSessionStatus,
    lastError: asNullableString(row.last_error),
    updatedAt: asString(row.updated_at),
  };
}

function mapWorker(row: Row): WorkerRecord {
  const rawPerm = asString(row.permission_mode);
  const permissionMode: WorkerPermissionMode = rawPerm === 'ask' || rawPerm === 'read-only' || rawPerm === 'always-proceed'
    ? rawPerm
    : 'read-only';
  const aiEngine = parseAiEngine(row.ai_engine, 'agy');
  const hcomName = asNullableString(row.hcom_name);
  const conversationId = asNullableString(row.conversation_id);
  const model = asNullableString(row.model);
  const reasoningEffort = asNullableString(row.reasoning_effort);
  const engineSessions = parseWorkerEngineSessions(row.engine_sessions_json);
  if (!engineSessions[aiEngine]) {
    engineSessions[aiEngine] = { conversationId, hcomName, model, reasoningEffort };
  }
  return {
    workerId: asString(row.worker_id),
    projectId: asString(row.project_id),
    requestKey: asNullableString(row.request_key),
    name: asString(row.name),
    isDefault: asNumber(row.is_default) === 1,
    cwd: asString(row.cwd),
    aiEngine,
    hcomName,
    conversationId,
    model,
    reasoningEffort,
    permissionMode,
    permissionConfirmationRequired: row.permission_confirmation_required === 1,
    permissionPending: row.permission_pending === 1,
    engineSessions,
    status: asString(row.status) as WorkerSessionStatus,
    lastError: asNullableString(row.last_error),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function parseStringArray(raw: unknown): string[] {
  try {
    const parsed: unknown = JSON.parse(asString(raw) || '[]');
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function parseUserReplies(raw: unknown): UserReplyEntry[] {
  try {
    const parsed: unknown = JSON.parse(asString(raw) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .map(item => ({
        replyKey: asString(item.replyKey),
        question: asString(item.question),
        answer: asString(item.answer),
        createdAt: asString(item.createdAt),
        ...(item.kind === 'steer' ? { kind: 'steer' as const } : {}),
        ...(Array.isArray(item.attachments) ? { attachments: item.attachments as AttachmentRecord[] } : {}),
      }))
      .filter(item => item.replyKey.length > 0);
  } catch {
    return [];
  }
}

function parsePendingApproval(raw: unknown): PendingApprovalRecord | null {
  try {
    const text = asNullableString(raw);
    if (!text) return null;
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    return {
      ...(typeof obj.approvalId === 'string' ? { approvalId: obj.approvalId } : {}),
      workerId: asString(obj.workerId),
      workerName: asString(obj.workerName),
      hcomName: asString(obj.hcomName),
      context: asString(obj.context),
      detail: asString(obj.detail),
      detectedAt: asString(obj.detectedAt),
    };
  } catch {
    return null;
  }
}

function parseProgressSummary(raw: unknown): ProgressLogEntry[] {
  try {
    const parsed: unknown = JSON.parse(asString(raw) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .map(item => ({
        ts: asString(item.ts),
        source: item.source === 'worker' ? 'worker' as const : 'codex' as const,
        kind: asString(item.kind),
        summary: asString(item.summary),
        ...(typeof item.detail === 'string' ? { detail: item.detail } : {}),
      }))
      .filter(item => item.summary.length > 0);
  } catch {
    return [];
  }
}

function parseFileChanges(raw: unknown): RequestFileChange[] {
  try {
    const parsed: unknown = JSON.parse(asString(raw) || '[]');
    if (!Array.isArray(parsed)) return [];
    const out: RequestFileChange[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const path = asString(obj.path).trim();
      if (!path) continue;
      const st = obj.status === 'added' || obj.status === 'deleted' ? obj.status : 'modified';
      out.push({
        path,
        status: st,
        additions: Number.isFinite(Number(obj.additions)) ? Math.max(0, Math.floor(Number(obj.additions))) : 0,
        deletions: Number.isFinite(Number(obj.deletions)) ? Math.max(0, Math.floor(Number(obj.deletions))) : 0,
      });
    }
    return out;
  } catch {
    return [];
  }
}

function mapRequest(row: Row): RequestRecord {
  const rawMode = asString(row.mode);
  return {
    projectId: asString(row.project_id),
    requestId: asString(row.request_id),
    mode: rawMode === 'direct_worker' ? 'direct_worker' : 'codex',
    targetWorkerId: asNullableString(row.target_worker_id),
    prompt: asString(row.prompt),
    attachments: JSON.parse(asString(row.attachments_json) || '[]') as AttachmentRecord[],
    status: asString(row.status) as RequestStatus,
    round: row.round === undefined || row.round === null ? 0 : asNumber(row.round),
    codexTurnId: asNullableString(row.codex_turn_id),
    reviewTurnId: asNullableString(row.review_turn_id),
    pendingQuestion: asNullableString(row.pending_question),
    pendingQuestionOptions: parseStringArray(row.pending_question_options_json),
    pendingApproval: parsePendingApproval(row.pending_approval_json),
    userReplies: parseUserReplies(row.user_replies_json),
    progressSummary: parseProgressSummary(row.progress_summary_json),
    fileChanges: parseFileChanges(row.file_changes_json),
    finalText: asNullableString(row.final_text),
    error: asNullableString(row.error),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapDelegation(row: Row): DelegationRecord {
  return {
    delegationId: asString(row.delegation_id),
    projectId: asString(row.project_id),
    requestId: asString(row.request_id),
    workerId: asString(row.worker_id),
    round: row.round === undefined || row.round === null ? 1 : asNumber(row.round),
    toolCallId: asString(row.tool_call_id),
    requestEventId: asNullableNumber(row.request_event_id),
    replyEventId: asNullableNumber(row.reply_event_id),
    prompt: asString(row.prompt),
    replyText: asNullableString(row.reply_text),
    summaryText: asNullableString(row.summary_text),
    reviewedAt: asNullableString(row.reviewed_at),
    status: asString(row.status) as DelegationStatus,
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapHandoff(row: Row): HandoffRecord {
  let designDocs: string[] = [];
  try {
    const parsed: unknown = JSON.parse(asString(row.design_docs_json) || '[]');
    if (Array.isArray(parsed)) designDocs = parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    designDocs = [];
  }
  return {
    projectId: asString(row.project_id),
    goal: asString(row.goal) || '미설정',
    designDocs,
    branchStatus: asString(row.branch_status) || '확인 필요',
    commitStatus: asString(row.commit_status) || '커밋 없음',
    testCommand: asNullableString(row.test_command),
    testResult: asString(row.test_result) || '미실행',
    nextSteps: asString(row.next_steps) || '미설정',
    lastWorkerReport: asNullableString(row.last_worker_report),
    lastCodexReview: asNullableString(row.last_codex_review),
    updatedAt: asString(row.updated_at),
  };
}

function mapCursor(row: Row): HcomCursorRecord {
  return {
    projectId: asString(row.project_id),
    lastEventId: asNumber(row.last_event_id),
    dbResetRequired: asNumber(row.db_reset_required) === 1,
    updatedAt: asString(row.updated_at),
  };
}

function mapEvent(row: Row): ProjectEventRecord {
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(asString(row.payload_json) || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
  } catch {
    payload = {};
  }
  return {
    seq: asNumber(row.seq),
    projectId: asString(row.project_id),
    kind: asString(row.kind),
    payload,
    createdAt: asString(row.created_at),
  };
}

export class ProjectStore {
  private readonly db: DatabaseSync;
  readonly dbPath: string;
  private readonly maxProjectEvents: number;
  private readonly eventAppendCounts = new Map<string, number>();

  constructor(dbPath: string, options?: { maxProjectEvents?: number }) {
    this.dbPath = dbPath;
    this.maxProjectEvents = Math.max(1, options?.maxProjectEvents ?? 1_000);
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    if (dbPath !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL;');
    this.initSchema();
  }

  static projectHcomDir(dataDir: string, projectId: string): string {
    return join(dataDir, 'projects', projectId, 'hcom');
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS app_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        project_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL,
        git_common_dir TEXT NOT NULL UNIQUE,
        git_common_dir_raw TEXT NOT NULL,
        hcom_dir TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS codex_sessions (
        project_id TEXT PRIMARY KEY REFERENCES projects(project_id) ON DELETE CASCADE,
        cwd TEXT NOT NULL,
        thread_id TEXT UNIQUE,
        hcom_name TEXT,
        status TEXT NOT NULL,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workers (
        worker_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        request_key TEXT,
        name TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        cwd TEXT NOT NULL,
        hcom_name TEXT,
        conversation_id TEXT UNIQUE,
        status TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, request_key)
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_workers_default_per_project
        ON workers(project_id) WHERE is_default = 1;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_workers_hcom_name_per_project
        ON workers(project_id, hcom_name) WHERE hcom_name IS NOT NULL;

      CREATE TABLE IF NOT EXISTS requests (
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        codex_turn_id TEXT,
        review_turn_id TEXT,
        final_text TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, request_id)
      );

      CREATE TABLE IF NOT EXISTS delegations (
        delegation_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        worker_id TEXT NOT NULL REFERENCES workers(worker_id) ON DELETE CASCADE,
        tool_call_id TEXT NOT NULL,
        request_event_id INTEGER,
        reply_event_id INTEGER,
        prompt TEXT NOT NULL,
        reply_text TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hcom_cursors (
        project_id TEXT PRIMARY KEY REFERENCES projects(project_id) ON DELETE CASCADE,
        last_event_id INTEGER NOT NULL DEFAULT 0,
        db_reset_required INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS handoffs (
        project_id TEXT PRIMARY KEY REFERENCES projects(project_id) ON DELETE CASCADE,
        goal TEXT NOT NULL DEFAULT '미설정',
        design_docs_json TEXT NOT NULL DEFAULT '[]',
        branch_status TEXT NOT NULL DEFAULT '확인 필요',
        commit_status TEXT NOT NULL DEFAULT '커밋 없음',
        test_command TEXT,
        test_result TEXT NOT NULL DEFAULT '미실행',
        next_steps TEXT NOT NULL DEFAULT '미설정',
        last_worker_report TEXT,
        last_codex_review TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS project_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS project_sections (
        section_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        collapsed INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_project_events_project_seq
        ON project_events(project_id, seq);

      CREATE TABLE IF NOT EXISTS codex_thread_links (
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL,
        owned INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (project_id, thread_id)
      );
    `);

    // 이전 버전은 대화 ID만 보고 소유권을 추정했으므로 생성 증명이 있는 새 링크와 구분한다.
    this.ensureColumn('codex_thread_links', 'ownership_version', 'INTEGER NOT NULL DEFAULT 0');

    // 기존 DB 업그레이드 호환을 위한 컬럼 마이그레이션
    this.ensureColumn('projects', 'section_id', 'TEXT REFERENCES project_sections(section_id) ON DELETE SET NULL');

    this.ensureColumn('codex_sessions', 'ai_engine', "TEXT NOT NULL DEFAULT 'codex'");
    this.ensureColumn('codex_sessions', 'engine_sessions_json', "TEXT NOT NULL DEFAULT '{}'");
    this.ensureColumn('codex_sessions', 'model', 'TEXT');
    this.ensureColumn('codex_sessions', 'reasoning_effort', 'TEXT');
    this.ensureColumn('codex_sessions', 'service_tier', 'TEXT');
    this.ensureColumn('codex_sessions', 'sandbox_mode', "TEXT NOT NULL DEFAULT 'workspace-write'");
    const codexPermissionMigration = !(this.db.prepare('PRAGMA table_info(codex_sessions)').all() as Row[]).some(col => col.name === 'permission_confirmation_required');
    this.ensureColumn('codex_sessions', 'permission_confirmation_required', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('codex_sessions', 'permission_pending', 'INTEGER NOT NULL DEFAULT 0');
    if (codexPermissionMigration) this.db.exec("UPDATE codex_sessions SET permission_confirmation_required = 1 WHERE sandbox_mode = 'danger-full-access'");
    // 구버전 DB 호환을 위해 열은 유지하되 읽거나 요청에 사용하지 않는다.
    this.ensureColumn('codex_sessions', 'custom_instructions', "TEXT NOT NULL DEFAULT ''");

    this.ensureColumn('workers', 'ai_engine', "TEXT NOT NULL DEFAULT 'agy'");
    this.ensureColumn('workers', 'engine_sessions_json', "TEXT NOT NULL DEFAULT '{}'");
    this.ensureColumn('workers', 'model', 'TEXT');
    this.ensureColumn('workers', 'reasoning_effort', 'TEXT');
    this.ensureColumn('workers', 'permission_mode', "TEXT NOT NULL DEFAULT 'read-only'");
    const workerPermissionMigration = !(this.db.prepare('PRAGMA table_info(workers)').all() as Row[]).some(col => col.name === 'permission_confirmation_required');
    this.ensureColumn('workers', 'permission_confirmation_required', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('workers', 'permission_pending', 'INTEGER NOT NULL DEFAULT 0');
    if (workerPermissionMigration) this.db.exec("UPDATE workers SET permission_confirmation_required = 1 WHERE permission_mode = 'always-proceed'");

    this.ensureColumn('requests', 'mode', "TEXT NOT NULL DEFAULT 'codex'");
    this.ensureColumn('requests', 'target_worker_id', 'TEXT');
    this.ensureColumn('requests', 'round', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('requests', 'pending_question', 'TEXT');
    this.ensureColumn('requests', 'pending_question_options_json', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('requests', 'pending_approval_json', 'TEXT');
    this.ensureColumn('requests', 'user_replies_json', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('requests', 'progress_summary_json', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('requests', 'file_changes_json', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('requests', 'attachments_json', "TEXT NOT NULL DEFAULT '[]'");

    this.db.prepare(`
      UPDATE requests
      SET status = 'needs_verification', pending_approval_json = NULL, error = ?, updated_at = ?
      WHERE status = 'waiting_approval'
    `).run('이전 승인 연결이 종료됐습니다. 명령의 실행 여부를 먼저 확인해 주세요.', nowIso());

    this.ensureColumn('delegations', 'round', 'INTEGER NOT NULL DEFAULT 1');
    this.ensureColumn('delegations', 'summary_text', 'TEXT');
    this.ensureColumn('delegations', 'reviewed_at', 'TEXT');

    this.db.prepare(`
      UPDATE requests AS r SET status = 'needs_verification', pending_approval_json = NULL, error = ?, updated_at = ?
      WHERE r.status = 'accepted' OR (r.mode = 'direct_worker' AND r.status = 'worker_working')
        OR (r.status IN ('codex_running', 'codex_reviewing')
        AND NOT EXISTS (
          SELECT 1 FROM delegations d
          WHERE d.project_id = r.project_id AND d.request_id = r.request_id
            AND d.round = (
              SELECT MAX(latest.round) FROM delegations latest
              WHERE latest.project_id = r.project_id AND latest.request_id = r.request_id
            )
            AND d.reviewed_at IS NULL
            AND ((d.status = 'sent' AND d.request_event_id IS NOT NULL)
              OR (d.status = 'replied' AND d.reply_event_id IS NOT NULL))
        ))
    `).run('이전 실행이 종료됐습니다. 작업 결과를 확인한 뒤 계속해 주세요.', nowIso());

    this.db.exec(`
      UPDATE codex_sessions SET status = 'stopped' WHERE status IN ('running', 'starting');
      UPDATE workers AS w SET status = 'stopped'
      WHERE w.status IN ('working', 'starting')
        AND NOT EXISTS (
          SELECT 1 FROM delegations d
          JOIN requests r ON r.project_id = d.project_id AND r.request_id = d.request_id
          WHERE d.project_id = w.project_id AND d.worker_id = w.worker_id
            AND d.status = 'sent' AND r.status IN ('codex_running', 'codex_reviewing', 'worker_working')
        );
    `);

    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_delegations_project_reply_event
        ON delegations(project_id, reply_event_id) WHERE reply_event_id IS NOT NULL;
    `);

    // 이전 실행에서 비정상 종료되거나 종료된 요청에 매달린 잔류 위임 상태를 정리한다.
    this.db.exec(`
      UPDATE delegations
      SET status = 'cancelled'
      WHERE status IN ('sent', 'replied')
        AND NOT EXISTS (
          SELECT 1 FROM requests r
          WHERE r.project_id = delegations.project_id
            AND r.request_id = delegations.request_id
            AND r.status IN ('accepted', 'codex_running', 'worker_working', 'codex_reviewing', 'waiting_approval')
        );
    `);
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[];
    if (cols.some(col => asString(col.name) === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  registerProject(input: RegisterProjectInput): { project: ProjectRecord; codex: CodexSessionRecord; defaultWorker: WorkerRecord; handoff: HandoffRecord } {
    return this.transaction(() => {
      const existing = this.findProjectByCommonDir(input.gitCommonDirKey) ?? this.findProjectByRootPath(input.rootPath);
      if (existing) {
        throw new Error(`이미 같은 프로젝트 폴더가 등록되어 있습니다 (${existing.name}, projectId=${existing.projectId}).`);
      }
      const now = nowIso();
      const projectId = input.projectId ?? randomUUID();
      const workerId = randomUUID();
      const workerName = input.defaultWorkerName?.trim() || '기본 워커';

      this.db.prepare(`
        INSERT INTO projects (project_id, name, root_path, git_common_dir, git_common_dir_raw, hcom_dir, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(projectId, input.name, input.rootPath, input.gitCommonDirKey, input.gitCommonDir, input.hcomDir, now, now);

      this.db.prepare(`
        INSERT INTO codex_sessions (project_id, cwd, thread_id, hcom_name, sandbox_mode, status, last_error, updated_at)
        VALUES (?, ?, NULL, NULL, 'workspace-write', 'stopped', NULL, ?)
      `).run(projectId, input.rootPath, now);

      this.db.prepare(`
        INSERT INTO workers (worker_id, project_id, request_key, name, is_default, cwd, hcom_name, conversation_id, permission_mode, status, last_error, created_at, updated_at)
        VALUES (?, ?, NULL, ?, 1, ?, NULL, NULL, 'read-only', 'stopped', NULL, ?, ?)
      `).run(workerId, projectId, workerName, input.rootPath, now, now);

      this.db.prepare(`
        INSERT INTO hcom_cursors (project_id, last_event_id, db_reset_required, updated_at)
        VALUES (?, 0, 0, ?)
      `).run(projectId, now);

      this.db.prepare(`
        INSERT INTO handoffs (project_id, goal, design_docs_json, branch_status, commit_status, test_command, test_result, next_steps, last_worker_report, last_codex_review, updated_at)
        VALUES (?, '미설정', '[]', ?, ?, NULL, '미실행', '미설정', NULL, NULL, ?)
      `).run(projectId, input.branchStatus || '확인 필요', input.commitStatus || '커밋 없음', now);

      const project = this.getProject(projectId)!;
      const codex = this.getCodexSession(projectId)!;
      const defaultWorker = this.getWorker(projectId, workerId)!;
      const handoff = this.getHandoff(projectId)!;
      return { project, codex, defaultWorker, handoff };
    });
  }

  listSections(): ProjectSectionRecord[] {
    const rows = this.db.prepare('SELECT * FROM project_sections ORDER BY sort_order ASC, created_at ASC, section_id ASC').all() as Row[];
    return rows.map(mapSection);
  }

  getSection(sectionId: string): ProjectSectionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM project_sections WHERE section_id = ?').get(sectionId) as Row | undefined;
    return row ? mapSection(row) : undefined;
  }

  createSection(name: string): ProjectSectionRecord {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('섹션 이름이 필요합니다.');
    return this.transaction(() => {
      const sectionId = randomUUID();
      const now = nowIso();
      const maxRow = this.db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM project_sections').get() as Row | undefined;
      const sortOrder = (maxRow ? asNumber(maxRow.max_order) : -1) + 1;
      this.db.prepare(`
        INSERT INTO project_sections (section_id, name, collapsed, sort_order, created_at, updated_at)
        VALUES (?, ?, 0, ?, ?, ?)
      `).run(sectionId, trimmed, sortOrder, now, now);
      return this.getSection(sectionId)!;
    });
  }

  updateSection(
    sectionId: string,
    patch: Partial<{ name: string; collapsed: boolean; sortOrder: number }>,
  ): ProjectSectionRecord {
    return this.transaction(() => {
      const current = this.getSection(sectionId);
      if (!current) throw new Error(`섹션을 찾을 수 없습니다: ${sectionId}`);
      const nextName = patch.name !== undefined ? patch.name.trim() : current.name;
      if (!nextName) throw new Error('섹션 이름이 비어 있습니다.');
      const nextCollapsed = patch.collapsed !== undefined ? patch.collapsed : current.collapsed;
      const nextSortOrder = patch.sortOrder !== undefined ? patch.sortOrder : current.sortOrder;
      const now = nowIso();
      this.db.prepare(`
        UPDATE project_sections
        SET name = ?, collapsed = ?, sort_order = ?, updated_at = ?
        WHERE section_id = ?
      `).run(nextName, nextCollapsed ? 1 : 0, nextSortOrder, now, sectionId);
      return this.getSection(sectionId)!;
    });
  }

  deleteSection(sectionId: string): void {
    this.transaction(() => {
      const current = this.getSection(sectionId);
      if (!current) throw new Error(`섹션을 찾을 수 없습니다: ${sectionId}`);
      // 섹션 삭제 시 소속 프로젝트는 일반 목록으로 복귀하며 세션·기록은 보존한다.
      this.db.prepare('UPDATE projects SET section_id = NULL, updated_at = ? WHERE section_id = ?').run(nowIso(), sectionId);
      this.db.prepare('DELETE FROM project_sections WHERE section_id = ?').run(sectionId);
    });
  }

  setProjectSection(projectId: string, sectionId: string | null): ProjectRecord {
    return this.transaction(() => {
      const project = this.getProject(projectId);
      if (!project) throw new Error(`등록되지 않은 프로젝트입니다: ${projectId}`);
      if (sectionId !== null && !this.getSection(sectionId)) {
        throw new Error(`섹션을 찾을 수 없습니다: ${sectionId}`);
      }
      this.db.prepare('UPDATE projects SET section_id = ?, updated_at = ? WHERE project_id = ?').run(sectionId, nowIso(), projectId);
      return this.getProject(projectId)!;
    });
  }

  updateProject(
    projectId: string,
    patch: Partial<{
      name: string;
      rootPath: string;
      gitCommonDir: string;
      gitCommonDirRaw: string;
    }>,
  ): ProjectRecord {
    return this.transaction(() => {
      const current = this.getProject(projectId);
      if (!current) throw new Error(`등록되지 않은 프로젝트입니다: ${projectId}`);
      const nextName = patch.name !== undefined ? patch.name.trim() : current.name;
      if (!nextName) throw new Error('프로젝트 이름이 비어 있습니다.');

      const nextRootPath = patch.rootPath !== undefined ? patch.rootPath : current.rootPath;
      const nextGitCommonDir = patch.gitCommonDir !== undefined ? patch.gitCommonDir : current.gitCommonDirKey;
      const nextGitCommonDirRaw = patch.gitCommonDirRaw !== undefined ? patch.gitCommonDirRaw : current.gitCommonDir;

      if (patch.rootPath !== undefined) {
        const dupByCommon = nextGitCommonDir ? this.findProjectByCommonDir(nextGitCommonDir) : undefined;
        const dupByRoot = this.findProjectByRootPath(nextRootPath);
        const conflict = dupByCommon && dupByCommon.projectId !== projectId
          ? dupByCommon
          : (dupByRoot && dupByRoot.projectId !== projectId ? dupByRoot : undefined);
        if (conflict) {
          throw new Error(`이미 같은 프로젝트 폴더가 등록되어 있습니다 (${conflict.name}, projectId=${conflict.projectId}).`);
        }
      }

      const now = nowIso();
      this.db.prepare(`
        UPDATE projects
        SET name = ?, root_path = ?, git_common_dir = ?, git_common_dir_raw = ?, updated_at = ?
        WHERE project_id = ?
      `).run(nextName, nextRootPath, nextGitCommonDir, nextGitCommonDirRaw, now, projectId);

      if (nextRootPath !== current.rootPath && normalizePathKey(nextRootPath) !== normalizePathKey(current.rootPath)) {
        this.db.prepare(`
          UPDATE codex_sessions
          SET cwd = ?, status = 'stopped', last_error = NULL, updated_at = ?
          WHERE project_id = ?
        `).run(nextRootPath, now, projectId);

        this.db.prepare(`
          UPDATE workers
          SET cwd = ?, status = 'stopped', last_error = NULL, updated_at = ?
          WHERE project_id = ?
        `).run(nextRootPath, now, projectId);
      }

      return this.getProject(projectId)!;
    });
  }

  deleteProject(projectId: string): { deletedProjectId: string; nextSelectedProjectId: string | null } {
    return this.transaction(() => {
      const current = this.getProject(projectId);
      if (!current) throw new Error(`등록되지 않은 프로젝트입니다: ${projectId}`);
      this.db.prepare('DELETE FROM delegations WHERE project_id = ?').run(projectId);
      this.db.prepare('DELETE FROM requests WHERE project_id = ?').run(projectId);
      this.db.prepare('DELETE FROM workers WHERE project_id = ?').run(projectId);
      this.db.prepare('DELETE FROM codex_sessions WHERE project_id = ?').run(projectId);
      this.db.prepare('DELETE FROM hcom_cursors WHERE project_id = ?').run(projectId);
      this.db.prepare('DELETE FROM handoffs WHERE project_id = ?').run(projectId);
      this.db.prepare('DELETE FROM project_events WHERE project_id = ?').run(projectId);
      this.db.prepare('DELETE FROM app_state WHERE key = ?').run(`codex_title:${projectId}`);
      this.db.prepare('DELETE FROM projects WHERE project_id = ?').run(projectId);

      const selected = this.getSelectedProjectId();
      let nextSelectedProjectId = selected;
      if (selected === projectId) {
        const remaining = this.listProjects();
        nextSelectedProjectId = remaining[0]?.projectId ?? null;
        if (nextSelectedProjectId) {
          this.db.prepare(`
            INSERT INTO app_state (key, value) VALUES ('selected_project_id', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
          `).run(nextSelectedProjectId);
        } else {
          this.db.prepare("DELETE FROM app_state WHERE key = 'selected_project_id'").run();
        }
      }
      return { deletedProjectId: projectId, nextSelectedProjectId };
    });
  }

  resetCodexSessionThread(projectId: string): CodexSessionRecord {
    return this.transaction(() => {
      const current = this.getCodexSession(projectId);
      if (!current) throw new Error(`등록되지 않은 프로젝트입니다: ${projectId}`);
      const engineSessions: Partial<Record<AiEngine, OrchestratorEngineState>> = { ...current.engineSessions };
      const curEngineState = engineSessions[current.aiEngine];
      engineSessions[current.aiEngine] = {
        sessionId: null,
        hcomName: null,
        model: curEngineState?.model ?? current.model,
        reasoningEffort: curEngineState?.reasoningEffort ?? current.reasoningEffort,
        serviceTier: curEngineState?.serviceTier ?? current.serviceTier,
        lastSeenRequestId: null,
        needsContextHandoff: false,
      };
      const now = nowIso();
      this.db.prepare(`
        UPDATE codex_sessions
        SET thread_id = NULL, hcom_name = NULL, engine_sessions_json = ?, status = 'stopped', last_error = NULL, updated_at = ?
        WHERE project_id = ?
      `).run(JSON.stringify(engineSessions), now, projectId);
      return this.getCodexSession(projectId)!;
    });
  }

  listProjects(): ProjectRecord[] {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY created_at ASC, project_id ASC').all() as Row[];
    return rows.map(mapProject);
  }

  getProject(projectId: string): ProjectRecord | undefined {
    const row = this.db.prepare('SELECT * FROM projects WHERE project_id = ?').get(projectId) as Row | undefined;
    return row ? mapProject(row) : undefined;
  }

  findProjectByCommonDir(gitCommonDirKey: string): ProjectRecord | undefined {
    const row = this.db.prepare('SELECT * FROM projects WHERE git_common_dir = ?').get(gitCommonDirKey) as Row | undefined;
    return row ? mapProject(row) : undefined;
  }

  findProjectByRootPath(rootPath: string): ProjectRecord | undefined {
    const normalized = rootPath.replace(/[\\/]+$/, '').toLowerCase();
    return this.listProjects().find(project => project.rootPath.replace(/[\\/]+$/, '').toLowerCase() === normalized);
  }

  getSelectedProjectId(): string | null {
    const row = this.db.prepare("SELECT value FROM app_state WHERE key = 'selected_project_id'").get() as Row | undefined;
    return row ? asString(row.value) : null;
  }

  /** 저장된 앱 언어를 반환한다. 값이 없거나 유효하지 않으면 기본값('ko')을 반환한다. */
  getAppLanguage(): 'ko' | 'en' {
    const row = this.db.prepare("SELECT value FROM app_state WHERE key = 'language'").get() as Row | undefined;
    return row?.value === 'en' ? 'en' : 'ko';
  }

  getMessageDelivery(): 'queue' | 'steer' {
    const row = this.db.prepare("SELECT value FROM app_state WHERE key = 'message_delivery'").get() as Row | undefined;
    return row?.value === 'steer' ? 'steer' : 'queue';
  }

  setMessageDelivery(delivery: 'queue' | 'steer'): void {
    if (delivery !== 'queue' && delivery !== 'steer') throw new Error('지원하지 않는 메시지 전송 방식입니다.');
    this.db.prepare(`
      INSERT INTO app_state (key, value) VALUES ('message_delivery', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(delivery);
  }

  /** 앱 언어를 검증해 app_state 테이블에 저장한다. */
  setAppLanguage(language: 'ko' | 'en'): void {
    if (language !== 'ko' && language !== 'en') {
      throw new Error(`지원하지 않는 앱 언어입니다: ${String(language)}`);
    }
    this.db.prepare(`
      INSERT INTO app_state (key, value) VALUES ('language', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(language);
  }

  selectProject(projectId: string): ProjectRecord {
    const project = this.getProject(projectId);
    if (!project) throw new Error(`등록되지 않은 프로젝트입니다: ${projectId}`);
    this.db.prepare(`
      INSERT INTO app_state (key, value) VALUES ('selected_project_id', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(projectId);
    return project;
  }

  getCodexSession(projectId: string): CodexSessionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM codex_sessions WHERE project_id = ?').get(projectId) as Row | undefined;
    return row ? mapCodex(row) : undefined;
  }

  findCodexByThreadId(threadId: string): CodexSessionRecord | undefined {
    const row = this.db.prepare(`SELECT * FROM codex_sessions s WHERE thread_id = ?
      OR EXISTS (SELECT 1 FROM json_each(s.engine_sessions_json) e WHERE json_extract(e.value, '$.sessionId') = ?)
      OR EXISTS (SELECT 1 FROM codex_thread_links l WHERE l.project_id = s.project_id AND l.thread_id = ?)`)
      .get(threadId, threadId, threadId) as Row | undefined;
    return row ? mapCodex(row) : undefined;
  }

  updateCodexSession(
    projectId: string,
    patch: Partial<{
      cwd: string;
      aiEngine: AiEngine;
      threadId: string | null;
      hcomName: string | null;
      model: string | null;
      reasoningEffort: string | null;
      serviceTier: string | null;
      sandboxMode: StoredCodexSandboxMode;
      permissionPending: boolean;
      lastSeenRequestId: string | null;
      needsContextHandoff: boolean;
      outgoingLastSeenRequestId: string | null;
      status: CodexSessionStatus;
      lastError: string | null;
    }>,
  ): CodexSessionRecord {
    return this.transaction(() => {
      const current = this.getCodexSession(projectId);
      if (!current) throw new Error(`프로젝트 Codex 세션이 없습니다: ${projectId}`);

      const engineSessions: Partial<Record<AiEngine, OrchestratorEngineState>> = { ...current.engineSessions };
      const prevCurrentMeta = engineSessions[current.aiEngine];
      const outgoingLastSeen = patch.outgoingLastSeenRequestId !== undefined
        ? patch.outgoingLastSeenRequestId
        : (prevCurrentMeta?.lastSeenRequestId ?? null);
      // 현재 활성 엔진의 최신 상태를 맵에 보관한다.
      engineSessions[current.aiEngine] = {
        sessionId: current.threadId,
        hcomName: current.hcomName,
        model: current.model,
        reasoningEffort: current.reasoningEffort,
        serviceTier: current.serviceTier,
        ...(outgoingLastSeen ? { lastSeenRequestId: outgoingLastSeen } : {}),
        ...(prevCurrentMeta?.needsContextHandoff ? { needsContextHandoff: true } : {}),
      };

      const targetEngine = patch.aiEngine ?? current.aiEngine;
      const engineChanged = targetEngine !== current.aiEngine;
      const restored = engineChanged
        ? (engineSessions[targetEngine] ?? { sessionId: null, hcomName: null, model: null, reasoningEffort: null, serviceTier: null })
        : undefined;

      const nextThreadId = patch.threadId !== undefined
        ? patch.threadId
        : (engineChanged ? restored!.sessionId : current.threadId);
      if (nextThreadId) {
        const owner = this.findCodexByThreadId(nextThreadId);
        if (owner && owner.projectId !== projectId) {
          throw new Error(`다른 프로젝트(${owner.projectId})에 귀속된 오케스트레이터 세션 ID는 재사용할 수 없습니다.`);
        }
      }

      const nextHcomName = patch.hcomName !== undefined
        ? patch.hcomName
        : (engineChanged ? restored!.hcomName : current.hcomName);
      const nextModel = patch.model !== undefined
        ? patch.model
        : (engineChanged ? restored!.model : current.model);
      const nextEffort = patch.reasoningEffort !== undefined
        ? patch.reasoningEffort
        : (engineChanged ? restored!.reasoningEffort : current.reasoningEffort);
      const nextServiceTier = patch.serviceTier !== undefined
        ? patch.serviceTier
        : (engineChanged ? (targetEngine === 'codex' ? restored!.serviceTier : null) : current.serviceTier);
      const baseTargetMeta = engineChanged ? restored : engineSessions[targetEngine];
      const nextLastSeen = patch.lastSeenRequestId !== undefined
        ? patch.lastSeenRequestId
        : (baseTargetMeta?.lastSeenRequestId ?? null);
      const nextNeedsHandoff = patch.needsContextHandoff !== undefined
        ? patch.needsContextHandoff
        : Boolean(baseTargetMeta?.needsContextHandoff);

      engineSessions[targetEngine] = {
        sessionId: nextThreadId,
        hcomName: nextHcomName,
        model: nextModel,
        reasoningEffort: nextEffort,
        serviceTier: nextServiceTier,
        ...(nextLastSeen ? { lastSeenRequestId: nextLastSeen } : {}),
        ...(nextNeedsHandoff ? { needsContextHandoff: true } : {}),
      };

      const next: CodexSessionRecord = {
        projectId,
        cwd: patch.cwd !== undefined ? patch.cwd : current.cwd,
        aiEngine: targetEngine,
        threadId: nextThreadId,
        hcomName: nextHcomName,
        model: nextModel,
        reasoningEffort: nextEffort,
        serviceTier: nextServiceTier,
        sandboxMode: patch.sandboxMode !== undefined ? patch.sandboxMode : current.sandboxMode,
        permissionConfirmationRequired: patch.sandboxMode !== undefined ? false : current.permissionConfirmationRequired,
        permissionPending: patch.permissionPending ?? current.permissionPending,
        engineSessions,
        status: patch.status !== undefined ? patch.status : (engineChanged ? 'stopped' : current.status),
        lastError: patch.lastError !== undefined ? patch.lastError : (engineChanged ? null : current.lastError),
        updatedAt: nowIso(),
      };
      this.db.prepare(`
        UPDATE codex_sessions
        SET cwd = ?, ai_engine = ?, thread_id = ?, hcom_name = ?, model = ?, reasoning_effort = ?, service_tier = ?, sandbox_mode = ?, permission_confirmation_required = ?, permission_pending = ?, engine_sessions_json = ?, status = ?, last_error = ?, updated_at = ?
        WHERE project_id = ?
      `).run(
        next.cwd,
        next.aiEngine,
        next.threadId,
        next.hcomName,
        next.model,
        next.reasoningEffort,
        next.serviceTier,
        next.sandboxMode,
        next.permissionConfirmationRequired ? 1 : 0,
        next.permissionPending ? 1 : 0,
        JSON.stringify(next.engineSessions),
        next.status,
        next.lastError,
        next.updatedAt,
        projectId,
      );
      return next;
    });
  }

  listWorkers(projectId: string): WorkerRecord[] {
    const rows = this.db.prepare('SELECT * FROM workers WHERE project_id = ? ORDER BY is_default DESC, created_at ASC, worker_id ASC').all(projectId) as Row[];
    return rows.map(mapWorker);
  }

  getDefaultWorker(projectId: string): WorkerRecord | undefined {
    const row = this.db.prepare('SELECT * FROM workers WHERE project_id = ? AND is_default = 1').get(projectId) as Row | undefined;
    return row ? mapWorker(row) : undefined;
  }

  getWorker(projectId: string, workerId: string): WorkerRecord | undefined {
    const row = this.db.prepare('SELECT * FROM workers WHERE project_id = ? AND worker_id = ?').get(projectId, workerId) as Row | undefined;
    return row ? mapWorker(row) : undefined;
  }

  findWorkerByIdGlobal(workerId: string): WorkerRecord | undefined {
    const row = this.db.prepare('SELECT * FROM workers WHERE worker_id = ?').get(workerId) as Row | undefined;
    return row ? mapWorker(row) : undefined;
  }

  findWorkerByConversationId(conversationId: string): WorkerRecord | undefined {
    const row = this.db.prepare(`
      SELECT * FROM workers w WHERE w.conversation_id = ?
      OR EXISTS (
        SELECT 1 FROM json_each(w.engine_sessions_json) e
        WHERE json_extract(e.value, '$.conversationId') = ?
      )
      ORDER BY (w.conversation_id IS ?) DESC LIMIT 1
    `).get(conversationId, conversationId, conversationId) as Row | undefined;
    return row ? mapWorker(row) : undefined;
  }

  findWorkerByHcomName(projectId: string, hcomName: string): WorkerRecord | undefined {
    const row = this.db.prepare('SELECT * FROM workers WHERE project_id = ? AND hcom_name = ?').get(projectId, hcomName) as Row | undefined;
    return row ? mapWorker(row) : undefined;
  }

  createAdditionalWorker(input: {
    projectId: string;
    name: string;
    requestKey: string;
    cwd: string;
    aiEngine?: AiEngine;
    model?: string | null;
    reasoningEffort?: string | null;
    permissionMode?: WorkerPermissionMode;
  }): { worker: WorkerRecord; created: boolean } {
    if (!input.name.trim()) throw new Error('워커 이름이 필요합니다.');
    if (!input.requestKey.trim()) throw new Error('워커 추가 요청 식별자(requestKey)가 필요합니다.');
    return this.transaction(() => {
      if (!this.getProject(input.projectId)) throw new Error(`등록되지 않은 프로젝트입니다: ${input.projectId}`);
      const existing = this.db.prepare('SELECT * FROM workers WHERE project_id = ? AND request_key = ?').get(input.projectId, input.requestKey) as Row | undefined;
      if (existing) return { worker: mapWorker(existing), created: false };
      const workerId = randomUUID();
      const now = nowIso();
      const aiEngine: AiEngine = input.aiEngine === 'codex' ? 'codex' : 'agy';
      const initialEngineSessions = JSON.stringify({
        [aiEngine]: {
          conversationId: null,
          hcomName: null,
          model: input.model ?? null,
          reasoningEffort: input.reasoningEffort ?? null,
        },
      });
      this.db.prepare(`
        INSERT INTO workers (worker_id, project_id, request_key, name, is_default, cwd, ai_engine, hcom_name, conversation_id, model, reasoning_effort, permission_mode, engine_sessions_json, status, last_error, created_at, updated_at)
        VALUES (?, ?, ?, ?, 0, ?, ?, NULL, NULL, ?, ?, ?, ?, 'stopped', NULL, ?, ?)
      `).run(
        workerId,
        input.projectId,
        input.requestKey,
        input.name.trim(),
        input.cwd,
        aiEngine,
        input.model ?? null,
        input.reasoningEffort ?? null,
        input.permissionMode ?? 'read-only',
        initialEngineSessions,
        now,
        now,
      );
      return { worker: this.getWorker(input.projectId, workerId)!, created: true };
    });
  }

  updateWorker(
    projectId: string,
    workerId: string,
    patch: Partial<{
      name: string;
      cwd: string;
      aiEngine: AiEngine;
      hcomName: string | null;
      conversationId: string | null;
      model: string | null;
      reasoningEffort: string | null;
      permissionMode: WorkerPermissionMode;
      permissionPending: boolean;
      status: WorkerSessionStatus;
      lastError: string | null;
    }>,
  ): WorkerRecord {
    return this.transaction(() => {
      const current = this.getWorker(projectId, workerId);
      if (!current) {
        const foreign = this.findWorkerByIdGlobal(workerId);
        if (foreign) throw new Error(`다른 프로젝트(${foreign.projectId}) 소속 워커입니다.`);
        throw new Error(`워커를 찾을 수 없습니다: ${workerId}`);
      }

      const engineSessions: Partial<Record<AiEngine, WorkerEngineState>> = { ...current.engineSessions };
      engineSessions[current.aiEngine] = {
        conversationId: current.conversationId,
        hcomName: current.hcomName,
        model: current.model,
        reasoningEffort: current.reasoningEffort,
      };

      const targetEngine = patch.aiEngine ?? current.aiEngine;
      const engineChanged = targetEngine !== current.aiEngine;
      const restored = engineChanged
        ? (engineSessions[targetEngine] ?? { conversationId: null, hcomName: null, model: null, reasoningEffort: null })
        : undefined;

      const nextConvId = patch.conversationId !== undefined
        ? patch.conversationId
        : (engineChanged ? restored!.conversationId : current.conversationId);
      if (nextConvId) {
        const owner = this.findWorkerByConversationId(nextConvId);
        if (owner && (owner.projectId !== projectId || owner.workerId !== workerId)) {
          throw new Error(`다른 워커(${owner.projectId}/${owner.workerId})에 귀속된 대화 ID는 재사용할 수 없습니다.`);
        }
      }

      const nextHcomName = patch.hcomName !== undefined
        ? patch.hcomName
        : (engineChanged ? restored!.hcomName : current.hcomName);
      const nextModel = patch.model !== undefined
        ? patch.model
        : (engineChanged ? restored!.model : current.model);
      const nextEffort = patch.reasoningEffort !== undefined
        ? patch.reasoningEffort
        : (engineChanged ? restored!.reasoningEffort : current.reasoningEffort);

      engineSessions[targetEngine] = {
        conversationId: nextConvId,
        hcomName: nextHcomName,
        model: nextModel,
        reasoningEffort: nextEffort,
      };

      const next: WorkerRecord = {
        ...current,
        name: patch.name !== undefined ? patch.name : current.name,
        cwd: patch.cwd !== undefined ? patch.cwd : current.cwd,
        aiEngine: targetEngine,
        hcomName: nextHcomName,
        conversationId: nextConvId,
        model: nextModel,
        reasoningEffort: nextEffort,
        permissionMode: patch.permissionMode !== undefined ? patch.permissionMode : current.permissionMode,
        permissionConfirmationRequired: patch.permissionMode !== undefined ? false : current.permissionConfirmationRequired,
        permissionPending: patch.permissionPending ?? current.permissionPending,
        engineSessions,
        status: patch.status !== undefined ? patch.status : (engineChanged ? 'stopped' : current.status),
        lastError: patch.lastError !== undefined ? patch.lastError : (engineChanged ? null : current.lastError),
        updatedAt: nowIso(),
      };
      this.db.prepare(`
        UPDATE workers
        SET name = ?, cwd = ?, ai_engine = ?, hcom_name = ?, conversation_id = ?, model = ?, reasoning_effort = ?, permission_mode = ?, permission_confirmation_required = ?, permission_pending = ?, engine_sessions_json = ?, status = ?, last_error = ?, updated_at = ?
        WHERE project_id = ? AND worker_id = ?
      `).run(
        next.name,
        next.cwd,
        next.aiEngine,
        next.hcomName,
        next.conversationId,
        next.model,
        next.reasoningEffort,
        next.permissionMode,
        next.permissionConfirmationRequired ? 1 : 0,
        next.permissionPending ? 1 : 0,
        JSON.stringify(next.engineSessions),
        next.status,
        next.lastError,
        next.updatedAt,
        projectId,
        workerId,
      );
      return next;
    });
  }

  acceptRequest(input: {
    projectId: string;
    requestId: string;
    prompt: string;
    attachments?: readonly AttachmentRecord[];
    mode?: RequestMode;
    targetWorkerId?: string | null;
  }): { request: RequestRecord; created: boolean } {
    if (!input.requestId.trim()) throw new Error('요청 ID(requestId)가 필요합니다.');
    if (!input.prompt.trim() && !input.attachments?.length) throw new Error('요청 내용이 비어 있습니다.');
    return this.transaction(() => {
      if (!this.getProject(input.projectId)) throw new Error(`등록되지 않은 프로젝트입니다: ${input.projectId}`);
      const existing = this.db.prepare('SELECT * FROM requests WHERE project_id = ? AND request_id = ?').get(input.projectId, input.requestId) as Row | undefined;
      if (existing) return { request: mapRequest(existing), created: false };
      const now = nowIso();
      this.db.prepare(`
        INSERT INTO requests (
          project_id, request_id, mode, target_worker_id, prompt, status, round,
          codex_turn_id, review_turn_id, pending_question, pending_question_options_json,
          user_replies_json, final_text, error, created_at, updated_at, attachments_json
        )
        VALUES (?, ?, ?, ?, ?, 'accepted', 0, NULL, NULL, NULL, '[]', '[]', NULL, NULL, ?, ?, ?)
      `).run(input.projectId, input.requestId, input.mode ?? 'codex', input.targetWorkerId ?? null, input.prompt, now, now, JSON.stringify(input.attachments ?? []));
      return { request: this.getRequest(input.projectId, input.requestId)!, created: true };
    });
  }

  getRequest(projectId: string, requestId: string): RequestRecord | undefined {
    const row = this.db.prepare('SELECT * FROM requests WHERE project_id = ? AND request_id = ?').get(projectId, requestId) as Row | undefined;
    return row ? mapRequest(row) : undefined;
  }

  isAttachmentReferenced(projectId: string, attachmentId: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM requests, json_each(requests.attachments_json) AS attachment
      WHERE requests.project_id = ? AND json_extract(attachment.value, '$.id') = ?
      UNION ALL
      SELECT 1 FROM requests, json_each(requests.user_replies_json) AS reply,
        json_each(reply.value, '$.attachments') AS attachment
      WHERE requests.project_id = ? AND json_extract(attachment.value, '$.id') = ? LIMIT 1
    `).get(projectId, attachmentId, projectId, attachmentId));
  }

  listRequests(projectId: string): RequestRecord[] {
    const rows = this.db.prepare('SELECT * FROM requests WHERE project_id = ? ORDER BY created_at ASC, request_id ASC').all(projectId) as Row[];
    return rows.map(mapRequest);
  }

  listRequestsPage(
    projectId: string,
    options: { limit?: number; beforeCreatedAt?: string; beforeRequestId?: string } = {},
  ): { requests: RequestRecord[]; hasMore: boolean; total: number } {
    const totalRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM requests WHERE project_id = ?').get(projectId) as Row | undefined;
    const total = totalRow ? asNumber(totalRow.cnt) : 0;
    const rawLimit = options.limit ?? 30;
    const limit = Math.max(1, Math.min(200, Math.floor(rawLimit)));

    let rows: Row[];
    if (options.beforeCreatedAt) {
      const beforeReqId = options.beforeRequestId ?? '';
      rows = this.db.prepare(`
        SELECT * FROM requests
        WHERE project_id = ?
          AND (created_at < ? OR (created_at = ? AND request_id < ?))
        ORDER BY created_at DESC, request_id DESC
        LIMIT ?
      `).all(projectId, options.beforeCreatedAt, options.beforeCreatedAt, beforeReqId, limit + 1) as Row[];
    } else {
      rows = this.db.prepare(`
        SELECT * FROM requests
        WHERE project_id = ?
        ORDER BY created_at DESC, request_id DESC
        LIMIT ?
      `).all(projectId, limit + 1) as Row[];
    }

    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    slice.reverse();
    return {
      requests: slice.map(mapRequest),
      hasMore,
      total,
    };
  }

  listDelegationsForRequests(projectId: string, requestIds: readonly string[]): DelegationRecord[] {
    if (requestIds.length === 0) return [];
    const placeholders = requestIds.map(() => '?').join(', ');
    const rows = this.db.prepare(`
      SELECT * FROM delegations
      WHERE project_id = ? AND request_id IN (${placeholders})
      ORDER BY created_at ASC
    `).all(projectId, ...requestIds) as Row[];
    return rows.map(mapDelegation);
  }

  getLatestEventSeq(projectId: string): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM project_events WHERE project_id = ?').get(projectId) as Row | undefined;
    return row ? asNumber(row.max_seq) : 0;
  }

  updateRequest(
    projectId: string,
    requestId: string,
    patch: Partial<{
      status: RequestStatus;
      round: number;
      codexTurnId: string | null;
      reviewTurnId: string | null;
      pendingQuestion: string | null;
      pendingQuestionOptions: string[];
      pendingApproval: PendingApprovalRecord | null;
      userReplies: UserReplyEntry[];
      progressSummary: ProgressLogEntry[];
      fileChanges: RequestFileChange[];
      finalText: string | null;
      error: string | null;
    }>,
  ): RequestRecord {
    return this.transaction(() => {
      const current = this.getRequest(projectId, requestId);
      if (!current) throw new Error(`요청을 찾을 수 없습니다: ${projectId}/${requestId}`);
      const next: RequestRecord = {
        ...current,
        status: patch.status !== undefined ? patch.status : current.status,
        round: patch.round !== undefined ? patch.round : current.round,
        codexTurnId: patch.codexTurnId !== undefined ? patch.codexTurnId : current.codexTurnId,
        reviewTurnId: patch.reviewTurnId !== undefined ? patch.reviewTurnId : current.reviewTurnId,
        pendingQuestion: patch.pendingQuestion !== undefined ? patch.pendingQuestion : current.pendingQuestion,
        pendingQuestionOptions: patch.pendingQuestionOptions !== undefined ? patch.pendingQuestionOptions : current.pendingQuestionOptions,
        pendingApproval: patch.pendingApproval !== undefined ? patch.pendingApproval : current.pendingApproval,
        userReplies: patch.userReplies !== undefined ? patch.userReplies : current.userReplies,
        progressSummary: patch.progressSummary !== undefined ? patch.progressSummary : current.progressSummary,
        fileChanges: patch.fileChanges !== undefined ? patch.fileChanges : current.fileChanges,
        finalText: patch.finalText !== undefined ? patch.finalText : current.finalText,
        error: patch.error !== undefined ? patch.error : current.error,
        updatedAt: nowIso(),
      };
      this.db.prepare(`
        UPDATE requests
        SET status = ?, round = ?, codex_turn_id = ?, review_turn_id = ?,
            pending_question = ?, pending_question_options_json = ?, pending_approval_json = ?,
            user_replies_json = ?, progress_summary_json = ?, file_changes_json = ?,
            final_text = ?, error = ?, updated_at = ?
        WHERE project_id = ? AND request_id = ?
      `).run(
        next.status,
        next.round,
        next.codexTurnId,
        next.reviewTurnId,
        next.pendingQuestion,
        JSON.stringify(next.pendingQuestionOptions),
        next.pendingApproval ? JSON.stringify(next.pendingApproval) : null,
        JSON.stringify(next.userReplies),
        JSON.stringify(next.progressSummary),
        JSON.stringify(next.fileChanges),
        next.finalText,
        next.error,
        next.updatedAt,
        projectId,
        requestId,
      );
      return next;
    });
  }

  hasActiveRequest(projectId: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 AS active FROM requests
      WHERE project_id = ? AND status IN ('accepted', 'codex_running', 'worker_working', 'codex_reviewing', 'waiting_approval')
      LIMIT 1
    `).get(projectId) as Row | undefined;
    return Boolean(row);
  }

  createDelegation(input: {
    projectId: string;
    requestId: string;
    workerId: string;
    round?: number;
    toolCallId: string;
    requestEventId: number;
    prompt: string;
  }): DelegationRecord {
    return this.transaction(() => {
      const worker = this.getWorker(input.projectId, input.workerId);
      if (!worker) throw new Error('다른 프로젝트 소속이거나 존재하지 않는 워커에는 위임 기록을 만들 수 없습니다.');
      const delegationId = randomUUID();
      const now = nowIso();
      const round = input.round ?? (this.listDelegations(input.projectId, input.requestId).length + 1);
      this.db.prepare(`
        INSERT INTO delegations (
          delegation_id, project_id, request_id, worker_id, round, tool_call_id,
          request_event_id, reply_event_id, prompt, reply_text, summary_text, reviewed_at,
          status, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL, 'sent', ?, ?)
      `).run(delegationId, input.projectId, input.requestId, input.workerId, round, input.toolCallId, input.requestEventId, input.prompt, now, now);
      const row = this.db.prepare('SELECT * FROM delegations WHERE delegation_id = ?').get(delegationId) as Row;
      return mapDelegation(row);
    });
  }

  findDelegationByReplyEventId(projectId: string, replyEventId: number): DelegationRecord | undefined {
    const row = this.db.prepare('SELECT * FROM delegations WHERE project_id = ? AND reply_event_id = ?').get(projectId, replyEventId) as Row | undefined;
    return row ? mapDelegation(row) : undefined;
  }

  claimDelegationReply(
    projectId: string,
    delegationId: string,
    replyEventId: number,
    replyText: string,
    summaryText: string,
  ): { claimed: boolean; delegation: DelegationRecord } {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM delegations WHERE project_id = ? AND delegation_id = ?').get(projectId, delegationId) as Row | undefined;
      if (!row) throw new Error(`위임 기록을 찾을 수 없습니다: ${projectId}/${delegationId}`);
      const current = mapDelegation(row);
      if (current.replyEventId !== null || current.reviewedAt !== null || current.status !== 'sent') {
        return { claimed: false, delegation: current };
      }
      const duplicate = this.findDelegationByReplyEventId(projectId, replyEventId);
      if (duplicate) {
        return { claimed: false, delegation: duplicate };
      }
      const now = nowIso();
      this.db.prepare(`
        UPDATE delegations
        SET reply_event_id = ?, reply_text = ?, summary_text = ?, status = 'replied', updated_at = ?
        WHERE project_id = ? AND delegation_id = ? AND reply_event_id IS NULL AND status = 'sent'
      `).run(replyEventId, replyText, summaryText, now, projectId, delegationId);
      const updated = mapDelegation(this.db.prepare('SELECT * FROM delegations WHERE delegation_id = ?').get(delegationId) as Row);
      return { claimed: updated.replyEventId === replyEventId, delegation: updated };
    });
  }

  updateDelegation(
    projectId: string,
    delegationId: string,
    patch: Partial<{ requestEventId: number; replyEventId: number | null; replyText: string | null; summaryText: string | null; reviewedAt: string | null; status: DelegationStatus }>,
  ): DelegationRecord {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM delegations WHERE project_id = ? AND delegation_id = ?').get(projectId, delegationId) as Row | undefined;
      if (!row) throw new Error(`위임 기록을 찾을 수 없습니다: ${projectId}/${delegationId}`);
      const current = mapDelegation(row);
      const next: DelegationRecord = {
        ...current,
        requestEventId: patch.requestEventId ?? current.requestEventId,
        replyEventId: patch.replyEventId !== undefined ? patch.replyEventId : current.replyEventId,
        replyText: patch.replyText !== undefined ? patch.replyText : current.replyText,
        summaryText: patch.summaryText !== undefined ? patch.summaryText : current.summaryText,
        reviewedAt: patch.reviewedAt !== undefined ? patch.reviewedAt : current.reviewedAt,
        status: patch.status !== undefined ? patch.status : current.status,
        updatedAt: nowIso(),
      };
      this.db.prepare(`
        UPDATE delegations
        SET request_event_id = ?, reply_event_id = ?, reply_text = ?, summary_text = ?, reviewed_at = ?, status = ?, updated_at = ?
        WHERE project_id = ? AND delegation_id = ?
      `).run(next.requestEventId, next.replyEventId, next.replyText, next.summaryText, next.reviewedAt, next.status, next.updatedAt, projectId, delegationId);
      return next;
    });
  }

  listDelegations(projectId: string, requestId?: string): DelegationRecord[] {
    const rows = (requestId
      ? this.db.prepare('SELECT * FROM delegations WHERE project_id = ? AND request_id = ? ORDER BY created_at ASC').all(projectId, requestId)
      : this.db.prepare('SELECT * FROM delegations WHERE project_id = ? ORDER BY created_at ASC').all(projectId)) as Row[];
    return rows.map(mapDelegation);
  }

  hasActiveDelegation(projectId: string, workerId?: string): boolean {
    const row = (workerId
      ? this.db.prepare(`
          SELECT 1 AS active
          FROM delegations d
          JOIN requests r ON r.project_id = d.project_id AND r.request_id = d.request_id
          WHERE d.project_id = ? AND d.worker_id = ?
            AND d.status IN ('sent', 'replied')
            AND r.status IN ('accepted', 'codex_running', 'worker_working', 'codex_reviewing', 'waiting_approval')
          LIMIT 1
        `).get(projectId, workerId)
      : this.db.prepare(`
          SELECT 1 AS active
          FROM delegations d
          JOIN requests r ON r.project_id = d.project_id AND r.request_id = d.request_id
          WHERE d.project_id = ?
            AND d.status IN ('sent', 'replied')
            AND r.status IN ('accepted', 'codex_running', 'worker_working', 'codex_reviewing', 'waiting_approval')
          LIMIT 1
        `).get(projectId)) as Row | undefined;
    return Boolean(row);
  }

  cancelActiveWorkerWork(projectId: string, workerId: string): { cancelledRequestIds: string[] } {
    return this.transaction(() => {
      const now = nowIso();
      this.db.prepare(`
        UPDATE delegations
        SET status = 'cancelled', updated_at = ?
        WHERE project_id = ? AND worker_id = ? AND status IN ('sent', 'replied')
      `).run(now, projectId, workerId);

      const reqRows = this.db.prepare(`
        SELECT request_id FROM requests
        WHERE project_id = ? AND mode = 'direct_worker' AND target_worker_id = ?
          AND status IN ('accepted', 'worker_working', 'waiting_approval')
      `).all(projectId, workerId) as Row[];

      const cancelledRequestIds = reqRows.map(r => asString(r.request_id)).filter(Boolean);
      if (cancelledRequestIds.length > 0) {
        this.db.prepare(`
          UPDATE requests
          SET status = 'cancelled', pending_approval_json = NULL, error = '워커 정지로 작업이 중단되었습니다.', updated_at = ?
          WHERE project_id = ? AND mode = 'direct_worker' AND target_worker_id = ?
            AND status IN ('accepted', 'worker_working', 'waiting_approval')
        `).run(now, projectId, workerId);
      }
      return { cancelledRequestIds };
    });
  }

  getCursor(projectId: string): HcomCursorRecord | undefined {
    const row = this.db.prepare('SELECT * FROM hcom_cursors WHERE project_id = ?').get(projectId) as Row | undefined;
    return row ? mapCursor(row) : undefined;
  }

  updateCursor(projectId: string, lastEventId: number): HcomCursorRecord {
    const now = nowIso();
    this.db.prepare(`
      UPDATE hcom_cursors
      SET last_event_id = CASE WHEN ? > last_event_id THEN ? ELSE last_event_id END, updated_at = ?
      WHERE project_id = ?
    `).run(lastEventId, lastEventId, now, projectId);
    const cursor = this.getCursor(projectId);
    if (!cursor) throw new Error(`프로젝트 커서가 없습니다: ${projectId}`);
    return cursor;
  }

  markDbReset(projectId: string): HcomCursorRecord {
    const now = nowIso();
    this.db.prepare('UPDATE hcom_cursors SET db_reset_required = 1, updated_at = ? WHERE project_id = ?').run(now, projectId);
    const cursor = this.getCursor(projectId);
    if (!cursor) throw new Error(`프로젝트 커서가 없습니다: ${projectId}`);
    return cursor;
  }

  getHandoff(projectId: string): HandoffRecord | undefined {
    const row = this.db.prepare('SELECT * FROM handoffs WHERE project_id = ?').get(projectId) as Row | undefined;
    return row ? mapHandoff(row) : undefined;
  }

  updateHandoff(
    projectId: string,
    patch: Partial<{
      goal: string;
      designDocs: string[];
      branchStatus: string;
      commitStatus: string;
      testCommand: string | null;
      testResult: string;
      nextSteps: string;
      lastWorkerReport: string | null;
      lastCodexReview: string | null;
    }>,
  ): HandoffRecord {
    return this.transaction(() => {
      const current = this.getHandoff(projectId);
      if (!current) throw new Error(`프로젝트 인계 기록이 없습니다: ${projectId}`);
      const next: HandoffRecord = {
        projectId,
        goal: patch.goal !== undefined ? (patch.goal.trim() || '미설정') : current.goal,
        designDocs: patch.designDocs !== undefined ? [...patch.designDocs] : current.designDocs,
        branchStatus: patch.branchStatus !== undefined ? (patch.branchStatus.trim() || '확인 필요') : current.branchStatus,
        commitStatus: patch.commitStatus !== undefined ? (patch.commitStatus.trim() || '커밋 없음') : current.commitStatus,
        testCommand: patch.testCommand !== undefined ? patch.testCommand : current.testCommand,
        testResult: patch.testResult !== undefined ? (patch.testResult.trim() || '미실행') : current.testResult,
        nextSteps: patch.nextSteps !== undefined ? (patch.nextSteps.trim() || '미설정') : current.nextSteps,
        lastWorkerReport: patch.lastWorkerReport !== undefined ? patch.lastWorkerReport : current.lastWorkerReport,
        lastCodexReview: patch.lastCodexReview !== undefined ? patch.lastCodexReview : current.lastCodexReview,
        updatedAt: nowIso(),
      };
      this.db.prepare(`
        UPDATE handoffs
        SET goal = ?, design_docs_json = ?, branch_status = ?, commit_status = ?, test_command = ?, test_result = ?, next_steps = ?, last_worker_report = ?, last_codex_review = ?, updated_at = ?
        WHERE project_id = ?
      `).run(
        next.goal,
        JSON.stringify(next.designDocs),
        next.branchStatus,
        next.commitStatus,
        next.testCommand,
        next.testResult,
        next.nextSteps,
        next.lastWorkerReport,
        next.lastCodexReview,
        next.updatedAt,
        projectId,
      );
      return next;
    });
  }

  appendEvent(projectId: string, kind: string, payload: Record<string, unknown>): ProjectEventRecord {
    const now = nowIso();
    const result = this.db.prepare(`
      INSERT INTO project_events (project_id, kind, payload_json, created_at)
      VALUES (?, ?, ?, ?)
    `).run(projectId, kind, JSON.stringify(payload), now);
    const nextCount = (this.eventAppendCounts.get(projectId) ?? 0) + 1;
    const pruneEvery = Math.min(50, this.maxProjectEvents);
    if (nextCount >= pruneEvery) {
      this.eventAppendCounts.set(projectId, 0);
      this.pruneProjectEvents(projectId);
    } else {
      this.eventAppendCounts.set(projectId, nextCount);
    }
    return {
      seq: Number(result.lastInsertRowid),
      projectId,
      kind,
      payload,
      createdAt: now,
    };
  }

  /** 장기 사용 시 project_events 테이블이 무한히 커지지 않도록 프로젝트당 최신 상한만 유지한다. */
  pruneProjectEvents(projectId: string): void {
    const cutoff = this.db.prepare(`
      SELECT seq FROM project_events
      WHERE project_id = ?
      ORDER BY seq DESC
      LIMIT 1 OFFSET ?
    `).get(projectId, this.maxProjectEvents) as Row | undefined;
    if (!cutoff) return;
    this.db.prepare('DELETE FROM project_events WHERE project_id = ? AND seq <= ?').run(projectId, asNumber(cutoff.seq));
  }

  listEvents(projectId: string, afterSeq = 0): ProjectEventRecord[] {
    const rows = this.db.prepare('SELECT * FROM project_events WHERE project_id = ? AND seq > ? ORDER BY seq ASC').all(projectId, afterSeq) as Row[];
    return rows.map(mapEvent);
  }

  linkCodexThread(projectId: string, threadId: string, owned: boolean): void {
    this.db.prepare('INSERT INTO codex_thread_links(project_id, thread_id, owned, ownership_version) VALUES (?, ?, ?, 1) ON CONFLICT(project_id, thread_id) DO UPDATE SET owned = MIN(codex_thread_links.owned, excluded.owned), ownership_version = 1').run(projectId, threadId, owned ? 1 : 0);
  }

  queueCodexTitle(projectId: string, threadId: string): void {
    this.db.prepare("INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(`codex_title:${projectId}`, threadId);
  }

  pendingCodexTitle(projectId: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM app_state WHERE key = ?").get(`codex_title:${projectId}`) as Row | undefined;
    return row ? String(row.value) : undefined;
  }

  clearCodexTitle(projectId: string, threadId: string): void {
    this.db.prepare("DELETE FROM app_state WHERE key = ? AND value = ?").run(`codex_title:${projectId}`, threadId);
  }

  importCodexMessages(projectId: string, threadId: string, messages: readonly { turnId: string; prompt: string; answer: string; status: RequestStatus; createdAt: string; updatedAt: string }[]): number {
    return this.transaction(() => {
      let count = 0;
      const insert = this.db.prepare(`INSERT OR IGNORE INTO requests
        (project_id, request_id, mode, prompt, status, codex_turn_id, final_text, created_at, updated_at)
        VALUES (?, ?, 'codex', ?, ?, ?, ?, ?, ?)`);
      for (const message of messages) {
        count += Number(insert.run(projectId, `codex-import:${threadId}:${message.turnId}`, message.prompt, message.status, message.turnId, message.answer || null, message.createdAt, message.updatedAt).changes);
      }
      return count;
    });
  }

  listCodexThreadLinks(projectId: string): Array<{ threadId: string; owned: boolean }> {
    return (this.db.prepare('SELECT thread_id, owned, ownership_version FROM codex_thread_links WHERE project_id = ?').all(projectId) as Row[])
      .map(row => ({ threadId: asString(row.thread_id), owned: row.owned === 1 && row.ownership_version === 1 }));
  }

  close(): void {
    this.db.close();
  }
}
