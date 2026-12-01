import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

export interface FixtureServerHandle {
  baseUrl: string;
  close: () => Promise<void>;
}

export async function startFixtureServer(rootDir: string): Promise<FixtureServerHandle> {
  const resolvedRoot = path.resolve(rootDir);

  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    const safePath = path.normalize(parsed.pathname).replace(/^(\.\.(\/|\\|$))+/, '');
    const filePath = path.join(resolvedRoot, safePath);

    if (!filePath.startsWith(resolvedRoot) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end(`Fixture not found: ${safePath}`);
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const delayMs = Number(parsed.searchParams.get('serverDelayMs') ?? '0');
    const body = fs.readFileSync(filePath);

    const send = () => {
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(body);
    };

    if (delayMs > 0 && delayMs <= 10_000) {
      setTimeout(send, delayMs);
    } else {
      send();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
