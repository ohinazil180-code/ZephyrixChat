import './server/env.ts';
import path from 'node:path';
import express from 'express';
import { closeDatabase } from './server/db.ts';
import { createBackendServer } from './server/app.ts';

async function startServer() {
  const { app, server, shutdown: closeWebSockets } = await createBackendServer();
  const port = Number(process.env.PORT || 3000);
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const hmrDisabled = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        hmr: !hmrDisabled,
        ws: { server, path: '/__vite_hmr' },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(
      express.static(distDir, {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html') || filePath.endsWith('sw.js') || filePath.endsWith('manifest.webmanifest')) {
            res.setHeader('Cache-Control', 'no-cache');
          } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      })
    );
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(port, '0.0.0.0', () => {
    console.info(`[zephyrix] Server listening on http://0.0.0.0:${port} (${isProd ? 'production' : 'development'})`);
  });

  const shutdown = (signal: string) => {
    console.info(`[zephyrix] Received ${signal}, shutting down gracefully...`);
    closeWebSockets();
    server.close(() => {
      void closeDatabase().finally(() => process.exit(0));
    });
    setTimeout(() => {
      void closeDatabase().finally(() => process.exit(0));
    }, 5000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('[zephyrix] Failed to start server:', err);
  process.exit(1);
});
