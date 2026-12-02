import { reactive } from 'vue';

export const HAS_AUDIO =
  typeof window !== 'undefined' &&
  typeof window.AudioDecoder === 'function' &&
  typeof (window.AudioContext || window.webkitAudioContext) === 'function';

export const audioState = reactive({
  supported: HAS_AUDIO,
  activeSerial: null,
  muted: false,
  sampleRate: 48_000,
  channels: 2,
  packets: 0,
  buffers: 0,
  lastBufferAt: null,
  error: HAS_AUDIO ? null : '当前浏览器不支持 WebCodecs 音频解码，请使用 Chrome / Edge。',
});

function base64ToBytes(value) {
  if (!value) return null;
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/** Decode the server's small audio envelope: kind, serial, pts, Opus payload. */
export function decodeAudioMessage(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 12) {
    throw new Error('音频消息过短');
  }
  const view = new DataView(buffer);
  if (view.getUint8(0) !== 3) throw new Error('未知的音频消息');
  const serialLength = view.getUint16(1, false);
  if (!serialLength || buffer.byteLength < 3 + serialLength + 8) {
    throw new Error('音频消息头损坏');
  }
  const serial = new TextDecoder().decode(new Uint8Array(buffer, 3, serialLength));
  const offset = 3 + serialLength;
  const pts = Number(view.getBigUint64(offset, false));
  return {
    serial,
    pts,
    data: new Uint8Array(buffer, offset + 8),
  };
}

class AudioPlayer {
  constructor(manager, serial) {
    this.manager = manager;
    this.serial = serial;
    this.decoder = null;
    this.configKey = '';
    this.nextTime = 0;
    this.sources = new Set();
    this.gain = null;
  }

  stopSources() {
    for (const source of this.sources) {
      try {
        source.stop();
      } catch {
        // Already ended.
      }
    }
    this.sources.clear();
    this.nextTime = 0;
  }

  closeDecoder() {
    const decoder = this.decoder;
    this.decoder = null;
    this.configKey = '';
    if (decoder) {
      try {
        decoder.close();
      } catch {
        // Already closed.
      }
    }
  }

  dispose() {
    this.stopSources();
    this.closeDecoder();
    try {
      this.gain?.disconnect();
    } catch {
      // Ignore.
    }
    this.gain = null;
  }
}

class AudioManager {
  constructor() {
    this.context = null;
    this.master = null;
    this.players = new Map();
    this.configs = new Map();
    this.activeSerial = null;
  }

  setActive(serial) {
    if (this.activeSerial === serial) return;
    this.activeSerial = serial || null;
    audioState.activeSerial = this.activeSerial;
    for (const player of this.players.values()) player.stopSources();
    if (this.activeSerial) this._ensurePlayer(this.activeSerial);
  }

  configure(serial, meta) {
    if (!serial || !meta) return;
    const normalized = {
      codec: meta.codec || 'opus',
      sampleRate: Number(meta.sampleRate) || 48_000,
      channels: Number(meta.channels) || 2,
      description: meta.description || null,
    };
    this.configs.set(serial, normalized);
    audioState.sampleRate = normalized.sampleRate;
    audioState.channels = normalized.channels;
    const player = this.players.get(serial);
    if (player && player.decoder) {
      const key = this._configKey(normalized);
      if (player.configKey !== key) {
        player.closeDecoder();
        player.stopSources();
      }
    }
  }

  handlePacket(serial, packet) {
    if (!HAS_AUDIO || !this.activeSerial || this.activeSerial !== serial || !packet?.data?.length) {
      return;
    }
    const context = this._ensureContext();
    if (!context) return;
    if (context.state !== 'running') {
      // Autoplay policy: do not queue minutes of audio while suspended. The
      // next gesture calls resume(), then the next packet starts playback.
      this.resume();
      return;
    }

    const player = this._ensurePlayer(serial);
    if (!player) return;
    this._ensureDecoder(serial, player);
    if (!player.decoder || player.decoder.state !== 'configured') return;

    audioState.packets += 1;
    try {
      player.decoder.decode(
        new EncodedAudioChunk({
          type: 'key',
          timestamp: Math.max(0, Number(packet.pts) || 0),
          data: packet.data,
        }),
      );
    } catch (error) {
      audioState.error = `音频解码失败: ${error.message}`;
      player.closeDecoder();
    }
  }

  async resume() {
    if (!HAS_AUDIO) return false;
    const context = this._ensureContext();
    if (!context) return false;
    if (context.state === 'suspended') {
      try {
        await context.resume();
      } catch (error) {
        audioState.error = `无法启动音频: ${error.message}`;
        return false;
      }
    }
    return context.state === 'running';
  }

  toggleMute() {
    if (!HAS_AUDIO) return false;
    audioState.muted = !audioState.muted;
    if (this.master) this.master.gain.value = audioState.muted ? 0 : 1;
    for (const player of this.players.values()) {
      if (player.gain) player.gain.gain.value = audioState.muted ? 0 : 1;
    }
    return audioState.muted;
  }

  _ensureContext() {
    if (!HAS_AUDIO) return null;
    if (this.context) return this.context;
    const Context = window.AudioContext || window.webkitAudioContext;
    try {
      this.context = new Context({ sampleRate: 48_000, latencyHint: 'interactive' });
      this.master = this.context.createGain();
      this.master.gain.value = audioState.muted ? 0 : 1;
      this.master.connect(this.context.destination);
      return this.context;
    } catch (error) {
      audioState.error = `无法创建音频输出: ${error.message}`;
      return null;
    }
  }

  _ensurePlayer(serial) {
    if (!this.context) return null;
    let player = this.players.get(serial);
    if (!player) {
      player = new AudioPlayer(this, serial);
      player.gain = this.context.createGain();
      player.gain.gain.value = audioState.muted ? 0 : 1;
      player.gain.connect(this.master);
      this.players.set(serial, player);
    }
    return player;
  }

  _configKey(config) {
    return `${config.codec}|${config.sampleRate}|${config.channels}|${config.description || ''}`;
  }

  _ensureDecoder(serial, player) {
    const config = this.configs.get(serial) || {
      codec: 'opus',
      sampleRate: 48_000,
      channels: 2,
      description: null,
    };
    const key = this._configKey(config);
    if (player.decoder && player.configKey === key) return;
    player.closeDecoder();

    const tryConfigure = (withDescription) => {
      const decoder = new AudioDecoder({
        output: (data) => this._onAudioData(serial, data),
        error: (error) => {
          audioState.error = `音频解码错误: ${error.message}`;
          player.closeDecoder();
        },
      });
      const decoderConfig = {
        codec: config.codec === 'opus' ? 'opus' : config.codec,
        sampleRate: config.sampleRate,
        numberOfChannels: config.channels,
      };
      const description = withDescription ? base64ToBytes(config.description) : null;
      if (description) decoderConfig.description = description;
      decoder.configure(decoderConfig);
      player.decoder = decoder;
      player.configKey = key;
    };

    try {
      tryConfigure(true);
    } catch (firstError) {
      try {
        tryConfigure(false);
      } catch (secondError) {
        audioState.error = `无法初始化 Opus 解码器: ${secondError.message || firstError.message}`;
      }
    }
  }

  _onAudioData(serial, data) {
    try {
      if (this.activeSerial !== serial || !this.context || this.context.state !== 'running') {
        return;
      }
      const player = this.players.get(serial);
      if (!player || !player.gain) return;
      const channels = Math.max(1, data.numberOfChannels);
      const frames = data.numberOfFrames;
      const rate = data.sampleRate;
      if (!frames || !rate) return;
      const buffer = this.context.createBuffer(channels, frames, rate);
      const planar = new Float32Array(frames);
      for (let channel = 0; channel < channels; channel += 1) {
        if (data.format === 'f32-planar') {
          data.copyTo(planar, { planeIndex: channel, format: 'f32-planar' });
        } else {
          const interleaved = new Float32Array(frames * channels);
          data.copyTo(interleaved, { planeIndex: 0, format: data.format });
          for (let i = 0; i < frames; i += 1) planar[i] = interleaved[i * channels + channel];
        }
        buffer.copyToChannel(planar, channel);
      }

      const now = this.context.currentTime;
      let startAt = Math.max(now + 0.08, player.nextTime || 0);
      if (startAt > now + 0.45) startAt = now + 0.08;
      const source = this.context.createBufferSource();
      source.buffer = buffer;
      source.connect(player.gain);
      player.sources.add(source);
      source.onended = () => player.sources.delete(source);
      source.start(startAt);
      player.nextTime = startAt + buffer.duration;
      audioState.buffers += 1;
      audioState.lastBufferAt = Date.now();
      if (player.sources.size > 80) player.stopSources();
    } catch (error) {
      audioState.error = `音频播放失败: ${error.message}`;
    } finally {
      data.close();
    }
  }
}

export const audioManager = new AudioManager();
