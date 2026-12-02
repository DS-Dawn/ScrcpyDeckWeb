import test from 'node:test';
import assert from 'node:assert/strict';
import { PairingManager, normalizeName } from '../src/PairingManager.js';

test('normalizes mDNS instance names', () => {
  assert.equal(normalizeName('Studio-ABC'), 'studio-abc');
  assert.equal(normalizeName('studio-abc.'), 'studio-abc');
  assert.equal(normalizeName('"studio-abc"'), 'studio-abc');
  assert.equal(normalizeName('"studio-abc" (2)'), 'studio-abc');
  assert.equal(normalizeName('studio-abc (4)'), 'studio-abc');
});

test('generates a scannable QR payload and cleans up mDNS', async () => {
  const adb = {
    async listAdbMdnsServices() {
      return [];
    },
  };
  const deviceManager = { async refresh() { return []; } };
  const manager = new PairingManager({
    adb,
    deviceManager,
    options: { pairingTimeoutMs: 30_000 },
    log: () => {},
  });
  try {
    const state = await manager.start();
    assert.equal(state.active, true);
    assert.equal(state.phase, 'waiting');
    assert.match(state.qrPayload, /^WIFI:T:ADB;S:studio-[A-Za-z0-9]+;P:[A-Za-z0-9]+;;$/);
    assert.match(state.qrDataUrl, /^data:image\/png;base64,/);
    assert.ok(state.expiresAt > Date.now());
    const cancelled = await manager.cancel();
    assert.equal(cancelled.phase, 'cancelled');
    assert.equal(cancelled.active, false);
  } finally {
    await manager.stop();
  }
});

test('mDNS pairing state machine pairs and connects using the advertised ports', async () => {
  const calls = [];
  const device = {
    serial: '10.0.0.2:40551',
    online: true,
    connection: 'wifi',
    lastSeen: Date.now(),
    model: 'Test Phone',
  };
  const adb = {
    async listAdbMdnsServices() {
      return [];
    },
    async pairDevice(host, port, password) {
      calls.push(['pair', host, port, password]);
    },
    async connectDevice(host, port) {
      calls.push(['connect', host, port]);
    },
  };
  const deviceManager = {
    async refresh() {
      return [device];
    },
  };
  const manager = new PairingManager({
    adb,
    deviceManager,
    options: { pairingTimeoutMs: 30_000 },
    log: () => {},
  });
  manager.active = true;
  manager.phase = 'waiting';
  manager.name = 'studio-testpair';
  manager.password = 'secretpass';
  manager.createdAt = Date.now();
  manager.expiresAt = Date.now() + 30_000;
  manager._runId = 1;

  try {
    manager._registerService('connect', {
      name: 'adb-test-guid',
      host: '10.0.0.2',
      port: 40551,
      source: 'test',
    });
    manager._registerService('pairing', {
      name: 'studio-testpair',
      host: '10.0.0.2',
      port: 37123,
      source: 'test',
    });

    const deadline = Date.now() + 5_000;
    while (manager.phase !== 'connected' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(manager.phase, 'connected');
    assert.equal(manager.serial, '10.0.0.2:40551');
    assert.deepEqual(calls[0], ['pair', '10.0.0.2', 37123, 'secretpass']);
    assert.ok(calls.some(([type, host, port]) => type === 'connect' && host === '10.0.0.2' && port === 40551));
  } finally {
    await manager.stop();
  }
});

test('ignores an earlier QR and pairs only with the current one', async () => {
  const calls = [];
  const device = {
    serial: '10.0.0.2:40551',
    online: true,
    connection: 'wifi',
    lastSeen: Date.now(),
    model: 'Test Phone',
  };
  const adb = {
    async listAdbMdnsServices() {
      return [];
    },
    async pairDevice(host, port, password) {
      calls.push(['pair', host, port, password]);
    },
    async connectDevice(host, port) {
      calls.push(['connect', host, port]);
    },
  };
  const deviceManager = { async refresh() { return [device]; } };
  const manager = new PairingManager({
    adb,
    deviceManager,
    options: { pairingTimeoutMs: 30_000 },
    log: () => {},
  });
  manager.active = true;
  // The adb mDNS poll can report a service while the QR PNG is still encoding.
  manager.phase = 'preparing';
  manager.name = 'studio-newqr';
  manager.password = 'newpassword';
  manager.createdAt = Date.now();
  manager.expiresAt = Date.now() + 30_000;
  manager._runId = 1;

  try {
    manager._registerService('connect', {
      name: 'adb-test-guid',
      host: '10.0.0.2',
      port: 40551,
      source: 'test',
    });
    manager._registerService('pairing', {
      name: 'studio-oldqr',
      host: '10.0.0.2',
      port: 37123,
      source: 'test',
    });
    assert.equal(manager.phase, 'preparing');
    assert.equal(calls.length, 0, 'must not pair with a stale QR service');

    manager._registerService('pairing', {
      name: 'studio-newqr',
      host: '10.0.0.2',
      port: 37124,
      source: 'test',
    });

    const deadline = Date.now() + 5_000;
    while (manager.phase !== 'connected' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(manager.phase, 'connected');
    assert.deepEqual(calls[0], ['pair', '10.0.0.2', 37124, 'newpassword']);
  } finally {
    await manager.stop();
  }
});

test('keeps waiting when the phone closes the pairing port, then accepts a rescan', async () => {
  const calls = [];
  let failFirst = true;
  const device = {
    serial: '10.0.0.2:40551',
    online: true,
    connection: 'wifi',
    lastSeen: Date.now(),
    model: 'Test Phone',
  };
  const adb = {
    async listAdbMdnsServices() {
      return [];
    },
    async pairDevice(host, port, password) {
      calls.push(['pair', host, port, password]);
      if (failFirst) throw new Error("adb pair 失败: error: protocol fault (couldn't read status message): No error");
    },
    async connectDevice(host, port) {
      calls.push(['connect', host, port]);
    },
  };
  const deviceManager = { async refresh() { return [device]; } };
  const manager = new PairingManager({
    adb,
    deviceManager,
    options: { pairingTimeoutMs: 30_000 },
    log: () => {},
  });
  manager.active = true;
  manager.phase = 'waiting';
  manager.name = 'studio-retry';
  manager.password = 'retrypass';
  manager.createdAt = Date.now();
  manager.expiresAt = Date.now() + 30_000;
  manager._runId = 1;

  try {
    manager._registerService('connect', {
      name: 'adb-test-guid',
      host: '10.0.0.2',
      port: 40551,
      source: 'test',
    });
    manager._registerService('pairing', {
      name: 'studio-retry',
      host: '10.0.0.2',
      port: 37123,
      source: 'test',
    });

    const waitDeadline = Date.now() + 3_000;
    while (manager.phase !== 'waiting' && Date.now() < waitDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(manager.phase, 'waiting');
    assert.equal(manager.active, true);
    assert.equal(manager.error, null);

    failFirst = false;
    manager._registerService('pairing', {
      name: 'studio-retry',
      host: '10.0.0.2',
      port: 37124,
      source: 'test',
    });

    const deadline = Date.now() + 5_000;
    while (manager.phase !== 'connected' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(manager.phase, 'connected');
    assert.ok(
      calls.some(([type, host, port, password]) =>
        type === 'pair' && host === '10.0.0.2' && port === 37124 && password === 'retrypass',
      ),
    );
  } finally {
    await manager.stop();
  }
});

test('manual pairing discovers the wireless connect port when it is omitted', async () => {
  const calls = [];
  let paired = false;
  let connected = false;
  const adb = {
    async pairDevice(host, port, password) {
      paired = true;
      calls.push(['pair', host, port, password]);
    },
    async listAdbMdnsServices() {
      if (!paired) return [];
      return [
        {
          name: 'adb-test-guid',
          type: 'adb-tls-connect',
          host: '10.0.0.2',
          port: 40551,
        },
      ];
    },
    async connectDevice(host, port) {
      connected = true;
      calls.push(['connect', host, port]);
    },
  };
  const deviceManager = {
    async refresh() {
      if (!connected) return [];
      return [
        {
          serial: '10.0.0.2:40551',
          online: true,
          connection: 'wifi',
          lastSeen: Date.now(),
          model: 'Test Phone',
        },
      ];
    },
  };
  const manager = new PairingManager({
    adb,
    deviceManager,
    options: { pairingTimeoutMs: 30_000 },
    log: () => {},
  });

  try {
    const state = await manager.pairManually({
      host: '10.0.0.2',
      pairingPort: 37123,
      password: '123456',
      connectPort: null,
    });
    assert.equal(state.phase, 'connected');
    assert.equal(state.connectPort, 40551);
    assert.equal(state.serial, '10.0.0.2:40551');
    assert.deepEqual(calls, [
      ['pair', '10.0.0.2', 37123, '123456'],
      ['connect', '10.0.0.2', 40551],
    ]);
  } finally {
    await manager.stop();
  }
});
