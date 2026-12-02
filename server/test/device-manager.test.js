import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DeviceManager } from '../src/DeviceManager.js';

const WIRELESS_SERIAL = 'adb-8c4e8ee2-Z5xbK0._adb-tls-connect._tcp';

function makeFakeSession() {
  return {
    state: 'idle',
    error: null,
    header: { width: 1080, height: 1920 },
    audioHeader: null,
    subscribers: new Set(),
    startedAt: null,
    async start() {
      this.state = 'streaming';
      this.startedAt = Date.now();
    },
    async stop() {
      this.state = 'stopped';
    },
    addSubscriber() {},
    removeSubscriber() {},
  };
}

function makeHarness({ mdns = [] } = {}) {
  const state = {
    online: true,
    serial: WIRELESS_SERIAL,
    mdns,
    connects: [],
    offlineReconnects: 0,
  };
  const adb = {
    async checkAdb() {
      return { available: true, version: 'test', error: null };
    },
    async listDevices() {
      if (!state.online) return [];
      return [
        {
          serial: state.serial,
          state: 'device',
          connection: 'wifi',
          model: 'Redmi_K60',
        },
      ];
    },
    async listAdbMdnsServices() {
      return state.mdns;
    },
    async connectDevice(host, port) {
      state.connects.push({ host, port });
      state.online = true;
      // Like adb 35 after a manual `adb connect`: the transport becomes
      // `host:port`, not the mDNS serial.
      state.serial = `${host}:${port}`;
      return { endpoint: state.serial };
    },
    async reconnectOffline() {
      state.offlineReconnects += 1;
    },
    async getDeviceProps() {
      return { model: 'Redmi K60', manufacturer: 'Xiaomi', android: '15', sdk: 35 };
    },
  };
  const manager = new DeviceManager({
    adb,
    options: { devicePollMs: 60_000, idleSessionStopMs: 60_000, knownDevicesFile: null },
    log: () => {},
  });
  state.createdSerials = [];
  manager._createSession = (serial) => {
    state.createdSerials.push(manager._transportSerial(serial));
    const session = makeFakeSession();
    manager.sessions.set(serial, session);
    return session;
  };
  return { manager, state };
}

test('reconnect discovers the current mDNS connect port for a locked phone', async () => {
  const { manager, state } = makeHarness({
    mdns: [
      { name: 'adb-8c4e8ee2-Z5xbK0', type: 'adb-tls-connect', host: '192.168.1.5', port: 41745 },
    ],
  });
  try {
    await manager.refresh();
    assert.equal(manager.getDevice(WIRELESS_SERIAL).online, true);

    state.online = false;
    await manager.refresh();
    assert.equal(manager.getDevice(WIRELESS_SERIAL).online, false);

    const view = await manager.reconnect(WIRELESS_SERIAL);
    assert.equal(view.serial, WIRELESS_SERIAL);
    assert.equal(view.online, true);
    assert.deepEqual(state.connects, [{ host: '192.168.1.5', port: 41745 }]);
    assert.equal(manager.sessionFor(WIRELESS_SERIAL).state, 'streaming');
    // The endpoint transport is adopted, but the dashboard keeps the stable
    // mDNS serial so an open control page is not torn down.
    assert.deepEqual(state.createdSerials, ['192.168.1.5:41745']);
    assert.equal(manager.devices.get(WIRELESS_SERIAL).transportSerial, '192.168.1.5:41745');
    assert.equal(manager.devices.has('192.168.1.5:41745'), false);
  } finally {
    await manager.stop();
  }
});

test('reconnect falls back to the last working endpoint when mDNS is gone', async () => {
  const { manager, state } = makeHarness({
    mdns: [
      { name: 'adb-8c4e8ee2-Z5xbK0', type: 'adb-tls-connect', host: '192.168.1.5', port: 41745 },
    ],
  });
  try {
    await manager.refresh();
    // _rememberWirelessEndpoint runs asynchronously after refresh.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(manager.devices.get(WIRELESS_SERIAL).lastPort, 41745);

    state.online = false;
    state.mdns = [];
    await manager.refresh();
    await manager.reconnect(WIRELESS_SERIAL);

    assert.deepEqual(state.connects, [{ host: '192.168.1.5', port: 41745 }]);
  } finally {
    await manager.stop();
  }
});

test('reconnect reports an actionable error when the phone is still unreachable', async () => {
  const { manager, state } = makeHarness({ mdns: [] });
  try {
    await manager.refresh();
    state.online = false;
    await manager.refresh();

    await assert.rejects(manager.reconnect(WIRELESS_SERIAL), /锁屏后 Android 可能暂停无线调试/);
  } finally {
    await manager.stop();
  }
});

test('restores the last inventory after a server restart so offline cards can reconnect', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrcpy-console-'));
  const file = path.join(dir, 'known-devices.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      devices: [
        {
          serial: WIRELESS_SERIAL,
          transportSerial: '192.168.1.5:41745',
          model: 'Redmi K60',
          android: '15',
          sdk: 35,
          connection: 'wifi',
          lastHost: '192.168.1.5',
          lastPort: 41745,
        },
      ],
    }),
  );

  const adb = {
    async checkAdb() {
      return { available: true, version: 'test', error: null };
    },
    async listDevices() {
      return [];
    },
    async listAdbMdnsServices() {
      return [];
    },
  };
  const manager = new DeviceManager({
    adb,
    options: { knownDevicesFile: file, devicePollMs: 60_000 },
    log: () => {},
  });
  try {
    manager._loadKnownDevices();
    await manager.refresh();
    const device = manager.getDevice(WIRELESS_SERIAL);
    assert.equal(device.online, false);
    assert.equal(device.model, 'Redmi K60');
    assert.equal(manager.devices.get(WIRELESS_SERIAL).lastPort, 41745);
  } finally {
    await manager.stop();
  }

  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.devices.length, 1);
  assert.equal(saved.devices[0].serial, WIRELESS_SERIAL);
  fs.rmSync(dir, { recursive: true, force: true });
});
