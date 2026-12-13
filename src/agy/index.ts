import { randomUUID } from 'node:crypto';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, isAbsolute, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import type { CodexSandboxMode, DynamicTool, Progress, TurnInput, ToolResult, TurnResult } from '../codex/index.ts';
import { sessionEnvironment } from '../session-env.ts';
import { killProcessTree } from '../process-tree.ts';
import { usageLimit } from '../web/usage-limit.ts';

export interface AgyOrchestratorOptions {
  readonly command: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly hcomDir?: string;
  readonly settingsPath?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly sandbox?: CodexSandboxMode;
  readonly timeoutMs?: number;
  readonly developerInstructions?: string;
  readonly ephemeral?: boolean;
  readonly dynamicTools?: DynamicTool[];
  readonly onToolCall?: (params: Record<string, unknown>) => Promise<ToolResult>;
  readonly onProgress?: (event: Progress) => void;
}

interface ParsedToolCallItem {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

interface ParsedToolCall extends ParsedToolCallItem {
  readonly commentary: string;
}

export interface ParsedToolCalls {
  readonly calls: ParsedToolCallItem[];
  readonly commentary: string;
}

function asObj(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function asNonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function isPendingAgyThreadId(threadId: string | null | undefined): boolean {
  return typeof threadId === 'string' && threadId.startsWith('agy-pending-');
}

export function extractAgyToolCalls(text: string): ParsedToolCalls {
  const regex = /```hcom_tool_call\s*([\s\S]*?)```/gi;
  const calls: ParsedToolCallItem[] = [];
  let firstMatchIdx = -1;
  for (const match of text.matchAll(regex)) {
    const rawJson = match[1]?.trim() ?? '';
    if (!rawJson) continue;
    try {
      const parsed: unknown = JSON.parse(rawJson);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        const obj = asObj(item);
        const name = asNonEmpty(obj.name);
        if (!name) continue;
        if (firstMatchIdx < 0 && typeof match.index === 'number') {
          firstMatchIdx = match.index;
        }
        calls.push({ name, arguments: asObj(obj.arguments) });
      }
    } catch {}
  }
  const commentary = firstMatchIdx >= 0 ? text.slice(0, firstMatchIdx).trim() : '';
  return { calls, commentary };
}

export function extractAgyToolCall(text: string): ParsedToolCall | null {
  const { calls, commentary } = extractAgyToolCalls(text);
  const first = calls[0];
  if (!first) return null;
  return { name: first.name, arguments: first.arguments, commentary };
}

export class AgyOrchestratorSession {
  private readonly options: AgyOrchestratorOptions;
  private threadId?: string;
  private currentModel?: string;
  private currentEffort?: string;
  private currentSandbox: CodexSandboxMode;
  private activeChild?: ChildProcessWithoutNullStreams;
  private closed = false;
  private protocolSent = false;

  private constructor(options: AgyOrchestratorOptions) {
    this.options = options;
    this.currentModel = options.model;
    this.currentEffort = options.effort;
    this.currentSandbox = options.sandbox ?? 'workspace-write';
  }

  static async connect(options: AgyOrchestratorOptions): Promise<AgyOrchestratorSession> {
    if (!(isAbsolute(options.cwd) || win32.isAbsolute(options.cwd))) {
      throw new Error('cwd는 절대 경로여야 합니다.');
    }
    if (options.hcomDir !== undefined && !(isAbsolute(options.hcomDir) || win32.isAbsolute(options.hcomDir))) {
      throw new Error('HCOM_DIR은 절대 경로여야 합니다.');
    }
    return new AgyOrchestratorSession(options);
  }

  setRuntimeConfig(patch: { model?: string | null; effort?: string | null; serviceTier?: string | null; sandbox?: CodexSandboxMode }): void {
    if (patch.model !== undefined) this.currentModel = patch.model?.trim() || undefined;
    if (patch.effort !== undefined) this.currentEffort = patch.effort?.trim() || undefined;
    if (patch.sandbox !== undefined) this.currentSandbox = patch.sandbox;
  }

  async startThread(): Promise<string> {
    if (this.threadId) throw new Error('이미 오케스트레이터 세션이 연결되어 있습니다.');
    // 실제 conversation_id는 첫 턴의 stream-json init/result 이벤트에서 확정된다.
    this.threadId = `agy-pending-${randomUUID()}`;
    return this.threadId;
  }

  async resumeThread(threadId: string): Promise<string> {
    const trimmed = asNonEmpty(threadId);
    if (!trimmed) throw new Error('대화 ID가 잘못되었습니다.');
    if (this.threadId) throw new Error('이미 오케스트레이터 세션이 연결되어 있습니다.');
    this.threadId = trimmed;
    this.protocolSent = !isPendingAgyThreadId(trimmed);
    return trimmed;
  }

  private buildToolHeader(): string {
    const sections: string[] = [];
    if (this.options.developerInstructions?.trim()) {
      sections.push(this.options.developerInstructions.trim());
    }
    if (this.options.dynamicTools?.length && this.options.onToolCall) {
      const toolLines = this.options.dynamicTools.map(tool => `- ${tool.name}: ${tool.description}`);
      sections.push([
        '[hcom_gui 오케스트레이터 도구 안내]',
        '도구 호출 형식:',
        '```hcom_tool_call',
        '{"name":"delegate_work","arguments":{"workerId":"<ID>","task":"<작업 내용>"}}',
        '```',
        '사용 가능한 도구:',
        ...toolLines,
        '서로 다른 워커에게는 여러 hcom_tool_call 블록 또는 JSON 배열로 병렬 위임할 수 있습니다.',
        '직접 처리하거나 최종 답변할 때는 코드블록 없이 일반 응답을 작성하세요.',
      ].join('\n'));
    }
    return sections.length > 0 ? `${sections.join('\n\n')}\n\n` : '';
  }

  isAlive(): boolean {
    return !this.closed;
  }

  async runTurn(input: TurnInput, signal?: AbortSignal): Promise<TurnResult> {
    if (this.closed) throw new Error('세션이 이미 종료되었습니다.');
    if (!this.threadId) throw new Error('세션을 먼저 시작하거나 재개해야 합니다.');
    if (this.activeChild) throw new Error('이미 진행 중인 턴이 있습니다.');
    if (signal?.aborted) throw new Error('사용자 요청에 의해 취소되었습니다.');

    const turnId = randomUUID();
    this.options.onProgress?.({ method: 'turn/started', params: { turnId } });

    let prompt: string;
    if ('text' in input) {
      const text = input.text.trim();
      if (!text) throw new Error('턴 입력이 비어 있습니다.');
      const header = !this.protocolSent ? this.buildToolHeader() : '';
      prompt = header ? `${header}${text}` : text;
      this.protocolSent = true;
      if (input.images?.length) {
        prompt += '\n\n[첨부 이미지 경로]\n' + JSON.stringify(input.images) + '\n이미지 보기 도구로 위 파일들을 확인한 뒤 답변하세요.';
      }
    } else {
      prompt = [
        `[도구 실행 결과: ${input.toolOutput.name}]`,
        input.toolOutput.output,
        '',
        '위 워커 회신과 실제 변경 파일을 직접 확인하세요. 누락·충돌·실패 항목은 직접 통합·수정하거나 재위임하고, 빌드/테스트 검증까지 마친 뒤 최종 답변을 작성하세요.',
      ].join('\n');
    }

    const maxToolHops = 4;
    let currentPrompt = prompt;
    for (let hop = 0; hop <= maxToolHops; hop++) {
      if (signal?.aborted) throw new Error('사용자 요청에 의해 취소되었습니다.');
      const exec = await this.executeSinglePrint(currentPrompt, turnId, signal, 'text' in input ? input.images : undefined);
      if (exec.conversationId) {
        this.threadId = exec.conversationId;
      }
      if (exec.status !== 'SUCCESS') {
        return {
          threadId: this.threadId,
          turnId,
          status: 'failed',
          reason: exec.error || `Antigravity 오케스트레이터 실행 실패 (${exec.status})`,
        };
      }

      const parsedCalls = this.options.onToolCall ? extractAgyToolCalls(exec.response) : { calls: [], commentary: '' };
      if (parsedCalls.calls.length === 0 || !this.options.onToolCall) {
        return {
          threadId: this.threadId,
          turnId,
          status: 'completed',
          finalText: exec.response.trim(),
        };
      }

      if (parsedCalls.commentary) {
        this.options.onProgress?.({
          method: 'item/completed',
          params: { item: { type: 'agentMessage', phase: 'commentary', text: parsedCalls.commentary } },
        });
      }

      const callResults = await Promise.all(parsedCalls.calls.map(async toolCall => {
        this.options.onProgress?.({
          method: 'item/started',
          params: { item: { type: 'dynamicToolCall', tool: toolCall.name } },
        });
        const callId = randomUUID();
        const toolResult = await this.options.onToolCall!({
          callId,
          tool: toolCall.name,
          arguments: toolCall.arguments,
        });
        this.options.onProgress?.({
          method: 'item/completed',
          params: { item: { type: 'dynamicToolCall', tool: toolCall.name } },
        });
        return { toolCall, toolResult };
      }));

      if (callResults.some(r => r.toolResult.success && (r.toolCall.name === 'delegate_work' || r.toolCall.name === 'ask_user'))) {
        return {
          threadId: this.threadId,
          turnId,
          status: 'completed',
          finalText: parsedCalls.commentary || undefined,
        };
      }

      const resultSections = callResults.map(({ toolCall, toolResult }) => {
        const outputText = toolResult.contentItems.map(item => item.text).join('\n');
        return `[도구 실행 결과: ${toolCall.name} (${toolResult.success ? '성공' : '실패'})]\n${outputText}`;
      });
      currentPrompt = [
        ...resultSections,
        '',
        '위 결과를 바탕으로 다음 도구(delegate_work / ask_user)를 호출하거나 사용자에게 최종 답변하세요.',
      ].join('\n');
    }

    return {
      threadId: this.threadId,
      turnId,
      status: 'failed',
      reason: 'Antigravity 오케스트레이터 도구 호출 반복 한도를 초과했습니다.',
    };
  }

  private buildCliArgs(images: readonly string[] = []): string[] {
    const args: string[] = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
    if (this.options.settingsPath) {
      args.push('--settings', this.options.settingsPath);
    }
    if (this.currentModel) {
      args.push('--model', this.currentModel);
    }
    if (this.currentEffort) {
      args.push('--effort', this.currentEffort);
    }
    if (this.currentSandbox === 'danger-full-access') {
      args.push('--dangerously-skip-permissions', '--mode', 'auto');
    } else if (this.currentSandbox === 'workspace-write') {
      args.push('--mode', 'accept-edits');
    } else {
      args.push('--mode', 'plan', '--sandbox');
    }
    if (this.threadId && !isPendingAgyThreadId(this.threadId)) {
      args.push('--conversation', this.threadId);
    }
    for (const dir of new Set(images.map(path => dirname(path)))) args.push('--add-dir', dir);
    return args;
  }

  private executeSinglePrint(prompt: string, turnId: string, signal?: AbortSignal, images: readonly string[] = []): Promise<{
    conversationId?: string;
    status: string;
    response: string;
    error?: string;
  }> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('사용자 요청에 의해 취소되었습니다.'));
        return;
      }
      const args = this.buildCliArgs(images);
      const env = sessionEnvironment(this.options.env, this.options.hcomDir, 'agy');
      const child = spawn(this.options.command, args, {
        cwd: this.options.cwd,
        env,
        stdio: 'pipe',
        shell: false,
        windowsHide: true,
      });
      this.activeChild = child;
      child.stdin.on('error', error => {
        if ((error as NodeJS.ErrnoException).code !== 'EPIPE') child.emit('error', error);
      });
      child.stdin.end(JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n');

      let conversationId: string | undefined;
      let finalStatus = 'SUCCESS';
      let finalResponse = '';
      let streamedText = '';
      let stderr = '';
      let quotaError: string | undefined;
      let timedOut = false;
      let aborted = false;
      let answerStarted = false;
      const seenTools = new Set<number>();

      const timeoutMs = this.options.timeoutMs ?? 300_000;
      let timer: NodeJS.Timeout;
      const resetTimer = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          timedOut = true;
          killProcessTree(child);
        }, timeoutMs);
      };
      timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, timeoutMs);

      const onAbort = () => {
        aborted = true;
        killProcessTree(child);
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
        if (!quotaError && usageLimit(stderr) === 'quota') {
          quotaError = stderr.trim();
          killProcessTree(child);
        }
      });

      const rl = createInterface({ input: child.stdout });
      rl.on('line', line => {
        resetTimer();
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed: Record<string, unknown>;
        try {
          parsed = asObj(JSON.parse(trimmed));
        } catch {
          return;
        }
        const evName = typeof parsed.event === 'string' ? parsed.event : '';
        const topConvId = asNonEmpty(parsed.conversation_id);
        if (topConvId) conversationId = topConvId;
        if (topConvId && this.options.ephemeral) this.threadId = topConvId;

        if (evName === 'step_update') {
          const step = asObj(parsed.step_update);
          const stepConvId = asNonEmpty(step.conversation_id);
          if (stepConvId) conversationId = stepConvId;
          if (stepConvId && this.options.ephemeral) this.threadId = stepConvId;
          const stepType = typeof step.step_type === 'string' ? step.step_type : '';
          const stepState = typeof step.state === 'string' ? step.state : '';
          const stepIndex = typeof step.step_index === 'number' ? step.step_index : -1;
          const textDelta = typeof step.text_delta === 'string' ? step.text_delta : '';

          if (/thinking|reason/i.test(stepType) && textDelta) {
            this.options.onProgress?.({
              method: 'item/reasoning/summaryTextDelta',
              params: { turnId, delta: textDelta },
            });
          } else if (stepType === 'agent_response') {
            if (textDelta) {
              streamedText += textDelta;
              this.options.onProgress?.({
                method: 'item/agentMessage/delta',
                params: { turnId, delta: textDelta },
              });
            }
            if (!answerStarted) {
              answerStarted = true;
              this.options.onProgress?.({
                method: 'item/started',
                params: { item: { type: 'agentMessage', phase: 'final_answer' } },
              });
            }
          } else if (stepType && stepType !== 'user_input') {
            const method = stepState === 'DONE' ? 'item/completed' : (!seenTools.has(stepIndex) ? 'item/started' : null);
            const stepCommand = asNonEmpty(step.command) ?? asNonEmpty(step.title) ?? stepType;
            const stepTool = asNonEmpty(step.tool_name) ?? asNonEmpty(step.name) ?? asNonEmpty(step.title) ?? stepType;
            const stepFile = asNonEmpty(step.file_path) ?? asNonEmpty(step.path) ?? stepType;
            if (method) {
              if (stepIndex >= 0) seenTools.add(stepIndex);
              if (/command|shell|bash|terminal/i.test(stepType)) {
                this.options.onProgress?.({
                  method,
                  params: { item: { type: 'commandExecution', command: stepCommand } },
                });
              } else if (/edit|write|patch|file/i.test(stepType)) {
                this.options.onProgress?.({
                  method,
                  params: { item: { type: 'fileChange', changes: stepFile } },
                });
              } else {
                this.options.onProgress?.({
                  method,
                  params: { item: { type: 'dynamicToolCall', tool: stepTool } },
                });
              }
            }
          }
          return;
        }

        if (evName === 'result') {
          const res = asObj(parsed.result);
          if (res.status === 'ERROR' && usageLimit(JSON.stringify(res)) === 'quota') {
            quotaError = JSON.stringify(res);
            killProcessTree(child);
          }
          const resConvId = asNonEmpty(res.conversation_id);
          if (resConvId) conversationId = resConvId;
          if (resConvId && this.options.ephemeral) this.threadId = resConvId;
          if (typeof res.status === 'string') finalStatus = res.status;
          if (typeof res.response === 'string') finalResponse = res.response;
          const usage = asObj(res.usage);
          const inputTokens = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0;
          const outputTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0;
          const thinkingTokens = typeof usage.thinking_tokens === 'number' ? usage.thinking_tokens : 0;
          const cachedTokens = typeof usage.cached_input_tokens === 'number'
            ? usage.cached_input_tokens
            : (typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : 0);
          if (inputTokens > 0 || outputTokens > 0 || thinkingTokens > 0) {
            this.options.onProgress?.({
              method: 'thread/tokenUsage/updated',
              params: {
                engine: 'agy',
                tokenUsage: {
                  total: {
                    inputTokens,
                    cachedInputTokens: cachedTokens,
                    outputTokens,
                    reasoningOutputTokens: thinkingTokens,
                    totalTokens: inputTokens + outputTokens + thinkingTokens,
                  },
                },
              },
            });
          }
        }
      });

      child.on('error', error => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        rl.close();
        if (this.activeChild === child) this.activeChild = undefined;
        reject(error);
      });

      child.on('close', code => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        rl.close();
        if (this.activeChild === child) this.activeChild = undefined;
        if (quotaError) {
          resolve({ conversationId, status: 'ERROR', response: '', error: quotaError });
          return;
        }
        if (aborted) {
          reject(new Error('사용자 요청에 의해 취소되었습니다.'));
          return;
        }
        if (timedOut) {
          reject(new Error('Antigravity 오케스트레이터 응답 시간이 초과됐습니다.'));
          return;
        }
        if (this.closed) {
          reject(new Error('세션이 종료되었습니다.'));
          return;
        }
        if (code !== 0 && !finalResponse && !streamedText) {
          resolve({
            conversationId,
            status: 'ERROR',
            response: '',
            error: stderr.trim() || `agy CLI가 종료 코드 ${code}로 실패했습니다.`,
          });
          return;
        }
        resolve({
          conversationId,
          status: finalStatus,
          response: finalResponse || streamedText,
          ...(code !== 0 && stderr.trim() ? { error: stderr.trim() } : {}),
        });
      });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const child = this.activeChild;
    this.activeChild = undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
      killProcessTree(child);
      await exited;
    }
    if (this.options.ephemeral && this.threadId && !isPendingAgyThreadId(this.threadId)) {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(this.threadId)) throw new Error('임시 Antigravity 세션 ID가 잘못되었습니다.');
      await promisify(execFile)(this.options.command, ['conversations', 'clean', '--yes', this.threadId], {
        cwd: this.options.cwd, env: sessionEnvironment(this.options.env, this.options.hcomDir, 'agy'), windowsHide: true, timeout: 10_000,
      });
      this.threadId = undefined;
    }
  }
}
