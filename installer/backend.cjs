const { execFile, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
// 설치 파일을 백업하고 복원할 때 ASAR는 가상 폴더가 아닌 원본 파일로 다룬다.
const { createReadStream, promises: fs } = process.versions.electron
  ? require('original-fs')
  : require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const exec = promisify(execFile);

// 독립 설치 관리자의 보조 명령에는 AI·클라우드 자격증명을 상속하지 않는다.
function commandEnvironment(extra = {}) {
  const allowed = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|LANG|LC_[A-Z_]+|TZ|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR)$/i;
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key))), ...extra };
}
async function command(file, args, options = {}) {
  return exec(file, args, { windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: commandEnvironment(), ...options });
}
async function powershell(script, env = {}) {
  const source = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); " + script;
  return command('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')], { env: commandEnvironment(env) });
}
async function exists(file) { return fs.stat(file).then(() => true, () => false); }
function contains(parent, target) {
  const relative = path.relative(parent.toLowerCase(), target.toLowerCase());
  return !relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}
async function regValue(key, name) {
  // reg.exe의 콘솔 코드 페이지로 한국어 설치 경로가 손상되지 않도록 UTF-8로 읽는다.
  const { stdout } = await powershell(
    "$ErrorActionPreference='Stop'; $hive=if($env:HCOM_SETUP_KEY.StartsWith('HKCU\\')){[Microsoft.Win32.RegistryHive]::CurrentUser}else{[Microsoft.Win32.RegistryHive]::LocalMachine}; $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey($hive,[Microsoft.Win32.RegistryView]::Registry64); try { $key=$base.OpenSubKey($env:HCOM_SETUP_KEY.Substring(5)); if($key){try{if($env:HCOM_SETUP_VALUE){[Console]::Write([string]$key.GetValue($env:HCOM_SETUP_VALUE))}else{[Console]::Write('exists')}}finally{$key.Dispose()}} } finally{$base.Dispose()}",
    { HCOM_SETUP_KEY: key, HCOM_SETUP_VALUE: name ?? '' },
  );
  return stdout.trim() || null;
}
async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function validateTarget(value, config, installedPath) {
  if (typeof value !== 'string' || !/^[a-z]:[\\/]/i.test(value) || /[<>:"|?*\x00-\x1f']/.test(value.slice(2)) || value.length > 180) {
    throw new Error('드라이브 문자로 시작하는 180자 이내 설치 경로를 입력해 주세요. 특수문자와 작은따옴표는 사용할 수 없습니다.');
  }
  const target = path.resolve(value);
  if (target === path.parse(target).root || /[. ]$/.test(value) || target.split(path.sep).some(part => /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw new Error('이 위치에는 설치할 수 없습니다. 별도의 앱 폴더를 선택해 주세요.');
  for (const protectedPath of config.protectedPaths) {
    if (contains(target, protectedPath) || contains(protectedPath, target)) throw new Error('사용자 데이터나 시스템 폴더에는 설치할 수 없습니다. 별도의 앱 폴더를 선택해 주세요.');
  }
  if (target.toLowerCase() === path.resolve(config.homePath).toLowerCase()) throw new Error('사용자 홈 대신 별도의 앱 폴더를 선택해 주세요.');
  if (installedPath && target.toLowerCase() !== path.resolve(installedPath).toLowerCase()) throw new Error('업데이트는 기존 설치 위치에서 진행해 주세요.');
  for (let current = target; current !== path.dirname(current); current = path.dirname(current)) {
    try { if ((await fs.lstat(current)).isSymbolicLink()) throw new Error('연결된 폴더 대신 실제 폴더를 선택해 주세요.'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (await exists(target)) {
    const entries = await fs.readdir(target);
    if (entries.length && (!installedPath || !await exists(path.join(target, config.executable)))) throw new Error('다른 파일이 있는 폴더입니다. 비어 있는 새 앱 폴더를 선택해 주세요.');
  }
  return target;
}

class Installer {
  constructor(config) {
    this.config = config;
    this.installKey = 'HKCU\\Software\\' + config.guid;
    this.uninstallKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + config.guid;
    this.busy = false;
    this.completedPath = null;
  }
  async info() {
    const installedPath = await regValue(this.installKey, 'InstallLocation');
    if (await regValue(this.installKey.replace('HKCU', 'HKLM'), 'InstallLocation')) throw new Error('관리자용으로 설치된 앱입니다. 기존 설치 관리자로 업데이트해 주세요.');
    return {
      installPath: installedPath || this.config.defaultPath,
      operation: installedPath ? 'update' : 'install',
      version: this.config.displayVersion || this.config.version, dataPath: this.config.dataPath,
    };
  }
  async install(options, progress) {
    if (this.busy || this.completedPath) throw new Error('이미 설치가 진행 중이거나 완료되었습니다.');
    this.busy = true;
    let backup, target, mutationStarted = false, hadInstallation = false;
    const shortcuts = [path.join(this.config.desktopPath, this.config.shortcutName + '.lnk'), path.join(this.config.startMenuPath, this.config.shortcutName + '.lnk')];
    try {
      progress({ phase: 'prepare', percent: 5, message: '설치 파일 확인 중…' });
      if (await hashFile(this.config.payloadPath) !== this.config.sha256) throw new Error('설치 파일이 손상되었습니다. 설치 파일을 다시 받아 주세요.');
      const info = await this.info();
      hadInstallation = info.operation === 'update';
      target = await validateTarget(options.installPath, this.config, hadInstallation ? info.installPath : null);
      const { stdout } = await powershell(
        "$ErrorActionPreference='Stop'; $p=Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and [String]::Equals($_.ExecutablePath, $env:HCOM_SETUP_EXE, 'OrdinalIgnoreCase') }; if($p){Write-Output 'running'}",
        { HCOM_SETUP_EXE: path.join(target, this.config.executable) },
      );
      if (stdout.includes('running')) throw new Error('설치 위치의 hcom_gui가 실행 중입니다. 앱을 닫고 다시 시도해 주세요.');
      // 파일을 바꾸기 전에 쓰기 권한을 확인하고 기존 앱과 등록 정보를 보관한다.
      await fs.mkdir(path.dirname(target), { recursive: true });
      backup = await fs.mkdtemp(path.join(path.dirname(target), '.hcom-setup-'));
      if (hadInstallation && await exists(target)) await fs.cp(target, path.join(backup, 'app'), { recursive: true });
      for (const [index, key] of [this.installKey, this.uninstallKey].entries()) {
        if (hadInstallation && await regValue(key)) await command('reg.exe', ['export', key, path.join(backup, 'registry-' + index + '.reg'), '/y', '/reg:64']);
      }
      for (const [index, file] of shortcuts.entries()) if (await exists(file)) await fs.copyFile(file, path.join(backup, 'shortcut-' + index));
      if (this.config.installerCachePath && await exists(this.config.installerCachePath)) await fs.copyFile(this.config.installerCachePath, path.join(backup, 'installer-cache'));
      progress({ phase: 'install', percent: 25, message: hadInstallation ? '업데이트 중…' : '설치 중…' });
      const args = ['/S', '/currentuser', ...(options.desktopShortcut ? [] : ['--no-desktop-shortcut']), '/D=' + target];
      mutationStarted = true;
      await (this.config.runPayload || command)(this.config.payloadPath, args);
      progress({ phase: 'verify', percent: 95, message: '설치 결과 확인 중…' });
      if (!await exists(path.join(target, this.config.executable))
        || await hashFile(path.join(target, this.config.executable)) !== this.config.executableSha256
        || await regValue(this.uninstallKey, 'DisplayVersion') !== this.config.version) throw new Error('설치 결과를 확인하지 못했습니다.');
      this.completedPath = target;
      progress({ phase: 'done', percent: 100, message: '완료' });
      return { installPath: target };
    } catch (error) {
      if (mutationStarted && backup) {
        try {
          await fs.rm(target, { recursive: true, force: true });
          if (await exists(path.join(backup, 'app'))) {
            await fs.cp(path.join(backup, 'app'), target, { recursive: true });
          }
          for (const [index, key] of [this.installKey, this.uninstallKey].entries()) {
            await command('reg.exe', ['delete', key, '/f', '/reg:64']).catch(() => {});
            const file = path.join(backup, 'registry-' + index + '.reg');
            if (await exists(file)) await command('reg.exe', ['import', file, '/reg:64']);
          }
          for (const [index, file] of shortcuts.entries()) {
            const saved = path.join(backup, 'shortcut-' + index);
            if (await exists(saved)) await fs.copyFile(saved, file);
            else await fs.rm(file, { force: true });
          }
          if (this.config.installerCachePath) {
            const saved = path.join(backup, 'installer-cache');
            if (await exists(saved)) await fs.copyFile(saved, this.config.installerCachePath);
            else await fs.rm(this.config.installerCachePath, { force: true });
          }
        } catch (restoreError) {
          error.message += '\n기존 앱 복구에 실패했습니다. 백업 위치: ' + backup + '\n' + restoreError.message;
          backup = null;
        }
      }
      throw error;
    } finally {
      this.busy = false;
      if (backup) await fs.rm(backup, { recursive: true, force: true }).catch(() => {});
    }
  }
  async launch() {
    if (!this.completedPath) throw new Error('설치가 완료된 후 실행할 수 있습니다.');
    const file = path.join(this.completedPath, this.config.executable);
    await new Promise((resolve, reject) => {
      const child = spawn(file, [], { cwd: this.completedPath, detached: true, stdio: 'ignore', windowsHide: true, env: commandEnvironment() });
      child.once('error', reject); child.once('spawn', () => { child.unref(); resolve(); });
    });
  }
}
module.exports = { Installer, validateTarget, hashFile };
