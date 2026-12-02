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

/**
 * Resolve adb even when platform-tools is not on PATH (very common on
 * Windows). The launcher does this too, but `npm start` / `npm run dev` must
 * work without a preconfigured ADB_PATH.
 */
function resolveAdbPath() {
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const fromEnv = process.env.ADB_PATH;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;

  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    if (fs.existsSync(candidate)) return candidate;
  }

  const home = process.env.USERPROFILE || process.env.HOME || '';
  const candidates = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', exe),
    home && path.join(home, 'AppData', 'Local', 'Android', 'Sdk', 'platform-tools', exe),
    path.join(projectRoot, '.tools', 'platform-tools', exe),
    process.platform === 'win32' ? 'C:\\platform-tools\\adb.exe' : '/usr/local/bin/adb',
    '/opt/homebrew/bin/adb',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'adb';
}

const version = process.env.SCRCPY_SERVER_VERSION || '3.3.4';
const jarName = process.env.SCRCPY_SERVER_JAR || path.join(serverRoot, 'bin', `scrcpy-server-v${version}.jar`);

export const config = {
  host: process.env.HOST || '0.0.0.0',
  port: positiveInt(process.env.PORT, 3210),
  adbPath: resolveAdbPath(),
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
  // Persist just the inventory (no video/control data) so a phone that was
  // connected before a server restart still has a card and a reconnect button
  // while it is asleep or temporarily unreachable.
  knownDevicesFile: path.join(serverRoot, '.runtime', 'known-devices.json'),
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
