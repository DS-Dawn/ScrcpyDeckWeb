import { EventEmitter } from 'node:events';
import { ScrcpySession } from './ScrcpySession.js';
import * as adbApi from './adb.js';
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
    this.closed = false;
  }

  async initialize() {
    await this._checkAdb();
    await this.refresh().catch((error) => this.log(`[devices] 首次刷新失败: ${error.message}`));
    this.pollTimer = setInterval(() => {
      this.refresh().catch(() => {});
    }, this.options.devicePollMs);
    this.pollTimer.unref?.();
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
    for (const adbDevice of adbDevices) {
      seen.add(adbDevice.serial);
      let device = this.devices.get(adbDevice.serial);
      if (!device) {
        device = {
          serial: adbDevice.serial,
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
        };
        this.devices.set(adbDevice.serial, device);
      }

      const wasOnline = device.online;
      device.adbState = adbDevice.state;
      device.online = adbDevice.state === 'device';
      device.connection = adbDevice.connection;
      device.adbModel = adbDevice.model || device.adbModel;
      if (device.online) device.lastSeen = now;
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

    return this.getDevices();
  }

  async _fetchProps(serial) {
    this.propsFetches.add(serial);
    try {
      const props = await this.adb.getDeviceProps(serial);
      const device = this.devices.get(serial);
      if (!device) return;
      device.model = props.model ? props.model.replaceAll('_', ' ') : device.model;
      device.manufacturer = props.manufacturer || device.manufacturer;
      device.android = props.android;
      device.sdk = props.sdk;
      this.emit('device', this.view(device));
    } finally {
      this.propsFetches.delete(serial);
    }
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
      serial,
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
    if (!device.online && device.connection === 'wifi' && serial.includes(':')) {
      const [host, port] = serial.split(':');
      try {
        await this.adb.connectDevice(host, port);
        await sleep(250);
        await this.refresh();
      } catch (error) {
        throw new Error(`重新连接失败: ${error.message}`);
      }
    }
    const refreshed = this.devices.get(serial);
    if (!refreshed?.online) throw new Error('设备不在线，请检查无线调试或 USB 连接');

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
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(sessions.map((session) => session.stop()));
  }
}
