import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { sessionEnvironment } from '../src/session-env.ts';

const testHome = mkdtempSync(join(tmpdir(), 'hcom-codex-test-'));
try {
  const result = spawnSync(process.execPath, ['--test', 'test/*.test.ts'], {
    stdio: 'inherit', windowsHide: true,
    env: { ...sessionEnvironment(process.env), CODEX_HOME: testHome, HOME: testHome, USERPROFILE: testHome,
      APPDATA: testHome, LOCALAPPDATA: testHome },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  if (dirname(resolve(testHome)) !== resolve(tmpdir()) || !basename(testHome).startsWith('hcom-codex-test-')) {
    throw new Error('테스트용 Codex 저장소 정리 경로가 잘못되었습니다.');
  }
  rmSync(testHome, { recursive: true, force: true });
}
