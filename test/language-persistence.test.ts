import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ProjectManager } from '../src/runtime/index.ts';
import { startGuiServer } from '../src/server/index.ts';
import { ProjectStore } from '../src/store/index.ts';

test('ProjectStore는 app_state의 language를 저장·검증하고 잘못된 값에 대해 ko로 폴백한다', () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-gui-store-lang-'));
  const dbPath = join(root, 'data', 'state.sqlite');

  try {
    const store1 = new ProjectStore(dbPath);
    try {
      assert.equal(store1.getAppLanguage(), 'ko');
      assert.throws(() => store1.setAppLanguage('fr' as 'ko'), /지원하지 않는 앱 언어/);
      store1.setAppLanguage('en');
      assert.equal(store1.getAppLanguage(), 'en');
    } finally {
      store1.close();
    }

    // DB 재오픈 후 저장값 유지 확인
    const store2 = new ProjectStore(dbPath);
    try {
      assert.equal(store2.getAppLanguage(), 'en');
    } finally {
      store2.close();
    }

    // 잘못된 값이 DB에 직접 저장된 경우 기본값('ko')으로 폴백
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb.prepare("INSERT INTO app_state (key, value) VALUES ('language', 'invalid') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    } finally {
      rawDb.close();
    }

    const store3 = new ProjectStore(dbPath);
    try {
      assert.equal(store3.getAppLanguage(), 'ko');
    } finally {
      store3.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('GET/PATCH /api/settings는 프로젝트 없이 동작하고 인증·유효성 검사·포트 변경 재시작 후 영속성을 보장한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-gui-lang-persist-'));
  const dataDir = join(root, 'data');

  let srv1BaseUrl = '';
  let manager1: ProjectManager | undefined;
  let srv1: Awaited<ReturnType<typeof startGuiServer>> | undefined;
  let manager2: ProjectManager | undefined;
  let srv2: Awaited<ReturnType<typeof startGuiServer>> | undefined;

  try {
    manager1 = new ProjectManager({ dataDir, codexCommand: 'fake' });
    srv1 = await startGuiServer({ manager: manager1, appVersion: '1.0.0' });
    srv1BaseUrl = srv1.baseUrl;
    const headers1 = { 'x-hcom-token': srv1.token, 'content-type': 'application/json' };

    // 프로젝트가 없어도 동작
    assert.equal(manager1.listProjects().length, 0);

    // 토큰 없는 호출은 401 거부
    const unauthGet = await fetch(`${srv1.baseUrl}/api/settings`);
    assert.equal(unauthGet.status, 401);
    const unauthPatch = await fetch(`${srv1.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ language: 'en' }),
    });
    assert.equal(unauthPatch.status, 401);

    // 기본값 조회
    const initialRes = await fetch(`${srv1.baseUrl}/api/settings`, { headers: headers1 });
    assert.equal(initialRes.status, 200);
    assert.deepEqual(await initialRes.json(), { language: 'ko', messageDelivery: 'queue' });

    // 유효한 언어 변경 (ko -> en)
    const patchEn = await fetch(`${srv1.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: headers1,
      body: JSON.stringify({ language: 'en' }),
    });
    assert.equal(patchEn.status, 200);
    assert.deepEqual(await patchEn.json(), { language: 'en', messageDelivery: 'queue' });

    // 잘못된 값은 400으로 거부하고 이전 값('en') 보존
    for (const invalidBody of [{ language: 'jp' }, { language: '' }, { language: null }, {}]) {
      const badRes: Response = await fetch(`${srv1.baseUrl}/api/settings`, {
        method: 'PATCH',
        headers: headers1,
        body: JSON.stringify(invalidBody),
      });
      assert.equal(badRes.status, 400);
      const checkRes: Response = await fetch(`${srv1.baseUrl}/api/settings`, { headers: headers1 });
      assert.deepEqual(await checkRes.json(), { language: 'en', messageDelivery: 'queue' });
    }

    // 서버 종료 + store 재오픈 + 다른 포트(port 0)로 재시작
    await srv1.close();
    srv1 = undefined;
    await manager1.shutdownAll();
    manager1 = undefined;

    manager2 = new ProjectManager({ dataDir, codexCommand: 'fake' });
    srv2 = await startGuiServer({ manager: manager2, appVersion: '1.0.0' });
    assert.notEqual(srv2.baseUrl, srv1BaseUrl);
    const headers2 = { 'x-hcom-token': srv2.token, 'content-type': 'application/json' };

    const afterRestart = await fetch(`${srv2.baseUrl}/api/settings`, { headers: headers2 });
    assert.equal(afterRestart.status, 200);
    assert.deepEqual(await afterRestart.json(), { language: 'en', messageDelivery: 'queue' });

    // en -> ko 복원 확인
    const patchKo = await fetch(`${srv2.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: headers2,
      body: JSON.stringify({ language: 'ko' }),
    });
    assert.equal(patchKo.status, 200);
    assert.deepEqual(await patchKo.json(), { language: 'ko', messageDelivery: 'queue' });
  } finally {
    await srv1?.close();
    await manager1?.shutdownAll();
    await srv2?.close();
    await manager2?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});
