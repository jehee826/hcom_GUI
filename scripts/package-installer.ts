import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { build, Platform, Arch } = require('electron-builder') as typeof import('electron-builder');
const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const testing = process.env.HCOM_INSTALLER_TEST_BUILD === '1';
const devBuild = process.env.HCOM_DEV_BUILD === '1';
const productName = testing ? 'hcom_gui_test' : 'hcom_gui';
const guid = testing ? '1956a802-a4d5-42fd-b82d-f197c0622fc4' : manifest.build.nsis.guid;
const output = join(root, 'release', testing ? 'installer-test' : 'installer');
const payloadDir = join(output, 'payload');
const stage = join(output, 'host-source');
await mkdir(stage, { recursive: true });
await build({
  projectDir: root, targets: Platform.WINDOWS.createTarget('nsis', Arch.x64), publish: 'never',
  config: {
    appId: testing ? 'com.hcomgui.installertest' : manifest.build.appId,
    ...((testing || devBuild) ? {
      extraMetadata: {
        ...(testing ? { name: 'hcom-gui-installertest' } : {}),
        ...(devBuild ? { hcomDisplayVersion: manifest.version + 'b' } : {}),
      },
    } : {}),
    productName, directories: { output: payloadDir },
    win: { executableName: productName },
    nsis: { guid, shortcutName: productName, artifactName: 'payload.exe', runAfterFinish: false },
  },
});
const payloadPath = join(payloadDir, 'payload.exe');
const sha256 = createHash('sha256').update(await readFile(payloadPath)).digest('hex');
await cp(join(root, 'installer'), stage, { recursive: true });
await cp(join(root, 'src', 'installer-preview'), join(stage, 'ui'), { recursive: true });
await copyFile(join(root, 'build', 'icon.png'), join(stage, 'ui', 'icon.png'));
let html = await readFile(join(stage, 'ui', 'index.html'), 'utf8');
html = html.replaceAll('src="/', 'src="').replaceAll('href="/', 'href="');
html = html.replace('<html lang="ko">', '<html lang="ko" data-installer="true">');
html = html.replace('<head>', '<head><meta http-equiv="Content-Security-Policy" content="default-src &#39;self&#39;; script-src &#39;self&#39;; style-src &#39;self&#39; &#39;unsafe-inline&#39;; img-src &#39;self&#39;; connect-src &#39;none&#39;; object-src &#39;none&#39;; base-uri &#39;none&#39;">');
await writeFile(join(stage, 'ui', 'index.html'), html);
await writeFile(join(output, 'payload.json'), JSON.stringify({
  guid, productName, executable: productName + '.exe', shortcutName: productName,
  cacheDir: (testing ? 'hcom-gui-installertest' : manifest.name) + '-updater',
  version: manifest.version,
  displayVersion: manifest.version + (devBuild ? 'b' : ''),
  sha256,
  executableSha256: createHash('sha256').update(await readFile(join(payloadDir, 'win-unpacked', productName + '.exe'))).digest('hex'),
}, null, 2));
await writeFile(join(stage, 'package.json'), JSON.stringify({
  name: 'hcom-gui-setup', version: manifest.version, main: 'main.cjs',
  description: 'hcom_gui 전용 설치 관리자', author: manifest.author, license: manifest.license,
}));
await build({
  projectDir: stage, targets: Platform.WINDOWS.createTarget('portable', Arch.x64), publish: 'never',
  config: {
    appId: 'com.hcomgui.setup' + (testing ? '.test' : ''), productName: productName + ' 설치',
    electronVersion: require('electron/package.json').version,
    directories: { output: resolve(root, 'release', testing ? 'installer-test' : '.'), buildResources: join(root, 'build') },
    files: ['*.cjs', 'ui/**/*', 'package.json'],
    extraResources: [{ from: payloadPath, to: 'payload.exe' }, { from: join(output, 'payload.json'), to: 'payload.json' }],
    win: { icon: join(root, 'build', 'icon.ico'), executableName: productName + '_setup' },
    portable: { artifactName: productName + '-${version}' + (devBuild ? 'b' : '') + '-x64-setup.exe', unpackDirName: false, requestExecutionLevel: 'user' },
  },
});
