import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { isAbsolute } from 'node:path';
import { sessionEnvironment } from '../session-env.ts';
import { killProcessTree } from '../process-tree.ts';
import { codexErrorMessage, isConnectionError } from './errors.ts';

type JsonObject = Record<string, unknown>;
type RpcId = string | number;
export type DynamicTool = { type: 'function'; name: string; description: string; inputSchema: JsonObject; deferLoading?: boolean };
export type ToolResult = { contentItems: Array<{ type: 'inputText'; text: string }>; success: boolean };
export type ToolOutput = { name: string; namespace?: string | null; output: string };
export type TurnInput = { text: string; images?: readonly string[] } | { toolOutput: ToolOutput };
export type Progress = { method: string; params: JsonObject };
export interface CodexStoredThread {
  id: string; cwd: string; name?: string | null; preview?: string; createdAt?: number; updatedAt?: number;
  turns?: Array<{ id: string; status: string; startedAt?: number | null; completedAt?: number | null; items: JsonObject[] }>;
}
export type TurnResult = {
  threadId: string; turnId: string;
  status: 'completed' | 'failed' | 'interrupted' | 'needs_final_answer';
  finalText?: string; reason?: string;
};
export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type CodexApproval = { kind: 'command' | 'file' | 'network'; detail: string };
export type SessionOptions = {
  command: string; args?: string[]; cwd: string; env: NodeJS.ProcessEnv; hcomDir?: string;
  model?: string; effort?: string; serviceTier?: string | null; sandbox?: CodexSandboxMode; timeoutMs?: number;
  developerInstructions?: string; dynamicTools?: DynamicTool[];
  ephemeral?: boolean;
  onToolCall?: (params: JsonObject) => Promise<ToolResult>;
  onApproval?: (approval: CodexApproval, signal: AbortSignal) => Promise<boolean>;
  onProgress?: (event: Progress) => void;
};

function sandboxPolicyFor(mode: CodexSandboxMode): JsonObject {
  if (mode === 'danger-full-access') return { type: 'dangerFullAccess' };
  if (mode === 'workspace-write') return { type: 'workspaceWrite' };
  return { type: 'readOnly' };
}

type Pending = { timer: NodeJS.Timeout; resolve: (value: unknown) => void; reject: (error: Error) => void };
type ActiveTurn = { threadId: string; turnId?: string; compacting?: boolean; buffered: Progress[]; toolRequests: Array<{ id: RpcId; method: string; params: JsonObject }>; approvals: Map<RpcId, AbortController>; items: Map<string, JsonObject>; finalText?: string; missingPhase: boolean; finished: boolean; touch?: () => void; resolve: (value: TurnResult) => void; reject: (error: Error) => void };
const obj = (value: unknown): JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

export class CodexSession {
  private nextId = 1;
  private pending = new Map<RpcId, Pending>();
  private active?: ActiveTurn;
  private threadId?: string;
  private bindingThread = false;
  private ended = false;
  private readonly exit: Promise<void>;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly options: SessionOptions;
  private currentModel?: string;
  private currentEffort?: string;
  private currentServiceTier?: string | null;
  private currentSandbox?: CodexSandboxMode;
  private constructor(child: ChildProcessWithoutNullStreams, options: SessionOptions) {
    this.child = child;
    this.options = options;
    this.currentModel = options.model;
    this.currentEffort = options.effort;
    this.currentServiceTier = options.serviceTier ?? undefined;
    this.currentSandbox = options.sandbox;
    this.exit = new Promise(resolve => child.once('close', () => resolve()));
    child.on('error', error => this.fail(error));
    child.stdin.on('error', error => this.fail(error));
    child.on('close', (code, signal) => this.fail(new Error(`App Server 종료: ${code ?? signal}`)));
    createInterface({ input: child.stdout }).on('line', line => this.receive(line));
    child.stderr.resume();
  }
  static async connect(options: SessionOptions): Promise<CodexSession> {
    if (!isAbsolute(options.cwd)) throw new Error('cwd는 절대 경로여야 합니다.');
    if (options.hcomDir !== undefined && !isAbsolute(options.hcomDir)) throw new Error('HCOM_DIR은 절대 경로여야 합니다.');
    const child = spawn(options.command, options.args ?? ['app-server'], {
      cwd: options.cwd, env: sessionEnvironment(options.env, options.hcomDir, 'codex'), stdio: 'pipe', windowsHide: true,
    });
    const session = new CodexSession(child, options);
    try {
      await session.request('initialize', {
        clientInfo: { name: 'hcom_gui', title: 'hcom_gui', version: '1.0.0' },
        ...(options.dynamicTools || options.onToolCall ? { capabilities: { experimentalApi: true } } : {}),
      });
      session.send({ method: 'initialized', params: {} });
      return session;
    } catch (error) {
      await session.close();
      throw error;
    }
  }
  isAlive(): boolean {
    return !this.ended && this.child.exitCode === null && this.child.signalCode === null;
  }
  async listModels(): Promise<JsonObject> {
    return obj(await this.request('model/list', {}));
  }
  async listThreads(options: { cwd: string; cursor?: string }): Promise<{ threads: CodexStoredThread[]; nextCursor: string | null }> {
    const result = obj(await this.request('thread/list', { cwd: options.cwd, cursor: options.cursor, limit: 50, sortKey: 'updated_at', sortDirection: 'desc', sourceKinds: ['cli', 'vscode', 'appServer', 'unknown'], modelProviders: [] }));
    return { threads: Array.isArray(result.data) ? result.data as unknown as CodexStoredThread[] : [], nextCursor: typeof result.nextCursor === 'string' ? result.nextCursor : null };
  }
  async readThread(threadId: string): Promise<CodexStoredThread> {
    const result = obj(await this.request('thread/read', { threadId, includeTurns: true }));
    const thread = obj(result.thread);
    if (thread.id !== threadId || typeof thread.cwd !== 'string') throw new Error('Codex 세션 정보를 확인할 수 없습니다.');
    return thread as unknown as CodexStoredThread;
  }
  async setThreadName(threadId: string, name: string): Promise<void> {
    await this.request('thread/name/set', { threadId, name });
  }
  async deleteThread(threadId: string): Promise<void> {
    if (!nonempty(threadId) || this.threadId === threadId) throw new Error('정리할 세션을 먼저 닫아 주세요.');
    try { await this.request('thread/delete', { threadId }); }
    catch (error) { if (!/not found|does not exist|no such thread|unknown thread|no rollout found/i.test(String(error))) throw error; }
  }
  async compactThread(): Promise<void> {
    const result = await this.runOperation(undefined);
    if (result.status !== 'completed') throw new Error(codexErrorMessage(result.reason ?? '대화 압축에 실패했습니다.'));
  }
  setRuntimeConfig(patch: { model?: string | null; effort?: string | null; serviceTier?: string | null; sandbox?: CodexSandboxMode }): void {
    if (patch.model !== undefined) this.currentModel = patch.model?.trim() || undefined;
    if (patch.effort !== undefined) this.currentEffort = patch.effort?.trim() || undefined;
    if (patch.serviceTier !== undefined) this.currentServiceTier = patch.serviceTier?.trim() || null;
    if (patch.sandbox !== undefined) this.currentSandbox = patch.sandbox;
  }
  private sandboxMode(): CodexSandboxMode {
    return this.currentSandbox ?? 'read-only';
  }
  private approvalPolicy(): 'on-request' | 'never' {
    return this.sandboxMode() === 'workspace-write' && this.options.onApproval ? 'on-request' : 'never';
  }
  private serviceTierParam(): JsonObject {
    if (this.currentServiceTier === undefined) return {};
    return { serviceTier: this.currentServiceTier ?? 'default' };
  }
  async startThread(): Promise<string> {
    return this.bindThread('thread/start', {
      cwd: this.options.cwd, approvalPolicy: this.approvalPolicy(), sandbox: this.sandboxMode(),
      ...(this.options.ephemeral ? { ephemeral: true } : {}),
      ...(this.currentModel ? { model: this.currentModel } : {}),
      ...this.serviceTierParam(),
      ...(this.options.developerInstructions ? { developerInstructions: this.options.developerInstructions } : {}),
      ...(this.options.dynamicTools ? { dynamicTools: this.options.dynamicTools } : {}),
    });
  }
  async resumeThread(threadId: string): Promise<string> {
    if (!nonempty(threadId)) throw new Error('스레드 ID가 잘못되었습니다.');
    return this.bindThread('thread/resume', {
      threadId, cwd: this.options.cwd, approvalPolicy: this.approvalPolicy(), sandbox: this.sandboxMode(), excludeTurns: true,
      ...(this.currentModel ? { model: this.currentModel } : {}),
      ...this.serviceTierParam(),
      ...(this.options.developerInstructions ? { developerInstructions: this.options.developerInstructions } : {}),
    }, threadId);
  }
  private async bindThread(method: 'thread/start' | 'thread/resume', params: JsonObject, expectedId?: string): Promise<string> {
    if (this.threadId || this.bindingThread) throw new Error('이미 스레드를 연결했거나 연결하고 있습니다.');
    this.bindingThread = true;
    try {
      const result = obj(await this.request(method, params));
      const id = obj(result.thread).id;
      if (!nonempty(id)) throw new Error('스레드 ID가 없습니다.');
      if (expectedId && id !== expectedId) throw new Error('재개된 스레드 ID가 요청과 다릅니다.');
      this.threadId = id;
      return id;
    } finally {
      this.bindingThread = false;
    }
  }
  async runTurn(input: TurnInput, signal?: AbortSignal): Promise<TurnResult> {
    return this.runOperation(input, signal);
  }
  async steerTurn(input: TurnInput): Promise<void> {
    const active = this.active;
    if (!active?.turnId || active.finished || active.compacting || !this.isAlive()) {
      throw new Error('현재 조정할 수 있는 작업이 없습니다. 다음 메시지로 예약해 주세요.');
    }
    if (!('text' in input) || !nonempty(input.text)) throw new Error('조정할 메시지가 필요합니다.');
    await this.request('turn/steer', {
      threadId: active.threadId,
      expectedTurnId: active.turnId,
      input: [{ type: 'text', text: input.text }, ...(input.images ?? []).map(path => ({ type: 'localImage', path }))],
    });
    active.touch?.();
  }
  private async runOperation(input?: TurnInput, signal?: AbortSignal): Promise<TurnResult> {
    const threadId = this.threadId;
    if (!threadId) throw new Error('스레드를 먼저 연결해야 합니다.');
    if (!this.isAlive()) throw new Error('App Server 연결이 닫혔습니다.');
    if (this.active) throw new Error('이미 진행 중인 턴이 있습니다.');
    if (signal?.aborted) throw new Error('사용자 요청에 의해 취소되었습니다.');
    if (input && ('text' in input ? !nonempty(input.text) : !nonempty(input.toolOutput.name))) throw new Error('턴 입력이 비어 있습니다.');
    const timeoutMs = this.options.timeoutMs ?? 300_000;
    let resolve!: (value: TurnResult) => void;
    let reject!: (error: Error) => void;
    const completed = new Promise<TurnResult>((yes, no) => { resolve = yes; reject = no; });
    completed.catch(() => {});
    const active: ActiveTurn = { threadId, compacting: !input, buffered: [], toolRequests: [], approvals: new Map(), items: new Map(), missingPhase: false, finished: false, resolve, reject };
    this.active = active;
    let timer: NodeJS.Timeout | undefined;
    const resetTimer = () => {
      if (timer) clearTimeout(timer);
      if (active.approvals.size) return;
      if (active.finished || this.ended) return;
      timer = setTimeout(() => {
        this.fail(new Error('턴 응답 시간이 초과됐습니다. 접수 여부 확인이 필요합니다.'));
        try { this.child.stdin.end(); } catch {}
        killProcessTree(this.child);
      }, timeoutMs);
    };
    active.touch = resetTimer;
    resetTimer();
    const onAbort = () => {
      if (active.finished) return;
      if (active.turnId && !this.ended && this.child.stdin.writable) {
        try { this.send({ id: this.nextId++, method: 'turn/interrupt', params: { threadId, turnId: active.turnId } }); } catch {}
      }
      this.fail(new Error('사용자 요청에 의해 취소되었습니다.'));
      try { this.child.stdin.end(); } catch {}
      killProcessTree(this.child);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    completed.finally(() => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }).catch(() => {});
    try {
      if (!input) {
        await this.request('thread/compact/start', { threadId });
      } else {
      const result = obj(await this.request('turn/start', {
        threadId, cwd: this.options.cwd, approvalPolicy: this.approvalPolicy(), sandboxPolicy: sandboxPolicyFor(this.sandboxMode()),
        ...(this.currentModel ? { model: this.currentModel } : {}),
        ...(this.currentEffort ? { effort: this.currentEffort } : {}),
        ...this.serviceTierParam(),
        ...('text' in input ? { input: [{ type: 'text', text: input.text }, ...(input.images ?? []).map(path => ({ type: 'localImage', path }))] } : { input: [], toolOutput: input.toolOutput }),
      }));
      const turnId = obj(result.turn).id;
      if (!nonempty(turnId)) throw new Error('턴 ID가 없습니다.');
      active.turnId = turnId;
      }
      resetTimer();
      for (const event of active.buffered) this.turnEvent(active, event);
      active.buffered = [];
      for (const request of active.toolRequests) void this.serverRequest(request.id, request.method, request.params);
      active.toolRequests = [];
    } catch (error) {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (this.active === active) this.active = undefined;
      if (signal?.aborted) {
        const cancelErr = new Error('사용자 요청에 의해 취소되었습니다.');
        this.fail(cancelErr);
        try { this.child.stdin.end(); } catch {}
        killProcessTree(this.child);
        throw cancelErr;
      }
      this.fail(new Error('턴 시작 결과 확인 필요'));
      try { this.child.stdin.end(); } catch {}
      killProcessTree(this.child);
      // 접수 결과가 모호하므로 호출자가 자동 재전송하지 않도록 오류를 전달한다.
      throw error;
    }
    try {
      const result = await completed;
      if (result.status !== 'needs_final_answer') return result;
      return await this.recoverFinalAnswer(result);
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (this.active === active) this.active = undefined;
    }
  }
  private async recoverFinalAnswer(result: TurnResult): Promise<TurnResult> {
    try {
      const history = obj(await this.request('thread/turns/list', {
        threadId: result.threadId, itemsView: 'full', sortDirection: 'desc', limit: 5,
      }));
      if (!Array.isArray(history.data)) return result;
      const turn = history.data.map(obj).find(entry => entry.id === result.turnId && entry.status === 'completed');
      if (!turn || !Array.isArray(turn.items)) return result;
      const answer = turn.items.map(obj).findLast(item => item.type === 'agentMessage' && item.phase === 'final_answer');
      if (answer && nonempty(answer.text)) {
        return { threadId: result.threadId, turnId: result.turnId, status: 'completed', finalText: answer.text };
      }
    } catch {
      return { ...result, reason: '이력 조회 실패: 최종 답변 확인 필요' };
    }
    return result;
  }
  async close(): Promise<void> {
    if (!this.ended) {
      this.ended = true;
      this.fail(new Error('App Server 연결을 닫았습니다.'));
      this.child.stdin.end();
    }
    const timer = setTimeout(() => killProcessTree(this.child), 2000);
    timer.unref();
    try { await this.exit; } finally { clearTimeout(timer); }
  }
  private send(message: JsonObject): void {
    if (this.ended || !this.child.stdin.writable) throw new Error('App Server 연결이 닫혔습니다.');
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }
  private request(method: string, params: JsonObject): Promise<unknown> {
    const id = this.nextId++;
    const rpcTimeoutMs = method === 'initialize'
      ? Math.max(10_000, this.options.timeoutMs ?? 300_000)
      : (this.options.timeoutMs ?? 300_000);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(new Error(method + ' 응답 시간이 초과됐습니다. 접수 여부 확인이 필요합니다.'));
        killProcessTree(this.child);
      }, rpcTimeoutMs);
      this.pending.set(id, { timer, resolve, reject });
      try { this.send({ id, method, params }); } catch (error) { this.pending.delete(id); clearTimeout(timer); reject(error); }
    });
  }
  private fail(error: Error): void {
    this.ended = true;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    if (this.active) {
      for (const approval of this.active.approvals.values()) approval.abort();
      this.active.reject(error);
      this.active = undefined;
    }
  }
  private receive(line: string): void {
    let message: JsonObject;
    try { message = obj(JSON.parse(line)); } catch { this.fail(new Error('잘못된 App Server JSON 응답입니다.')); this.child.kill(); return; }
    const id = message.id;
    if ((typeof id === 'string' || typeof id === 'number') && typeof message.method === 'string') {
      void this.serverRequest(id, message.method, obj(message.params));
    } else if (typeof id === 'string' || typeof id === 'number') {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(`App Server 오류: ${JSON.stringify(message.error)}`));
      else pending.resolve(message.result);
    } else if (typeof message.method === 'string') {
      const event = { method: message.method, params: obj(message.params) };
      const active = this.active;
      if (active) {
        if (message.method === 'serverRequest/resolved' && event.params.threadId === active.threadId) {
          const requestId = event.params.requestId;
          if (typeof requestId === 'number' || typeof requestId === 'string') active.approvals.get(requestId)?.abort();
          return;
        }
        if (active.compacting && event.method === 'turn/started' && event.params.threadId === active.threadId) {
          const id = obj(event.params.turn).id;
          if (nonempty(id)) active.turnId = id;
        }
        if (active.turnId) this.turnEvent(active, event);
        else active.buffered.push(event);
      }
    }
  }
  private async serverRequest(id: RpcId, method: string, params: JsonObject): Promise<void> {
    this.active?.touch?.();
    try {
      const isApproval = method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval';
      if ((method === 'item/tool/call' || isApproval) && this.active && !this.active.turnId) {
        this.active.toolRequests.push({ id, method, params });
        return;
      }
      let result: unknown;
      if (method === 'item/tool/call' && this.options.onToolCall && this.active && !this.active.finished && params.threadId === this.threadId && params.turnId === this.active.turnId) {
        result = await this.options.onToolCall(params);
        this.active?.touch?.();
      } else if (isApproval) {
        const decision = await this.requestApproval(id, method, params);
        if (decision === null) return;
        result = { decision };
      } else if (method === 'item/permissions/requestApproval') {
        this.options.onProgress?.({ method, params });
        result = { permissions: {} };
      } else {
        if (!this.ended) this.send({ id, error: { code: -32601, message: 'Unsupported request' } });
        return;
      }
      if (!this.ended) this.send({ id, result });
    } catch (error) {
      if (!this.ended) this.send({ id, error: { code: -32603, message: error instanceof Error ? error.message : 'Request failed' } });
    }
  }
  private async requestApproval(id: RpcId, method: string, params: JsonObject): Promise<'accept' | 'decline' | null> {
    const active = this.active;
    const onApproval = this.options.onApproval;
    if (!active || active.finished || !active.turnId || active.compacting || !onApproval || this.approvalPolicy() === 'never'
      || params.threadId !== active.threadId || params.turnId !== active.turnId || !nonempty(params.itemId)
      || (Array.isArray(params.availableDecisions) && !params.availableDecisions.includes('accept'))) return 'decline';
    // 추가 권한 프로필과 세션 단위 권한은 이 일회성 승인으로 처리하지 않는다.
    if (params.additionalPermissions != null || params.grantRoot != null) return 'decline';
    if (active.approvals.has(id)) return null;
    const item = active.items.get(params.itemId);
    const network = obj(params.networkApprovalContext);
    const command = params.command ?? item?.command;
    const cwd = params.cwd ?? item?.cwd;
    const changes = Array.isArray(item?.changes) ? item.changes : [];
    const paths = changes.map(change => obj(change).path).filter(nonempty);
    let approval: CodexApproval;
    if (params.networkApprovalContext != null) {
      if (!nonempty(network.host) || !nonempty(network.protocol)) return 'decline';
      approval = { kind: 'network', detail: `${network.protocol} → ${network.host}` };
    } else if (method === 'item/commandExecution/requestApproval') {
      if (!nonempty(command) || !nonempty(cwd)) return 'decline';
      approval = { kind: 'command', detail: `${cwd}\n${command}` };
    } else {
      if (paths.length === 0 || paths.length !== changes.length) return 'decline';
      approval = { kind: 'file', detail: paths.join('\n') };
    }
    if (nonempty(params.reason)) approval.detail += `\n${params.reason}`;
    const controller = new AbortController();
    active.approvals.set(id, controller);
    active.touch?.();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(300_000)]);
    try {
      const accepted = await onApproval(approval, signal);
      if (controller.signal.aborted || active.finished || this.active !== active) return null;
      return accepted && !signal.aborted ? 'accept' : 'decline';
    } finally {
      active.approvals.delete(id);
      if (this.active === active && !active.finished) active.touch?.();
    }
  }

  private turnEvent(active: ActiveTurn, event: Progress): void {
    const params = event.params;
    const turn = obj(params.turn);
    const eventTurnId = event.method === 'turn/completed' || event.method === 'turn/started' ? turn.id : params.turnId;
    if (active.finished || params.threadId !== active.threadId || eventTurnId !== active.turnId) return;
    active.touch?.();
    this.options.onProgress?.(event);
    if (event.method === 'error' && params.willRetry === true && isConnectionError(params.error)) {
      this.options.onProgress?.({ method: 'connection/retrying', params: { threadId: active.threadId, turnId: active.turnId } });
    }
    if (event.method === 'item/started') {
      const item = obj(params.item);
      if (nonempty(item.id) && (item.type === 'commandExecution' || item.type === 'fileChange')) active.items.set(item.id, item);
    }
    if (event.method === 'item/completed') {
      const item = obj(params.item);
      if (nonempty(item.id)) active.items.delete(item.id);
      if (item.type === 'agentMessage') {
        if (item.phase === 'final_answer' && nonempty(item.text)) active.finalText = item.text;
        if (item.phase == null) active.missingPhase = true;
      }
    }
    if (event.method === 'turn/completed') {
      active.finished = true;
      for (const approval of active.approvals.values()) approval.abort();
      const status = turn.status;
      if (status === 'failed' || status === 'interrupted') {
        active.resolve({ threadId: active.threadId, turnId: active.turnId!, status, reason: codexErrorMessage(turn.error) });
      } else if (status === 'completed' && active.compacting) {
        active.resolve({ threadId: active.threadId, turnId: active.turnId!, status: 'completed' });
      } else if (status === 'completed' && active.finalText) {
        active.resolve({ threadId: active.threadId, turnId: active.turnId!, status: 'completed', finalText: active.finalText });
      } else {
        active.resolve({ threadId: active.threadId, turnId: active.turnId!, status: 'needs_final_answer', reason: status === 'completed' ? (active.missingPhase ? 'phase 누락: 이력 확인 필요' : '최종 본문 누락') : `알 수 없는 턴 상태: ${String(status)}` });
      }
    }
  }
}
