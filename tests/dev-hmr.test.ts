import { afterEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { rm, mkdtemp } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';

const children: ChildProcess[] = [];
const roots: string[] = [];

function waitForExit(child: ChildProcess, timeout: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => { child.off('close', done); resolve(false); }, timeout);
    child.once('close', done);
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  if (await waitForExit(child, 5_000)) return;
  child.kill('SIGKILL');
  if (!await waitForExit(child, 5_000)) throw new Error(`failed to stop server process ${child.pid}`);
}

afterEach(async () => {
  const stopped = await Promise.allSettled(children.splice(0).map(stopChild));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  const failure = stopped.find((result) => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
});

function waitForPort(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    let output = '';
    let errors = '';
    const finish = () => {
      clearTimeout(timer);
      child.stdout?.off('data', onOutput);
      child.stderr?.off('data', onError);
      child.off('error', onSpawnError);
      child.off('exit', onExit);
    };
    const onOutput = (chunk: Buffer) => {
      output += chunk.toString();
      const match = output.match(/microdrama studio: http:\/\/localhost:(\d+)/);
      if (match) {
        finish();
        resolve(Number(match[1]));
      }
    };
    const onError = (chunk: Buffer) => { errors += chunk.toString(); };
    const onSpawnError = (error: Error) => { finish(); reject(error); };
    const onExit = (code: number | null) => {
      finish();
      reject(new Error(`server exited with ${code}; output: ${output}; errors: ${errors}`));
    };
    const timer = setTimeout(() => {
      finish();
      reject(new Error(`timed out waiting for server port; output: ${output}; errors: ${errors}`));
    }, 10_000);
    child.stdout?.on('data', onOutput);
    child.stderr?.on('data', onError);
    child.once('error', onSpawnError);
    child.once('exit', onExit);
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
    const root = await mkdtemp(path.join(os.tmpdir(), 'microdrama-hmr-'));
    roots.push(root);
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
      env: {
        ...process.env,
        PORT: '0',
        GGEN_DB_PATH: path.join(root, 'microdrama.sqlite'),
        GGEN_ASSETS_ROOT: path.join(root, 'assets'),
        FAL_KEY: '',
        FAL_AI_KEY: '',
        GENERATION_PROVIDER: 'mock',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);

    const port = await waitForPort(child);
    await expect(websocketStatus(port)).resolves.toBe('HTTP/1.1 101 Switching Protocols');
  });
});
