import { sessionEnvironment } from './session-env.ts';
import { execFile, type ChildProcess } from 'node:child_process';

/** 자식 프로세스와 Windows 하위 프로세스 트리를 안전하게 종료해 고아 프로세스를 방지한다. */
export function killProcessTree(child: ChildProcess | undefined | null): void {
  if (!child) return;
  const pid = child.pid;
  if (process.platform === 'win32' && typeof pid === 'number' && pid > 0 && child.exitCode === null && child.signalCode === null) {
    try {
      const killer = execFile('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true, env: sessionEnvironment(process.env),
        timeout: 4_000,
      }, error => { if (error) { try { child.kill(); } catch {} } });
      killer.unref();
      return;
    } catch {}
  }
  try { child.kill(); } catch {}
}
