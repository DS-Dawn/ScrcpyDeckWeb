import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertHost,
  assertPort,
  assertSerial,
  endpointFromSerial,
  parseAdbMdnsOutput,
  parseDevicesOutput,
  parseForwardList,
  parseGetpropOutput,
  pickAddress,
  wirelessServiceKey,
} from '../src/adb.js';

test('parses adb devices -l output', () => {
  const output = `List of devices attached
192.168.1.42:40551     device product:husky model:Pixel_8_Pro device:husky transport_id:4
adb-8c4e8ee2-Z5xbK0._adb-tls-connect._tcp device product:mondrian model:23013RK75C device:mondrian transport_id:5
R58M21ABCDE            device product:mondrian model:23013RK75C device:mondrian transport_id:7
emulator-5554          offline transport_id:1

`;
  const devices = parseDevicesOutput(output);
  assert.equal(devices.length, 4);
  assert.deepEqual(devices[0], {
    serial: '192.168.1.42:40551',
    state: 'device',
    model: 'Pixel_8_Pro',
    product: 'husky',
    device: 'husky',
    transportId: '4',
    connection: 'wifi',
  });
  assert.equal(devices[1].connection, 'wifi');
  assert.equal(devices[2].connection, 'usb');
  assert.equal(devices[3].connection, 'emulator');
  assert.equal(devices[3].state, 'offline');
});

test('parses getprop and prefers the marketing name', () => {
  const props = parseGetpropOutput(`[ro.product.manufacturer]: [Xiaomi]
[ro.product.marketname]: [Redmi K60]
[ro.product.model]: [23013RK75C]
[ro.build.version.release]: [15]
[ro.build.version.sdk]: [35]
`);
  assert.equal(props['ro.product.marketname'], 'Redmi K60');
  assert.equal(props['ro.build.version.sdk'], '35');
});

test('parses adb mdns service output', () => {
  const output = `List of discovered mdns services
adb-8c4e8ee2-Z5xbK0\t_adb-tls-connect._tcp\t192.168.10.172:42343
"studio-abc123" (15)\t_adb-tls-pairing._tcp\tlocal.\t192.168.10.172:40551
"studio-with space" (8)\t_adb-tls-pairing._tcp\t192.168.10.172:40552
`;
  const services = parseAdbMdnsOutput(output);
  assert.equal(services.length, 3);
  assert.deepEqual(services[0], {
    name: 'adb-8c4e8ee2-Z5xbK0',
    type: 'adb-tls-connect',
    host: '192.168.10.172',
    port: 42343,
  });
  assert.deepEqual(services[1], {
    name: 'studio-abc123',
    type: 'adb-tls-pairing',
    host: '192.168.10.172',
    port: 40551,
  });
  assert.equal(services[2].name, 'studio-with space');
  assert.equal(services[2].port, 40552);
});

test('parses adb forward --list output', () => {
  const forwards = parseForwardList(`192.168.1.42:40551 tcp:63215 localabstract:scrcpy
192.168.1.42:40551 tcp:62508 localabstract:scrcpy
R58M21ABCDE tcp:28183 localabstract:scrcpy_00abcdef
`);
  assert.equal(forwards.length, 3);
  assert.deepEqual(forwards[0], {
    serial: '192.168.1.42:40551',
    port: 63215,
    local: 'scrcpy',
  });
});

test('validates serials, hosts and ports', () => {
  assert.equal(assertSerial('192.168.1.42:40551'), '192.168.1.42:40551');
  assert.equal(assertHost('phone.local'), 'phone.local');
  assert.equal(assertPort('5555'), 5555);
  assert.throws(() => assertSerial('bad serial'), /非法的设备序列号/);
  assert.throws(() => assertHost('host;rm -rf /'), /非法的设备地址/);
  assert.throws(() => assertPort(70000), /非法的端口/);
});

test('normalizes wireless serials and resolves reconnect endpoints', () => {
  assert.equal(
    wirelessServiceKey('adb-8c4e8ee2-Z5xbK0._adb-tls-connect._tcp'),
    'adb-8c4e8ee2-z5xbk0',
  );
  assert.equal(wirelessServiceKey('"adb-8c4e8ee2-Z5xbK0" (2)'), 'adb-8c4e8ee2-z5xbk0');
  assert.deepEqual(endpointFromSerial('192.168.1.5:41745'), {
    host: '192.168.1.5',
    port: 41745,
  });
  assert.deepEqual(endpointFromSerial('[fe80::1]:41745'), { host: 'fe80::1', port: 41745 });
  assert.equal(endpointFromSerial('adb-8c4e8ee2-Z5xbK0._adb-tls-connect._tcp'), null);
});

test('picks IPv4 addresses from bonjour services', () => {
  assert.equal(
    pickAddress({ addresses: ['fe80::1', '192.168.1.12'], host: 'phone.local' }),
    '192.168.1.12',
  );
  assert.equal(pickAddress({ addresses: ['::1'], host: 'phone.local' }), 'phone.local');
});
