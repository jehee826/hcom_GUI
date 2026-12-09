import { win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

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
