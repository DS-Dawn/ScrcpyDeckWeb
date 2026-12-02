import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AudioDemuxer,
  CODEC_H264,
  CODEC_OPUS,
  PACKET_FLAG_CONFIG,
  PACKET_FLAG_KEY_FRAME,
  VideoDemuxer,
  decodeControlFrame,
  encodeAudioMessage,
  encodeVideoMessage,
} from '../src/protocol.js';

function frame(pts, { config = false, key = false, data = Buffer.from([0, 0, 0, 1, 0x65]) } = {}) {
  const header = Buffer.alloc(12);
  let flags = BigInt(pts);
  if (config) flags |= PACKET_FLAG_CONFIG;
  else if (key) flags |= PACKET_FLAG_KEY_FRAME;
  header.writeBigUInt64BE(flags, 0);
  header.writeUInt32BE(data.length, 8);
  return Buffer.concat([header, data]);
}

function videoHeader(width = 1080, height = 2400) {
  const header = Buffer.alloc(12);
  header.writeUInt32BE(CODEC_H264, 0);
  header.writeUInt32BE(width, 4);
  header.writeUInt32BE(height, 8);
  return header;
}

test('demuxes a chunked scrcpy 3.x video stream into access units', () => {
  const configData = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0, 0x1e, 0, 0, 0, 1, 0x68, 0xce]);
  const keyData = Buffer.from([0, 0, 0, 1, 0x65, 1, 2, 3]);
  const deltaData = Buffer.from([0, 0, 1, 0x41, 9, 8]);
  const stream = Buffer.concat([
    videoHeader(),
    frame(0, { config: true, data: configData }),
    frame(10_000, { key: true, data: keyData }),
    frame(20_000, { data: deltaData }),
  ]);

  const demuxer = new VideoDemuxer();
  const events = [];
  for (let offset = 0; offset < stream.length; offset += 7) {
    events.push(...demuxer.push(stream.subarray(offset, offset + 7)));
  }

  assert.deepEqual(events[0], { type: 'header', codec: 'h264', width: 1080, height: 2400 });
  assert.equal(events.length, 4);
  assert.equal(events[1].config, true);
  assert.equal(events[1].key, true);
  assert.deepEqual(events[1].data, configData);
  assert.equal(events[2].config, false);
  assert.equal(events[2].key, true);
  assert.equal(events[2].pts, 10_000);
  assert.deepEqual(events[3].data, deltaData);
  assert.equal(demuxer.packets, 3);
});

test('rejects non-H.264 streams', () => {
  const header = Buffer.alloc(12);
  header.writeUInt32BE(0x68323635, 0); // h265
  header.writeUInt32BE(1080, 4);
  header.writeUInt32BE(2400, 8);
  const demuxer = new VideoDemuxer();
  assert.throws(() => demuxer.push(header), /仅支持 H\.264/);
});

test('encodes the serial-routing video envelope', () => {
  const packet = { key: true, config: false, pts: 1234, data: Buffer.from([1, 2, 3]) };
  const encoded = encodeVideoMessage('device:1', packet);
  assert.equal(encoded[0], 1);
  assert.equal(encoded.readUInt16BE(1), 8);
  assert.equal(encoded.toString('utf8', 3, 11), 'device:1');
  assert.equal(encoded[11], 1);
  assert.equal(Number(encoded.readBigUInt64BE(12)), 1234);
  assert.deepEqual(encoded.subarray(20), Buffer.from([1, 2, 3]));
});

test('demuxes Opus audio config and packets', () => {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(CODEC_OPUS, 0);
  const opusHead = Buffer.from('OpusHead');
  const audio = Buffer.from([0xf8, 0xff, 0xfe]);
  const stream = Buffer.concat([
    header,
    frame(0, { config: true, data: opusHead }),
    frame(20_000, { data: audio }),
  ]);

  const demuxer = new AudioDemuxer();
  const events = [];
  for (let offset = 0; offset < stream.length; offset += 5) {
    events.push(...demuxer.push(stream.subarray(offset, offset + 5)));
  }
  assert.deepEqual(events[0], {
    type: 'header',
    codec: 'opus',
    sampleRate: 48_000,
    channels: 2,
  });
  assert.equal(events[1].config, true);
  assert.deepEqual(events[1].data, opusHead);
  assert.equal(events[2].pts, 20_000);
  assert.deepEqual(events[2].data, audio);
  assert.equal(demuxer.packets, 2);
});

test('encodes the serial-routing audio envelope', () => {
  const packet = { pts: 1234, data: Buffer.from([1, 2, 3]) };
  const encoded = encodeAudioMessage('device:1', packet);
  assert.equal(encoded[0], 3);
  assert.equal(encoded.readUInt16BE(1), 8);
  assert.equal(encoded.toString('utf8', 3, 11), 'device:1');
  assert.equal(Number(encoded.readBigUInt64BE(11)), 1234);
  assert.deepEqual(encoded.subarray(19), Buffer.from([1, 2, 3]));
});

test('decodes the browser control envelope and rejects unknown types', () => {
  const payload = Buffer.alloc(14);
  payload[0] = 0;
  const serial = Buffer.from('abc:5555');
  const frameBuffer = Buffer.concat([
    Buffer.from([2, 0, serial.length]),
    serial,
    payload,
  ]);
  const decoded = decodeControlFrame(frameBuffer);
  assert.equal(decoded.serial, 'abc:5555');
  assert.equal(decoded.payload.length, 14);

  payload[0] = 99;
  const invalid = Buffer.concat([Buffer.from([2, 0, serial.length]), serial, payload]);
  assert.throws(() => decodeControlFrame(invalid), /未知的 scrcpy 控制消息类型/);
});
