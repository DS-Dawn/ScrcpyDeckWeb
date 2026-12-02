import { WebSocketServer, WebSocket } from 'ws';
import { decodeControlFrame, encodeAudioMessage, encodeVideoMessage } from './protocol.js';

const SLOW_CLIENT_BYTES = 4 * 1024 * 1024;

/**
 * Single WebSocket endpoint for all devices. Video packets are tagged with a
 * device serial, so one browser tab can watch N devices without opening N
 * sockets. Controls are also routed by serial.
 */
export class WebSocketHub {
  constructor({ server, deviceManager, pairingManager, log = console.log }) {
    this.deviceManager = deviceManager;
    this.pairingManager = pairingManager;
    this.log = log;
    this.clients = new Map();
    this.wss = new WebSocketServer({
      server,
      path: '/ws',
      maxPayload: 512 * 1024,
      perMessageDeflate: false,
      clientTracking: true,
    });

    this.wss.on('connection', (ws, request) => this._onConnection(ws, request));
    this.wss.on('error', (error) => this.log(`[ws] server error: ${error.message}`));

    this._onDevice = (device) => this.broadcastJson({ type: 'device', device });
    this._onHealth = (health) => this.broadcastJson({ type: 'health', health });
    this._onVideoConfig = (config) => {
      this.broadcastJson({
        type: 'video-config',
        serial: config.serial,
        codec: config.codec,
        width: config.width,
        height: config.height,
      });
    };
    this._onVideoPacket = ({ serial, packet }) => this._broadcastVideo(serial, packet);
    this._onAudioConfig = (config) => {
      this.broadcastJson({
        type: 'audio-config',
        serial: config.serial,
        codec: config.codec,
        sampleRate: config.sampleRate,
        channels: config.channels,
        description: config.description || null,
      });
    };
    this._onAudioPacket = ({ serial, packet }) => this._broadcastAudio(serial, packet);
    this._onPairing = (pairing) => this.broadcastJson({ type: 'pairing', pairing });
    this._onPairingWarning = (message) =>
      this.broadcastJson({ type: 'toast', level: 'warn', message });

    deviceManager.on('device', this._onDevice);
    deviceManager.on('health', this._onHealth);
    deviceManager.on('video-config', this._onVideoConfig);
    deviceManager.on('video-packet', this._onVideoPacket);
    deviceManager.on('audio-config', this._onAudioConfig);
    deviceManager.on('audio-packet', this._onAudioPacket);
    pairingManager.on('state', this._onPairing);
    pairingManager.on('warning', this._onPairingWarning);

    this.heartbeat = setInterval(() => {
      for (const [ws, client] of this.clients) {
        if (!client.alive) {
          ws.terminate();
          continue;
        }
        client.alive = false;
        try {
          ws.ping();
        } catch {
          // The close event will clean up.
        }
      }
    }, 25_000);
    this.heartbeat.unref?.();
  }

  _onConnection(ws) {
    if (this.closed) {
      ws.close(1001, 'server shutting down');
      return;
    }
    const client = {
      ws,
      alive: true,
      subscriptions: new Set(),
      needsKeyframe: true,
      controlBudget: 600,
      controlBudgetResetAt: Date.now() + 1_000,
    };
    this.clients.set(ws, client);
    ws.on('pong', () => {
      client.alive = true;
    });
    ws.on('message', (data, isBinary) => {
      this._onMessage(client, data, isBinary).catch((error) => {
        this.sendError(client, error.message);
      });
    });
    ws.on('close', () => this._removeClient(client));
    ws.on('error', () => {});
    this._sendSnapshot(client);
  }

  _sendSnapshot(client) {
    this.sendJson(client, {
      type: 'hello',
      protocol: 1,
      devices: this.deviceManager.getDevices(),
      health: this.deviceManager.health(),
      pairing: this.pairingManager.snapshot(),
    });
  }

  async _onMessage(client, data, isBinary) {
    if (isBinary) {
      this._handleControl(client, data);
      return;
    }
    let message;
    try {
      message = JSON.parse(data.toString('utf8'));
    } catch {
      this.sendError(client, '无效的 JSON 消息');
      return;
    }
    if (!message || typeof message.type !== 'string') return;

    switch (message.type) {
      case 'ping':
        this.sendJson(client, { type: 'pong', t: Date.now() });
        break;
      case 'subscribe':
        await this.subscribe(client, message.serial);
        break;
      case 'unsubscribe':
        this.unsubscribe(client, message.serial);
        break;
      case 'request-keyframe': {
        const session = this.deviceManager.sessionFor(message.serial);
        session?.requestKeyframe(true);
        break;
      }
      case 'reconnect': {
        const device = await this.deviceManager.reconnect(message.serial);
        this._reattachSubscribers(message.serial);
        this.broadcastJson({ type: 'device', device });
        this.sendJson(client, { type: 'reconnected', serial: message.serial, device });
        this.broadcastJson({ type: 'toast', level: 'success', message: `${device.model || device.serial} 已重新连接` });
        break;
      }
      case 'refresh': {
        await this.deviceManager.refresh();
        this.sendJson(client, { type: 'devices', devices: this.deviceManager.getDevices() });
        break;
      }
      case 'pair:start':
        await this.pairingManager.start();
        break;
      case 'pair:cancel':
        await this.pairingManager.cancel();
        break;
      case 'pair:manual':
        await this.pairingManager.pairManually({
          host: message.host,
          pairingPort: message.pairingPort,
          password: message.password,
          connectPort: message.connectPort,
        });
        break;
      case 'device:connect': {
        const device = await this.deviceManager.connect(message.host, message.port);
        this.sendJson(client, { type: 'device-connected', device });
        break;
      }
      default:
        this.sendError(client, `未知消息类型: ${message.type}`);
    }
  }

  _handleControl(client, data) {
    const now = Date.now();
    if (now > client.controlBudgetResetAt) {
      client.controlBudget = 600;
      client.controlBudgetResetAt = now + 1_000;
    }
    if (client.controlBudget-- <= 0) return;

    let frame;
    try {
      frame = decodeControlFrame(data);
    } catch (error) {
      this.sendError(client, error.message);
      return;
    }
    if (!client.subscriptions.has(frame.serial)) {
      this.sendError(client, '请先订阅设备再发送控制指令');
      return;
    }
    const session = this.deviceManager.sessionFor(frame.serial);
    if (!session) {
      this.sendError(client, '设备会话不存在');
      return;
    }
    if (!session.sendControl(frame.payload)) {
      this.sendError(client, '设备尚未开始投屏，控制指令未发送');
    }
  }

  async subscribe(client, serial) {
    if (typeof serial !== 'string' || !serial) throw new Error('缺少设备序列号');
    if (client.subscriptions.has(serial)) {
      this._sendVideoBootstrap(client, serial);
      return;
    }
    if (client.subscriptions.size >= 32) throw new Error('单次连接最多订阅 32 台设备');
    client.subscriptions.add(serial);
    let session;
    try {
      session = await this.deviceManager.subscribe(client, serial);
    } catch (error) {
      client.subscriptions.delete(serial);
      throw error;
    }
    this.sendJson(client, { type: 'subscribed', serial });
    this.log(`[ws] subscribe ${serial} (clients=${this.clients.size})`);
    this._sendVideoBootstrap(client, serial, session);
    this._sendAudioConfig(client, serial, session);
  }

  /**
   * A disconnect removes DeviceManager's session, but WebSocket clients may
   * still hold the logical subscription. After a manual reconnect, attach
   * those clients to the fresh session so control does not silently go dark.
   */
  _reattachSubscribers(serial) {
    const session = this.deviceManager.sessionFor(serial);
    if (!session) return;
    for (const client of this.clients.values()) {
      if (!client.subscriptions.has(serial)) continue;
      session.addSubscriber(client);
      this._sendVideoBootstrap(client, serial, session);
      this._sendAudioConfig(client, serial, session);
    }
  }

  _sendAudioConfig(client, serial, session = this.deviceManager.sessionFor(serial)) {
    if (!session?.audioHeader) return;
    const config = session.audioConfig();
    if (config) this.sendJson(client, { type: 'audio-config', serial, ...config });
  }

  _sendVideoBootstrap(client, serial, session = this.deviceManager.sessionFor(serial)) {
    if (!session) return;
    if (session.header) {
      this.sendJson(client, {
        type: 'video-config',
        serial,
        codec: session.header.codec,
        width: session.header.width,
        height: session.header.height,
      });
    }
    const config = session.cachedKeyframeConfig || session.cachedConfig;
    if (config) {
      client.needsKeyframe = true;
      this._sendVideoPacket(client, serial, config);
    }
    if (session.cachedKeyframe) {
      client.needsKeyframe = true;
      this._sendVideoPacket(client, serial, session.cachedKeyframe);
      return;
    }
    if (session.state === 'streaming') {
      client.needsKeyframe = true;
      const sent = session.requestKeyframe(true);
      this.log(`[ws] keyframe request ${serial}: ${sent ? 'sent' : 'unavailable'}`);
    }
  }

  unsubscribe(client, serial) {
    if (!client.subscriptions.has(serial)) return;
    client.subscriptions.delete(serial);
    this.deviceManager.unsubscribe(client, serial);
    this.sendJson(client, { type: 'unsubscribed', serial });
  }

  _broadcastVideo(serial, packet) {
    if (this.clients.size === 0) return;
    let encoded = null;
    for (const client of this.clients.values()) {
      if (!client.subscriptions.has(serial)) continue;
      if (!encoded) encoded = encodeVideoMessage(serial, packet);
      this._sendVideoPacket(client, serial, packet, encoded);
    }
  }

  _broadcastAudio(serial, packet) {
    if (this.clients.size === 0) return;
    let encoded = null;
    for (const client of this.clients.values()) {
      if (!client.subscriptions.has(serial)) continue;
      const { ws } = client;
      if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > SLOW_CLIENT_BYTES) continue;
      if (!encoded) encoded = encodeAudioMessage(serial, packet);
      try {
        ws.send(encoded);
      } catch {
        // The close handler will clean up a dead socket.
      }
    }
  }

  _sendVideoPacket(client, serial, packet, encoded = null) {
    const { ws } = client;
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > SLOW_CLIENT_BYTES) {
      client.needsKeyframe = true;
      return;
    }
    if (client.needsKeyframe) {
      if (packet.config) {
        // Send SPS/PPS but still wait for the IDR.
      } else if (packet.key) {
        client.needsKeyframe = false;
      } else {
        return;
      }
    }
    try {
      ws.send(encoded || encodeVideoMessage(serial, packet), { binary: true });
    } catch {
      client.needsKeyframe = true;
    }
  }

  sendJson(client, payload) {
    const { ws } = client;
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore; close handler will clean up.
    }
  }

  sendError(client, message, code = 'ERROR') {
    this.sendJson(client, { type: 'error', code, message });
  }

  broadcastJson(payload) {
    const text = JSON.stringify(payload);
    for (const client of this.clients.values()) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      try {
        client.ws.send(text);
      } catch {
        // Ignore.
      }
    }
  }

  _removeClient(client) {
    if (!this.clients.delete(client.ws)) return;
    for (const serial of client.subscriptions) {
      this.deviceManager.unsubscribe(client, serial);
    }
    client.subscriptions.clear();
  }

  async close() {
    this.closed = true;
    clearInterval(this.heartbeat);
    this.deviceManager.off('device', this._onDevice);
    this.deviceManager.off('health', this._onHealth);
    this.deviceManager.off('video-config', this._onVideoConfig);
    this.deviceManager.off('video-packet', this._onVideoPacket);
    this.deviceManager.off('audio-config', this._onAudioConfig);
    this.deviceManager.off('audio-packet', this._onAudioPacket);
    this.pairingManager.off('state', this._onPairing);
    this.pairingManager.off('warning', this._onPairingWarning);
    const sockets = [];
    for (const { ws } of this.clients.values()) {
      sockets.push(ws);
      try {
        ws.close(1001, 'server shutting down');
      } catch {
        // Ignore.
      }
    }
    const terminate = setTimeout(() => {
      for (const ws of sockets) {
        try {
          ws.terminate();
        } catch {
          // Ignore.
        }
      }
    }, 500);
    terminate.unref?.();
    await new Promise((resolve) => {
      this.wss.close(() => resolve());
      setTimeout(resolve, 1_500).unref?.();
    });
    clearTimeout(terminate);
  }
}
