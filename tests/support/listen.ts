import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export type Served = {
  server: Server;
  /** `http://127.0.0.1:<port>`, no trailing slash. */
  url: string;
  /** Stops new connections and waits for requests in flight (a no-op once closed); after 10 s it cuts them and fails with a named error. */
  close: () => Promise<void>;
};

/**
 * Serves `app` on 127.0.0.1 at a free port. A bare `listen(0)` binds `::`, and on macOS another process (an ssh tunnel)
 * may then bind 127.0.0.1 at the same port; a fetch to 127.0.0.1 reaches that process instead of the app.
 * Binding the address the test fetches keeps the port ours.
 */
export async function serve(app: RequestListener): Promise<Served> {
  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const close = () => new Promise<void>((resolve, reject) => {
    if (!server.listening) return resolve(); // already closed, so a test may close early and still leave the server to its afterEach
    const timer = setTimeout(() => { server.closeAllConnections(); reject(new Error(`test server ${port} did not close within 10 s`)); }, 10_000);
    server.close((error) => { clearTimeout(timer); if (error) reject(error); else resolve(); });
    // idle keep-alive sockets would otherwise hold close open until they time out
    server.closeIdleConnections();
  });
  return { server, url: `http://127.0.0.1:${port}`, close };
}
