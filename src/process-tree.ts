import { execFile, type ChildProcess } from 'node:child_process';

/** 자식 프로세스와 Windows 하위 프로세스 트리를 안전하게 종료해 고아 프로세스를 방지한다. */
export function killProcessTree(child: ChildProcess | undefined | null): void {
  if (!child) return;
  const pid = child.pid;
  try {
    child.kill();
  } catch {}
  if (process.platform === 'win32' && typeof pid === 'number' && pid > 0 && child.exitCode === null && child.signalCode === null) {
    try {
      const killer = execFile('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 4_000,
      }, () => {});
      killer.unref();
    } catch {}
  }
}
