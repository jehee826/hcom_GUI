import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ProjectManager, type HcomClient } from '../src/runtime/index.ts';
import type { ProjectScope } from '../src/hcom/index.ts';

function fakeHcom(scope: ProjectScope): HcomClient {
  return {
    scope, async initialize() {},
    async startCodex(id) { return { projectId: scope.projectId, name: 'orch', sessionId: id, tool: 'adhoc', status: 'listening' }; },
    async stopCodex() {}, async launchWorker() { throw new Error('unused'); }, async resumeWorker() { throw new Error('unused'); },
    async probeWorker() { throw new Error('unused'); }, async verifyResumedWorker(worker) { return worker; },
    async stopWorker() {}, async stopWorkerByName() {}, async stopLaunch() {},
    async listParticipants() { return []; }, async getStoppedWorker() { return undefined; },
    async settleWorker() { return true; }, async readTerminal() { return { ready: true, promptEmpty: true, inputText: '', lines: [] }; },
    async send() { throw new Error('unused'); }, follow() { return async () => {}; },
  };
}

test('프로젝트 삭제는 생성 증명된 registry만 지우고 레거시/가져오기/추정 ID를 보존한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-security-ownership-'));
  const folder = join(root, 'project'); mkdirSync(folder);
  const deleted: string[] = [];
  const manager = new ProjectManager({ dataDir: join(root, 'data'), codexCommand: 'mock', createHcom: fakeHcom,
    createCodex: async () => ({ async startThread() { throw new Error('unused'); }, async resumeThread(id) { return id; },
      async runTurn() { throw new Error('모델 호출 금지'); }, async deleteThread(id) { deleted.push(id); }, async close() {} }),
  });
  try {
    const snapshot = manager.registerProject(folder); const projectId = snapshot.project.projectId; const workerId = snapshot.workers[0]!.workerId;
    manager.store.updateCodexSession(projectId, { threadId: 'legacy-main' });
    manager.store.updateWorker(projectId, workerId, { aiEngine: 'codex', conversationId: 'legacy-worker' });
    assert.deepEqual(manager.store.listCodexThreadLinks(projectId), []);
    manager.store.linkCodexThread(projectId, 'created-here', true);
    manager.store.linkCodexThread(projectId, 'imported', false);
    const legacy = new DatabaseSync(manager.store.dbPath);
    legacy.prepare('INSERT INTO codex_thread_links(project_id, thread_id, owned, ownership_version) VALUES (?, ?, 1, 0)').run(projectId, 'legacy-guessed-owned');
    legacy.close();
    assert.equal(manager.store.listCodexThreadLinks(projectId).find(link => link.threadId === 'legacy-guessed-owned')?.owned, false);
    await manager.deleteProject(projectId);
    assert.deepEqual(deleted, ['created-here']);
    assert.equal(manager.store.getProject(projectId), undefined);
  } finally { await manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); }
});

test('첨부 디스크 정리 실패 시 DB와 오류를 보존하고 삭제 재요청으로 정리한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-security-cleanup-'));
  const folder = join(root, 'project'); mkdirSync(folder);
  const manager = new ProjectManager({ dataDir: join(root, 'data'), codexCommand: 'unused', createHcom: fakeHcom });
  try {
    const snapshot = manager.registerProject(folder); const projectId = snapshot.project.projectId;
    const target = join(root, 'data', 'projects', projectId);
    mkdirSync(join(root, 'data', 'projects'), { recursive: true });
    writeFileSync(target, 'mock blocked directory');
    await assert.rejects(manager.deleteProject(projectId), /정리 대기.*다시 요청/);
    assert.ok(manager.store.getProject(projectId));
    assert.match(manager.store.getCodexSession(projectId)?.lastError ?? '', /정리 대기/);
    assert.ok(existsSync(target));
    rmSync(target);
    mkdirSync(join(target, 'attachments'), { recursive: true });
    writeFileSync(join(target, 'attachments', 'fake.txt'), 'fake attachment');
    await manager.deleteProject(projectId);
    assert.equal(manager.store.getProject(projectId), undefined);
    assert.equal(existsSync(target), false);
    assert.equal(existsSync(folder), true);
  } finally { await manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); }
});

test('자동 엔진 전환은 이전 Q/A와 첨부 절대 경로를 새 공급자에게 보내지 않는다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-security-handoff-'));
  const folder = join(root, 'project'); mkdirSync(folder);
  const prompts: string[] = [];
  const manager = new ProjectManager({ dataDir: join(root, 'data'), codexCommand: 'mock', createHcom: fakeHcom,
    createAgyOrchestrator: async () => ({ async startThread() { return 'agy-pending-fake'; }, async resumeThread(id) { return id; },
      async runTurn(input) { if ('text' in input) prompts.push(input.text); return { threadId: 'agy-fake', turnId: 'fake', status: 'completed', finalText: 'new answer' }; }, async close() {} }),
  });
  try {
    const snapshot = manager.registerProject(folder); const projectId = snapshot.project.projectId;
    manager.store.acceptRequest({ projectId, requestId: 'old', prompt: 'OLD PRIVATE QUESTION', mode: 'codex', attachments: [
      { id: '12345678-1234-1234-1234-123456789abc', name: 'PRIVATE_IMAGE', kind: 'image', mime: 'image/png', size: 1, frames: [] },
    ] });
    manager.store.updateRequest(projectId, 'old', { status: 'completed', finalText: 'OLD PRIVATE ANSWER', userReplies: [
      { replyKey: 'old-reply', question: 'OLD FOLLOWUP', answer: 'OLD SECRET REPLY', createdAt: new Date().toISOString() },
    ] });
    await manager.switchOrchestratorEngine(projectId, 'agy');
    await manager.submitRequest(projectId, 'new', 'NEW QUESTION');
    assert.equal(prompts.length, 1);
    assert.match(prompts[0]!, /NEW QUESTION/);
    assert.doesNotMatch(prompts[0]!, /OLD PRIVATE|OLD FOLLOWUP|OLD SECRET|PRIVATE_IMAGE|이전 AI 세션 맥락 인계|attachments|12345678-1234/);
  } finally { await manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); }
});
