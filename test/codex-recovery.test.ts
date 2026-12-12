import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CodexSession } from '../src/codex/index.ts';
import { codexErrorMessage } from '../src/codex/errors.ts';
import { ProjectManager, type HcomClient } from '../src/runtime/index.ts';

const server = String.raw`
const rl=require('readline').createInterface({input:process.stdin});
const send=m=>process.stdout.write(JSON.stringify(m)+'\n');
rl.on('line',line=>{const m=JSON.parse(line);if(!m.id)return;
if(m.method==='initialize')return send({id:m.id,result:{}});
if(m.method==='thread/start'||m.method==='thread/resume')return send({id:m.id,result:{thread:{id:'original'}}});
if(m.method==='thread/delete')return send({id:m.id,result:{}});
if(m.method==='thread/compact/start'){
 send({method:'turn/started',params:{threadId:'original',turn:{id:'compact'}}});
 send({method:'item/started',params:{threadId:'original',turnId:'compact',item:{type:'contextCompaction'}}});
 send({id:m.id,result:{}});
 return send({method:'turn/completed',params:{threadId:'original',turn:{id:'compact',status:'completed'}}});
}
if(m.method==='turn/start'){
 const error={message:'Error running remote compact task: Connection failed: error sending request',codexErrorInfo:{httpConnectionFailed:{httpStatusCode:null}}};
 send({id:m.id,result:{turn:{id:'turn'}}});
 send({method:'error',params:{threadId:'other',turnId:'turn',error,willRetry:true}});
 send({method:'error',params:{threadId:'original',turnId:'turn',error,willRetry:true}});
 return send({method:'turn/completed',params:{threadId:'original',turn:{id:'turn',status:'failed',error}}});
}});`;

test('압축은 기존 스레드에서 완료를 기다리며 연결 재시도와 최종 네트워크 오류를 구분한다', async () => {
  const events: string[] = [];
  const client = await CodexSession.connect({ command: process.execPath, args: ['-e', server], cwd: process.cwd(), env: process.env, onProgress: e => events.push(e.method) });
  try {
    await client.resumeThread('original');
    await client.compactThread();
    assert.ok(events.includes('item/started'));
    const result = await client.runTurn({ text: 'continue' });
    assert.equal(result.status, 'failed');
    assert.equal(events.filter(e => e === 'connection/retrying').length, 1);
    assert.match(result.reason!, /네트워크 연결이 끊겼습니다/);
    assert.doesNotMatch(result.reason!, /codexErrorInfo/);
    assert.equal(codexErrorMessage(new Error('ECONNRESET')), result.reason);
  } finally { await client.close(); }
});

test('프로젝트 삭제는 소유한 Codex 세션만 삭제하며 정리 실패 시 프로젝트를 보존한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-owned-cleanup-'));
  const folder = join(root, 'project'); mkdirSync(folder);
  const deleted: string[] = [];
  let failing = false;
  const manager = new ProjectManager({ dataDir: join(root, 'data'), codexCommand: 'fake',
    createHcom: scope => ({ scope, async initialize() {}, async listParticipants() { return []; }, follow() { return async () => {}; } }) as unknown as HcomClient,
    createCodex: async () => ({ async startThread() { return 'new'; }, async resumeThread(id) { return id; },
      async runTurn() { return { threadId: 'new', turnId: 'turn', status: 'completed', finalText: 'ok' }; },
      async deleteThread(id) { if (failing) throw new Error('cleanup failed'); deleted.push(id); }, async close() {},
    }),
  });
  try {
    const id = manager.registerProject(folder).project.projectId;
    manager.store.updateCodexSession(id, { threadId: 'external', status: 'stopped' });
    manager.store.linkCodexThread(id, 'external', false);
    manager.store.linkCodexThread(id, 'owned-old', true);
    failing = true;
    await assert.rejects(manager.deleteProject(id), /cleanup failed/);
    assert.equal(manager.getProjectSnapshot(id).project.projectId, id);
    failing = false;
    await manager.deleteProject(id);
    assert.deepEqual(deleted, ['owned-old']);
    assert.equal(manager.listProjects().length, 0);
  } finally { await manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); }
});
