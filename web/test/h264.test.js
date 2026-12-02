import test from 'node:test';
import assert from 'node:assert/strict';
import { containsSps, parseSps, splitAnnexB } from '../src/lib/h264.js';

// SPS + PPS captured from scrcpy-server 3.3.4 on a 1080x2400 device scaled to
// 864x1920. This is a High profile stream (avc1.64002a).
const CONFIG_BASE64 = 'AAAAAWdkACqstAbAeNNQUGBQbQoTUAAAAAFo7gb2wA==';

test('splits Annex-B start codes', () => {
  const data = Uint8Array.from(Buffer.from(CONFIG_BASE64, 'base64'));
  const nalus = splitAnnexB(data);
  assert.equal(nalus.length, 2);
  assert.deepEqual(
    nalus.map((nalu) => nalu.type),
    [7, 8],
  );
});

test('parses H.264 SPS dimensions and codec string', () => {
  const data = Uint8Array.from(Buffer.from(CONFIG_BASE64, 'base64'));
  const sps = parseSps(data);
  assert.ok(sps);
  assert.equal(sps.width, 864);
  assert.equal(sps.height, 1920);
  assert.equal(sps.profileIdc, 100);
  assert.equal(sps.levelIdc, 42);
  assert.equal(sps.codec, 'avc1.64002a');
  assert.equal(containsSps(data), true);
  assert.equal(containsSps(Uint8Array.from([0, 0, 0, 1, 0x65, 1, 2])), false);
});

test('returns null for malformed SPS data', () => {
  assert.equal(parseSps(Uint8Array.from([0, 0, 0, 1, 0x65])), null);
  assert.equal(parseSps(new Uint8Array()), null);
});
