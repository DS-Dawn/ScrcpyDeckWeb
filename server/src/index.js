import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { config, publicHealth } from './config.js';
import { DeviceManager } from './DeviceManager.js';
import { PairingManager } from './PairingManager.js';
import { WebSocketHub } from './WebSocketHub.js';

const log = (...args) => console.log(...args);

function localAddresses() {
  const result = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) result.push(entry.address);
    }
  }
  return [...new Set(result)];
}

export async function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '32kb' }));
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  const deviceManager = new DeviceManager({ options: config, log });
  const pairingManager = new PairingManager({
    deviceManager,
    options: config,
    log,
  });

  app.get('/api/health', (req, res) => {
    res.json(publicHealth(deviceManager.adbStatus));
  });

  app.get('/api/devices', async (req, res, next) => {
    try {
      await deviceManager.refresh();
      res.json({ devices: deviceManager.getDevices() });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/pairing', (req, res) => {
    res.json({ pairing: pairingManager.snapshot() });
  });

  app.post('/api/pair/manual', async (req, res, next) => {
    try {
      const { host, pairingPort, password, connectPort } = req.body || {};
      const pairing = await pairingManager.pairManually({ host, pairingPort, password, connectPort });
      res.json({ ok: true, pairing });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/connect', async (req, res, next) => {
    try {
      const { host, port } = req.body || {};
      const device = await deviceManager.connect(host, port);
      res.json({ ok: true, device });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/devices/:serial/reconnect', async (req, res, next) => {
    try {
      const device = await deviceManager.reconnect(req.params.serial);
      res.json({ ok: true, device });
    } catch (error) {
      next(error);
    }
  });

  app.use('/api', (req, res) => {
    res.status(404).json({ ok: false, error: 'API not found' });
  });

  const indexFile = path.join(config.webDist, 'index.html');
  if (fs.existsSync(indexFile)) {
    app.use(
      express.static(config.webDist, {
        index: false,
        maxAge: '7d',
        setHeaders(res, filePath) {
          if (filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
        },
      }),
    );
    app.get('*', (req, res) => res.sendFile(indexFile));
  } else {
    app.get('*', (req, res) => {
      res
        .status(503)
        .type('text/plain; charset=utf-8')
        .send(
          'Web 前端尚未构建。\n\n开发模式请运行：npm run dev\n生产模式请先运行：npm run build 后再 start。',
        );
    });
  }

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    log(`[http] ${req.method} ${req.path}: ${error.message}`);
    res.status(400).json({ ok: false, error: error.message });
  });

  const server = http.createServer(app);
  const hub = new WebSocketHub({ server, deviceManager, pairingManager, log });

  // Establish the initial inventory before printing the banner and before the
  // first browser connects. A missing adb fails immediately (ENOENT is not
  // retried by the process), so this does not meaningfully delay startup.
  await deviceManager.initialize().catch((error) => log(`[devices] 初始化失败: ${error.message}`));

  return { app, server, hub, deviceManager, pairingManager };
}

export async function startServer() {
  const context = await createApp();
  await new Promise((resolve, reject) => {
    context.server.once('error', reject);
    context.server.listen(config.port, config.host, () => {
      context.server.off('error', reject);
      resolve();
    });
  });

  const addresses = config.host === '0.0.0.0' || config.host === '::' ? localAddresses() : [config.host];
  log('');
  log('  Web Scrcpy Console');
  log(`  local   http://127.0.0.1:${config.port}`);
  for (const address of addresses) log(`  lan     http://${address}:${config.port}`);
  log('');
  log(`  adb     ${context.deviceManager.adbStatus.available ? context.deviceManager.adbStatus.version : '不可用'}`);
  log(`  scrcpy  server ${config.scrcpyVersion}`);
  log('');

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    log(`\n[system] 收到 ${signal}，正在清理…`);
    try {
      await context.hub.close();
    } catch {}
    await context.deviceManager.stop().catch(() => {});
    await context.pairingManager.stop().catch(() => {});
    await new Promise((resolve) => context.server.close(resolve));
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return context;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  startServer().catch((error) => {
    console.error('[system] 启动失败:', error);
    process.exit(1);
  });
}
