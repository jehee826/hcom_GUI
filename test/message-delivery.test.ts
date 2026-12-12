import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CodexSession } from '../src/codex/index.ts';
import { ProjectManager, type HcomClient } from '../src/runtime/index.ts';
import { startGuiServer } from '../src/server/index.ts';

test('현재 작업 조정은 기존 턴의 ID로 원문과 이미지만 전달하고 새 턴을 만들지 않는다', async () => {
  const server = String.raw`
const send = m => process.stdout.write(JSON.stringify(m)+'\n');
let starts=0;
require('readline').createInterface({input:process.stdin}).on('line', line => {
 const m=JSON.parse(line); if(!m.id)return;
 if(m.method==='initialize')return send({id:m.id,result:{}});
 if(m.method==='thread/start')return send({id:m.id,result:{thread:{id:'original'}}});
 if(m.method==='turn/start'){starts++;return send({id:m.id,result:{turn:{id:'active'}}});}
 if(m.method==='turn/steer'){
  send({id:m.id,result:{turnId:'active'}});
  send({method:'item/completed',params:{threadId:'original',turnId:'active',item:{type:'agentMessage',phase:'final_answer',text:JSON.stringify({starts,...m.params})}}});
  send({method:'turn/completed',params:{threadId:'original',turn:{id:'active',status:'completed'}}});
 }
});`;
  const client = await CodexSession.connect({ command: process.execPath, args: ['-e', server], cwd: process.cwd(), env: process.env });
  try {
    await client.startThread();
    await assert.rejects(client.steerTurn({ text: 'too early' }), /현재 조정할 수 있는 작업/);
    const running = client.runTurn({ text: 'first' });
    // turn/start 응답을 기다리는 동안에는 조정을 허용하지 않는다.
    for (let attempt = 0; attempt < 200 && !(client as unknown as { active: { turnId?: string } }).active.turnId; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await client.steerTurn({ text: 'change direction', images: ['C:\\image.png'] });
    const result = await running;
    assert.deepEqual(JSON.parse(result.finalText!), { starts: 1, threadId: 'original', expectedTurnId: 'active', input: [
      { type: 'text', text: 'change direction' }, { type: 'localImage', path: 'C:\\image.png' },
    ] });
    await assert.rejects(client.steerTurn({ text: 'too late' }), /현재 조정할 수 있는 작업/);
  } finally { await client.close(); }
});

test('예약은 순서대로 실행하고 조정은 실행 중 전달하며 중복 전송과 예약 취소를 처리한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-delivery-'));
  const folder = join(root, 'project'); mkdirSync(folder);
  const texts: string[] = [], steers: string[] = [];
  let release!: () => void, entered!: () => void, rejectSteer = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const manager = new ProjectManager({ dataDir: join(root, 'data'), codexCommand: 'fake',
    createHcom: scope => ({ scope, async initialize() {}, async listParticipants() { return []; },
      async startCodex(id: string) { return { projectId: scope.projectId, name: 'main', sessionId: id, tool: 'adhoc', status: 'ready' }; },
      async stopCodex() {}, follow() { return async () => {}; },
    }) as unknown as HcomClient,
    createCodex: async () => ({ async startThread() { return 'main'; }, async resumeThread(id) { return id; },
      async runTurn(input) {
        const text = 'text' in input ? input.text : '';
        texts.push(text);
        if (text === 'first') { entered(); await gate; }
        return { threadId: 'main', turnId: 'turn', status: 'completed', finalText: 'ok' };
      },
      async steerTurn(input) {
        if (rejectSteer) throw new Error('turn changed');
        steers.push('text' in input ? input.text : '');
      }, async close() {},
    }),
  });
  let running: Promise<unknown> | undefined, second: Promise<unknown> | undefined, cancelled: Promise<unknown> | undefined;
  try {
    const id = manager.registerProject(folder).project.projectId;
    running = manager.submitRequest(id, 'first', 'first');
    await ready;
    second = manager.submitRequest(id, 'second', 'second');
    cancelled = manager.submitRequest(id, 'cancelled', 'do not run');
    assert.equal(manager.getRequest(id, 'second')!.status, 'accepted');
    await manager.cancelRequest(id, 'cancelled');
    assert.equal(manager.store.getCodexSession(id)!.status, 'running');
    const results = await Promise.all([
      manager.steerRequest(id, 'first', 'change-1', 'adjust now'),
      manager.steerRequest(id, 'first', 'change-1', 'adjust now'),
    ]);
    assert.deepEqual(results.map(result => result.deduplicated), [false, true]);
    assert.deepEqual(steers, ['adjust now']);
    assert.deepEqual(texts, ['first']);
    assert.equal(manager.getRequest(id, 'first')!.userReplies[0]!.kind, 'steer');
    rejectSteer = true;
    await assert.rejects(manager.steerRequest(id, 'first', 'rejected', 'do not enqueue'), /turn changed/);
    assert.equal(manager.getRequest(id, 'first')!.userReplies.length, 1);
    assert.equal(manager.store.listRequests(id).length, 3);
    await assert.rejects(manager.steerRequest(id, 'second', 'bad', 'wrong target'), /현재 조정할 수 있는 작업/);
    release(); await Promise.all([running, second, cancelled]);
    assert.deepEqual(texts, ['first', 'second']);
    await assert.rejects(manager.steerRequest(id, 'first', 'late', 'too late'), /현재 조정할 수 있는 작업/);
    assert.equal(manager.getRequest(id, 'first')!.userReplies[0]!.answer, 'adjust now');
  } finally {
    release(); await Promise.allSettled([running, second, cancelled]);
    await manager.shutdownAll(); rmSync(root, { recursive: true, force: true });
  }
});

test('전송 설정은 기본 예약이며 언어와 독립 저장되고 API는 잘못된 값을 원자적으로 거부한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-delivery-settings-'));
  let manager = new ProjectManager({ dataDir: root, codexCommand: 'fake' });
  const server = await startGuiServer({ manager, appVersion: '1.5.0' });
  const headers = { 'x-hcom-token': server.token, 'content-type': 'application/json' };
  try {
    assert.equal(manager.store.getMessageDelivery(), 'queue');
    const patch = async (body: unknown) => fetch(`${server.baseUrl}/api/settings`, { method: 'PATCH', headers, body: JSON.stringify(body) });
    const updated = await patch({ messageDelivery: 'steer' });
    assert.equal(updated.status, 200);
    assert.deepEqual(await updated.json(), { language: 'ko', messageDelivery: 'steer' });
    assert.equal((await patch({ language: 'en' })).status, 200);
    assert.equal((await patch({ language: 'ko', messageDelivery: 'invalid' })).status, 400);
    assert.equal(manager.store.getAppLanguage(), 'en');
    assert.equal(manager.store.getMessageDelivery(), 'steer');
    const missing = await fetch(`${server.baseUrl}/api/projects/missing/requests/missing/steer`, { method: 'POST', headers, body: JSON.stringify({ replyKey: 'k', prompt: 'hello' }) });
    assert.equal(missing.status, 404);
    await server.close(); await manager.shutdownAll();
    manager = new ProjectManager({ dataDir: root, codexCommand: 'fake' });
    assert.equal(manager.store.getMessageDelivery(), 'steer');
    assert.equal(manager.store.getAppLanguage(), 'en');
  } finally {
    await server.close().catch(() => {}); await manager.shutdownAll(); rmSync(root, { recursive: true, force: true });
  }
});
