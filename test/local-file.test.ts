import assert from 'node:assert/strict';
import test from 'node:test';
import { win32 } from 'node:path';
import { resolveLocalFileTarget } from '../electron/local-file.ts';

test('파일 위치 참조는 Windows 절대 경로와 file URL을 처리하고 원격·실행 URI를 거부한다', () => {
  assert.equal(resolveLocalFileTarget('C:/Users/Dev/SKILL.md:12:3'), win32.normalize('C:/Users/Dev/SKILL.md'));
  assert.equal(resolveLocalFileTarget('C:\\workspace\\app.ts#L12-L20'), 'C:\\workspace\\app.ts');
  assert.equal(resolveLocalFileTarget('file:///C:/Program%20Files/example.md#L7'), 'C:\\Program Files\\example.md');
  for (const value of [null, '', 'relative/file.md', '/tmp/file.md', '\\\\server\\share\\file.md',
    'file://server/share/file.md', 'https://example.com', 'javascript:alert(1)', 'C:/file.md:stream', 'C:/bad\u0000name']) {
    assert.throws(() => resolveLocalFileTarget(value));
  }
});
