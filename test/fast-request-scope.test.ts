import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { SessionOptions, TurnResult } from '../src/codex/index.ts';
import type {
  ActiveParticipant,
  HcomEvent,
  ProjectScope,
  Receipt,
  StoppedParticipant,
  TerminalState,
} from '../src/hcom/index.ts';
import type { GitInspector } from '../src/projects/git.ts';
import { ProjectManager, type CodexClient, type HcomClient } from '../src/runtime/index.ts';
import {
  buildOrchestratorDeveloperInstructions,
  buildRequestModeInstructions,
  isFastRequestPrompt,
} from '../src/runtime/orchestrator-prompt.ts';

test('isFastRequestPrompt와 모드 지시 빌더는 접두부/raw /fast만 인식하고 본문·인용·과거 인계 오탐을 방지한다', () => {
  // 레거시/신규 UI 접두부 및 raw /fast 인식
  assert.equal(
    isFastRequestPrompt('[모드: /fast — 워커 위임(delegate_work) 없이 오케스트레이터가 직접 가장 빠르고 간결하게 처리하세요.]\n\n수정해줘'),
    true,
  );
  assert.equal(
    isFastRequestPrompt('[모드: /fast — 이번 요청에만 워커 위임 없이 직접 처리하세요.]\n\n수정해줘'),
    true,
  );
  assert.equal(isFastRequestPrompt('/fast 빠르게 정리해줘'), true);
  assert.equal(isFastRequestPrompt('  /fast\n빠르게 정리해줘'), true);

  // 본문·인용·과거 인계·다른 모드 오탐 방지
  assert.equal(isFastRequestPrompt('일반 요청 본문에서 /fast 언급'), false);
  assert.equal(isFastRequestPrompt('> /fast 인용된 내용'), false);
  assert.equal(isFastRequestPrompt('[이전 AI 대화 맥락 인계]\n[모드: /fast — ...]\n\n이어서 처리'), false);
  assert.equal(isFastRequestPrompt('[모드: /plan — 설계만 작성]\n\n/fast 참고'), false);
  assert.equal(isFastRequestPrompt('/faster 처리해줘'), false);

  const fastInst = buildRequestModeInstructions('/fast 테스트');
  assert.match(fastInst, /이번 요청 1회 한정/);
  assert.match(fastInst, /위임을 금지/);
  assert.match(fastInst, /다음 새 요청에서는 기본/);

  const normalInst = buildRequestModeInstructions('일반 요청');
  assert.match(normalInst, /기본 모드/);
  assert.match(normalInst, /이어지지 않으며/);
  assert.match(normalInst, /위임할 수 있습니다/);
  assert.match(normalInst, /강제 위임은 하지 마세요/);

  const devInst = buildOrchestratorDeveloperInstructions('Demo', []);
  assert.match(devInst, /해당 요청 1회/);
  assert.match(devInst, /덮어쓰지 않도록/);
});

test('/fast 요청은 ask_user 재개까지 위임을 차단하고 다음 일반 요청에서는 즉시 위임이 허용된다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-fast-scope-'));
  const dataDir = join(root, 'data');
  const repoDir = join(root, 'proj');
  mkdirSync(repoDir, { recursive: true });

  const capturedTexts: string[] = [];
  const delegateResultsInFast: Array<{ success: boolean; text: string }> = [];
  let hcomSendCount = 0;
  let nextEventId = 1;
  const listeners = new Set<(ev: HcomEvent) => void>();
  const emitHcom = (ev: HcomEvent) => {
    for (const fn of listeners) fn(ev);
  };

  const fakeGit: GitInspector = {
    resolveProject(folderPath: string) {
      const key = folderPath.toLowerCase();
      return {
        isGitRepo: false,
        rootPath: folderPath,
        rootKey: key,
        gitCommonDir: folderPath,
        gitCommonDirKey: key,
        defaultName: 'proj',
      };
    },
    readSnapshot() {
      return {
        branchStatus: 'Git 없음',
        commitStatus: '',
      };
    },
  };

  const createCodex = async (options: SessionOptions): Promise<CodexClient> => ({
    async startThread() {
      return 'thread-fast-1';
    },
    async resumeThread(id) {
      return id;
    },
    async runTurn(input): Promise<TurnResult> {
      if ('text' in input) {
        capturedTexts.push(input.text);
      }

      // 1단계: /fast 요청 초기 턴 -> ask_user로 확인 요청
      if ('text' in input && input.text.includes('빠르게 확인 후 수정')) {
        await options.onToolCall?.({
          tool: 'ask_user',
          callId: 'ask-1',
          arguments: { question: '어느 파일을 수정할까요?' },
        });
        return { threadId: 'thread-fast-1', turnId: 'turn-1', status: 'completed' };
      }

      // 2단계: /fast 요청 ask_user 회신 재개 턴 -> delegate_work 시도 시 거절 확인 후 직접 완료
      if ('text' in input && input.text.includes('[사용자 답변]')) {
        const workersRes = await options.onToolCall?.({ tool: 'list_workers', callId: 'lw-1', arguments: {} });
        const workers = JSON.parse(workersRes?.contentItems?.[0]?.text ?? '[]') as Array<{ workerId: string }>;
        const delRes = await options.onToolCall?.({
          tool: 'delegate_work',
          callId: 'dw-fast',
          arguments: { workerId: workers[0]!.workerId, task: '워커가 대신 수정' },
        });
        delegateResultsInFast.push({
          success: Boolean(delRes?.success),
          text: delRes?.contentItems?.[0]?.text ?? '',
        });
        return {
          threadId: 'thread-fast-1',
          turnId: 'turn-2',
          status: 'completed',
          finalText: '오케스트레이터가 직접 완료함',
        };
      }

      // 3단계: 다음 일반 요청 -> delegate_work 정상 허용 및 위임 완료
      if ('text' in input && input.text.includes('워커에게 위임해줘')) {
        const workersRes = await options.onToolCall?.({ tool: 'list_workers', callId: 'lw-2', arguments: {} });
        const workers = JSON.parse(workersRes?.contentItems?.[0]?.text ?? '[]') as Array<{ workerId: string }>;
        const delRes = await options.onToolCall?.({
          tool: 'delegate_work',
          callId: 'dw-normal',
          arguments: { workerId: workers[0]!.workerId, task: '일반 요청 위임 작업' },
        });
        assert.equal(delRes?.success, true);
        return { threadId: 'thread-fast-1', turnId: 'turn-3', status: 'needs_final_answer' };
      }

      return {
        threadId: 'thread-fast-1',
        turnId: 'turn-4',
        status: 'completed',
        finalText: '위임 검수 후 완료함',
      };
    },
    async close() {},
  });

  const createHcom = (scope: ProjectScope): HcomClient => ({
    scope: Object.freeze({ ...scope }),
    async initialize() {},
    async startCodex(threadId) {
      return { projectId: scope.projectId, name: 'cdx', sessionId: threadId, tool: 'adhoc', status: 'active' };
    },
    async stopCodex() {},
    async launchWorker() {
      return Object.freeze({ name: 'varo', batchId: 'b1', readiness: 'ready' as const });
    },
    async resumeWorker(w) {
      return Object.freeze({ name: w.name, batchId: 'b2', readiness: 'ready' as const });
    },
    async probeWorker(name) {
      return {
        projectId: scope.projectId,
        name,
        sessionId: 'conv-varo',
        status: 'listening',
        tool: 'antigravity',
        directory: scope.cwd,
        hooksBound: true,
        processBound: true,
        evidence: 'hcom-managed-binding',
      };
    },
    async verifyResumedWorker(w) {
      return w;
    },
    async stopWorker() {},
    async stopWorkerByName() {},
    async stopLaunch() {},
    async listParticipants(): Promise<ActiveParticipant[]> {
      return [{
        projectId: scope.projectId,
        name: 'varo',
        baseName: 'varo',
        tool: 'antigravity',
        status: 'listening',
        sessionId: 'conv-varo',
        directory: scope.cwd,
        hooksBound: true,
        processBound: true,
      }];
    },
    async getStoppedWorker(): Promise<StoppedParticipant | undefined> {
      return { projectId: scope.projectId, name: 'varo', tool: 'antigravity', sessionId: 'conv-varo', directory: scope.cwd };
    },
    async settleWorker() {
      return true;
    },
    async readTerminal(): Promise<TerminalState> {
      return { ready: true, promptEmpty: true, inputText: '', lines: ['>'] };
    },
    async send(sender, target, text): Promise<Receipt> {
      hcomSendCount += 1;
      const eventId = nextEventId++;
      emitHcom({
        projectId: scope.projectId,
        id: eventId,
        type: 'message',
        data: { from: sender.name, sender_kind: 'instance', intent: 'request', delivered_to: [target.name], text },
      });
      setTimeout(() => {
        emitHcom({
          projectId: scope.projectId,
          id: nextEventId++,
          type: 'message',
          instance: target.name,
          data: {
            from: target.name,
            sender_kind: 'instance',
            scope: 'mentions',
            intent: 'inform',
            reply_to: String(eventId),
            delivered_to: [sender.name],
            text: '워커 작업 완료',
          },
        });
      }, 15);
      return { eventId, deliveredTo: [target.name] };
    },
    follow(_afterId, onEvent) {
      listeners.add(onEvent);
      return async () => {
        listeners.delete(onEvent);
      };
    },
  });

  const manager = new ProjectManager({
    dataDir,
    codexCommand: 'fake',
    git: fakeGit,
    pollIntervalMs: 20,
    replyTimeoutMs: 5000,
    createCodex,
    createHcom,
  });

  try {
    const snap = manager.registerProject(repoDir, { name: 'Fast Scope Proj' });
    const projectId = snap.project.projectId;
    assert.equal(snap.workers.length, 1);

    const fastPrompt = '[모드: /fast — 워커 위임(delegate_work) 없이 오케스트레이터가 직접 가장 빠르고 간결하게 처리하세요.]\n\n빠르게 확인 후 수정해줘';
    const waitingReq = await manager.submitRequest(projectId, 'req-fast-1', fastPrompt);
    assert.equal(waitingReq.status, 'waiting_user');
    assert.equal(manager.store.getRequest(projectId, 'req-fast-1')?.prompt, fastPrompt);
    assert.match(capturedTexts[0] ?? '', /\[현재 요청 모드 지시 — \/fast \(이번 요청 1회 한정\)\]/);

    // ask_user 회신으로 같은 requestId 재개 -> /fast 모드 지시 유지 + delegate_work 거절 + 워커 상태 불변
    const resumed = await manager.replyToRequest(projectId, 'req-fast-1', 'reply-1', 'src/a.ts만 수정하세요');
    assert.equal(resumed.request.status, 'completed');
    assert.match(capturedTexts[1] ?? '', /\[현재 요청 모드 지시 — \/fast \(이번 요청 1회 한정\)\]/);
    assert.equal(delegateResultsInFast[0]?.success, false);
    assert.match(delegateResultsInFast[0]?.text ?? '', /\/fast 모드/);
    assert.equal(hcomSendCount, 0);
    assert.equal(manager.getProjectSnapshot(projectId).workers[0]?.status, 'stopped');

    // 다음 일반 요청 -> 기본 모드 복귀 + delegate_work 정상 허용
    const normalReq = await manager.submitRequest(projectId, 'req-normal-2', '이제 워커에게 위임해줘');
    assert.equal(normalReq.status, 'completed');
    assert.equal(normalReq.finalText, '위임 검수 후 완료함');
    assert.match(capturedTexts[2] ?? '', /\[현재 요청 모드 지시 — 기본 모드\]/);
    assert.equal(hcomSendCount, 1);
  } finally {
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});
