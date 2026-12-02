import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeAudioMessage } from '../src/lib/audio.js';

test('decodes the serial-routing audio envelope', () => {
  const serial = Buffer.from('device:1');
  const payload = Buffer.from([0xf8, 0xff, 0xfe]);
  const buffer = Buffer.alloc(3 + serial.length + 8 + payload.length);
  buffer.writeUInt8(3, 0);
  buffer.writeUInt16BE(serial.length, 1);
  serial.copy(buffer, 3);
  const offset = 3 + serial.length;
  buffer.writeBigUInt64BE(20_000n, offset);
  payload.copy(buffer, offset + 8);

  const message = decodeAudioMessage(
    buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
  );
  assert.equal(message.serial, 'device:1');
  assert.equal(message.pts, 20_000);
  assert.deepEqual([...message.data], [0xf8, 0xff, 0xfe]);
});
