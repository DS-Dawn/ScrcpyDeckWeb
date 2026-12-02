import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const serverRoot = path.resolve(__dirname, '..');
export const projectRoot = path.resolve(serverRoot, '..');

function positiveInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const version = process.env.SCRCPY_SERVER_VERSION || '3.3.4';
const jarName = process.env.SCRCPY_SERVER_JAR || path.join(serverRoot, 'bin', `scrcpy-server-v${version}.jar`);

export const config = {
  host: process.env.HOST || '0.0.0.0',
  port: positiveInt(process.env.PORT, 3210),
  adbPath: process.env.ADB_PATH || 'adb',
  scrcpyVersion: version,
  scrcpyJar: path.resolve(jarName),
  remoteJarPath: '/data/local/tmp/scrcpy-server.jar',
  socketName: 'scrcpy',
  maxSize: positiveInt(process.env.SCRCPY_MAX_SIZE, 1920),
  maxFps: positiveInt(process.env.SCRCPY_MAX_FPS, 60),
  sessionStartTimeoutMs: positiveInt(process.env.SESSION_START_TIMEOUT_MS, 25_000),
  devicePollMs: positiveInt(process.env.DEVICE_POLL_MS, 3_000),
  pairingTimeoutMs: positiveInt(process.env.PAIRING_TIMEOUT_MS, 120_000),
  idleSessionStopMs: positiveInt(process.env.IDLE_SESSION_STOP_MS, 60_000),
  webDist: path.join(projectRoot, 'web', 'dist'),
  logLevel: process.env.LOG_LEVEL || 'info',
};

export function jarExists() {
  try {
    return fs.statSync(config.scrcpyJar).isFile();
  } catch {
    return false;
  }
}

export function publicHealth(adbStatus) {
  return {
    ok: Boolean(adbStatus?.available && jarExists()),
    adb: adbStatus || { available: false, version: null, error: '尚未检测' },
    scrcpy: {
      version: config.scrcpyVersion,
      jarPath: config.scrcpyJar,
      jarPresent: jarExists(),
      maxSize: config.maxSize,
      maxFps: config.maxFps,
    },
    server: {
      port: config.port,
      host: config.host,
      uptime: Math.round(process.uptime()),
      node: process.version,
    },
  };
}
