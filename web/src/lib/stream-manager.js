import { reactive } from 'vue';
import { containsSps, parseSps } from './h264.js';

const HAS_WEBCODECS = typeof window !== 'undefined' && typeof window.VideoDecoder === 'function';
const DEFAULT_CODEC = 'avc1.42E01E';
const MAX_DECODE_QUEUE = 24;

/**
 * One H.264 decoder per device, shared by every canvas showing that device.
 * Dashboard thumbnails and the fullscreen controller both attach to this
 * decoder, so no second scrcpy session or second decode pipeline is created.
 */
class DeviceDecoder {
  constructor(manager, serial, stats) {
    this.manager = manager;
    this.serial = serial;
    this.stats = stats;
    this.canvases = new Set();
    this.contexts = new Map();
    this.decoder = null;
    this.configuredWidth = null;
    this.configuredHeight = null;
    this.meta = null;
    this.sps = null;
    this.cachedConfig = null;
    this.needsKeyframe = true;
    this.lastTimestamp = 0;
    this.frameTimes = [];
    this.lastKeyframeRequest = 0;
    this.consecutiveErrors = 0;
    this.lastFrameAt = 0;
  }

  attach(canvas) {
    if (canvas) this.canvases.add(canvas);
  }

  detach(canvas) {
    this.canvases.delete(canvas);
    this.contexts.delete(canvas);
  }

  configure(meta) {
    if (!meta) return;
    this.meta = { ...this.meta, ...meta };
    this.stats.width = meta.width || this.stats.width;
    this.stats.height = meta.height || this.stats.height;
    if (!HAS_WEBCODECS) {
      this.stats.error = '当前浏览器不支持 WebCodecs，请使用 Chrome / Edge 等 Chromium 浏览器。';
      return;
    }
    if (!this.decoder) {
      this._createDecoder(meta.width, meta.height, meta.codec);
      return;
    }
    if (
      meta.width &&
      meta.height &&
      (Math.abs(meta.width - this.configuredWidth) > 4 ||
        Math.abs(meta.height - this.configuredHeight) > 4)
    ) {
      this._resetDecoder();
      this._createDecoder(meta.width, meta.height, meta.codec);
    }
  }

  handlePacket(packet) {
    this.stats.lastPacketAt = Date.now();
    this.stats.receivedPackets = (this.stats.receivedPackets || 0) + 1;
    if (packet.config) this.stats.receivedConfigs = (this.stats.receivedConfigs || 0) + 1;
    if (packet.key && !packet.config) this.stats.receivedKeyframes = (this.stats.receivedKeyframes || 0) + 1;
    if (!HAS_WEBCODECS) {
      this.stats.error = '当前浏览器不支持 WebCodecs，请使用 Chrome / Edge 等 Chromium 浏览器。';
      return;
    }

    if (packet.config) {
      this.cachedConfig = packet.data.slice();
      const sps = parseSps(packet.data);
      if (sps) {
        this.sps = sps;
        this.stats.codec = sps.codec;
        this.stats.width = sps.width;
        this.stats.height = sps.height;
        if (
          this.decoder &&
          (Math.abs(sps.width - this.configuredWidth) > 4 ||
            Math.abs(sps.height - this.configuredHeight) > 4)
        ) {
          this._resetDecoder();
        }
        if (!this.decoder) {
          this._createDecoder(sps.width, sps.height, sps.codec);
        }
      } else if (!this.decoder) {
        this._createDecoder(this.meta?.width, this.meta?.height, this.meta?.codec);
      }
      // Never feed SPS/PPS as a standalone EncodedVideoChunk: Chromium rejects
      // it with "A key frame is required". Cache it and prepend it to the next
      // IDR instead.
      return;
    }

    if (!this.decoder) {
      const sps = packet.key ? parseSps(packet.data) : null;
      if (sps) {
        this.sps = sps;
        this._createDecoder(sps.width, sps.height, sps.codec);
      } else {
        this._createDecoder(this.meta?.width, this.meta?.height, this.meta?.codec);
      }
    }
    if (!this.decoder) return;

    if (this.needsKeyframe) {
      if (!packet.key) return;
      if (this.decoder.decodeQueueSize > MAX_DECODE_QUEUE) {
        this._resetDecoder();
        this._createDecoder(
          this.sps?.width || this.meta?.width,
          this.sps?.height || this.meta?.height,
          this.sps?.codec || this.meta?.codec,
        );
        this._requestKeyframe();
        return;
      }
      const data = this._withConfig(packet.data);
      const fed = this._feed({ ...packet, data }, false);
      if (fed) {
        this.needsKeyframe = false;
        this.stats.waitingForKeyframe = false;
      }
      return;
    }

    if (this.decoder.decodeQueueSize > MAX_DECODE_QUEUE) {
      this._resetDecoder();
      this._createDecoder(
        this.sps?.width || this.meta?.width,
        this.sps?.height || this.meta?.height,
        this.sps?.codec || this.meta?.codec,
      );
      this._requestKeyframe();
      return;
    }
    if (!this.decoder) return;
    this._feed(packet, false);
  }

  _withConfig(data) {
    if (!this.cachedConfig || containsSps(data)) return data;
    const out = new Uint8Array(this.cachedConfig.length + data.length);
    out.set(this.cachedConfig, 0);
    out.set(data, this.cachedConfig.length);
    return out;
  }

  _feed(packet, isConfig) {
    if (!this.decoder || this.decoder.state !== 'configured') return false;
    const type = isConfig || packet.key ? 'key' : 'delta';
    const timestamp = this._nextTimestamp(packet.pts);
    try {
      const chunk = new EncodedVideoChunk({
        type,
        timestamp,
        data: packet.data,
      });
      this.decoder.decode(chunk);
      return true;
    } catch (error) {
      this.stats.error = `提交解码帧失败: ${error.message}`;
      this._resetDecoder();
      this._requestKeyframe();
      return false;
    }
  }

  _nextTimestamp(pts) {
    let timestamp = Number(pts);
    if (!Number.isFinite(timestamp) || timestamp <= 0) {
      timestamp = Math.round(performance.now() * 1000);
    }
    if (timestamp <= this.lastTimestamp) timestamp = this.lastTimestamp + 1;
    this.lastTimestamp = timestamp;
    return timestamp;
  }

  _setWaiting(waiting) {
    this.needsKeyframe = waiting;
    this.stats.waitingForKeyframe = waiting;
  }

  _candidateCodecs(codec) {
    const candidates = [];
    if (codec && /^avc1\.[0-9a-f]{6}$/i.test(codec)) candidates.push(codec);
    if (!candidates.includes(DEFAULT_CODEC)) candidates.push(DEFAULT_CODEC);
    if (!candidates.includes('avc1.4D401F')) candidates.push('avc1.4D401F');
    return candidates;
  }

  _createDecoder(width, height, codec) {
    if (!HAS_WEBCODECS) return;
    this._closeDecoder();
    const candidates = this._candidateCodecs(codec);
    let lastError = null;
    for (const candidate of candidates) {
      let decoder;
      try {
        decoder = new VideoDecoder({
          output: (frame) => this._onFrame(decoder, frame),
          error: (error) => this._onDecoderError(decoder, error),
        });
        const config = {
          codec: candidate,
          optimizeForLatency: true,
          avc: { format: 'annexb' },
        };
        if (Number.isFinite(width) && width > 0) config.codedWidth = width;
        if (Number.isFinite(height) && height > 0) config.codedHeight = height;
        decoder.configure(config);
        this.decoder = decoder;
        this.configuredWidth = width || null;
        this.configuredHeight = height || null;
        this.stats.codec = candidate;
        this.stats.error = null;
        this.stats.ready = true;
        this._setWaiting(true);
        return;
      } catch (error) {
        lastError = error;
        try {
          decoder?.close();
        } catch {
          // Ignore.
        }
      }
    }
    this.stats.ready = false;
    this.stats.error = `无法初始化 H.264 解码器: ${lastError?.message || '未知错误'}`;
  }

  _closeDecoder() {
    const decoder = this.decoder;
    this.decoder = null;
    this.stats.ready = false;
    if (decoder) {
      try {
        decoder.close();
      } catch {
        // Already closed.
      }
    }
  }

  _resetDecoder() {
    this._closeDecoder();
    this.configuredWidth = null;
    this.configuredHeight = null;
    this.lastTimestamp = 0;
    this._setWaiting(true);
  }

  _onDecoderError(decoder, error) {
    if (this.decoder !== decoder) return;
    this.decoder = null;
    this.configuredWidth = null;
    this.configuredHeight = null;
    this.stats.ready = false;
    this.stats.error = `H.264 解码错误: ${error.message}`;
    this._setWaiting(true);
    this.consecutiveErrors += 1;
    if (this.consecutiveErrors >= 5) {
      this.stats.error = `H.264 解码连续失败: ${error.message}`;
      return;
    }
    this._requestKeyframe();
  }

  _onFrame(decoder, frame) {
    if (this.decoder !== decoder) {
      frame.close();
      return;
    }
    const now = Date.now();
    this.lastFrameAt = now;
    this.stats.lastFrameAt = now;
    this.stats.ready = true;
    this.stats.error = null;
    this.stats.width = frame.displayWidth;
    this.stats.height = frame.displayHeight;
    this.stats.frames += 1;
    this.consecutiveErrors = 0;

    this.frameTimes.push(now);
    while (this.frameTimes.length && this.frameTimes[0] < now - 1_000) this.frameTimes.shift();
    this.stats.fps = this.frameTimes.length;

    for (const canvas of this.canvases) {
      try {
        if (canvas.width !== frame.displayWidth) canvas.width = frame.displayWidth;
        if (canvas.height !== frame.displayHeight) canvas.height = frame.displayHeight;
        let context = this.contexts.get(canvas);
        if (!context) {
          context = canvas.getContext('2d', { alpha: false, desynchronized: true });
          this.contexts.set(canvas, context);
        }
        if (context) {
          context.imageSmoothingEnabled = true;
          context.drawImage(frame, 0, 0, frame.displayWidth, frame.displayHeight);
        }
      } catch {
        // A canvas may have been removed between frames; attach() state is
        // cleaned up by onBeforeUnmount.
      }
    }
    frame.close();
  }

  _requestKeyframe() {
    const now = Date.now();
    if (now - this.lastKeyframeRequest < 1_000) return;
    this.lastKeyframeRequest = now;
    this.manager.requestKeyframe(this.serial);
  }

  dispose() {
    this._closeDecoder();
    this.canvases.clear();
    this.contexts.clear();
  }
}

export class StreamManager {
  constructor() {
    this.decoders = new Map();
    this.stats = reactive({});
    this.requestKeyframeHandler = null;
  }

  setRequestKeyframeHandler(handler) {
    this.requestKeyframeHandler = handler;
  }

  requestKeyframe(serial) {
    this.requestKeyframeHandler?.(serial);
  }

  ensure(serial) {
    if (!serial) throw new Error('缺少设备序列号');
    if (!this.stats[serial]) {
      this.stats[serial] = reactive({
        serial,
        supported: HAS_WEBCODECS,
        ready: false,
        waitingForKeyframe: true,
        width: null,
        height: null,
        fps: 0,
        frames: 0,
        codec: null,
        error: HAS_WEBCODECS ? null : '当前浏览器不支持 WebCodecs',
        lastFrameAt: null,
        lastPacketAt: null,
        receivedPackets: 0,
        receivedConfigs: 0,
        receivedKeyframes: 0,
      });
    }
    if (!this.decoders.has(serial)) {
      this.decoders.set(serial, new DeviceDecoder(this, serial, this.stats[serial]));
    }
    return this.decoders.get(serial);
  }

  attach(serial, canvas) {
    this.ensure(serial).attach(canvas);
  }

  detach(serial, canvas) {
    this.decoders.get(serial)?.detach(canvas);
  }

  configure(serial, meta) {
    this.ensure(serial).configure(meta);
  }

  handlePacket(serial, packet) {
    this.ensure(serial).handlePacket(packet);
  }

  dispose(serial) {
    this.decoders.get(serial)?.dispose();
    this.decoders.delete(serial);
    delete this.stats[serial];
  }

  disposeAll() {
    for (const serial of [...this.decoders.keys()]) this.dispose(serial);
  }
}

export const streamManager = new StreamManager();
export { HAS_WEBCODECS };
