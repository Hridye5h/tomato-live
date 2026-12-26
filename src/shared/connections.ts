import type { Socket } from 'node:net';
import type { FastifyInstance } from 'fastify';

const GRACE_MS = 5_000;

/**
 * Makes shutdown finish. Closing a server waits for every connection, and Node does not count one that never sent a
 * request as idle. Browsers open such spare connections, and each would hold up the shutdown.
 */
export function closeConnectionsOnShutdown(app: FastifyInstance): void {
  const sockets = new Set<Socket>();
  let deadline: NodeJS.Timeout | undefined;

  app.server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  app.addHook('preClose', (done) => {
    for (const socket of sockets) if (socket.bytesRead === 0) socket.destroy();
    // Requests in progress get a few seconds to finish.
    deadline = setTimeout(() => {
      for (const socket of sockets) socket.destroy();
    }, GRACE_MS);
    done();
  });
  app.addHook('onClose', (_app, done) => {
    clearTimeout(deadline);
    done();
  });
}
