import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ProjectManager, type CodexClient } from '../src/runtime/index.ts';
import { CodexSession } from '../src/codex/index.ts';
import { AgyOrchestratorSession } from '../src/agy/index.ts';
import { startGuiServer } from '../src/server/index.ts';

test('사이드창은 세션을 재사용하고 닫기·설정 변경·앱 종료에서 자체 세션만 정리한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-side-lifecycle-'));
  const folder = join(root, 'project'); mkdirSync(folder);
  const clients: Array<{ texts: string[]; closed: number; ephemeral: boolean | undefined }> = [];
  const manager = new ProjectManager({ dataDir: join(root, 'data'), codexCommand: 'fake', createCodex: async options => {
    const entry = { texts: [] as string[], closed: 0, ephemeral: options.ephemeral }; clients.push(entry);
    return {
      async startThread() { return 'side'; }, async resumeThread(id) { return id; },
      async runTurn(input) { entry.texts.push('text' in input ? input.text : ''); return { threadId: 'side', turnId: 'turn', status: 'completed', finalText: 'answer' }; },
      async close() { entry.closed++; },
    };
  }});
  try {
    const id = manager.registerProject(folder).project.projectId;
    const original = manager.getProjectSnapshot(id).codex;
    await manager.askSideQuestion(id, 'first', [], {}, 'one');
    await manager.askSideQuestion(id, 'second', [{ question: 'first', answer: 'answer' }], {}, 'one');
    assert.equal(clients.length, 1);
    assert.equal(clients[0]!.ephemeral, true);
    assert.match(clients[0]!.texts[0]!, /프로젝트 컨텍스트/);
    assert.equal(clients[0]!.texts[1], 'second');
    await manager.askSideQuestion(id, 'other window', [], {}, 'two');
    assert.equal(clients.length, 2);
    await manager.closeSideQuestion(id, 'one');
    await manager.closeSideQuestion(id, 'one');
    assert.equal(clients[0]!.closed, 1);
    assert.equal(clients[1]!.closed, 0);
    await assert.rejects(manager.askSideQuestion(id, 'late request', [], {}, 'one'), /닫힌/);
    await manager.askSideQuestion(id, 'new model', [{ question: 'other window', answer: 'answer' }], { model: 'another-model' }, 'two');
    assert.equal(clients[1]!.closed, 1);
    assert.equal(clients.length, 3);
    assert.match(clients[2]!.texts[0]!, /other window/);
    assert.deepEqual(manager.getProjectSnapshot(id).codex, original);
    assert.equal(manager.store.listRequests(id).length, 0);
    await manager.detachAll();
    assert.equal(clients[2]!.closed, 1);
  } finally { await manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); }
});

test('생성 중 닫기와 HTTP 응답 도중 취소에서도 세션을 한 번 정리하고 메인 상태를 보존한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-side-cancel-'));
  const folder = join(root, 'project'); mkdirSync(folder);
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void; const ready = new Promise<void>(resolve => { started = resolve; });
  let closed = 0, turns = 0, cancelled = false;
  const manager = new ProjectManager({dataDir: join(root, 'data'), codexCommand: 'fake', createCodex: async (): Promise<CodexClient> => {
    await gate;
    return {
      async startThread() { return 'side'; }, async resumeThread(id) { return id; },
      async runTurn(_input, signal) { turns++; started(); return new Promise((_resolve, reject) => { signal!.addEventListener('abort', () => { cancelled = true; reject(new Error('cancelled')); }, { once: true }); }); },
      async close() { closed++; },
    };
  }});
  let server: Awaited<ReturnType<typeof startGuiServer>> | undefined;
  try {
    const id = manager.registerProject(folder).project.projectId;
    const pending = assert.rejects(manager.askSideQuestion(id, 'creating', [], {}, 'creating'), /닫혔/);
    const closing = manager.closeSideQuestion(id, 'creating'); release();
    await Promise.all([pending, closing]);
    assert.equal(turns, 0); assert.equal(closed, 1);
    server = await startGuiServer({ manager, appVersion: 'test' });
    const endpoint = server.baseUrl + '/api/projects/' + id + '/btw';
    const headers = { 'x-hcom-token': server.token, 'content-type': 'application/json' };
    const invalid = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ question: 'test', chatId: '../bad' }) });
    assert.equal(invalid.status, 400);
    const controller = new AbortController();
    const request = fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ question: 'pending', chatId: 'running' }), signal: controller.signal });
    await ready; controller.abort();
    await assert.rejects(request, error => (error as Error).name === 'AbortError');
    for (let n = 0; n < 100 && closed < 2; n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(cancelled, true); assert.equal(closed, 2);
    const response = await fetch(endpoint + '/running', { method: 'DELETE', headers });
    assert.equal(response.status, 200);
    assert.equal(closed, 2);
  } finally { await server?.close(); await manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); }
});

test('Codex 임시 세션 설정은 실제 thread/start 프로토콜에 전달한다', async () => {
  const source = "const rl=require('readline').createInterface({input:process.stdin});rl.on('line',line=>{const m=JSON.parse(line);if(m.id===undefined)return;if(m.method==='thread/start'&&m.params.ephemeral!==true)process.exit(2);process.stdout.write(JSON.stringify({id:m.id,result:m.method==='thread/start'?{thread:{id:'temporary'}}:{}})+'\\n')})";
  const client = await CodexSession.connect({ command: process.execPath, args: ['-e', source], cwd: tmpdir(), env: process.env, ephemeral: true });
  try { assert.equal(await client.startThread(), 'temporary'); }
  finally { await client.close(); }
});

test('Antigravity 임시 대화 정리는 자신이 생성한 ID 하나만 지정한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-agy-side-clean-'));
  const script = join(root, 'fake.cjs');
  writeFileSync(script, "console.log(JSON.stringify({event:'result',result:{conversation_id:'owned-side-id',status:'SUCCESS',response:'answer'}}));");
  writeFileSync(join(root, 'conversations'), "require('fs').writeFileSync('cleanup.json',JSON.stringify(process.argv.slice(2)));");
  const client = await AgyOrchestratorSession.connect({ command: process.execPath, cwd: root, env: process.env, ephemeral: true });
  (client as unknown as { buildCliArgs: () => string[] }).buildCliArgs = () => [script];
  try {
    await client.startThread(); await client.runTurn({ text: 'question' }); await client.close();
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'cleanup.json'), 'utf8')), ['clean', '--yes', 'owned-side-id']);
    await client.close();
  } finally { await client.close(); rmSync(root, { recursive: true, force: true }); }
});
