import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import * as adbApi from './adb.js';
import { AudioDemuxer, VideoDemuxer } from './protocol.js';
import { config as defaultConfig, jarExists } from './config.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One ScrcpySession owns exactly one Android device.
 *
 * Lifecycle:
 *   idle -> starting -> streaming -> stopped
 *                    \-> error
 *
 * Startup deliberately waits for a real byte on the forwarded video socket
 * instead of sleeping. scrcpy-server accepts the video socket first and then
 * the control socket, so the video handshake is also the readiness signal.
 */
export class ScrcpySession extends EventEmitter {
  constructor({ serial, adb = adbApi, options = {} }) {
    super();
    this.serial = serial;
    this.adb = adb;
    this.options = { ...defaultConfig, ...options };
    this.state = 'idle';
    this.error = null;
    this.port = null;
    this.header = null;
    this.deviceName = null;
    this.cachedConfig = null;
    this.cachedKeyframe = null;
    this.cachedKeyframeConfig = null;
    this.startedAt = null;
    this.lastFrameAt = null;
    this.subscribers = new Set();
    this.logLines = [];
    this._startPromise = null;
    this._child = null;
    this._videoSocket = null;
    this._audioSocket = null;
    this._controlSocket = null;
    this._demux = null;
    this._audioDemux = null;
    this.audioHeader = null;
    this.audioDescription = null;
    this._audioBytesReceived = 0;
    this._audioPacketsReceived = 0;
    this._audioDisabled = false;
    this._stopping = false;
    this._keyframeRequested = false;
    this._lastKeyframeRequest = 0;
    this._bytesReceived = 0;
    this._packetsReceived = 0;
    this._boundVideoData = (chunk) => this._onVideoData(chunk);
  }

  get status() {
    return {
      serial: this.serial,
      state: this.state,
      error: this.error,
      port: this.port,
      width: this.header?.width || null,
      height: this.header?.height || null,
      deviceName: this.deviceName,
      subscribers: this.subscribers.size,
      startedAt: this.startedAt,
      lastFrameAt: this.lastFrameAt,
      bytesReceived: this._bytesReceived,
      packetsReceived: this._packetsReceived,
      audio: Boolean(this.audioHeader),
      audioPacketsReceived: this._audioPacketsReceived,
    };
  }

  async start() {
    if (this.state === 'streaming') return this.status;
    if (this._startPromise) return this._startPromise;
    this._startPromise = this._start().finally(() => {
      this._startPromise = null;
    });
    return this._startPromise;
  }

  async _start() {
    if (this._stopping) {
      this._stopping = false;
    }
    // `stop()` records "会话已停止" for an in-flight startup. A manual
    // reconnect starts the same session object again, so clear that tombstone
    // before the first health check.
    this._startupError = null;
    this.error = null;
    this.header = null;
    this.cachedConfig = null;
    this.cachedKeyframe = null;
    this.cachedKeyframeConfig = null;
    this.deviceName = null;
    this._packetsReceived = 0;
    this._bytesReceived = 0;
    this.lastFrameAt = null;
    this.audioHeader = null;
    this.audioDescription = null;
    this._audioBytesReceived = 0;
    this._audioPacketsReceived = 0;
    this._audioDisabled = false;
    this._audioDemux = null;
    this._setState('starting');

    const deadline = Date.now() + this.options.sessionStartTimeoutMs;
    try {
      if (!jarExists() || !fs.existsSync(this.options.scrcpyJar)) {
        throw new Error(
          `缺少 scrcpy-server.jar（${this.options.scrcpyJar}）。运行 npm run fetch-server 下载，或参考 README 手动放置。`,
        );
      }

      this.options.log?.(
        `[session:${this.serial}] push ${this.options.scrcpyJar} -> ${this.options.remoteJarPath}`,
      );
      await this.adb.pushServerJar(this.serial, this.options.scrcpyJar, this.options.remoteJarPath);
      this._assertHealthy();

      this.port = await this.adb.createForward(this.serial, this.options.socketName);
      this._assertHealthy();
      this.options.log?.(`[session:${this.serial}] adb forward tcp:${this.port}`);

      this._spawnServer();
      const connection = await this._openSockets(deadline);
      this._demux = connection.demux;
      this._videoSocket = connection.video;
      this._audioDemux = connection.audioDemux;
      this._audioSocket = connection.audio;
      this.header = connection.header;
      this.audioHeader = connection.audioHeader;
      this._attachControlSocket(connection.control);
      this._setState('starting');
      this._attachVideoStream(connection.pendingEvents);

      this.startedAt = Date.now();
      this._setState('streaming');
      this.emit('video-config', this.header);
      if (this.audioHeader) this.emit('audio-config', this.audioConfig());
      this._attachAudioStream(connection.audioPendingEvents);
      // The encoder may have emitted its initial IDR while we were connecting
      // the control socket. Ask for a fresh config + IDR for deterministic join.
      this.requestKeyframe(true);
      this.options.log?.(`[session:${this.serial}] streaming ${this.header.width}x${this.header.height}`);
      return this.status;
    } catch (error) {
      if (this._stopping) return this.status;
      const message = this._formatStartError(error);
      await this._fail(message);
      throw new Error(message);
    }
  }

  _assertHealthy() {
    if (this._stopping) throw new Error('会话已停止');
    if (this._startupError) throw new Error(this._startupError);
  }

  _formatStartError(error) {
    let message = error?.message || String(error);
    const tail = this.logLines.slice(-6).join('\n');
    if (tail && !message.includes(tail)) message += `\n${tail}`;
    return message;
  }

  _spawnServer() {
    const argsText = [
      'tunnel_forward=true',
      'audio=true',
      'audio_codec=opus',
      // `playback` uses Android's playback-capture path (13+), which can be
      // duplicated back to the device. `output` routes STREAM_MUSIC to
      // remote_submix on some MIUI builds and silences the phone speaker.
      'audio_source=playback',
      'control=true',
      'video=true',
      'video_codec=h264',
      `max_size=${this.options.maxSize}`,
      `max_fps=${this.options.maxFps}`,
      'cleanup=true',
      'log_level=info',
      'send_device_meta=false',
      'send_dummy_byte=false',
      'send_codec_meta=true',
      'send_frame_meta=true',
    ].join(' ');
    const command = `CLASSPATH=${this.options.remoteJarPath} app_process / com.genymobile.scrcpy.Server ${this.options.scrcpyVersion} ${argsText}`;

    this.options.log?.(`[session:${this.serial}] app_process ${command}`);
    const spawnProcess = this.options.spawnProcess || spawn;
    const child = spawnProcess(this.options.adbPath, ['-s', this.serial, 'shell', command], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this._child = child;
    this._startupError = null;

    const consume = (stream, isError) => {
      let buffered = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        buffered += chunk;
        const lines = buffered.split(/\r?\n/);
        buffered = lines.pop() || '';
        for (const line of lines) this._onServerLine(line.trim(), isError);
      });
      stream.on('end', () => {
        if (buffered.trim()) this._onServerLine(buffered.trim(), isError);
      });
    };
    consume(child.stdout, false);
    consume(child.stderr, true);

    child.on('error', (error) => {
      this._startupError = `无法启动 adb shell: ${error.message}`;
      this._onServerLine(this._startupError, true);
    });
    child.on('close', (code) => {
      // A reconnect stops the old child and immediately starts a new one. The
      // old process may exit after the new start began; it must not fail the
      // new session.
      if (this._child !== child) return;
      this._child = null;
      if (this._stopping) return;
      const detail = this.logLines.slice(-4).join('\n');
      const message = `scrcpy-server 已退出（code ${code}）${detail ? `\n${detail}` : ''}`;
      if (this.state === 'starting') {
        this._startupError = message;
      } else if (this.state === 'streaming') {
        this._fail(message);
      }
    });
  }

  _onServerLine(line, isError = false) {
    if (!line) return;
    this.logLines.push(line);
    if (this.logLines.length > 40) this.logLines.shift();
    const deviceMatch = line.match(/\[server\] INFO: Device: (.*)$/);
    if (deviceMatch) this.deviceName = deviceMatch[1].trim();
    if (isError || /\[server\] (ERROR|WARN):/.test(line)) {
      this.options.log?.(`[session:${this.serial}] ${line}`);
    }
  }

  /**
   * scrcpy-server accepts the video socket first, then the control socket, and
   * only after BOTH are accepted does it start the encoder and write the video
   * header. Therefore we must connect both TCP sockets before waiting for any
   * video bytes. Waiting for the header before opening control deadlocks.
   */
  async _openSockets(deadline) {
    let lastError = null;
    let attempts = 0;
    while (Date.now() < deadline) {
      this._assertHealthy();
      attempts += 1;
      let video = null;
      let audio = null;
      let control = null;
      try {
        video = await this._connectTcp(deadline, '视频');
        // scrcpy-server accepts the video socket first, then audio, then
        // control. All three must be connected before it writes the headers.
        audio = await this._connectTcp(deadline, '音频');
        control = await this._connectTcp(deadline, '控制');
        const demux = new VideoDemuxer();
        const { header, pendingEvents } = await this._readVideoHeader(video, demux, deadline);

        let audioDemux = null;
        let audioHeader = null;
        let audioPendingEvents = [];
        try {
          audioDemux = new AudioDemuxer();
          const audioInfo = await this._readAudioHeader(audio, audioDemux, deadline);
          audioHeader = audioInfo.header;
          audioPendingEvents = audioInfo.pendingEvents;
        } catch (audioError) {
          this._audioDisabled = true;
          this.options.log?.(`[session:${this.serial}] 音频不可用: ${audioError.message}`);
        }

        this.options.log?.(
          `[session:${this.serial}] sockets ready after ${attempts} attempt(s): ${header.width}x${header.height}` +
            (audioHeader ? ' + audio' : ''),
        );
        return {
          video,
          audio,
          control,
          demux,
          header,
          pendingEvents,
          audioDemux,
          audioHeader,
          audioPendingEvents,
        };
      } catch (error) {
        lastError = error;
        video?.destroy();
        audio?.destroy();
        control?.destroy();
        if (this._stopping) throw error;
        await delay(180);
      }
    }
    throw new Error(
      `等待 scrcpy 视频/控制 socket 超时。${lastError ? `最后一次错误: ${lastError.message}` : ''}`,
    );
  }

  _connectTcp(deadline, label = 'TCP') {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: '127.0.0.1', port: this.port });
      const timeout = Math.max(500, Math.min(2_500, deadline - Date.now()));
      let settled = false;
      const timer = setTimeout(() => finish(new Error(`${label} socket 连接超时`)), timeout);
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.off('connect', onConnect);
        socket.off('error', onError);
        socket.off('close', onClose);
        if (error) {
          socket.destroy();
          reject(error);
          return;
        }
        socket.setNoDelay(true);
        // Keep a permanent no-op error listener: a socket may fail while we are
        // between connect and installing the real error handler, and an
        // unhandled 'error' event would terminate the Node process.
        socket.on('error', () => {});
        resolve(socket);
      };
      const onConnect = () => finish();
      const onError = (error) => finish(error);
      const onClose = () => finish(new Error(`${label} socket 在连接时关闭`));
      socket.once('connect', onConnect);
      socket.once('error', onError);
      socket.once('close', onClose);
    });
  }

  _readVideoHeader(socket, demux, deadline) {
    return new Promise((resolve, reject) => {
      const pendingEvents = [];
      const timeout = Math.max(1_000, Math.min(10_000, deadline - Date.now()));
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        socket.off('data', onData);
        socket.off('error', onError);
        socket.off('close', onClose);
      };
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) {
          reject(error);
          return;
        }
        socket.pause();
        resolve(value);
      };
      const onData = (chunk) => {
        let events;
        try {
          events = demux.push(chunk);
        } catch (error) {
          finish(error);
          return;
        }
        for (const event of events) {
          if (event.type === 'header') {
            this._assertHealthy();
            finish(null, { header: demux.header, pendingEvents });
            return;
          }
          pendingEvents.push(event);
        }
      };
      const onError = (error) => finish(error);
      const onClose = () => finish(new Error('视频 socket 在收到编码头之前关闭'));
      const timer = setTimeout(() => finish(new Error('等待 scrcpy 视频编码头超时')), timeout);
      socket.on('data', onData);
      socket.once('error', onError);
      socket.once('close', onClose);
    });
  }

  _readAudioHeader(socket, demux, deadline) {
    return new Promise((resolve, reject) => {
      const pendingEvents = [];
      const timeout = Math.max(1_000, Math.min(5_000, deadline - Date.now()));
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        socket.off('data', onData);
        socket.off('error', onError);
        socket.off('close', onClose);
      };
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) {
          reject(error);
          return;
        }
        socket.pause();
        resolve(value);
      };
      const onData = (chunk) => {
        let events;
        try {
          events = demux.push(chunk);
        } catch (error) {
          finish(error);
          return;
        }
        for (const event of events) {
          if (event.type === 'header') {
            finish(null, { header: demux.header, pendingEvents });
            return;
          }
          pendingEvents.push(event);
        }
      };
      const onError = (error) => finish(error);
      const onClose = () => finish(new Error('音频 socket 在收到编码头之前关闭'));
      const timer = setTimeout(() => finish(new Error('等待 scrcpy 音频编码头超时')), timeout);
      socket.on('data', onData);
      socket.once('error', onError);
      socket.once('close', onClose);
    });
  }

  _attachControlSocket(socket) {
    this._controlSocket = socket;
    // The control socket is bidirectional; consume device messages so the
    // device side never blocks on a full TCP window.
    socket.on('data', () => {});
    socket.on('error', (error) => {
      if (this._controlSocket === socket && !this._stopping && this.state === 'streaming') {
        this._fail(`控制 socket 错误: ${error.message}`);
      }
    });
    socket.on('close', () => {
      if (this._controlSocket === socket && !this._stopping && this.state === 'streaming') {
        this._fail('控制 socket 已关闭');
      }
    });
  }

  _attachVideoStream(pendingEvents) {
    if (!this._videoSocket || !this._demux) return;
    for (const event of pendingEvents) {
      if (event.type === 'packet') this._handlePacket(event);
    }
    const socket = this._videoSocket;
    socket.on('data', this._boundVideoData);
    socket.on('error', (error) => {
      if (this._videoSocket === socket && !this._stopping && this.state === 'streaming') {
        this._fail(`视频 socket 错误: ${error.message}`);
      }
    });
    socket.on('close', () => {
      if (this._videoSocket === socket && !this._stopping && this.state === 'streaming') {
        this._fail('视频 socket 已关闭');
      }
    });
    this._videoSocket.resume();
  }

  audioConfig() {
    if (!this.audioHeader) return null;
    return {
      ...this.audioHeader,
      description: this.audioDescription ? this.audioDescription.toString('base64') : null,
    };
  }

  _attachAudioStream(pendingEvents = []) {
    const socket = this._audioSocket;
    if (!socket) return;
    if (!this.audioHeader || !this._audioDemux) {
      this._audioDisabled = true;
      socket.on('data', () => {});
      socket.on('error', () => {});
      socket.on('close', () => {});
      socket.resume();
      return;
    }

    for (const event of pendingEvents) this._handleAudioEvent(event);
    socket.on('data', (chunk) => this._onAudioData(chunk));
    socket.on('error', (error) => {
      if (this._audioSocket !== socket) return;
      this._audioDisabled = true;
      this.options.log?.(`[session:${this.serial}] 音频 socket 错误: ${error.message}`);
    });
    socket.on('close', () => {
      if (this._audioSocket !== socket) return;
      this._audioDisabled = true;
      if (!this._stopping && this.state === 'streaming') {
        this.options.log?.(`[session:${this.serial}] 音频 socket 已关闭`);
      }
    });
    socket.resume();
  }

  _onAudioData(chunk) {
    if (this._audioDisabled || !this._audioDemux) return;
    this._audioBytesReceived += chunk.length;
    let events;
    try {
      events = this._audioDemux.push(chunk);
    } catch (error) {
      this._audioDisabled = true;
      this.options.log?.(`[session:${this.serial}] 音频流解析失败: ${error.message}`);
      return;
    }
    for (const event of events) this._handleAudioEvent(event);
  }

  _handleAudioEvent(event) {
    if (event.type === 'packet' && event.config) {
      this.audioDescription = Buffer.from(event.data);
      if (this.state === 'streaming') this.emit('audio-config', this.audioConfig());
      return;
    }
    if (event.type !== 'packet') return;
    this._audioPacketsReceived += 1;
    if (this.state === 'streaming') this.emit('audio-packet', event);
  }

  _onVideoData(chunk) {
    this._bytesReceived += chunk.length;
    let events;
    try {
      events = this._demux.push(chunk);
    } catch (error) {
      this._fail(`视频流解析失败: ${error.message}`);
      return;
    }
    for (const event of events) {
      if (event.type === 'packet') this._handlePacket(event);
    }
  }

  _handlePacket(packet) {
    this.lastFrameAt = Date.now();
    this._packetsReceived += 1;
    if (packet.config) this.cachedConfig = packet;
    if (!packet.config && packet.key) {
      // Cache the latest IDR so a browser joining mid-GOP can start immediately
      // without forcing an encoder reset for every new tab.
      this.cachedKeyframe = packet;
      this.cachedKeyframeConfig = this.cachedConfig;
    }
    if (this.state === 'streaming') {
      this.emit('video-packet', packet);
    }
  }

  requestKeyframe(force = false) {
    const now = Date.now();
    if (!force && now - this._lastKeyframeRequest < 1_500) return false;
    if (!this._controlSocket?.writable) {
      this._keyframeRequested = true;
      return false;
    }
    this._lastKeyframeRequest = now;
    this._keyframeRequested = false;
    // scrcpy 3.x control message TYPE_RESET_VIDEO = 17. The server restarts the
    // encoder, producing a fresh SPS/PPS config packet followed by an IDR.
    this._controlSocket.write(Buffer.from([17]));
    this.options.log?.(`[session:${this.serial}] request keyframe (force=${force})`);
    return true;
  }

  sendControl(payload) {
    if (!Buffer.isBuffer(payload) || payload.length === 0) return false;
    if (this.state !== 'streaming' || !this._controlSocket?.writable) return false;
    this._controlSocket.write(payload);
    return true;
  }

  addSubscriber(client) {
    this.subscribers.add(client);
    return this.subscribers.size;
  }

  removeSubscriber(client) {
    this.subscribers.delete(client);
    return this.subscribers.size;
  }

  async stop({ silent = false } = {}) {
    if (this._stopping && this.state === 'stopped') return this.status;
    this._stopping = true;
    this._startupError = '会话已停止';
    this.error = null;
    if (silent) {
      this.state = 'stopped';
    } else {
      this._setState('stopped');
    }
    await this._disposeResources();
    return this.status;
  }

  async _fail(message) {
    if (this.state === 'error' || this.state === 'stopped') return;
    this.error = message;
    this._stopping = true;
    this.options.log?.(`[session:${this.serial}] ERROR ${message}`);
    this._setState('error');
    await this._disposeResources();
  }

  async _disposeResources() {
    const child = this._child;
    this._child = null;
    const video = this._videoSocket;
    const audio = this._audioSocket;
    const control = this._controlSocket;
    this._videoSocket = null;
    this._audioSocket = null;
    this._controlSocket = null;
    this._demux = null;
    this._audioDemux = null;

    if (video) {
      video.removeListener('data', this._boundVideoData);
      video.destroy();
    }
    if (audio) audio.destroy();
    if (control) control.destroy();
    if (child) {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already gone.
        }
      }, 1_500);
      killTimer.unref?.();
    }
    const port = this.port;
    this.port = null;
    if (port) {
      await Promise.resolve(this.adb.removeForward(this.serial, port)).catch(() => {});
    }
  }

  _setState(state) {
    this.state = state;
    this.emit('state', this.status);
  }
}
