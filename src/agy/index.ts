import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { isAbsolute, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import type { CodexSandboxMode, DynamicTool, Progress, ToolOutput, ToolResult, TurnResult } from '../codex/index.ts';
import { sessionEnvironment } from '../session-env.ts';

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
  readonly dynamicTools?: DynamicTool[];
  readonly onToolCall?: (params: Record<string, unknown>) => Promise<ToolResult>;
  readonly onProgress?: (event: Progress) => void;
}

interface ParsedToolCall {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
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

export function extractAgyToolCall(text: string): ParsedToolCall | null {
  const match = text.match(/```hcom_tool_call\s*([\s\S]*?)```/i);
  if (!match) return null;
  const rawJson = match[1]?.trim() ?? '';
  if (!rawJson) return null;
  try {
    const parsed = asObj(JSON.parse(rawJson));
    const name = asNonEmpty(parsed.name);
    if (!name) return null;
    const args = asObj(parsed.arguments);
    const before = text.slice(0, match.index).trim();
    return { name, arguments: args, commentary: before };
  } catch {
    return null;
  }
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
    this.currentSandbox = options.sandbox ?? 'danger-full-access';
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
    if (!this.options.dynamicTools?.length || !this.options.onToolCall) return '';
    return [
      '[hcom_gui 오케스트레이터 도구 규칙]',
      '당신은 hcom_gui 오케스트레이터입니다. 워커 목록 조회·작업 위임·사용자 질문이 필요할 때 셸에서 hcom이나 agy를 직접 실행하지 말고, 응답 끝에 아래 형식의 코드블록 하나만 출력하세요:',
      '```hcom_tool_call',
      '{"name":"list_workers","arguments":{}}',
      '```',
      '사용 가능한 도구:',
      '- list_workers: {} (현재 프로젝트 워커 목록/상태 조회)',
      '- delegate_work: {"workerId":"<ID>","task":"<작업 내용>"} (한 턴에 한 워커에게 작업 위임)',
      '- ask_user: {"question":"<질문>","options":["선택지1","선택지2"]} (사용자 확인이 필요할 때)',
      '도구 호출이 필요 없는 일반 질문은 코드블록 없이 바로 답변하세요.',
      '',
    ].join('\n');
  }

  async runTurn(input: { text: string } | { toolOutput: ToolOutput }): Promise<TurnResult> {
    if (this.closed) throw new Error('세션이 이미 종료되었습니다.');
    if (!this.threadId) throw new Error('세션을 먼저 시작하거나 재개해야 합니다.');
    if (this.activeChild) throw new Error('이미 진행 중인 턴이 있습니다.');

    const turnId = randomUUID();
    this.options.onProgress?.({ method: 'turn/started', params: { turnId } });

    let prompt: string;
    if ('text' in input) {
      const text = input.text.trim();
      if (!text) throw new Error('턴 입력이 비어 있습니다.');
      const header = !this.protocolSent ? this.buildToolHeader() : '';
      prompt = header ? `${header}${text}` : text;
      this.protocolSent = true;
    } else {
      prompt = [
        `[도구 실행 결과: ${input.toolOutput.name}]`,
        input.toolOutput.output,
        '',
        '위 워커 회신을 검수하세요. 추가 보완 위임이 필요하면 delegate_work hcom_tool_call 블록을 출력하고, 충분하면 사용자에게 최종 답변을 작성하세요.',
      ].join('\n');
    }

    const maxToolHops = 4;
    let currentPrompt = prompt;
    for (let hop = 0; hop <= maxToolHops; hop++) {
      const exec = await this.executeSinglePrint(currentPrompt, turnId);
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

      const toolCall = this.options.onToolCall ? extractAgyToolCall(exec.response) : null;
      if (!toolCall || !this.options.onToolCall) {
        return {
          threadId: this.threadId,
          turnId,
          status: 'completed',
          finalText: exec.response.trim(),
        };
      }

      if (toolCall.commentary) {
        this.options.onProgress?.({
          method: 'item/completed',
          params: { item: { type: 'agentMessage', phase: 'commentary', text: toolCall.commentary } },
        });
      }
      this.options.onProgress?.({
        method: 'item/started',
        params: { item: { type: 'dynamicToolCall', tool: toolCall.name } },
      });

      const callId = randomUUID();
      const toolResult = await this.options.onToolCall({
        callId,
        tool: toolCall.name,
        arguments: toolCall.arguments,
      });

      this.options.onProgress?.({
        method: 'item/completed',
        params: { item: { type: 'dynamicToolCall', tool: toolCall.name } },
      });

      const outputText = toolResult.contentItems.map(item => item.text).join('\n');
      if (toolResult.success && (toolCall.name === 'delegate_work' || toolCall.name === 'ask_user')) {
        return {
          threadId: this.threadId,
          turnId,
          status: 'completed',
          finalText: toolCall.commentary || undefined,
        };
      }

      currentPrompt = [
        `[도구 실행 결과: ${toolCall.name} (${toolResult.success ? '성공' : '실패'})]`,
        outputText,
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

  private buildCliArgs(prompt: string): string[] {
    const args: string[] = ['--output-format', 'stream-json'];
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
    args.push('--print', prompt);
    return args;
  }

  private executeSinglePrint(prompt: string, turnId: string): Promise<{
    conversationId?: string;
    status: string;
    response: string;
    error?: string;
  }> {
    return new Promise((resolve, reject) => {
      const args = this.buildCliArgs(prompt);
      const env = sessionEnvironment(this.options.env, this.options.hcomDir);
      const child = spawn(this.options.command, args, {
        cwd: this.options.cwd,
        env,
        stdio: 'pipe',
        shell: false,
        windowsHide: true,
      });
      this.activeChild = child;
      child.stdin.end();

      let conversationId: string | undefined;
      let finalStatus = 'SUCCESS';
      let finalResponse = '';
      let streamedText = '';
      let stderr = '';
      let timedOut = false;
      let answerStarted = false;
      const seenTools = new Set<number>();

      const timeoutMs = this.options.timeoutMs ?? 300_000;
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill(); } catch {}
      }, timeoutMs);

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => { stderr += chunk; });

      const rl = createInterface({ input: child.stdout });
      rl.on('line', line => {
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

        if (evName === 'step_update') {
          const step = asObj(parsed.step_update);
          const stepConvId = asNonEmpty(step.conversation_id);
          if (stepConvId) conversationId = stepConvId;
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
            if (textDelta) streamedText += textDelta;
            if (!answerStarted) {
              answerStarted = true;
              this.options.onProgress?.({
                method: 'item/started',
                params: { item: { type: 'agentMessage', phase: 'final_answer' } },
              });
            }
          } else if (stepType && stepType !== 'user_input') {
            const method = stepState === 'DONE' ? 'item/completed' : (!seenTools.has(stepIndex) ? 'item/started' : null);
            if (method) {
              if (stepIndex >= 0) seenTools.add(stepIndex);
              if (/command|shell|bash|terminal/i.test(stepType)) {
                this.options.onProgress?.({
                  method,
                  params: { item: { type: 'commandExecution', command: stepType } },
                });
              } else if (/edit|write|patch|file/i.test(stepType)) {
                this.options.onProgress?.({
                  method,
                  params: { item: { type: 'fileChange', changes: stepType } },
                });
              } else {
                this.options.onProgress?.({
                  method,
                  params: { item: { type: 'dynamicToolCall', tool: stepType } },
                });
              }
            }
          }
          return;
        }

        if (evName === 'result') {
          const res = asObj(parsed.result);
          const resConvId = asNonEmpty(res.conversation_id);
          if (resConvId) conversationId = resConvId;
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
        rl.close();
        if (this.activeChild === child) this.activeChild = undefined;
        reject(error);
      });

      child.on('close', code => {
        clearTimeout(timer);
        rl.close();
        if (this.activeChild === child) this.activeChild = undefined;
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
      try { child.kill(); } catch {}
    }
  }
}
