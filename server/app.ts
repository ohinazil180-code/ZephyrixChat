import 'dotenv/config';
import http from 'node:http';
import cookieParser from 'cookie-parser';
import express from 'express';
import { WebSocketServer } from 'ws';
import { authenticateWsRequest, registerAuthRoutes } from './auth.ts';
import { initDatabase, isDatabaseReady } from './db.ts';
import { addWebSocketClient, initializeEventBus, removeWebSocketClient } from './events.ts';
import { registerMediaRoutes } from './media.ts';
import { registerApiRoutes } from './routes.ts';
import { initializeRedis, isVercelProductionOrPreview } from './redis.ts';
import { assertMediaStorageConfiguration } from './storage.ts';
import {
  corsMiddleware,
  requestContextMiddleware,
  sendApiError,
  verifyCsrfForMutations,
} from './security.ts';

function normalizeFunctionRequestUrl(requestUrl: string | undefined): string | undefined {
  if (!requestUrl) return requestUrl;

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(requestUrl, 'http://localhost');
  } catch {
    return requestUrl;
  }
  if (parsedUrl.pathname !== '/api/index') return requestUrl;

  const routePath = parsedUrl.searchParams.get('apiPath') ?? parsedUrl.searchParams.get('path');
  if (routePath === null) return requestUrl;

  parsedUrl.searchParams.delete('apiPath');
  parsedUrl.searchParams.delete('path');
  const normalizedPath = routePath.replace(/^\/+/, '');
  const query = parsedUrl.searchParams.toString();
  return `/api${normalizedPath ? `/${normalizedPath}` : ''}${query ? `?${query}` : ''}`;
}

export async function createBackendServer(): Promise<{
  app: express.Express;
  server: http.Server;
  shutdown: () => void;
}> {
  if (isVercelProductionOrPreview() && !process.env.DATABASE_URL?.trim()) {
    throw new Error('DATABASE_URL is required for Vercel production and preview deployments.');
  }
  assertMediaStorageConfiguration();

  const app = express();
  const server = http.createServer(app);

  app.use((req, _res, next) => {
    const normalizedUrl = normalizeFunctionRequestUrl(req.url);
    if (normalizedUrl) req.url = normalizedUrl;
    next();
  });
  app.set('trust proxy', 1);
  app.use(requestContextMiddleware);
  app.use(corsMiddleware);
  app.use(express.json({ limit: '4mb' }));
  app.use(express.urlencoded({ extended: false, limit: '4mb' }));
  app.use(cookieParser());
  app.use(verifyCsrfForMutations);

  await initDatabase();
  await initializeRedis();
  await initializeEventBus();

  registerAuthRoutes(app);
  registerMediaRoutes(app);
  registerApiRoutes(app);

  app.all('/api/*', (_req, res) => {
    sendApiError(res, 404, 'API_NOT_FOUND', 'API endpoint not found.');
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    let pathname = '/';
    try {
      const normalizedUrl = normalizeFunctionRequestUrl(request.url);
      if (normalizedUrl) request.url = normalizedUrl;
      pathname = new URL(request.url || '/', 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }

    if (pathname !== '/api/v1/ws') {
      return;
    }

    const onSocketError = () => socket.destroy();
    socket.on('error', onSocketError);

    void (async () => {
      try {
        const auth = await authenticateWsRequest(request);
        socket.removeListener('error', onSocketError);
        if (socket.destroyed) return;

        if (!auth) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }

        wss.handleUpgrade(request, socket, head, (ws) => {
          addWebSocketClient(auth.userId, ws);
          try {
            ws.send(JSON.stringify({ type: 'ws:connected', userId: auth.userId }));
          } catch {
            // ignore
          }

          const heartbeat = setInterval(() => {
            if (ws.readyState === ws.OPEN) ws.ping();
          }, 25_000);

          ws.on('close', () => {
            clearInterval(heartbeat);
            removeWebSocketClient(auth.userId, ws);
          });

          ws.on('error', () => {
            clearInterval(heartbeat);
            removeWebSocketClient(auth.userId, ws);
          });
        });
      } catch {
        socket.removeListener('error', onSocketError);
        if (!socket.destroyed) {
          socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
          socket.destroy();
        }
      }
    })();
  });

  app.get('/healthz', (_req, res) => {
    const ready = isDatabaseReady();
    res.status(ready ? 200 : 503).json({ ok: ready });
  });

  return {
    app,
    server,
    shutdown: () => {
      wss.close();
      for (const client of wss.clients) client.close(1001, 'Server shutting down');
    },
  };
}
