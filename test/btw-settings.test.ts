import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ProjectManager, type CodexClient } from '../src/runtime/index.ts';
import { startGuiServer } from '../src/server/index.ts';

test('/btw 설정은 요청 클라이언트에만 적용하며 기본값·엔진 전환·명시적 초기화와 API 입력 검증을 유지한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-btw-settings-'));
  const folder = join(root, 'project');
  mkdirSync(folder);
  const calls: Array<{ engine: string; model?: string | null; effort?: string | null; serviceTier?: string | null; sandbox?: string }> = [];
  let closed = 0;
  const client = (): CodexClient => ({
    async startThread() { return 'side-thread'; },
    async resumeThread(id) { return id; },
    async runTurn() { return { threadId: 'side-thread', turnId: 'side-turn', status: 'completed', finalText: 'side answer' }; },
    async close() { closed++; },
  });
  const manager = new ProjectManager({
    dataDir: join(root, 'data'),
    codexCommand: 'fake',
    model: 'global-model',
    codexEffort: 'low',
    createCodex: async options => { calls.push({ engine: 'codex', ...options }); return client(); },
    createAgyOrchestrator: async options => { calls.push({ engine: 'agy', ...options }); return client(); },
  });
  let server: Awaited<ReturnType<typeof startGuiServer>> | undefined;
  try {
    const snapshot = manager.registerProject(folder);
    const id = snapshot.project.projectId;
    manager.updateCodexSettings(id, { model: 'main-model', reasoningEffort: 'medium', serviceTier: 'priority' });
    const mainBefore = manager.getProjectSnapshot(id).codex;

    // 미지정 설정은 기존 메인 설정을 사용한다.
    const inherited = await manager.askSideQuestion(id, 'legacy question');
    assert.equal(inherited.model, 'main-model');
    assert.equal(inherited.reasoningEffort, 'medium');
    assert.equal(inherited.serviceTier, 'priority');
    assert.equal(calls.at(-1)?.sandbox, 'read-only');

    const custom = await manager.askSideQuestion(id, 'custom question', [], {
      aiEngine: 'codex', model: 'side-model', reasoningEffort: 'high', serviceTier: null,
    });
    assert.equal(custom.model, 'side-model');
    assert.equal(custom.reasoningEffort, 'high');
    assert.equal(custom.serviceTier, null);
    assert.equal(calls.at(-1)?.model, 'side-model');
    assert.equal(calls.at(-1)?.effort, 'high');
    assert.equal(calls.at(-1)?.serviceTier, undefined);

    // null은 메인 설정 상속이 아니라 CLI 기본값 선택이다.
    const reset = await manager.askSideQuestion(id, 'default question', [], { model: null, reasoningEffort: null, serviceTier: null });
    assert.equal(reset.model, null);
    assert.equal(reset.reasoningEffort, null);
    assert.equal(calls.at(-1)?.model, undefined);
    assert.equal(calls.at(-1)?.effort, undefined);

    const switched = await manager.askSideQuestion(id, 'other engine', [], { aiEngine: 'agy' });
    assert.equal(switched.engine, 'agy');
    assert.equal(switched.model, null);
    assert.equal(switched.reasoningEffort, null);
    assert.equal(switched.serviceTier, null);
    assert.equal(calls.at(-1)?.engine, 'agy');
    assert.equal(calls.at(-1)?.model, undefined);
    assert.equal(calls.at(-1)?.serviceTier, undefined);
    assert.equal(calls.at(-1)?.sandbox, 'read-only');

    const agy = await manager.askSideQuestion(id, 'custom agy', [], { aiEngine: 'agy', model: 'agy-model', reasoningEffort: 'low', serviceTier: 'priority' });
    assert.equal(agy.model, 'agy-model');
    assert.equal(agy.reasoningEffort, 'low');
    assert.equal(agy.serviceTier, null);
    assert.equal(calls.at(-1)?.serviceTier, undefined);

    server = await startGuiServer({
      manager, appVersion: '1.3.0',
      getModels: async () => ({ codex: [], agy: [], cachedAt: new Date().toISOString() }),
    });
    const headers = { 'x-hcom-token': server.token, 'content-type': 'application/json' };
    const endpoint = `${server.baseUrl}/api/projects/${id}/btw`;
    const beforeInvalid = calls.length;
    for (const invalid of [
      { aiEngine: 'other' }, { aiEngine: null }, { model: '' }, { model: 123 }, { model: {} },
      { model: 'bad\nmodel' }, { model: 'm'.repeat(257) }, { reasoningEffort: 'unknown' }, { serviceTier: 'fast' },
    ]) {
      const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ question: 'test', ...invalid }) });
      assert.equal(response.status, 400);
    }
    assert.equal(calls.length, beforeInvalid);
    const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({
      question: 'valid settings', aiEngine: 'codex', model: 'side-api', reasoningEffort: 'high', serviceTier: 'priority',
    }) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      answer: 'side answer', engine: 'codex', model: 'side-api', reasoningEffort: 'high', serviceTier: 'priority',
    });
    assert.deepEqual(manager.getProjectSnapshot(id).codex, mainBefore);
    assert.equal(manager.store.listRequests(id).length, 0);
    assert.equal(closed, calls.length);
  } finally {
    await server?.close();
    await manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});
