import { spawn } from 'node:child_process';
import net from 'node:net';
import { config } from './config.js';

const MAX_OUTPUT = 2 * 1024 * 1024;

export class AdbError extends Error {
  constructor(message, { args = [], stdout = '', stderr = '', code = null } = {}) {
    super(message);
    this.name = 'AdbError';
    this.args = args;
    this.stdout = stdout;
    this.stderr = stderr;
    this.code = code;
  }
}

export function assertSerial(serial) {
  if (typeof serial !== 'string' || !/^[A-Za-z0-9._:-]{1,180}$/.test(serial)) {
    throw new AdbError(`非法的设备序列号: ${serial}`);
  }
  return serial;
}

export function assertHost(host) {
  if (typeof host !== 'string' || !/^[A-Za-z0-9._:-]{1,255}$/.test(host)) {
    throw new AdbError(`非法的设备地址: ${host}`);
  }
  return host;
}

export function assertPort(port) {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new AdbError(`非法的端口: ${port}`);
  }
  return n;
}

function displayArgs(args) {
  const copy = [...args];
  // Do not leak the wireless pairing password into logs / API errors.
  if (copy[0] === 'pair' && copy.length >= 3) {
    copy[2] = '******';
  }
  return copy.map((part) => (/\s/.test(part) ? `"${part}"` : part)).join(' ');
}

/** Run one adb command to completion. Never uses a shell. */
export function runAdb(args, { timeout = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(config.adbPath, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(new AdbError(`无法启动 adb: ${error.message}`, { args }));
      return;
    }

    const stdout = [];
    const stderr = [];
    let stdoutSize = 0;
    let stderrSize = 0;
    let settled = false;
    let timedOut = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      setTimeout(() => child.kill('SIGKILL'), 1_000).unref?.();
    }, timeout);

    child.stdout.on('data', (chunk) => {
      if (stdoutSize < MAX_OUTPUT) {
        stdout.push(chunk);
        stdoutSize += chunk.length;
      }
    });
    child.stderr.on('data', (chunk) => {
      if (stderrSize < MAX_OUTPUT) {
        stderr.push(chunk);
        stderrSize += chunk.length;
      }
    });

    child.on('error', (error) => {
      const hint =
        error.code === 'ENOENT'
          ? `找不到 adb（${config.adbPath}）。请安装 Android platform-tools 并把 adb 加入 PATH，或设置 ADB_PATH。`
          : `adb 启动失败: ${error.message}`;
      finish(reject, new AdbError(hint, { args }));
    });

    child.on('close', (code) => {
      const out = Buffer.concat(stdout).toString('utf8').trim();
      const err = Buffer.concat(stderr).toString('utf8').trim();
      if (timedOut) {
        finish(
          reject,
          new AdbError(`adb ${displayArgs(args)} 超时（${timeout} ms）`, {
            args,
            stdout: out,
            stderr: err,
            code: 'ETIMEDOUT',
          }),
        );
        return;
      }
      if (code !== 0) {
        const detail = err || out || `退出码 ${code}`;
        finish(
          reject,
          new AdbError(`adb ${displayArgs(args)} 失败: ${detail}`, {
            args,
            stdout: out,
            stderr: err,
            code,
          }),
        );
        return;
      }
      finish(resolve, { stdout: out, stderr: err, code });
    });
  });
}

export async function checkAdb() {
  try {
    const { stdout, stderr } = await runAdb(['version'], { timeout: 8_000 });
    const text = `${stdout}\n${stderr}`;
    const versionLine = text.split(/\r?\n/).find((line) => /Android Debug Bridge version/i.test(line));
    const version = versionLine?.replace(/.*version\s*/i, '').trim() || text.split(/\r?\n/)[0] || 'unknown';
    return { available: true, version, error: null };
  } catch (error) {
    return { available: false, version: null, error: error.message };
  }
}

function parseDeviceLine(line) {
  const match = line.match(/^(\S+)\s+(\S+)(?:\s+(.*))?$/);
  if (!match) return null;
  const [, serial, state, rest = ''] = match;
  const info = {};
  for (const token of rest.split(/\s+/)) {
    const idx = token.indexOf(':');
    if (idx > 0) info[token.slice(0, idx)] = token.slice(idx + 1);
  }
  return {
    serial,
    state,
    model: info.model || null,
    product: info.product || null,
    device: info.device || null,
    transportId: info.transport_id || null,
    connection:
      serial.includes(':') || serial.includes('_adb-tls-connect._tcp')
        ? 'wifi'
        : serial.startsWith('emulator-')
          ? 'emulator'
          : 'usb',
  };
}

export function parseDevicesOutput(output) {
  const devices = [];
  for (const rawLine of String(output).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^List of devices attached/i.test(line) || line.startsWith('*')) continue;
    const parsed = parseDeviceLine(line);
    if (parsed) devices.push(parsed);
  }
  return devices;
}

export async function listDevices() {
  const { stdout } = await runAdb(['devices', '-l'], { timeout: 10_000 });
  return parseDevicesOutput(stdout);
}

export function parseGetpropOutput(output) {
  const values = {};
  for (const line of String(output).split(/\r?\n/)) {
    const match = line.match(/^\[([^\]]+)\]: \[(.*)\]$/);
    if (match) values[match[1]] = match[2];
  }
  return values;
}

export async function getDeviceProps(serial) {
  assertSerial(serial);
  try {
    const { stdout } = await runAdb(['-s', serial, 'shell', 'getprop'], { timeout: 10_000 });
    const values = parseGetpropOutput(stdout);
    return {
      model: values['ro.product.marketname'] || values['ro.product.model'] || null,
      manufacturer: values['ro.product.manufacturer'] || null,
      android: values['ro.build.version.release'] || null,
      sdk: values['ro.build.version.sdk'] ? Number.parseInt(values['ro.build.version.sdk'], 10) : null,
    };
  } catch {
    return { model: null, manufacturer: null, android: null, sdk: null };
  }
}

export async function pushServerJar(serial, localJar, remoteJar) {
  assertSerial(serial);
  const { stdout } = await runAdb(['-s', serial, 'push', localJar, remoteJar], { timeout: 60_000 });
  return stdout;
}

export function parseForwardList(output) {
  const forwards = [];
  for (const rawLine of String(output).split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = line.match(/^(\S+)\s+tcp:(\d+)\s+localabstract:(\S+)$/);
    if (!match) continue;
    forwards.push({
      serial: match[1],
      port: Number.parseInt(match[2], 10),
      local: match[3],
    });
  }
  return forwards;
}

/**
 * Remove forwards left behind by an abruptly killed Node process. Without
 * this, every restart leaks an adb port and `forward --list` grows forever.
 */
export async function removeStaleForwards(serial, socketName) {
  assertSerial(serial);
  try {
    const { stdout } = await runAdb(['-s', serial, 'forward', '--list'], { timeout: 8_000 });
    for (const forward of parseForwardList(stdout)) {
      if (forward.serial !== serial || forward.local !== socketName) continue;
      await removeForward(serial, forward.port);
    }
  } catch {
    // A missing/stale device must not block the fresh forward attempt.
  }
}

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * Create a per-session adb forward. `tcp:0` lets adb allocate a free port and
 * avoids collisions between multiple devices. Older adb builds fall back to a
 * locally selected port.
 */
export async function createForward(serial, socketName = 'scrcpy') {
  assertSerial(serial);
  await removeStaleForwards(serial, socketName);
  try {
    const { stdout } = await runAdb(
      ['-s', serial, 'forward', 'tcp:0', `localabstract:${socketName}`],
      { timeout: 10_000 },
    );
    const port = Number.parseInt(stdout.trim().split(/\s+/).pop(), 10);
    if (Number.isInteger(port) && port > 0) return port;
  } catch {
    // Fall through to explicit port allocation.
  }

  const port = await findFreePort();
  await runAdb(['-s', serial, 'forward', `tcp:${port}`, `localabstract:${socketName}`], {
    timeout: 10_000,
  });
  return port;
}

export async function removeForward(serial, port) {
  if (!port) return;
  try {
    assertSerial(serial);
    await runAdb(['-s', serial, 'forward', '--remove', `tcp:${port}`], { timeout: 8_000 });
  } catch {
    // Best-effort cleanup: the adb server may already have dropped the device.
  }
}

export async function pairDevice(host, port, password) {
  assertHost(host);
  const safePort = assertPort(port);
  if (typeof password !== 'string' || password.length === 0 || password.length > 128) {
    throw new AdbError('配对密码不能为空，且长度不能超过 128 个字符');
  }
  const { stdout, stderr } = await runAdb(['pair', `${host}:${safePort}`, password], {
    timeout: 30_000,
  });
  const text = `${stdout}\n${stderr}`;
  if (!/Successfully paired/i.test(text) && !/already paired/i.test(text)) {
    throw new AdbError(text.trim() || 'adb pair 未返回成功信息', { stdout, stderr });
  }
  return { output: text.trim() };
}

export async function connectDevice(host, port) {
  assertHost(host);
  const safePort = assertPort(port);
  const endpoint = `${host}:${safePort}`;
  const { stdout, stderr } = await runAdb(['connect', endpoint], { timeout: 20_000 });
  const text = `${stdout}\n${stderr}`.trim();
  if (/failed to connect|unable to connect|cannot connect/i.test(text)) {
    throw new AdbError(text || `无法连接到 ${endpoint}`, { stdout, stderr });
  }
  return { endpoint, output: text };
}

/**
 * Ask adb to kick transports stuck in the `offline` state. This is a global
 * command (adb has no per-serial variant), but it is much cheaper than asking
 * the user to unplug the cable or toggle wireless debugging.
 */
export async function reconnectOffline() {
  return runAdb(['reconnect', 'offline'], { timeout: 10_000 });
}

const WIRELESS_SERVICE_SUFFIX = /\._adb-tls-(?:connect|pairing)\._tcp\.?$/i;

/**
 * Convert either a `adb devices` serial
 * (`adb-8c4e8ee2-Z5xbK0._adb-tls-connect._tcp`) or an mDNS instance name
 * (`"adb-8c4e8ee2-Z5xbK0" (2)`) to the same comparison key.
 */
export function wirelessServiceKey(value) {
  return String(value || '')
    .trim()
    .replace(WIRELESS_SERVICE_SUFFIX, '')
    .replace(/^"(.*)"(?:\s+\(\d+\))?$/, '$1')
    .replace(/\s+\(\d+\)$/, '')
    .replace(/\.$/, '')
    .trim()
    .toLowerCase();
}

/** Parse `192.168.1.5:41745` (including bracketed IPv6) into host/port. */
export function endpointFromSerial(serial) {
  const text = String(serial || '');
  if (!text.includes(':')) return null;
  const colon = text.lastIndexOf(':');
  if (colon <= 0) return null;
  const host = text.slice(0, colon).replace(/^\[|\]$/g, '');
  const port = Number.parseInt(text.slice(colon + 1), 10);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

export async function disconnectDevice(endpoint) {
  assertHost(endpoint);
  return runAdb(['disconnect', endpoint], { timeout: 10_000 });
}

/**
 * adb has its own mDNS implementation. It is a useful fallback when the Node
 * mDNS socket is blocked by a firewall; both sources are used by PairingManager.
 */
export async function listAdbMdnsServices() {
  try {
    const { stdout } = await runAdb(['mdns', 'services'], { timeout: 8_000 });
    return parseAdbMdnsOutput(stdout);
  } catch {
    return [];
  }
}

export function parseAdbMdnsOutput(output) {
  const services = [];
  for (const rawLine of String(output).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^List of discovered/i.test(line) || line.startsWith('*')) continue;

    // Modern adb prints the instance name quoted and followed by a TTL, e.g.
    //   "studio-abc123" (15)  _adb-tls-pairing._tcp  192.168.1.5:37123
    // Older builds print it unquoted, and may include the "local." domain
    // between the service type and the endpoint:
    //   studio-abc123  _adb-tls-pairing._tcp  local.  192.168.1.5:37123
    const match = line.match(
      /^(.*?)\s+_(adb-tls-pairing|adb-tls-connect)\._tcp\.?(?:\s+|$)(.*)$/,
    );
    if (!match) continue;
    const [, rawName, type, rest] = match;

    let name = rawName.trim().replace(/\s+\(\d+\)$/, '').trim();
    if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) {
      name = name.slice(1, -1).replace(/\\(["\\])/g, '$1');
    }

    const tokens = rest.trim().split(/\s+/);
    const endpoint = tokens[tokens.length - 1] || '';
    const colon = endpoint.lastIndexOf(':');
    if (colon <= 0) continue;
    const host = endpoint.slice(0, colon).replace(/^\[|\]$/g, '');
    const port = Number.parseInt(endpoint.slice(colon + 1), 10);
    if (!name || !host || !Number.isInteger(port) || port < 1 || port > 65535) continue;

    services.push({ name, type, host, port });
  }
  return services;
}

export function pickAddress(service) {
  const addresses = Array.isArray(service.addresses) ? service.addresses : [];
  const all = [...addresses];
  if (service.referer?.address) all.push(service.referer.address);
  const ipv4 = all.find((address) => net.isIP(address) === 4 && !address.startsWith('127.'));
  if (ipv4) return ipv4;
  const ipv6 = all.find((address) => net.isIP(address) === 6 && address !== '::1');
  return ipv6 || service.host || null;
}
