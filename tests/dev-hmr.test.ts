import { afterEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';

const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGTERM');
});

function waitForOutput(child: ChildProcess, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let output = '';
    let errors = '';
    child.stderr?.on('data', (chunk: Buffer) => { errors += chunk.toString(); });
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${text}; output: ${output}`)), 10_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(text)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited with ${code}; output: ${output}; errors: ${errors}`));
    });
  });
}

function websocketStatus(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString('base64');
    const socket: Socket = createConnection(port, '127.0.0.1');
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('timed out waiting for websocket handshake'));
    }, 10_000);
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once('data', (data) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(data.toString().split('\r\n', 1)[0]);
    });
    socket.write([
      'GET / HTTP/1.1',
      'Host: 127.0.0.1',
      'Connection: Upgrade',
      'Upgrade: websocket',
      'Sec-WebSocket-Version: 13',
      'Sec-WebSocket-Protocol: vite-hmr',
      `Sec-WebSocket-Key: ${key}`,
      '',
      '',
    ].join('\r\n'));
  });
}

describe('development hmr', () => {
  it('accepts the vite websocket on the actual http server port', { timeout: 30_000 }, async () => {
    const port = 5200 + Math.floor(Math.random() * 300);
    const root = await import('node:fs/promises').then((fs) => fs.mkdtemp(path.join(os.tmpdir(), 'microdrama-hmr-')));
    const child = spawn('pnpm', ['exec', 'tsx', 'src/server/index.ts'], {
      env: {
        ...process.env,
        PORT: String(port),
        GGEN_DB_PATH: path.join(root, 'microdrama.sqlite'),
        GGEN_ASSETS_ROOT: path.join(root, 'assets'),
        FAL_KEY: '',
        FAL_AI_KEY: '',
        GENERATION_PROVIDER: 'mock',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);

    await waitForOutput(child, `http://localhost:${port}`);
    await expect(websocketStatus(port)).resolves.toBe('HTTP/1.1 101 Switching Protocols');
  });
});
