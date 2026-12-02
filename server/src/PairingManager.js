import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import QRCode from 'qrcode';
import { Bonjour } from 'bonjour-service';
import * as adbApi from './adb.js';
import { assertHost, assertPort, pickAddress } from './adb.js';
import { config as defaultConfig } from './config.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A phone can keep advertising the pairing service of a QR that was generated
// during an earlier attempt (the user retried while the phone was still
// spinning). Keep recent QR passwords around briefly so that scan can still be
// completed instead of deadlocking both sides.
const QR_SESSION_GRACE_MS = 5 * 60_000;
const MAX_QR_SESSIONS = 16;

function randomToken(length = 10) {
  const alphabet = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

function normalizeName(name) {
  return String(name || '').replace(/\.$/, '').trim().toLowerCase();
}

function sameHost(a, b) {
  if (!a || !b) return false;
  return String(a).replace(/^\[|\]$/g, '').toLowerCase() === String(b).replace(/^\[|\]$/g, '').toLowerCase();
}

export class PairingError extends Error {
  constructor(message, code = 'PAIRING_ERROR') {
    super(message);
    this.name = 'PairingError';
    this.code = code;
  }
}

/**
 * QR + mDNS wireless pairing state machine.
 *
 * Timeline:
 *   preparing -> waiting -> pairing -> paired -> connecting -> connected
 *                    \-> error / cancelled / expired
 *
 * The mDNS browsers are started before the QR image is generated (and therefore
 * before the user can scan it). Android only advertises
 * `_adb-tls-pairing._tcp` while the "scan QR" UI is active, so starting late
 * loses the advertisement.
 */
export class PairingManager extends EventEmitter {
  constructor({ adb = adbApi, deviceManager, options = {}, log = console.log }) {
    super();
    this.adb = adb;
    this.deviceManager = deviceManager;
    this.options = { ...defaultConfig, ...options };
    this.log = log;
    this.active = false;
    this.phase = 'idle';
    this.message = '';
    this.error = null;
    this.name = null;
    this.password = null;
    this.qrDataUrl = null;
    this.qrPayload = null;
    this.createdAt = null;
    this.expiresAt = null;
    this.host = null;
    this.pairingPort = null;
    this.connectPort = null;
    this.serial = null;
    this.serviceName = null;
    this._bonjour = null;
    this._pairBrowser = null;
    this._connectBrowser = null;
    this._pairServices = new Map();
    this._connectServices = new Map();
    this._qrSessions = new Map();
    this._warnedPairNames = new Set();
    this._attemptedPairEndpoints = new Set();
    this._attemptedConnectEndpoints = new Set();
    this._pairingInFlight = false;
    this._connecting = false;
    this._mdnsPollInFlight = false;
    this._expiryTimer = null;
    this._connectTimer = null;
    this._connectRetryTimer = null;
    this._mdnsPollTimer = null;
    this._cleanupTimer = null;
    this._runId = 0;
  }

  snapshot() {
    return {
      active: this.active,
      phase: this.phase,
      message: this.message,
      error: this.error,
      name: this.name,
      qrDataUrl: this.qrDataUrl,
      qrPayload: this.qrPayload,
      createdAt: this.createdAt,
      expiresAt: this.expiresAt,
      host: this.host,
      pairingPort: this.pairingPort,
      connectPort: this.connectPort,
      serial: this.serial,
      serviceName: this.serviceName,
    };
  }

  _emit() {
    this.emit('state', this.snapshot());
  }

  _set(phase, message, extra = {}) {
    this.phase = phase;
    this.message = message;
    Object.assign(this, extra);
    this._emit();
  }

  async start() {
    if (this.active && !['error', 'cancelled', 'expired', 'connected', 'idle'].includes(this.phase)) {
      throw new PairingError('已有配对任务进行中，请先取消', 'BUSY');
    }
    clearTimeout(this._expiryTimer);
    clearTimeout(this._connectTimer);
    clearTimeout(this._cleanupTimer);
    clearTimeout(this._connectRetryTimer);
    await this._shutdownMdns();
    this._runId += 1;
    const runId = this._runId;
    this.active = true;
    this.error = null;
    this.serial = null;
    this.connectPort = null;
    this.host = null;
    this.pairingPort = null;
    this.qrDataUrl = null;
    this.qrPayload = null;
    this._pairServices.clear();
    this._connectServices.clear();
    this._warnedPairNames.clear();
    this._attemptedPairEndpoints.clear();
    this._attemptedConnectEndpoints.clear();
    this._pairingInFlight = false;
    this._connecting = false;
    this.createdAt = Date.now();
    this.expiresAt = this.createdAt + this.options.pairingTimeoutMs;
    this.name = `studio-${randomToken(10)}`;
    this.serviceName = this.name;
    this.password = randomToken(12);
    this.qrPayload = `WIFI:T:ADB;S:${this.name};P:${this.password};;`;

    // Remember this QR for a short grace period. If the user retries while the
    // phone is still showing the previous pairing dialog, the phone keeps
    // advertising the old service name; we can still finish that handshake.
    this._pruneQrSessions();
    this._qrSessions.set(normalizeName(this.name), {
      name: this.name,
      password: this.password,
      expiresAt: Date.now() + QR_SESSION_GRACE_MS,
    });
    this._set('preparing', '正在启动局域网发现…');

    // Start discovery first. Do not await anything that depends on the QR.
    this._startMdns(runId);

    let qrDataUrl;
    try {
      qrDataUrl = await QRCode.toDataURL(this.qrPayload, {
        errorCorrectionLevel: 'M',
        margin: 2,
        width: 360,
        color: { dark: '#0b0f14ff', light: '#ffffffff' },
      });
    } catch (error) {
      this.active = false;
      this.error = `无法生成二维码: ${error.message}`;
      this._set('error', this.error);
      this._finishMdns();
      throw error;
    }
    if (runId !== this._runId || !this.active) return this.snapshot();
    this.qrDataUrl = qrDataUrl;
    // adb mDNS may already have reported a pairing service (for example an old
    // QR that is still on the phone's screen) while the PNG was being encoded.
    if (this.phase === 'preparing') this._set('waiting', '等待手机扫码…');
    this._armExpiry(runId);
    return this.snapshot();
  }

  _armExpiry(runId) {
    clearTimeout(this._expiryTimer);
    const delay = Math.max(0, this.expiresAt - Date.now());
    this._expiryTimer = setTimeout(() => {
      if (runId !== this._runId || !this.active) return;
      if (this.phase === 'waiting' || this.phase === 'pairing') {
        this.error = '二维码已过期，请重新生成';
        this.active = false;
        this._set('expired', this.error);
        this._finishMdns();
      }
    }, delay);
    this._expiryTimer.unref?.();
  }

  _startMdns(runId = this._runId) {
    try {
      this._bonjour = new Bonjour();
      this._bonjour.on?.('error', (error) => {
        this.log(`[pairing] mDNS 错误: ${error.message}`);
      });
      this._pairBrowser = this._bonjour.find(
        { type: 'adb-tls-pairing', protocol: 'tcp' },
        (service) => {
          if (runId === this._runId) this._onBonjourService('pairing', service);
        },
      );
      this._connectBrowser = this._bonjour.find(
        { type: 'adb-tls-connect', protocol: 'tcp' },
        (service) => {
          if (runId === this._runId) this._onBonjourService('connect', service);
        },
      );
      this.log(`[pairing] mDNS 监听已启动 (${this.name}): _adb-tls-pairing._tcp / _adb-tls-connect._tcp`);
    } catch (error) {
      this.log(`[pairing] 无法启动 bonjour mDNS: ${error.message}`);
      this.emit('warning', 'mDNS 监听启动失败，将仅使用 adb 内置发现；请检查防火墙是否放行 UDP 5353。');
    }

    // adb has its own mDNS daemon; it is both a cross-check and a fallback if
    // the Node multicast socket is blocked.
    const poll = () => {
      if (!this.active || runId !== this._runId) return;
      this._pollAdbMdns().catch(() => {});
    };
    poll();
    this._mdnsPollTimer = setInterval(poll, 1_500);
    this._mdnsPollTimer.unref?.();
  }

  _onBonjourService(kind, service) {
    if (!this.active) return;
    const host = pickAddress(service);
    const port = Number(service.port);
    if (!host || !port) return;
    this._registerService(kind, {
      name: service.name || service.fqdn || '',
      host,
      port,
      source: 'bonjour',
    });
  }

  _registerService(kind, service) {
    const key = `${service.name}|${service.host}|${service.port}`;
    if (kind === 'pairing') {
      if (this._pairServices.has(key)) return;
      this._pairServices.set(key, service);
      this.log(`[pairing] 发现配对服务 ${service.name} ${service.host}:${service.port}`);

      const session = this._findQrSession(service.name);
      if (!session) {
        const serviceKey = normalizeName(service.name);
        if (!this._warnedPairNames.has(serviceKey)) {
          this._warnedPairNames.add(serviceKey);
          this.log(
            `[pairing] 配对服务名与当前二维码不一致: ${service.name} ≠ ${this.name}。` +
              '手机上可能还停留在上一次配对，请关闭手机配对弹窗，回到本页重新扫描最新二维码。',
          );
          if (this.phase === 'waiting') {
            this._set('waiting', '检测到上一次配对的残留服务，请关闭手机配对弹窗后重新扫码');
            this.emit(
              'warning',
              '检测到上一次配对的残留服务。请先在手机上关闭配对弹窗，再重新扫描当前二维码。',
            );
          }
        }
        return;
      }
      this._attemptPair(service, session.password);
    } else {
      if (this._connectServices.has(key)) return;
      this._connectServices.set(key, service);
      this.log(`[pairing] 发现连接服务 ${service.name} ${service.host}:${service.port}`);
      if (this.phase === 'paired' || this.phase === 'connecting') {
        this._tryConnectServices();
      }
    }
  }

  _pruneQrSessions(now = Date.now()) {
    for (const [key, session] of this._qrSessions) {
      if (!session || session.expiresAt <= now) this._qrSessions.delete(key);
    }
    if (this._qrSessions.size <= MAX_QR_SESSIONS) return;
    const oldest = [...this._qrSessions.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt);
    for (const [key] of oldest.slice(0, this._qrSessions.size - MAX_QR_SESSIONS)) {
      this._qrSessions.delete(key);
    }
  }

  _findQrSession(name) {
    this._pruneQrSessions();
    const key = normalizeName(name);
    const stored = this._qrSessions.get(key);
    if (stored) return stored;
    // Tests and callers that set name/password directly do not populate the
    // history map; the current QR is still a valid session.
    if (key === normalizeName(this.name) && this.password) {
      return { name: this.name, password: this.password, expiresAt: Infinity };
    }
    return null;
  }

  async _pollAdbMdns() {
    if (this._mdnsPollInFlight) return [];
    this._mdnsPollInFlight = true;
    try {
      const services = await this.adb.listAdbMdnsServices();
      for (const service of services) {
        if (service.type === 'adb-tls-pairing') {
          this._registerService('pairing', { ...service, source: 'adb-mdns' });
        } else if (service.type === 'adb-tls-connect') {
          this._registerService('connect', { ...service, source: 'adb-mdns' });
        }
      }
      return services;
    } finally {
      this._mdnsPollInFlight = false;
    }
  }

  async _attemptPair(service, password = this.password) {
    if (!this.active || this._pairingInFlight) return;
    // `preparing` is valid: adb's mDNS poll runs while the QR PNG is still
    // being encoded, and a phone may already be advertising (for example when
    // the user retries while the previous pairing dialog is still open).
    if (!['preparing', 'waiting', 'pairing'].includes(this.phase)) return;
    if (!password) return;
    const endpoint = `${service.host}:${service.port}`;
    if (this._attemptedPairEndpoints.has(endpoint) && this.phase !== 'waiting') return;
    this._attemptedPairEndpoints.add(endpoint);

    this._pairingInFlight = true;
    this.host = service.host;
    this.pairingPort = service.port;
    const sameName = normalizeName(service.name) === normalizeName(this.name);
    if (!sameName) {
      this.log(`[pairing] 手机仍停留在较早的二维码 ${service.name}，使用对应的配对码继续`);
      this.name = service.name;
      this.serviceName = service.name;
      this.password = password;
    }
    this._set(
      'pairing',
      sameName ? '已发现手机，正在配对…' : '已发现手机（上一次二维码），正在配对…',
    );
    const runId = this._runId;
    let lastError = null;

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await this.adb.pairDevice(service.host, service.port, password);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        this.log(`[pairing] 第 ${attempt} 次配对失败: ${error.message}`);
        if (attempt < 3) {
          this._set('pairing', `配对握手重试中 (${attempt}/3)…`);
          await sleep(600);
        }
      }
      if (runId !== this._runId || !this.active) {
        this._pairingInFlight = false;
        return;
      }
    }
    this._pairingInFlight = false;

    if (runId !== this._runId || !this.active) return;
    if (lastError) {
      this.error = `配对失败: ${lastError.message}`;
      this.active = false;
      this._set('error', this.error);
      clearInterval(this._connectRetryTimer);
      this._finishMdns();
      return;
    }

    this.log(`[pairing] 配对成功 ${endpoint}`);
    this._set('paired', '配对成功，正在建立无线调试连接…');
    this._startConnectWindow(runId);
    this._startConnectRetry(runId);
    await this._tryConnectServices();
  }

  _startConnectRetry(runId) {
    clearInterval(this._connectRetryTimer);
    this._connectRetryTimer = setInterval(() => {
      if (runId !== this._runId || !this.active) return;
      if (this.phase !== 'paired' && this.phase !== 'connecting') return;
      this._tryConnectServices().catch(() => {});
    }, 2_500);
    this._connectRetryTimer.unref?.();
  }

  _startConnectWindow(runId) {
    clearTimeout(this._connectTimer);
    this._connectTimer = setTimeout(async () => {
      if (runId !== this._runId || !this.active) return;
      if (this.phase === 'paired' || this.phase === 'connecting') {
        await this._pollAdbMdns().catch(() => {});
        await this._tryConnectServices().catch(() => {});
        if (this.phase === 'paired' || this.phase === 'connecting') {
          this.error = '配对成功，但未能在局域网中发现连接端口。请确认手机无线调试已开启，或使用“手动连接”。';
          this.active = false;
          clearInterval(this._connectRetryTimer);
          this._set('error', this.error);
          this._finishMdns();
        }
      }
    }, 25_000);
    this._connectTimer.unref?.();
  }

  _candidateConnectServices() {
    const list = [...this._connectServices.values()];
    const preferred = list.filter((service) => sameHost(service.host, this.host));
    return [...preferred, ...list.filter((service) => !sameHost(service.host, this.host))];
  }

  async _tryConnectServices() {
    if (!this.active || this._connecting) return;
    if (this.phase !== 'paired' && this.phase !== 'connecting') return;
    const services = this._candidateConnectServices();
    if (services.length === 0) {
      // The connect service existed before pairing, so the browser cache may
      // not deliver a new "up" event. Query adb directly, then retry.
      await this._pollAdbMdns().catch(() => {});
    }

    this._connecting = true;
    try {
      const servicesNow = this._candidateConnectServices();
      for (const service of servicesNow) {
        const endpoint = `${service.host}:${service.port}`;
        if (this._attemptedConnectEndpoints.has(endpoint)) continue;
        this._attemptedConnectEndpoints.add(endpoint);
        this.host = service.host;
        this.connectPort = service.port;
        this._set('connecting', `正在连接 ${endpoint}…`);
        try {
          await this.adb.connectDevice(service.host, service.port);
        } catch (error) {
          this.log(`[pairing] adb connect ${endpoint} 失败: ${error.message}`);
          this._attemptedConnectEndpoints.delete(endpoint);
          continue;
        }
        const device = await this._waitForDeviceAfterConnect(service);
        if (device) {
          clearInterval(this._connectRetryTimer);
          this._attemptedConnectEndpoints.clear();
          this.serial = device.serial;
          this._set('connected', '设备已连接，正在打开投屏…', { active: true });
          this.log(`[pairing] 已连接 ${device.serial}`);
          this._finishMdns();
          clearTimeout(this._connectTimer);
          this._connectTimer = null;
          this._cleanupTimer = setTimeout(() => {
            this.active = false;
            this._set('connected', '设备已连接');
          }, 2_000);
          this._cleanupTimer.unref?.();
          return;
        }
        this._attemptedConnectEndpoints.delete(endpoint);
      }
    } finally {
      this._connecting = false;
    }
  }

  async _waitForDeviceAfterConnect(service, attempts = 10, runId = this._runId) {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      await sleep(attempt === 0 ? 200 : 400);
      if (!this.active || runId !== this._runId) return null;
      try {
        const devices = await this.deviceManager.refresh();
        const candidate = this._pickConnectedDevice(devices, service);
        if (candidate) return candidate;
      } catch {
        // Keep polling; adb may temporarily reject commands while connecting.
      }
    }
    return null;
  }

  _pickConnectedDevice(devices, service) {
    const online = devices.filter((device) => device.online);
    if (service.port) {
      const exact = online.find((device) => device.serial === `${service.host}:${service.port}`);
      if (exact) return exact;
    }
    // When the connect port was not supplied, adb may have auto-connected to
    // an arbitrary port chosen by the phone. Match the host prefix instead.
    const byHost =
      !service.port &&
      service.host &&
      online.find((device) => String(device.serial).startsWith(`${service.host}:`));
    if (byHost) return byHost;
    const byService = online.find(
      (device) => service.name && device.serial.startsWith(service.name.replace(/\.$/, '')),
    );
    if (byService) return byService;
    const wifi = online.filter((device) => device.connection === 'wifi');
    const recent = wifi
      .filter((device) => device.lastSeen && device.lastSeen >= this.createdAt)
      .sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
    if (recent.length === 1) return recent[0];
    if (wifi.length === 1) return wifi[0];
    return null;
  }

  async cancel() {
    if (!this.active && this.phase === 'idle') return this.snapshot();
    this._runId += 1;
    this.active = false;
    clearInterval(this._connectRetryTimer);
    this._set('cancelled', '已取消配对');
    this._finishMdns();
    return this.snapshot();
  }

  _finishMdns() {
    this._shutdownMdns().catch(() => {});
  }

  async _shutdownMdns() {
    clearInterval(this._mdnsPollTimer);
    this._mdnsPollTimer = null;
    try {
      this._pairBrowser?.stop?.();
      this._connectBrowser?.stop?.();
      this._bonjour?.destroy?.();
    } catch {
      // Ignore shutdown races.
    }
    this._pairBrowser = null;
    this._connectBrowser = null;
    this._bonjour = null;
  }

  /**
   * Fallback for networks where mDNS is filtered, or for users who already see
   * the pairing IP/port on the phone.
   *
   * `pairingPort` is the port inside the "Pair device with pairing code"
   * dialog. `connectPort` is the *different* port shown on the Wireless
   * debugging screen. It is optional: after a successful pair we discover the
   * current `_adb-tls-connect._tcp` advertisement automatically.
   */
  async pairManually({ host, pairingPort, password, connectPort }) {
    if (this.active) await this.cancel();
    assertHost(host);
    const pairPort = assertPort(pairingPort);
    const connectionPort =
      connectPort === undefined || connectPort === null || connectPort === ''
        ? null
        : assertPort(connectPort);
    this._runId += 1;
    const runId = this._runId;
    this.active = true;
    this.error = null;
    this.createdAt = Date.now();
    this.expiresAt = null;
    this.host = host;
    this.pairingPort = pairPort;
    this.connectPort = connectionPort;
    this.qrDataUrl = null;
    this.qrPayload = null;
    this.name = null;
    this.serviceName = null;
    this._set('pairing', '正在使用配对码配对…');
    try {
      await this.adb.pairDevice(host, pairPort, password);
      if (runId !== this._runId) return this.snapshot();

      let device = null;
      if (connectionPort) {
        this._set('connecting', `配对成功，正在连接 ${host}:${connectionPort}…`);
        await this.adb.connectDevice(host, connectionPort);
        device = await this._waitForDeviceAfterConnect(
          { name: '', host, port: connectionPort },
          10,
          runId,
        );
      } else {
        // adb 34+ often auto-connects right after `adb pair`. Give that a
        // short head start before asking mDNS for the connect service.
        this._set('connecting', '配对成功，正在自动识别连接端口…');
        device = await this._waitForDeviceAfterConnect({ name: '', host, port: null }, 4, runId);

        if (!device) {
          const services = await this._discoverConnectServices(host, 10_000, runId);
          for (const service of services) {
            if (runId !== this._runId) return this.snapshot();
            this.connectPort = service.port;
            this._set('connecting', `已识别连接端口 ${service.port}，正在连接…`);
            this.log(`[pairing] 自动识别连接端口 ${service.host}:${service.port}`);
            try {
              await this.adb.connectDevice(service.host, service.port);
            } catch (error) {
              this.log(`[pairing] 连接 ${service.host}:${service.port} 失败: ${error.message}`);
              continue;
            }
            device = await this._waitForDeviceAfterConnect(service, 6, runId);
            if (device) break;
          }
        }
      }

      if (runId !== this._runId) return this.snapshot();
      if (!device) {
        throw new Error(
          '配对成功，但未发现连接端口。请保持手机“无线调试”页面打开，或展开“连接端口（可选）”手动填写主页显示的端口。',
        );
      }
      this.serial = device.serial;
      this.active = false;
      this._set('connected', '设备已连接');
      return this.snapshot();
    } catch (error) {
      this.active = false;
      this.error = error.message;
      clearInterval(this._connectRetryTimer);
      this._set('error', `手动配对失败: ${error.message}`);
      throw error;
    }
  }

  /**
   * Poll adb's own mDNS daemon for the current wireless-debugging connect
   * service of `host`. Unlike `_pollAdbMdns` this has no state-machine side
   * effects, so it is safe to call during a manual pairing.
   */
  async _discoverConnectServices(host, timeoutMs = 10_000, runId = this._runId) {
    const deadline = Date.now() + timeoutMs;
    const seen = new Map();
    while (Date.now() < deadline) {
      if (!this.active || runId !== this._runId) return [];
      try {
        const services = await this.adb.listAdbMdnsServices();
        for (const service of services) {
          if (service.type !== 'adb-tls-connect' || !sameHost(service.host, host)) continue;
          seen.set(`${service.host}:${service.port}`, service);
        }
        if (seen.size > 0) return [...seen.values()];
      } catch {
        // adb may be busy right after pairing; retry until the deadline.
      }
      await sleep(500);
    }
    return [...seen.values()];
  }

  async stop() {
    this._runId += 1;
    this.active = false;
    clearTimeout(this._expiryTimer);
    clearTimeout(this._connectTimer);
    clearTimeout(this._cleanupTimer);
    clearInterval(this._connectRetryTimer);
    this._qrSessions.clear();
    await this._shutdownMdns();
  }
}

export { normalizeName };
