import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
]);

export async function startInstallerPreview(port = 43130) {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { version: string };
  const localData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      res.end();
      return;
    }
    try {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      let body: Buffer;
      let mime: string;
      if (pathname === '/api/preview-config') {
        mime = 'application/json; charset=utf-8';
        body = Buffer.from(JSON.stringify({
          version: pkg.version,
          installPath: join(localData, 'Programs', 'hcom_gui'),
          dataPath: join(localData, 'hcom_gui'),
        }));
      } else if (pathname === '/icon.png') {
        mime = 'image/png';
        body = await readFile(join(root, 'build', 'icon.png'));
      } else {
        const asset = assets.get(pathname);
        if (!asset) { res.writeHead(404); res.end(); return; }
        mime = asset[1]!;
        body = await readFile(join(root, 'src', 'installer-preview', asset[0]!));
      }
      res.writeHead(200, { 'Content-Type': mime, 'Content-Length': body.length });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      res.writeHead(500);
      res.end('미리보기 파일을 불러올 수 없습니다.');
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return { server, url };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startInstallerPreview().then(({ url }) => console.log('설치창 미리보기: ' + url)).catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
