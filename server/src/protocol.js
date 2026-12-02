/**
 * Wire formats shared by the Node server and the browser.
 *
 * Browser -> server (binary WebSocket frame):
 *   0        u8   message kind = 2 (control)
 *   1..2     u16  serial byte length (big endian)
 *   3..      utf8 device serial
 *   rest          one raw scrcpy control message
 *
 * Server -> browser (binary WebSocket frame):
 *   0        u8   message kind = 1 (video)
 *   1..2     u16  serial byte length (big endian)
 *   3..      utf8 device serial
 *   +0       u8   flags: bit0 key frame, bit1 codec config, bit2 stream reset
 *   +1..8    u64  presentation timestamp in microseconds (big endian)
 *   +9..          Annex-B H.264 access unit
 *
 * Keeping the scrcpy packet header server-side means the browser receives
 * complete access units and never has to understand scrcpy's framing.
 */
export const MESSAGE_VIDEO = 1;
export const MESSAGE_CONTROL = 2;
export const MESSAGE_AUDIO = 3;

export const PACKET_FLAG_CONFIG = 1n << 63n;
export const PACKET_FLAG_KEY_FRAME = 1n << 62n;
export const PACKET_PTS_MASK = (1n << 62n) - 1n;

export const CODEC_H264 = 0x68323634;
export const CODEC_OPUS = 0x6f707573;
export const MAX_CONTROL_MESSAGE_SIZE = 256 * 1024;
export const MAX_VIDEO_PACKET_SIZE = 16 * 1024 * 1024;
export const MAX_AUDIO_PACKET_SIZE = 1024 * 1024;

export class DemuxError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DemuxError';
  }
}

/**
 * Incremental demuxer for the scrcpy 3.x video socket.
 *
 * We launch scrcpy-server with:
 *   send_device_meta=false send_dummy_byte=false
 *   send_codec_meta=true  send_frame_meta=true
 *
 * Therefore the stream starts with a 12-byte codec header
 * (codec id, width, height), followed by 12-byte frame headers:
 *   flags+pts (u64), packet size (u32), payload.
 */
export class VideoDemuxer {
  constructor() {
    this.buffer = Buffer.alloc(0);
    this.headerParsed = false;
    this.header = null;
    this.packets = 0;
  }

  push(chunk) {
    if (!Buffer.isBuffer(chunk) || chunk.length === 0) return [];
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const events = [];

    while (true) {
      if (!this.headerParsed) {
        if (this.buffer.length < 12) break;
        const codecId = this.buffer.readUInt32BE(0);
        const width = this.buffer.readUInt32BE(4);
        const height = this.buffer.readUInt32BE(8);
        if (codecId === 0 || codecId === 1) {
          throw new DemuxError('设备端关闭了视频流（codec id = 0/1）');
        }
        if (codecId !== CODEC_H264) {
          throw new DemuxError(`不支持的视频编码 0x${codecId.toString(16)}，首版仅支持 H.264`);
        }
        if (width < 16 || height < 16 || width > 16_384 || height > 16_384) {
          throw new DemuxError(`无效的视频尺寸 ${width}x${height}`);
        }
        this.header = { codec: 'h264', width, height };
        this.headerParsed = true;
        this.buffer = this.buffer.subarray(12);
        events.push({ type: 'header', ...this.header });
        continue;
      }

      if (this.buffer.length < 12) break;
      const ptsAndFlags = this.buffer.readBigUInt64BE(0);
      const size = this.buffer.readUInt32BE(8);
      if (size > MAX_VIDEO_PACKET_SIZE) {
        throw new DemuxError(`视频包过大: ${size} bytes`);
      }
      if (this.buffer.length < 12 + size) break;

      const data = this.buffer.subarray(12, 12 + size);
      const config = (ptsAndFlags & PACKET_FLAG_CONFIG) !== 0n;
      const key = config || (ptsAndFlags & PACKET_FLAG_KEY_FRAME) !== 0n;
      const pts = config ? 0 : Number(ptsAndFlags & PACKET_PTS_MASK);
      this.buffer = this.buffer.subarray(12 + size);
      this.packets += 1;
      events.push({ type: 'packet', config, key, pts, data });
    }

    return events;
  }
}

/**
 * Demuxer for the scrcpy audio socket. With `send_codec_meta=true`, the
 * stream starts with a 4-byte codec id (we request Opus), followed by the same
 * 12-byte packet headers as video. The first config packet contains OpusHead,
 * which is useful as the WebCodecs decoder description.
 */
export class AudioDemuxer {
  constructor() {
    this.buffer = Buffer.alloc(0);
    this.headerParsed = false;
    this.header = null;
    this.packets = 0;
  }

  push(chunk) {
    if (!Buffer.isBuffer(chunk) || chunk.length === 0) return [];
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const events = [];

    while (true) {
      if (!this.headerParsed) {
        if (this.buffer.length < 4) break;
        const codecId = this.buffer.readUInt32BE(0);
        if (codecId === 0 || codecId === 1) {
          throw new DemuxError('设备端关闭了音频流（codec id = 0/1）');
        }
        if (codecId !== CODEC_OPUS) {
          throw new DemuxError(`不支持的音频编码 0x${codecId.toString(16)}，仅支持 Opus`);
        }
        this.header = { codec: 'opus', sampleRate: 48_000, channels: 2 };
        this.headerParsed = true;
        this.buffer = this.buffer.subarray(4);
        events.push({ type: 'header', ...this.header });
        continue;
      }

      if (this.buffer.length < 12) break;
      const ptsAndFlags = this.buffer.readBigUInt64BE(0);
      const size = this.buffer.readUInt32BE(8);
      if (size > MAX_AUDIO_PACKET_SIZE) {
        throw new DemuxError(`音频包过大: ${size} bytes`);
      }
      if (this.buffer.length < 12 + size) break;

      const data = this.buffer.subarray(12, 12 + size);
      const config = (ptsAndFlags & PACKET_FLAG_CONFIG) !== 0n;
      const pts = config ? 0 : Number(ptsAndFlags & PACKET_PTS_MASK);
      this.buffer = this.buffer.subarray(12 + size);
      this.packets += 1;
      events.push({ type: 'packet', config, pts, data });
    }

    return events;
  }
}

export function encodeAudioMessage(serial, packet) {
  const serialBuffer = Buffer.from(serial, 'utf8');
  if (serialBuffer.length > 0xffff) throw new Error('设备序列号过长');
  const data = packet.data;
  const out = Buffer.allocUnsafe(3 + serialBuffer.length + 8 + data.length);
  out.writeUInt8(MESSAGE_AUDIO, 0);
  out.writeUInt16BE(serialBuffer.length, 1);
  serialBuffer.copy(out, 3);
  const offset = 3 + serialBuffer.length;
  out.writeBigUInt64BE(BigInt(Math.max(0, Math.round(packet.pts || 0))), offset);
  data.copy(out, offset + 8);
  return out;
}

export function encodeVideoMessage(serial, packet) {
  const serialBuffer = Buffer.from(serial, 'utf8');
  if (serialBuffer.length > 0xffff) throw new Error('设备序列号过长');
  const data = packet.data;
  const out = Buffer.allocUnsafe(3 + serialBuffer.length + 1 + 8 + data.length);
  out.writeUInt8(MESSAGE_VIDEO, 0);
  out.writeUInt16BE(serialBuffer.length, 1);
  serialBuffer.copy(out, 3);
  let offset = 3 + serialBuffer.length;
  out.writeUInt8((packet.key ? 1 : 0) | (packet.config ? 2 : 0) | (packet.reset ? 4 : 0), offset);
  offset += 1;
  out.writeBigUInt64BE(BigInt(Math.max(0, Math.round(packet.pts || 0))), offset);
  offset += 8;
  data.copy(out, offset);
  return out;
}

/** Decode the serial-routing envelope of a browser control frame. */
export function decodeControlFrame(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    throw new Error('控制帧过短');
  }
  if (buffer.readUInt8(0) !== MESSAGE_CONTROL) {
    throw new Error(`未知的二进制消息类型 ${buffer.readUInt8(0)}`);
  }
  const serialLength = buffer.readUInt16BE(1);
  if (serialLength < 1 || serialLength > 180 || buffer.length < 3 + serialLength + 1) {
    throw new Error('控制帧序列号长度无效');
  }
  const serial = buffer.toString('utf8', 3, 3 + serialLength);
  const payload = buffer.subarray(3 + serialLength);
  if (payload.length > MAX_CONTROL_MESSAGE_SIZE) {
    throw new Error('控制消息过大');
  }
  const type = payload.readUInt8(0);
  if (type > 17) {
    throw new Error(`未知的 scrcpy 控制消息类型 ${type}`);
  }
  return { serial, payload };
}
