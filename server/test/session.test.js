import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { ScrcpySession } from '../src/ScrcpySession.js';
import {
  CODEC_H264,
  CODEC_OPUS,
  PACKET_FLAG_CONFIG,
  PACKET_FLAG_KEY_FRAME,
} from '../src/protocol.js';

function videoHeader(width = 720, height = 1280) {
  const buffer = Buffer.alloc(12);
  buffer.writeUInt32BE(CODEC_H264, 0);
  buffer.writeUInt32BE(width, 4);
  buffer.writeUInt32BE(height, 8);
  return buffer;
}

function audioHeader() {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(CODEC_OPUS, 0);
  return buffer;
}

function packet(pts, { config = false, key = false, data }) {
  const header = Buffer.alloc(12);
  let flags = BigInt(pts);
  if (config) flags |= PACKET_FLAG_CONFIG;
  else if (key) flags |= PACKET_FLAG_KEY_FRAME;
  header.writeBigUInt64BE(flags, 0);
  header.writeUInt32BE(data.length, 8);
  return Buffer.concat([header, data]);
}

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.killed = false;
  }

  kill() {
    if (this.killed) return;
    this.killed = true;
    this.stdout.end();
    this.stderr.end();
    this.emit('close', 0);
  }
}

test('ScrcpySession can stop and restart in place for a manual reconnect', async (t) => {
  const sockets = [];
  let batch = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => {});
    batch.push(socket);
    if (batch.length === 3) {
      const [video, audio] = batch;
      batch = [];
      video.write(videoHeader(1080, 1920));
      audio.write(audioHeader());
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const children = [];
  const session = new ScrcpySession({
    serial: 'test-device',
    adb: {
      async pushServerJar() {},
      async createForward() {
        return port;
      },
      async removeForward() {},
    },
    options: {
      sessionStartTimeoutMs: 5_000,
      spawnProcess: () => {
        const child = new FakeChild();
        children.push(child);
        setImmediate(() => child.stdout.write('[server] INFO: Device: [Test] Phone (Android 15)\n'));
        return child;
      },
      log: () => {},
    },
  });
  t.after(async () => {
    await session.stop();
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  await session.start();
  assert.equal(session.state, 'streaming');
  assert.equal(children.length, 1);

  // This is the sequence DeviceManager.reconnect uses for an already-running
  // session. The old child/socket close events must not fail the new stream.
  await session.stop({ silent: true });
  await session.start();
  assert.equal(session.state, 'streaming');
  assert.equal(children.length, 2);
  assert.equal(session.error, null);
  assert.equal(session.header.width, 1080);
  assert.equal(session.header.height, 1920);
});

test('ScrcpySession completes the video+control handshake and streams packets', async (t) => {
  const sockets = [];
  const controlData = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => {});
    if (sockets.length === 3) {
      const [video, audio, control] = sockets;
      video.write(videoHeader());
      audio.write(audioHeader());
      const config = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0, 0x1e, 0, 0, 0, 1, 0x68, 0xce]);
      const key = Buffer.from([0, 0, 0, 1, 0x65, 1, 2, 3, 4]);
      const opusHead = Buffer.from('OpusHead-test');
      const audioPayload = Buffer.from([0xf8, 0xff, 0xfe]);
      const sendFrames = () => {
        if (video.destroyed) return;
        video.write(packet(0, { config: true, data: config }));
        video.write(packet(1000, { key: true, data: key }));
        if (!audio.destroyed) {
          audio.write(packet(0, { config: true, data: opusHead }));
          audio.write(packet(20_000, { data: audioPayload }));
        }
      };
      setTimeout(sendFrames, 30);
      control.on('data', (data) => {
        controlData.push(Buffer.from(data));
        if (data[0] === 17) setTimeout(sendFrames, 20);
      });
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const child = new FakeChild();
  const adb = {
    async pushServerJar() {},
    async createForward() {
      return port;
    },
    async removeForward() {},
  };

  const session = new ScrcpySession({
    serial: 'test-device',
    adb,
    options: {
      sessionStartTimeoutMs: 5_000,
      spawnProcess: () => {
        setImmediate(() => child.stdout.write('[server] INFO: Device: [Test] Phone (Android 15)\n'));
        return child;
      },
      log: () => {},
    },
  });
  t.after(async () => {
    await session.stop();
    for (const socket of sockets) socket.destroy();
  });

  const states = [];
  session.on('state', (status) => states.push(status.state));
  const keyPacketPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('没有收到关键帧')), 4_000);
    session.on('video-packet', (event) => {
      if (event.key && !event.config) {
        clearTimeout(timer);
        resolve(event);
      }
    });
  });
  const audioConfigPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('没有收到音频配置')), 4_000);
    session.on('audio-config', (config) => {
      if (config.description) {
        clearTimeout(timer);
        resolve(config);
      }
    });
  });
  const audioPacketPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('没有收到音频包')), 4_000);
    session.on('audio-packet', (event) => {
      if (!event.config) {
        clearTimeout(timer);
        resolve(event);
      }
    });
  });

  await session.start();
  assert.equal(session.state, 'streaming');
  assert.equal(session.header.width, 720);
  assert.equal(session.header.height, 1280);
  assert.equal(session.port, port);

  const keyEvent = await keyPacketPromise;
  assert.equal(keyEvent.key, true);
  assert.equal(keyEvent.config, false);
  assert.deepEqual([...keyEvent.data], [0, 0, 0, 1, 0x65, 1, 2, 3, 4]);
  assert.ok(session.cachedKeyframe, '应缓存最新关键帧供新客户端快速加入');
  assert.ok(session.cachedKeyframeConfig, '应同时缓存与该关键帧匹配的 SPS/PPS');

  const audioConfig = await audioConfigPromise;
  assert.equal(audioConfig.codec, 'opus');
  assert.equal(audioConfig.sampleRate, 48_000);
  assert.equal(audioConfig.channels, 2);
  assert.equal(audioConfig.description, Buffer.from('OpusHead-test').toString('base64'));
  const audioEvent = await audioPacketPromise;
  assert.equal(audioEvent.pts, 20_000);
  assert.deepEqual([...audioEvent.data], [0xf8, 0xff, 0xfe]);

  assert.equal(session.sendControl(Buffer.from([5])), true);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(controlData.some((data) => data[0] === 17), '应发送过 RESET_VIDEO 请求关键帧');
  assert.ok(controlData.some((data) => data.includes(5)), '控制 socket 应收到测试消息');

  await session.stop();
  assert.equal(session.state, 'stopped');
  assert.ok(child.killed);
  assert.ok(states.includes('starting'));
  assert.ok(states.includes('streaming'));
});
