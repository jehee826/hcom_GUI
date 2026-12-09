import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
const { Installer, validateTarget, hashFile } = createRequire(import.meta.url)('../installer/backend.cjs');
const rawFileSystem = (process.versions.electron ? createRequire(import.meta.url)('original-fs') : createRequire(import.meta.url)('node:fs')).promises as typeof import('node:fs/promises');
const reg = (...args: string[]) => execFileSync('reg.exe', args, { windowsHide: true, encoding: 'utf8' });

test('설치 경로는 데이터·시스템·기존 파일·연결 폴더를 보호한다', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'hcom-installer-path-'));
  const config = { protectedPaths: [join(root, 'data')], homePath: root, executable: 'fixture.exe' };
  try {
    await mkdir(join(root, 'other')); await writeFile(join(root, 'other', 'user.txt'), 'keep');
    assert.equal(await validateTarget(join(root, 'app'), config, null), join(root, 'app'));
    for (const target of [root, join(root, 'data', 'app'), join(root, 'other'), 'C:\\', join(root, 'bad.'), join(root, 'CON')]) {
      await assert.rejects(validateTarget(target, config, null));
    }
    await assert.rejects(validateTarget(join(root, 'new'), config, join(root, 'existing')), /기존 설치 위치/);
    assert.equal(await readFile(join(root, 'other', 'user.txt'), 'utf8'), 'keep');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('업데이트 중 실패하면 앱 파일·등록 정보·바로가기와 사용자 데이터를 복구한다', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'hcom-installer-rollback-'));
  const guid = randomUUID();
  const installKey = 'HKCU\\Software\\' + guid;
  const uninstallKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + guid;
  const target = join(root, '설치 앱');
  await mkdir(target); await mkdir(join(root, 'desktop')); await mkdir(join(root, 'start'));
  await mkdir(join(root, 'data')); await writeFile(join(root, 'data', 'state.sqlite'), 'keep-user-data');
  const payload = join(root, 'payload.exe'); await writeFile(payload, 'fixture');
  await writeFile(join(target, 'fixture.exe'), 'old-app');
  const archive = join(target, 'resources', 'app.asar');
  const originalArchive = Buffer.from('original archive bytes');
  await mkdir(join(target, 'resources'));
  await rawFileSystem.writeFile(archive, originalArchive);
  await writeFile(join(root, 'desktop', 'fixture.lnk'), 'old-shortcut');
  reg('add', installKey, '/v', 'InstallLocation', '/d', target, '/f', '/reg:64');
  reg('add', uninstallKey, '/v', 'DisplayVersion', '/d', '1.2.0', '/f', '/reg:64');
  const installer = new Installer({
    guid, version: '1.4.0', executable: 'fixture.exe', shortcutName: 'fixture',
    sha256: await hashFile(payload), payloadPath: payload, defaultPath: target,
    dataPath: join(root, 'data'), homePath: root, protectedPaths: [join(root, 'data')],
    desktopPath: join(root, 'desktop'), startMenuPath: join(root, 'start'),
    runPayload: async () => {
      await writeFile(join(target, 'fixture.exe'), 'partial-new-app');
      await rawFileSystem.writeFile(archive, 'partial archive bytes');
      await writeFile(join(target, 'partial.txt'), 'partial');
      await writeFile(join(root, 'desktop', 'fixture.lnk'), 'new-shortcut');
      reg('add', uninstallKey, '/v', 'DisplayVersion', '/d', '1.4.0', '/f', '/reg:64');
      throw new Error('simulated copy failure');
    },
  });
  try {
    await assert.rejects(installer.install({ installPath: target, desktopShortcut: true }, () => {}), /simulated copy failure/);
    assert.equal(await readFile(join(target, 'fixture.exe'), 'utf8'), 'old-app');
    assert.deepEqual(await rawFileSystem.readFile(archive), originalArchive);
    await assert.rejects(readFile(join(target, 'partial.txt')), { code: 'ENOENT' });
    assert.equal(await readFile(join(root, 'desktop', 'fixture.lnk'), 'utf8'), 'old-shortcut');
    assert.equal(await readFile(join(root, 'data', 'state.sqlite'), 'utf8'), 'keep-user-data');
    assert.match(reg('query', uninstallKey, '/v', 'DisplayVersion', '/reg:64'), /1\.2\.0/);
    assert.equal(installer.busy, false);
    await assert.rejects(installer.launch(), /설치가 완료된 후/);
  } finally {
    reg('delete', installKey, '/f', '/reg:64'); reg('delete', uninstallKey, '/f', '/reg:64');
    await rawFileSystem.rm(root, { recursive: true, force: true });
  }
});
