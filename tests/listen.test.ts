import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/server/db/index.js';
import { createApp } from '../src/server/index.js';
import { serve } from './support/listen.js';

describe('test server helper', () => {
  // the failure seen on a mac: an ssh tunnel held 127.0.0.1 at the port a `listen(0)` server had on '::',
  // so the test's fetch to 127.0.0.1 got an SSH banner. Here a stand-in tries to take the same port.
  it('keeps 127.0.0.1 at its port, so another listener cannot answer the test fetch', async () => {
    const db = openDatabase(':memory:');
    const served = await serve(createApp({ db }));
    const port = Number(new URL(served.url).port);
    const intruder = net.createServer((socket) => socket.end('SSH-2.0-OpenSSH_9.6p1 Ubuntu\r\n'));
    try {
      const bound = await new Promise<string>((resolve) => {
        intruder.once('listening', () => resolve('bound'));
        intruder.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
        // eslint-disable-next-line no-restricted-syntax -- the stand-in for the foreign process binds the way it would
        intruder.listen(port, '127.0.0.1');
      });
      expect(bound, 'a second listener on 127.0.0.1 at the test port must be refused').toBe('EADDRINUSE');
      const response = await fetch(`${served.url}/api/health`);
      expect(await response.json()).toMatchObject({ ok: true });
    } finally {
      if (intruder.listening) await new Promise<void>((resolve) => intruder.close(() => resolve()));
      await served.close();
      db.close();
    }
  });
});
