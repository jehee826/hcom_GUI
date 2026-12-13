import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { AttachmentStore, MAX_IMAGE_BYTES } from '../src/attachments/index.ts';
import type { TurnInput } from '../src/codex/index.ts';
import { ProjectManager, type CodexClient, type HcomClient } from '../src/runtime/index.ts';
import { startGuiServer } from '../src/server/index.ts';
import { ProjectStore } from '../src/store/index.ts';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=', 'base64');
const jpeg = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 255, 217]);
const unusedHcom = (scope: HcomClient['scope']): HcomClient => ({
  scope, async initialize() {}, async startCodex() { throw new Error('unused'); }, async stopCodex() {},
  async launchWorker() { throw new Error('unused'); }, async resumeWorker() { throw new Error('unused'); },
  async probeWorker() { throw new Error('unused'); }, async verifyResumedWorker(worker) { return worker; },
  async stopWorker() {}, async stopWorkerByName() {}, async stopLaunch() {}, async listParticipants() { return []; },
  async getStoppedWorker() { return undefined; }, async settleWorker() { return true; },
  async readTerminal() { return { ready: true, promptEmpty: true, inputText: '', lines: [] }; },
  async send() { throw new Error('unused'); }, follow() { return async () => {}; },
});

test('첨부 HTTP 인증·프로젝트 격리·동영상 프레임·AI 전달·대화 재로딩이 동작한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-attachments-'));
  const dataDir = join(root, 'data');
  const calls: TurnInput[] = [];
  const agyCalls: TurnInput[] = [];
  const client = (engine = 'codex'): CodexClient => ({
    async startThread() { return engine + '-attachment-thread'; }, async resumeThread(id) { return id; },
    async runTurn(input) { (engine === 'agy' ? agyCalls : calls).push(input); return { threadId: engine + '-attachment-thread', turnId: 'attachment-turn', status: 'completed', finalText: '첨부 확인 완료' }; },
    async close() {}, isAlive() { return true; },
  });
  const manager = new ProjectManager({ dataDir, codexCommand: 'fake', agyWorkerMode: 'native', createCodex: async () => client(), createAgyOrchestrator: async () => client('agy'), createHcom: unusedHcom });
  let server: Awaited<ReturnType<typeof startGuiServer>> | undefined;
  try {
    mkdirSync(join(root, 'a')); mkdirSync(join(root, 'b'));
    const id = manager.registerProject(join(root, 'a')).project.projectId;
    const other = manager.registerProject(join(root, 'b')).project.projectId;
    server = await startGuiServer({ manager, appVersion: 'test', port: 0, token: 'attachment-token', getModels: async () => ({ codex: [], agy: [], cachedAt: '' }) });
    const base = server.baseUrl + '/api/projects/' + id;
    const headers = { 'x-hcom-token': server.token };
    const upload = (mime: string, body: Buffer) => fetch(base + '/attachments?name=' + encodeURIComponent('사진 테스트.png'), { method: 'POST', headers: { ...headers, 'content-type': mime }, body: new Uint8Array(body) });
    assert.equal((await fetch(base + '/attachments', { method: 'POST', body: png, headers: { 'content-type': 'image/png' } })).status, 401);
    assert.equal((await upload('image/png', Buffer.from('not an image'))).status, 400);
    assert.equal((await upload('image/svg+xml', Buffer.from('<svg/>'))).status, 400);
    const imageResponse = await upload('image/png', png);
    assert.equal(imageResponse.status, 201);
    const image = (await imageResponse.json()).attachment;
    const content = base + '/attachments/' + image.id + '/content';
    assert.equal((await fetch(content)).status, 401);
    assert.equal((await fetch(content + '?token=attachment-token')).status, 401);
    const contentRes = await fetch(content, { headers });
    assert.equal(contentRes.status, 200);
    assert.equal(contentRes.headers.get('set-cookie'), null);
    assert.deepEqual(Buffer.from(await contentRes.arrayBuffer()), png);
    assert.equal((await fetch(server.baseUrl + '/api/projects/' + other + '/attachments/' + image.id + '/content', { headers })).status, 404);

    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypisom00000000')]);
    const video = (await (await upload('video/mp4', mp4)).json()).attachment;
    const postRequest = (requestId: string, attachmentIds: string[]) => fetch(base + '/requests', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ requestId, prompt: '', attachmentIds }),
    });
    assert.equal((await postRequest('incomplete', [video.id])).status, 400);
    for (let index = 0; index < 6; index++) {
      const response = await fetch(base + '/attachments/' + video.id + '/frames?time=' + index * 2, { method: 'POST', headers: { ...headers, 'content-type': 'image/jpeg' }, body: jpeg });
      assert.equal(response.status, 201);
    }
    assert.equal((await fetch(base + '/attachments/' + video.id + '/frames?time=12', { method: 'POST', headers, body: jpeg })).status, 400);
    assert.equal((await postRequest('duplicate', [image.id, image.id])).status, 400);
    assert.equal((await postRequest('main', [image.id, video.id])).status, 202);
    for (let count = 0; manager.getRequest(id, 'main')?.status !== 'completed' && count < 100; count++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(manager.getRequest(id, 'main')?.status, 'completed');
    const input = calls.find(call => 'text' in call);
    assert.ok(input && 'text' in input);
    assert.equal(input.images?.length, 7);
    assert.match(input.text, /음성은 포함되지/);
    assert.ok(input.images?.every(file => file.startsWith(join(dataDir, 'projects', id, 'attachments'))));
    assert.equal((await postRequest('main', [image.id, video.id])).status, 200);
    assert.equal((await fetch(base + '/attachments/' + image.id, { method: 'DELETE', headers })).status, 409);
    assert.equal((await fetch(base + '/attachments/' + video.id + '/frames?time=14', { method: 'POST', headers, body: jpeg })).status, 409);
    const worker = await manager.addWorker(id, { name: '사진 워커', requestKey: 'attachment-worker', aiEngine: 'agy', start: false });
    const direct = await manager.sendDirectWorkerMessage(id, worker.workerId, 'worker-images', '첨부 확인', manager.getRequest(id, 'main')!.attachments);
    assert.equal(direct.request.status, 'completed', direct.request.error ?? undefined);
    const agyInput = agyCalls.at(-1);
    assert.ok(agyInput && 'text' in agyInput);
    assert.equal(agyInput.images?.length, 7);
    const saved = new ProjectStore(join(dataDir, 'state.sqlite'));
    try { assert.equal(saved.getRequest(id, 'main')?.attachments?.length, 2); }
    finally { saved.close(); }
    const draft = (await (await upload('image/png', png)).json()).attachment;
    assert.equal((await fetch(base + '/attachments/' + draft.id, { method: 'DELETE', headers })).status, 200);
  } finally {
    await server?.close(); await manager.detachAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('첨부 스트림 용량 초과 시 임시 파일을 정리한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-attachment-limit-'));
  const store = new AttachmentStore(root);
  try {
    const payload = Buffer.alloc(MAX_IMAGE_BYTES + 1);
    png.copy(payload);
    await assert.rejects(store.upload('project', 'oversized.png', 'image/png', Readable.from([payload])), /허용 용량/);
    assert.deepEqual(await readdir(join(root, 'projects', 'project', 'attachments')), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('프로젝트 누적 첨부 저장 용량 한도와 업로드 빈도 제한(429)이 동작한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-attachment-quota-'));
  try {
    // 1. 프로젝트 누적 용량 한도 초과 시 413 거부 + 동시 업로드 경합에서도 상한 초과 및 예약 누수 없음
    const singleBudget = png.length + 180;
    const smallQuotaStore = new AttachmentStore(root, singleBudget);
    const makeSlowPng = () => Readable.from((async function* () {
      yield png.subarray(0, 20);
      await new Promise(resolve => setTimeout(resolve, 25));
      yield png.subarray(20);
    })());
    const concurrent = await Promise.allSettled([
      smallQuotaStore.upload('proj-quota', 'a.png', 'image/png', makeSlowPng()),
      smallQuotaStore.upload('proj-quota', 'b.png', 'image/png', makeSlowPng()),
      smallQuotaStore.upload('proj-quota', 'c.png', 'image/png', makeSlowPng()),
    ]);
    const okCount = concurrent.filter(r => r.status === 'fulfilled').length;
    const err413Count = concurrent.filter(
      r => r.status === 'rejected' && r.reason instanceof Error && 'statusCode' in r.reason && (r.reason as { statusCode: number }).statusCode === 413,
    ).length;
    assert.equal(okCount, 1);
    assert.equal(err413Count, 2);
    assert.ok(await smallQuotaStore.projectUsageBytes('proj-quota') <= singleBudget);
    // 실패한 업로드는 예약을 반환해 다른 프로젝트/후속 정상 업로드를 막지 않는다
    const rollbackStore = new AttachmentStore(root, singleBudget);
    await assert.rejects(() => rollbackStore.upload('proj-rollback', 'bad.png', 'image/png', Readable.from([Buffer.from('not-a-png')])), /일치하지 않습니다/);
    assert.equal(await rollbackStore.projectUsageBytes('proj-rollback'), 0);
    const afterFailure = await rollbackStore.upload('proj-rollback', 'ok.png', 'image/png', Readable.from([png]));
    assert.equal(afterFailure.size, png.length);

    // 진행 중 업로드와 기존 첨부 삭제가 겹쳐도 프로젝트 용량 계산이 정확하게 유지된다
    const twoFileBudget = (png.length + 180) * 2;
    const overlapStore = new AttachmentStore(root, twoFileBudget);
    const first = await overlapStore.upload('proj-overlap', 'one.png', 'image/png', Readable.from([png]));
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>(resolve => { releaseSlow = resolve; });
    const slowUpload = overlapStore.upload('proj-overlap', 'two.png', 'image/png', Readable.from((async function* () {
      yield png.subarray(0, 20);
      await slowGate;
      yield png.subarray(20);
    })()));
    await new Promise(resolve => setTimeout(resolve, 15));
    await overlapStore.remove('proj-overlap', first.id);
    const thirdWhileSlow = await overlapStore.upload('proj-overlap', 'three.png', 'image/png', Readable.from([png]));
    releaseSlow();
    const second = await slowUpload;
    assert.ok(second.id && thirdWhileSlow.id);
    assert.ok(await overlapStore.projectUsageBytes('proj-overlap') <= twoFileBudget);

    // 2. 업로드 빈도 제한 초과 시 429 거부
    const dataDir = join(root, 'srv-data');
    mkdirSync(join(root, 'proj'));
    const manager = new ProjectManager({ dataDir, codexCommand: 'fake', agyWorkerMode: 'native', createHcom: unusedHcom });
    const id = manager.registerProject(join(root, 'proj')).project.projectId;
    const server = await startGuiServer({
      manager,
      appVersion: 'test',
      port: 0,
      token: 'rate-token',
      uploadRateLimit: { maxRequests: 2, windowMs: 60_000 },
      getModels: async () => ({ codex: [], agy: [], cachedAt: '' }),
    });
    try {
      const url = `${server.baseUrl}/api/projects/${id}/attachments?name=test.png`;
      const headers = { 'x-hcom-token': server.token, 'content-type': 'image/png' };
      assert.equal((await fetch(url, { method: 'POST', headers, body: new Uint8Array(png) })).status, 201);
      assert.equal((await fetch(url, { method: 'POST', headers, body: new Uint8Array(png) })).status, 201);
      assert.equal((await fetch(url, { method: 'POST', headers, body: new Uint8Array(png) })).status, 429);
    } finally {
      await server.close();
      await manager.shutdownAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
