import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { ScrcpySession } from './ScrcpySession.js';
import * as adbApi from './adb.js';
import { endpointFromSerial, wirelessServiceKey } from './adb.js';
import { config as defaultConfig, publicHealth } from './config.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Keeps the adb device inventory and the one-ScrcpySession-per-device map.
 *
 * A session is shared by every subscribed browser, so opening five dashboard
 * tabs still produces exactly one video encoder on the phone.
 */
export class DeviceManager extends EventEmitter {
  constructor({ adb = adbApi, options = {}, log = console.log } = {}) {
    super();
    this.adb = adb;
    this.options = { ...defaultConfig, ...options };
    this.log = log;
    this.devices = new Map();
    this.sessions = new Map();
    this.idleTimers = new Map();
    this.adbStatus = { available: false, version: null, error: '正在检测 adb…' };
    this.refreshPromise = null;
    this.pollTimer = null;
    this.propsFetches = new Set();
    this.endpointLookups = new Set();
    this.reconnects = new Map();
    this.knownDevicesFile = this.options.knownDevicesFile || null;
    this.saveTimer = null;
    this.saveSignature = '';
    this.closed = false;
  }

  async initialize() {
    this._loadKnownDevices();
    await this._checkAdb();
    await this.refresh().catch((error) => this.log(`[devices] 首次刷新失败: ${error.message}`));
    this.pollTimer = setInterval(() => {
      this.refresh().catch(() => {});
    }, this.options.devicePollMs);
    this.pollTimer.unref?.();
  }

  _loadKnownDevices() {
    if (!this.knownDevicesFile) return;
    let parsed;
    try {
      // PowerShell's `Set-Content -Encoding UTF8` and some editors prepend a
      // BOM; JSON.parse rejects it.
      const raw = fs.readFileSync(this.knownDevicesFile, 'utf8').replace(/^\uFEFF/, '');
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const list = Array.isArray(parsed) ? parsed : parsed?.devices;
    if (!Array.isArray(list)) return;
    let loaded = 0;
    for (const item of list.slice(0, 20)) {
      if (typeof item?.serial !== 'string' || item.serial.length === 0) continue;
      if (this.devices.has(item.serial)) continue;
      const fromTransport = endpointFromSerial(item.transportSerial || item.serial);
      this.devices.set(item.serial, {
        serial: item.serial,
        transportSerial: item.transportSerial || item.serial,
        model: item.model || null,
        manufacturer: item.manufacturer || null,
        android: item.android || null,
        sdk: Number.isInteger(item.sdk) ? item.sdk : null,
        connection: item.connection || 'wifi',
        adbState: 'missing',
        online: false,
        addedAt: Number(item.addedAt) || Date.now(),
        lastSeen: Number(item.lastSeen) || null,
        adbModel: null,
        propsFetched: true,
        lastHost: item.lastHost || fromTransport?.host || null,
        lastPort: Number(item.lastPort) || fromTransport?.port || null,
        endpointLookupAt: 0,
      });
      loaded += 1;
    }
    if (loaded > 0) this.log(`[devices] 已恢复 ${loaded} 台上次连接过的设备（离线，可手动重连）`);
  }

  _persistSignature() {
    return JSON.stringify(
      [...this.devices.values()]
        .map((device) => ({
          serial: device.serial,
          transportSerial: device.transportSerial || device.serial,
          model: device.model,
          manufacturer: device.manufacturer,
          android: device.android,
          sdk: device.sdk,
          connection: device.connection,
          online: Boolean(device.online),
          lastHost: device.lastHost || null,
          lastPort: device.lastPort || null,
        }))
        .sort((a, b) => a.serial.localeCompare(b.serial)),
    );
  }

  _scheduleSaveKnownDevices() {
    if (!this.knownDevicesFile) return;
    const signature = this._persistSignature();
    if (signature === this.saveSignature) return;
    this.saveSignature = signature;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this._saveKnownDevices();
    }, 250);
    this.saveTimer.unref?.();
  }

  _saveKnownDevices() {
    if (!this.knownDevicesFile) return;
    const devices = [...this.devices.values()]
      .sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0))
      .slice(0, 20)
      .map((device) => ({
        serial: device.serial,
        transportSerial: device.transportSerial || device.serial,
        model: device.model,
        manufacturer: device.manufacturer,
        android: device.android,
        sdk: device.sdk,
        connection: device.connection,
        lastSeen: device.lastSeen,
        lastHost: device.lastHost || null,
        lastPort: device.lastPort || null,
        addedAt: device.addedAt,
      }));
    try {
      fs.mkdirSync(path.dirname(this.knownDevicesFile), { recursive: true });
      fs.writeFileSync(this.knownDevicesFile, JSON.stringify({ devices }, null, 2));
    } catch (error) {
      this.log(`[devices] 无法保存设备列表: ${error.message}`);
    }
  }

  async _checkAdb() {
    const status = await this.adb.checkAdb();
    const changed = JSON.stringify(status) !== JSON.stringify(this.adbStatus);
    this.adbStatus = { ...status, checkedAt: Date.now() };
    if (!status.available) this.log(`[adb] 不可用: ${status.error}`);
    else this.log(`[adb] ${status.version}`);
    if (changed) this.emit('health', this.health());
    return status;
  }

  health() {
    return publicHealth(this.adbStatus);
  }

  /** Refresh `adb devices -l`; safe to call concurrently. */
  async refresh() {
    if (this.closed) return this.getDevices();
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this._refresh().finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  async _refresh() {
    let adbDevices;
    try {
      adbDevices = await this.adb.listDevices();
      if (!this.adbStatus.available) {
        await this._checkAdb();
      } else if (this.adbStatus.error) {
        this.adbStatus = { ...this.adbStatus, error: null };
      }
    } catch (error) {
      const wasAvailable = this.adbStatus.available;
      this.adbStatus = {
        available: false,
        version: this.adbStatus.version,
        error: error.message,
        checkedAt: Date.now(),
      };
      if (wasAvailable) this.emit('health', this.health());
      throw error;
    }

    const seen = new Set();
    const now = Date.now();
    // Process mDNS serials before `host:port` aliases. If both are present in
    // one `adb devices` snapshot, this lets the stable serial claim the
    // endpoint instead of creating a duplicate device card.
    const orderedDevices = [...adbDevices].sort(
      (a, b) => Number(Boolean(endpointFromSerial(a.serial))) - Number(Boolean(endpointFromSerial(b.serial))),
    );
    for (const adbDevice of orderedDevices) {
      // A manual `adb connect host:port` returns a transport serial of
      // `host:port`, while mDNS uses `adb-..._adb-tls-connect._tcp`. Treat
      // them as one physical device: keep the mDNS serial as the logical id so
      // an open control page and its subscriptions survive a lock/unlock.
      const owner = this._findAliasOwner(adbDevice);
      const logicalSerial = owner?.serial || adbDevice.serial;
      seen.add(logicalSerial);
      let device = owner || this.devices.get(adbDevice.serial);
      if (!device) {
        device = {
          serial: logicalSerial,
          transportSerial: adbDevice.serial,
          model: null,
          manufacturer: null,
          android: null,
          sdk: null,
          connection: adbDevice.connection,
          adbState: adbDevice.state,
          online: adbDevice.state === 'device',
          addedAt: now,
          lastSeen: adbDevice.state === 'device' ? now : null,
          adbModel: adbDevice.model,
          propsFetched: false,
          lastHost: null,
          lastPort: null,
          endpointLookupAt: 0,
        };
        this.devices.set(logicalSerial, device);
      } else if (owner) {
        // Drop a previously-created `host:port` duplicate, if any.
        if (adbDevice.serial !== logicalSerial) this.devices.delete(adbDevice.serial);
      }

      const wasOnline = device.online;
      device.transportSerial = adbDevice.serial;
      device.adbState = adbDevice.state;
      device.online = adbDevice.state === 'device';
      device.connection = adbDevice.connection;
      device.adbModel = adbDevice.model || device.adbModel;
      if (device.online) {
        device.lastSeen = now;
        if (device.connection === 'wifi') this._rememberWirelessEndpoint(device);
      }
      if (adbDevice.model && !device.model) {
        device.model = adbDevice.model.replaceAll('_', ' ');
      }

      if (!device.online && wasOnline) {
        this.log(`[devices] ${device.serial} 已离线`);
        this._stopSessionForDisconnectedDevice(device.serial);
      }

      if (device.online && !device.propsFetched && !this.propsFetches.has(device.serial)) {
        device.propsFetched = true;
        this._fetchProps(device.serial);
      }
      this.emit('device', this.view(device));
    }

    for (const [serial, device] of this.devices) {
      if (seen.has(serial)) continue;
      const wasOnline = device.online;
      device.adbState = 'missing';
      device.online = false;
      if (wasOnline) {
        this._stopSessionForDisconnectedDevice(serial);
        this.emit('device', this.view(device));
      }
    }

    this._scheduleSaveKnownDevices();
    return this.getDevices();
  }

  async _fetchProps(serial) {
    this.propsFetches.add(serial);
    try {
      const props = await this.adb.getDeviceProps(this._transportSerial(serial));
      const device = this.devices.get(serial);
      if (!device) return;
      device.model = props.model ? props.model.replaceAll('_', ' ') : device.model;
      device.manufacturer = props.manufacturer || device.manufacturer;
      device.android = props.android;
      device.sdk = props.sdk;
      this._scheduleSaveKnownDevices();
      this.emit('device', this.view(device));
    } finally {
      this.propsFetches.delete(serial);
    }
  }

  /**
   * Remember the current mDNS connect endpoint while the phone is online.
   *
   * Android often removes the `_adb-tls-connect._tcp` advertisement as soon as
   * the screen locks. Keeping the last working host/port lets the reconnect
   * button try it directly after the user unlocks the phone, without waiting
   * for a fresh mDNS announcement.
   */
  async _rememberWirelessEndpoint(device) {
    const serial = device.serial;
    if (this.endpointLookups.has(serial)) return;
    if (Date.now() - (device.endpointLookupAt || 0) < 30_000) return;
    const fromSerial = endpointFromSerial(device.transportSerial || serial);
    if (fromSerial) {
      device.lastHost = fromSerial.host;
      device.lastPort = fromSerial.port;
      return;
    }

    this.endpointLookups.add(serial);
    device.endpointLookupAt = Date.now();
    try {
      const services = await this.adb.listAdbMdnsServices();
      const key = wirelessServiceKey(serial);
      const match = services.find(
        (service) =>
          service.type === 'adb-tls-connect' &&
          (!key || wirelessServiceKey(service.name) === key),
      );
      if (!match) return;
      device.lastHost = match.host;
      device.lastPort = match.port;
      this._scheduleSaveKnownDevices();
      this.log(`[devices] ${serial} 无线调试端点 ${match.host}:${match.port}`);
    } catch {
      // mDNS may be unavailable; reconnect will retry discovery.
    } finally {
      this.endpointLookups.delete(serial);
    }
  }

  _findAliasOwner(adbDevice) {
    const endpoint = endpointFromSerial(adbDevice.serial);
    if (!endpoint) return null;
    const candidates = [...this.devices.values()].filter(
      (device) =>
        device.serial !== adbDevice.serial &&
        device.connection === 'wifi' &&
        /\._adb-tls-connect\._tcp\.?$/i.test(device.serial),
    );
    return (
      candidates.find((device) => device.transportSerial === adbDevice.serial) ||
      candidates.find((device) => device.lastHost === endpoint.host) ||
      null
    );
  }

  _transportSerial(serial) {
    return this.devices.get(serial)?.transportSerial || serial;
  }

  _wirelessCandidates(device, services = []) {
    const candidates = [];
    const seen = new Set();
    const add = (host, port) => {
      if (!host || !port) return;
      const key = `${host}:${port}`;
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push({ host, port });
    };

    const fromSerial =
      endpointFromSerial(device.transportSerial || '') || endpointFromSerial(device.serial);
    if (fromSerial) add(fromSerial.host, fromSerial.port);

    const key = wirelessServiceKey(device.serial);
    for (const service of services) {
      if (service.type !== 'adb-tls-connect') continue;
      if (key && wirelessServiceKey(service.name) !== key) continue;
      add(service.host, service.port);
    }
    add(device.lastHost, device.lastPort);
    return candidates;
  }

  async _waitForOnline(serial, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    do {
      try {
        await this.refresh();
      } catch {
        // Keep polling; adb may be briefly busy after a reconnect.
      }
      const device = this.devices.get(serial);
      if (device?.online) return device;
      await sleep(250);
    } while (Date.now() < deadline);
    return this.devices.get(serial) || null;
  }

  /**
   * Restore the adb transport after Android dropped it (typically wireless
   * debugging being suspended while the screen is locked).
   */
  async _restoreConnection(device) {
    const serial = device.serial;
    if (device.connection === 'usb' || device.connection === 'emulator') {
      await this.adb.reconnectOffline?.().catch?.(() => {});
      return this._waitForOnline(serial, 2_500);
    }

    let services = [];
    try {
      services = await this.adb.listAdbMdnsServices();
    } catch {
      // Fall back to the last known endpoint below.
    }

    let candidates = this._wirelessCandidates(device, services);
    if (candidates.length === 0) {
      // A transport stuck in `offline` can often be revived without knowing
      // its current port.
      await this.adb.reconnectOffline?.().catch?.(() => {});
      const revived = await this._waitForOnline(serial, 1_200);
      if (revived?.online) return revived;
      services = await this.adb.listAdbMdnsServices().catch(() => []);
      candidates = this._wirelessCandidates(device, services);
    }

    let lastError = null;
    for (const candidate of candidates) {
      try {
        this.log(`[devices] ${serial} 尝试重新连接 ${candidate.host}:${candidate.port}`);
        await this.adb.connectDevice(candidate.host, candidate.port);
        const online = await this._waitForOnline(serial, 2_500);
        if (online?.online) {
          device.lastHost = candidate.host;
          device.lastPort = candidate.port;
          return online;
        }
      } catch (error) {
        lastError = error;
        this.log(`[devices] ${serial} 重新连接 ${candidate.host}:${candidate.port} 失败: ${error.message}`);
      }
    }

    // Last attempt: kick any transport adb still remembers as offline.
    await this.adb.reconnectOffline?.().catch?.(() => {});
    const revived = await this._waitForOnline(serial, 1_500);
    if (revived?.online) return revived;

    if (lastError) this.log(`[devices] ${serial} 自动恢复失败: ${lastError.message}`);
    return revived;
  }

  _reconnectHint(device) {
    if (device?.adbState === 'unauthorized') {
      return '手机尚未授权 USB 调试。请解锁手机并在弹窗中点“允许”，然后重试。';
    }
    if (device?.connection === 'wifi') {
      return '手机仍不可达。锁屏后 Android 可能暂停无线调试；请点亮并解锁手机，确认“无线调试”仍开启，再点“重新连接”。';
    }
    return '设备仍不在线。请检查 USB 数据线，或重新插拔后重试。';
  }

  _stopSessionForDisconnectedDevice(serial) {
    const session = this.sessions.get(serial);
    if (!session) return;
    session.stop().catch(() => {});
    this.sessions.delete(serial);
    const timer = this.idleTimers.get(serial);
    if (timer) clearTimeout(timer);
    this.idleTimers.delete(serial);
  }
  getDevices() {
    return [...this.devices.values()]
      .map((device) => this.view(device))
      .sort((a, b) => {
        if (a.online !== b.online) return a.online ? -1 : 1;
        return (a.model || a.serial).localeCompare(b.model || b.serial, 'zh-CN');
      });
  }

  view(device) {
    const session = this.sessions.get(device.serial);
    return {
      serial: device.serial,
      model: device.model || device.adbModel || null,
      manufacturer: device.manufacturer || null,
      android: device.android,
      sdk: device.sdk,
      connection: device.connection,
      adbState: device.adbState,
      online: device.online,
      lastSeen: device.lastSeen,
      session: session
        ? {
            state: session.state,
            error: session.error,
            width: session.header?.width || null,
            height: session.header?.height || null,
            audio: Boolean(session.audioHeader),
            subscribers: session.subscribers.size,
            startedAt: session.startedAt,
          }
        : { state: 'idle', error: null, width: null, height: null, audio: false, subscribers: 0 },
    };
  }

  getDevice(serial) {
    const device = this.devices.get(serial);
    return device ? this.view(device) : null;
  }

  _createSession(serial) {
    const session = new ScrcpySession({
      // scrcpy/adb need the real transport serial (`host:port` after a manual
      // adb connect), while the dashboard keeps the stable mDNS serial.
      serial: this._transportSerial(serial),
      adb: this.adb,
      options: this.options,
    });
    session.on('state', (status) => {
      const device = this.devices.get(serial);
      if (device) this.emit('device', this.view(device));
      this.emit('session-state', status);
    });
    session.on('video-config', (header) => {
      this.emit('video-config', { serial, ...header });
      const device = this.devices.get(serial);
      if (device) this.emit('device', this.view(device));
    });
    session.on('video-packet', (packet) => {
      this.emit('video-packet', { serial, packet });
    });
    session.on('audio-config', (config) => {
      this.emit('audio-config', { serial, ...config });
    });
    session.on('audio-packet', (packet) => {
      this.emit('audio-packet', { serial, packet });
    });
    this.sessions.set(serial, session);
    return session;
  }

  sessionFor(serial) {
    return this.sessions.get(serial) || null;
  }

  /**
   * Add a browser as subscriber, creating/starting the shared session on demand.
   * Returns the session so the WebSocket hub can immediately send cached config.
   */
  async subscribe(client, serial) {
    const device = this.devices.get(serial);
    if (!device) throw new Error('设备不存在，请刷新设备列表');
    if (!device.online) throw new Error('设备当前不在线，请先重新连接');

    const timer = this.idleTimers.get(serial);
    if (timer) {
      clearTimeout(timer);
      this.idleTimers.delete(serial);
    }

    let session = this.sessions.get(serial);
    if (!session) session = this._createSession(serial);
    session.addSubscriber(client);

    if (session.state === 'idle' || session.state === 'stopped' || session.state === 'error') {
      session.start().catch((error) => {
        this.log(`[session:${serial}] 启动失败: ${error.message}`);
      });
    }
    return session;
  }

  unsubscribe(client, serial) {
    const session = this.sessions.get(serial);
    if (!session) return;
    const remaining = session.removeSubscriber(client);
    if (remaining === 0) {
      const timer = setTimeout(() => {
        this.idleTimers.delete(serial);
        if (session.subscribers.size !== 0) return;
        this.log(`[session:${serial}] 无订阅者，停止空闲会话`);
        session.stop().catch(() => {});
        this.sessions.delete(serial);
      }, this.options.idleSessionStopMs);
      timer.unref?.();
      this.idleTimers.set(serial, timer);
    }
  }

  async reconnect(serial) {
    const device = this.devices.get(serial);
    if (!device) throw new Error('设备不存在');
    if (this.reconnects.has(serial)) return this.reconnects.get(serial);

    const task = this._reconnect(device).finally(() => {
      this.reconnects.delete(serial);
    });
    this.reconnects.set(serial, task);
    return task;
  }

  async _reconnect(device) {
    const serial = device.serial;
    const idleTimer = this.idleTimers.get(serial);
    if (idleTimer) {
      clearTimeout(idleTimer);
      this.idleTimers.delete(serial);
    }

    if (!device.online) {
      this.log(`[devices] ${serial} 手动重新连接`);
      await this._restoreConnection(device);
    }

    const refreshed = this.devices.get(serial);
    if (!refreshed?.online) {
      throw new Error(this._reconnectHint(refreshed || device));
    }

    // Keep the existing session object: it owns the browser subscribers.
    // Replacing it would silently stop video for clients already in control.
    const session = this.sessions.get(serial);
    if (session) {
      await session.stop({ silent: true });
      await session.start();
    } else {
      const created = this._createSession(serial);
      await created.start();
      if (created.subscribers.size === 0) {
        const timer = setTimeout(() => {
          this.idleTimers.delete(serial);
          if (created.subscribers.size === 0) {
            created.stop().catch(() => {});
            this.sessions.delete(serial);
          }
        }, this.options.idleSessionStopMs);
        timer.unref?.();
        this.idleTimers.set(serial, timer);
      }
    }
    return this.view(refreshed);
  }

  async connect(host, port) {
    await this.adb.connectDevice(host, port);
    await sleep(300);
    await this.refresh();
    const endpoint = `${host}:${port}`;
    let device = this.devices.get(endpoint);
    if (!device) {
      device = [...this.devices.values()].find((item) => item.online && item.serial.startsWith(`${host}:`));
    }
    if (!device?.online) {
      throw new Error('adb connect 成功，但设备未出现在 adb devices 中。请检查无线调试是否已授权。');
    }
    return this.view(device);
  }

  async stop() {
    this.closed = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this._saveKnownDevices();
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(sessions.map((session) => session.stop()));
  }
}
