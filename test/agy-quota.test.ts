import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AgyOrchestratorSession } from '../src/agy/index.ts';

test('Antigravity가 사용량 소진을 보고한 뒤 계속 대기해도 즉시 실패하고 자식 프로세스를 종료한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hcom-agy-quota-'));
  const script = join(root, 'quota.cjs');
  const error = 'Individual quota reached. Resets in 74h6m15s.';
  const client = await AgyOrchestratorSession.connect({ command: process.execPath, cwd: root, env: process.env, timeoutMs: 10_000 });
  // 실제 프로세스 입출력은 유지하고 테스트용 CLI 인자만 지정한다.
  (client as unknown as { buildCliArgs: () => string[] }).buildCliArgs = () => [script];
  try {
    await client.startThread();
    for (const output of [
      "process.stderr.write('error: Individual quota '); setTimeout(() => process.stderr.write('reached. Resets in 74h6m15s.\\n'), 50);",
      'console.log(' + JSON.stringify(JSON.stringify({ event: 'result', result: { status: 'ERROR', response: error } })) + ');',
    ]) {
      writeFileSync(script, output + '\nsetInterval(() => {}, 1000);');
      const started = Date.now();
      const result = await client.runTurn({ text: 'hello' });
      assert.equal(result.status, 'failed');
      assert.match(result.reason ?? '', /Individual quota reached/);
      assert.ok(Date.now() - started < 5_000, '사용량 오류를 CLI 제한 시간까지 기다리면 안 된다.');
      assert.equal((client as unknown as { activeChild?: unknown }).activeChild, undefined);
    }
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});
