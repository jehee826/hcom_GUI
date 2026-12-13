import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ProjectManager, type HcomClient } from '../src/runtime/index.ts';
import { startGuiServer } from '../src/server/index.ts';

test('Desktop 세션은 원래 ID로 재개하고 기록을 중복 가져오지 않으며 외부 원본을 삭제하지 않는다', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'hcom-import-')));
  const folder = join(root, 'project'); mkdirSync(folder);
  const canonicalFolder = realpathSync.native(folder);
  const inputs: string[] = [], resumed: string[] = [], deleted: string[] = [];
  let starts = 0, blocked = false, wrongFolder = false;
  const manager = new ProjectManager({ dataDir: join(root, 'data'), codexCommand: 'fake',
    createHcom: scope => ({ scope, async initialize() {}, async listParticipants() { return []; }, follow() { return async () => {}; },
      async startCodex(id: string) { return { projectId: scope.projectId, name: 'main', sessionId: id, tool: 'adhoc', status: 'ready' }; }, async stopCodex() {},
    }) as unknown as HcomClient,
    createCodex: async () => {
      let currentId = '';
      return {
        async startThread() { starts++; return 'unexpected-new'; },
        async resumeThread(id) { if (blocked) throw new Error('already has an active writer'); resumed.push(id); currentId = id; return id; },
        async listThreads(options) {
          assert.equal(realpathSync.native(options.cwd), canonicalFolder);
          return { threads: [{ id: 'desktop', cwd: canonicalFolder, name: 'My session', preview: 'hello' }, { id: 'foreign', cwd: root }], nextCursor: 'next' };
        },
        async readThread(id) { return { id, cwd: wrongFolder ? root : canonicalFolder, createdAt: 1000, turns: [{ id: 'old-turn', status: 'completed', startedAt: 1001, completedAt: 1002,
          items: [{ type: 'userMessage', content: [{ type: 'text', text: 'old question' }] }, { type: 'agentMessage', phase: 'final_answer', text: 'old answer' }] }] }; },
        async runTurn(input) { inputs.push('text' in input ? input.text : 'tool'); return { threadId: currentId, turnId: 'new-turn', status: 'completed', finalText: 'continued' }; },
        async deleteThread(id) { deleted.push(id); }, async close() {},
      };
    },
  });
  const server = await startGuiServer({ manager, token: 'import-test', appVersion: '1.5.0' });
  const headers = { 'x-hcom-token': 'import-test', 'content-type': 'application/json' };
  try {
    const id = manager.registerProject(canonicalFolder).project.projectId;
    manager.store.updateCodexSession(id, { threadId: 'prior' });
    const response = await fetch(`${server.baseUrl}/api/projects/${id}/codex/sessions`, { headers });
    const rawBody = await response.text();
    assert.equal(response.status, 200, `GET /codex/sessions 실패(${response.status}): ${rawBody}`);
    const list = JSON.parse(rawBody) as { threads: Array<{ id: string }>; nextCursor: string | null };
    assert.deepEqual(list.threads.map(t => t.id), ['desktop']);
    assert.equal(list.nextCursor, 'next');
    blocked = true;
    await assert.rejects(manager.importCodexSession(id, 'desktop'), /다른 앱에서 사용 중/);
    assert.equal(manager.getProjectSnapshot(id).codex.threadId, 'prior');
    assert.equal(manager.listRequests(id).length, 0);
    blocked = false; wrongFolder = true;
    await assert.rejects(manager.importCodexSession(id, 'desktop'), /현재 프로젝트 폴더/);
    wrongFolder = false;
    const imported = await manager.importCodexSession(id, 'desktop');
    assert.equal(imported.importedCount, 1);
    assert.equal(imported.snapshot.codex.threadId, 'desktop');
    const message = manager.listRequests(id)[0]!;
    assert.equal(message.prompt, 'old question');
    assert.equal(message.finalText, 'old answer');
    assert.equal(message.createdAt, new Date(1001000).toISOString());
    await manager.importCodexSession(id, 'desktop');
    assert.equal(manager.listRequests(id).length, 1);
    await manager.submitRequest(id, 'continue', 'continue here');
    assert.deepEqual(inputs, ['continue here']);
    assert.equal(starts, 0);
    assert.deepEqual(resumed, ['desktop']);
    const bad = await fetch(`${server.baseUrl}/api/projects/${id}/codex/sessions/import`, { method: 'POST', headers, body: JSON.stringify({ threadId: '../wrong' }) });
    assert.equal(bad.status, 400);
    await manager.deleteProject(id);
    assert.ok(!deleted.includes('desktop'));
  } finally { await server.close(); await manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); }
});
