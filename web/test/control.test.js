import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AndroidAction,
  AndroidKey,
  ControlType,
  decodeVideoMessage,
  encodeKeycode,
  encodeScroll,
  encodeText,
  encodeTouch,
  wrapControlFrame,
} from '../../web/src/lib/control.js';

const hex = (bytes) => Buffer.from(bytes).toString('hex');

test('serializes INJECT_TOUCH_EVENT exactly like scrcpy', () => {
  const payload = encodeTouch({
    action: AndroidAction.DOWN,
    x: 100,
    y: 200,
    screenWidth: 1080,
    screenHeight: 1920,
    pointerId: 0x1234567887654321n,
    pressure: 1,
    actionButton: 1,
    buttons: 1,
  });
  assert.equal(payload.length, 32);
  assert.equal(
    hex(payload),
    '0200123456788765432100000064000000c804380780ffff0000000100000001',
  );
});

test('serializes INJECT_KEYCODE exactly like scrcpy', () => {
  const payload = encodeKeycode({
    action: 1,
    keycode: 66,
    repeat: 5,
    metaState: 0x41,
  });
  assert.equal(payload.length, 14);
  assert.equal(hex(payload), '0001000000420000000500000041');
});

test('serializes UTF-8 text and truncates to 300 bytes at a codepoint boundary', () => {
  const payload = encodeText('hello, world!');
  assert.equal(payload.length, 18);
  assert.equal(payload[0], ControlType.INJECT_TEXT);
  assert.equal(new DataView(payload.buffer).getUint32(1), 13);
  assert.equal(Buffer.from(payload.subarray(5)).toString(), 'hello, world!');

  const long = encodeText('测'.repeat(200));
  assert.ok(long.length <= 305);
  assert.equal(Buffer.from(long.subarray(5)).toString(), '测'.repeat(100));
  assert.equal(encodeText(''), null);
});

test('serializes scroll events in normalized scrcpy units', () => {
  const payload = encodeScroll({
    x: 260,
    y: 1026,
    screenWidth: 1080,
    screenHeight: 1920,
    hscroll: 1,
    vscroll: -1,
    buttons: 1,
  });
  assert.equal(payload.length, 21);
  assert.equal(hex(payload), '030000010400000402043807807fff800000000001');
});

test('routes controls with the serial envelope', () => {
  const payload = encodeKeycode({ action: 0, keycode: AndroidKey.HOME });
  const framed = wrapControlFrame('192.168.1.42:40551', payload);
  assert.equal(framed[0], 2);
  assert.equal(new DataView(framed.buffer).getUint16(1), 18);
  assert.equal(Buffer.from(framed.subarray(3, 21)).toString(), '192.168.1.42:40551');
  assert.equal(framed[21], 0);
});

test('decodes the server video envelope', () => {
  const serial = Buffer.from('abc:5555');
  const payload = Buffer.from([0, 0, 0, 1, 0x65, 1, 2]);
  const out = Buffer.alloc(3 + serial.length + 1 + 8 + payload.length);
  out[0] = 1;
  out.writeUInt16BE(serial.length, 1);
  serial.copy(out, 3);
  let offset = 3 + serial.length;
  out[offset++] = 3;
  out.writeBigUInt64BE(987654321n, offset);
  offset += 8;
  payload.copy(out, offset);
  const arrayBuffer = out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
  const decoded = decodeVideoMessage(arrayBuffer);
  assert.equal(decoded.serial, 'abc:5555');
  assert.equal(decoded.key, true);
  assert.equal(decoded.config, true);
  assert.equal(decoded.pts, 987654321);
  assert.deepEqual([...decoded.data], [...payload]);
});
