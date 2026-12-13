import { realpathSync } from 'node:fs';
import { win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface IpcAuthFrame {
  readonly url: string;
}

export interface IpcAuthWebContents {
  readonly mainFrame: IpcAuthFrame | null;
}

export interface IpcAuthEvent {
  readonly sender: unknown;
  readonly senderFrame: IpcAuthFrame | null;
}

/** 메인 창의 주 프레임과 정확한 앱 Origin에서 온 IPC 호출만 허용한다. */
export function assertAuthorizedIpcEvent(
  event: IpcAuthEvent,
  expectedWebContents: IpcAuthWebContents | null | undefined,
  expectedOrigin: string,
): void {
  if (!expectedWebContents || event.sender !== expectedWebContents) {
    throw new Error('허용되지 않은 IPC 발신자입니다.');
  }
  const mainFrame = expectedWebContents.mainFrame;
  if (!mainFrame || !event.senderFrame || event.senderFrame !== mainFrame) {
    throw new Error('메인 프레임 외부의 IPC 호출은 허용되지 않습니다.');
  }
  let actualOrigin = '';
  let allowedOrigin = '';
  try {
    actualOrigin = new URL(event.senderFrame.url).origin;
    allowedOrigin = new URL(expectedOrigin).origin;
  } catch {
    throw new Error('IPC 호출 출처를 확인할 수 없습니다.');
  }
  if (!actualOrigin || actualOrigin === 'null' || actualOrigin !== allowedOrigin) {
    throw new Error('허용되지 않은 출처의 IPC 호출입니다.');
  }
}

function canonicalWindowsPath(input: string): string {
  try {
    return win32.normalize(realpathSync.native(input));
  } catch {
    return win32.normalize(input);
  }
}

/** 대상 파일의 실제 경로가 허용된 프로젝트·첨부 루트 내부에 있는지 검증한다. */
export function isPathWithinAllowedRoots(targetPath: string, allowedRoots: readonly string[]): boolean {
  const realTarget = canonicalWindowsPath(targetPath).toLowerCase();
  for (const root of allowedRoots) {
    if (!root?.trim()) continue;
    const realRoot = canonicalWindowsPath(root).toLowerCase();
    const rel = win32.relative(realRoot, realTarget);
    if (rel === '' || (!rel.startsWith('..') && !win32.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

/** 탐색기에서 파일을 선택할 때 사용할 로컬 절대 경로를 검증한다. */
export function resolveLocalFileTarget(reference: unknown): string {
  if (typeof reference !== 'string' || !reference.trim() || reference.length > 32767) {
    throw new Error('파일 경로가 올바르지 않습니다.');
  }
  let path = reference.trim();
  if (/^file:/i.test(path)) {
    const url = new URL(path);
    if (url.hostname && url.hostname !== 'localhost') throw new Error('로컬 파일 경로만 지원합니다.');
    path = fileURLToPath(url, { windows: true });
  } else {
    path = path.replace(/#L\d+(?:-L?\d+)?$/, '');
  }
  path = path.replace(/:\d+(?::\d+)?$/, '');
  if (!/^[a-z]:[\/\\]/i.test(path) || /[\u0000-\u001f\u007f<>"|?*]/.test(path) || path.slice(2).includes(':')) {
    throw new Error('로컬 드라이브의 절대 파일 경로만 지원합니다.');
  }
  return win32.normalize(path);
}
