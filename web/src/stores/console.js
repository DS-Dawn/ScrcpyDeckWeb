import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import { decodeVideoMessage, wrapControlFrame } from '../lib/control.js';
import { streamManager } from '../lib/stream-manager.js';
import { audioManager, decodeAudioMessage } from '../lib/audio.js';

export const useConsoleStore = defineStore('console', () => {
  const connection = ref('connecting');
  const devices = ref([]);
  const health = ref(null);
  const pairing = ref(null);
  const toasts = ref([]);
  const addOpen = ref(false);
  const selectedSerial = ref(null);
  const latency = ref(null);
  const clock = ref(Date.now());
  const lastError = ref(null);
  // Serial numbers currently waiting for a manual reconnect result. A Set is
  // replaced (not mutated) so Vue templates react to additions/removals.
  const reconnecting = ref(new Set());

  const activeSubs = new Set();
  const pendingSubs = new Set();
  const reconnectTimers = new Map();
  let ws = null;
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  let pingTimer = null;
  let syncTimer = null;
  let clockTimer = null;
  let pingSentAt = 0;
  let toastSeq = 0;

  const onlineCount = computed(() => devices.value.filter((device) => device.online).length);
  const streamingCount = computed(
    () => devices.value.filter((device) => device.session?.state === 'streaming').length,
  );
  const selectedDevice = computed(
    () => devices.value.find((device) => device.serial === selectedSerial.value) || null,
  );
  const pairingActive = computed(() =>
    Boolean(pairing.value?.active && !['error', 'cancelled', 'expired', 'connected'].includes(pairing.value.phase)),
  );
  const pairingRemaining = computed(() => {
    if (!pairing.value?.expiresAt) return null;
    return Math.max(0, pairing.value.expiresAt - clock.value);
  });

  function wsUrl() {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${window.location.host}/ws`;
  }

  function connect() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    clearTimeout(reconnectTimer);
    connection.value = reconnectAttempts > 0 ? 'reconnecting' : 'connecting';
    try {
      ws = new WebSocket(wsUrl());
    } catch (error) {
      lastError.value = error.message;
      scheduleReconnect();
      return;
    }
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      connection.value = 'open';
      reconnectAttempts = 0;
      activeSubs.clear();
      pendingSubs.clear();
      startHeartbeat();
      syncSubscriptions();
    };
    ws.onmessage = (event) => {
      if (typeof event.data === 'string') handleText(event.data);
      else if (event.data instanceof ArrayBuffer) handleBinary(event.data);
    };
    ws.onerror = () => {
      lastError.value = 'WebSocket 连接错误';
    };
    ws.onclose = () => {
      connection.value = 'offline';
      // Do not keep a stale adb/health snapshot from the previous connection:
      // it makes the UI claim "adb not installed" while the server is simply down.
      health.value = null;
      activeSubs.clear();
      pendingSubs.clear();
      clearAllReconnects();
      stopHeartbeat();
      scheduleReconnect();
    };
  }

  function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    const delay = Math.min(10_000, 700 * 2 ** Math.min(reconnectAttempts, 4));
    reconnectAttempts += 1;
    connection.value = 'reconnecting';
    reconnectTimer = setTimeout(connect, delay);
  }

  function startHeartbeat() {
    stopHeartbeat();
    pingTimer = setInterval(() => {
      if (ws?.readyState === WebSocket.OPEN) {
        pingSentAt = Date.now();
        sendJson({ type: 'ping' });
      }
    }, 20_000);
    syncTimer = setInterval(syncSubscriptions, 4_000);
    if (!clockTimer) clockTimer = setInterval(() => (clock.value = Date.now()), 1_000);
  }

  function stopHeartbeat() {
    clearInterval(pingTimer);
    clearInterval(syncTimer);
    pingTimer = null;
    syncTimer = null;
  }

  function sendJson(payload) {
    if (ws?.readyState !== WebSocket.OPEN) {
      lastError.value = 'WebSocket 未连接';
      return false;
    }
    ws.send(JSON.stringify(payload));
    return true;
  }

  function sendControl(serial, payload) {
    if (!payload || ws?.readyState !== WebSocket.OPEN) return false;
    ws.send(wrapControlFrame(serial, payload));
    return true;
  }

  function handleBinary(buffer) {
    const kind = buffer instanceof ArrayBuffer && buffer.byteLength > 0 ? new Uint8Array(buffer)[0] : 0;
    if (kind === 3) {
      try {
        const message = decodeAudioMessage(buffer);
        audioManager.handlePacket(message.serial, message);
      } catch (error) {
        lastError.value = error.message;
      }
      return;
    }
    let message;
    try {
      message = decodeVideoMessage(buffer);
    } catch (error) {
      lastError.value = error.message;
      return;
    }
    streamManager.handlePacket(message.serial, message);
  }

  function handleText(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    switch (message.type) {
      case 'hello':
        applyDevices(message.devices || []);
        health.value = message.health || null;
        if (message.pairing) pairing.value = message.pairing;
        streamManager.setRequestKeyframeHandler((serial) =>
          sendJson({ type: 'request-keyframe', serial }),
        );
        syncSubscriptions();
        break;
      case 'devices':
        applyDevices(message.devices || []);
        break;
      case 'device':
        upsertDevice(message.device);
        break;
      case 'video-config':
        streamManager.configure(message.serial, {
          width: message.width,
          height: message.height,
          codec: message.codec,
        });
        break;
      case 'audio-config':
        audioManager.configure(message.serial, {
          codec: message.codec,
          sampleRate: message.sampleRate,
          channels: message.channels,
          description: message.description,
        });
        break;
      case 'subscribed':
        pendingSubs.delete(message.serial);
        activeSubs.add(message.serial);
        break;
      case 'unsubscribed':
        pendingSubs.delete(message.serial);
        activeSubs.delete(message.serial);
        break;
      case 'pairing': {
        const previous = pairing.value;
        pairing.value = message.pairing;
        if (message.pairing?.phase === 'connected' && previous?.phase !== 'connected') {
          pushToast('success', '设备已连接，正在启动投屏');
          sendJson({ type: 'refresh' });
        }
        if (message.pairing?.phase === 'error' && previous?.phase !== 'error') {
          pushToast('error', message.pairing.error || '配对失败');
        }
        break;
      }
      case 'health':
        health.value = message.health;
        break;
      case 'toast':
        pushToast(message.level || 'info', message.message);
        break;
      case 'device-connected':
        upsertDevice(message.device);
        pushToast('success', `${message.device?.model || message.device?.serial || '设备'} 已连接`);
        break;
      case 'reconnected':
        upsertDevice(message.device);
        clearReconnect(message.serial || message.device?.serial);
        break;
      case 'pong':
        if (pingSentAt) latency.value = Date.now() - pingSentAt;
        break;
      case 'error':
        lastError.value = message.message;
        pendingSubs.clear();
        clearAllReconnects();
        pushToast('error', message.message);
        break;
      default:
        break;
    }
  }

  function applyDevices(list) {
    devices.value = [...list];
    for (const device of list) {
      if (device?.online) clearReconnect(device.serial);
    }
    syncSubscriptions();
  }

  function upsertDevice(device) {
    if (!device?.serial) return;
    const index = devices.value.findIndex((item) => item.serial === device.serial);
    if (index >= 0) {
      const previous = devices.value[index];
      devices.value[index] = device;
      if (previous.session?.state !== 'error' && device.session?.state === 'error') {
        pushToast('error', `${device.model || device.serial}: ${device.session.error || '投屏异常'}`);
      }
    } else {
      devices.value.push(device);
    }
    if (device.online) clearReconnect(device.serial);
    syncSubscriptions();
  }

  function isReconnecting(serial) {
    return reconnecting.value.has(serial);
  }

  function clearReconnect(serial) {
    if (!serial || !reconnecting.value.has(serial)) return;
    const next = new Set(reconnecting.value);
    next.delete(serial);
    reconnecting.value = next;
    const timer = reconnectTimers.get(serial);
    if (timer) clearTimeout(timer);
    reconnectTimers.delete(serial);
  }

  function clearAllReconnects() {
    reconnecting.value = new Set();
    for (const timer of reconnectTimers.values()) clearTimeout(timer);
    reconnectTimers.clear();
  }

  function syncSubscriptions() {
    if (ws?.readyState !== WebSocket.OPEN) return;
    const online = new Set(devices.value.filter((device) => device.online).map((device) => device.serial));
    for (const serial of [...activeSubs]) {
      if (!online.has(serial)) {
        sendJson({ type: 'unsubscribe', serial });
        activeSubs.delete(serial);
        pendingSubs.delete(serial);
      }
    }
    for (const serial of [...pendingSubs]) {
      if (!online.has(serial)) pendingSubs.delete(serial);
    }
    for (const serial of online) {
      if (activeSubs.has(serial) || pendingSubs.has(serial)) continue;
      pendingSubs.add(serial);
      if (!sendJson({ type: 'subscribe', serial })) pendingSubs.delete(serial);
    }
  }

  function refreshDevices() {
    sendJson({ type: 'refresh' });
  }

  function reconnectDevice(serial) {
    if (!serial || isReconnecting(serial)) return;
    const next = new Set(reconnecting.value);
    next.add(serial);
    reconnecting.value = next;
    pushToast('info', '正在重新连接设备…');
    if (!sendJson({ type: 'reconnect', serial })) {
      clearReconnect(serial);
      return;
    }
    // The server can spend up to ~10 s discovering mDNS and waking the
    // transport. Never leave the button spinning forever if no event arrives.
    const timer = setTimeout(() => clearReconnect(serial), 20_000);
    reconnectTimers.set(serial, timer);
  }

  function openAddDevice() {
    addOpen.value = true;
    if (!pairingActive.value) {
      sendJson({ type: 'pair:start' });
    }
  }

  function closeAddDevice({ cancel = true } = {}) {
    addOpen.value = false;
    if (cancel && pairingActive.value) {
      sendJson({ type: 'pair:cancel' });
    }
  }

  function retryPairing() {
    pairing.value = null;
    sendJson({ type: 'pair:start' });
  }

  function cancelPairing() {
    sendJson({ type: 'pair:cancel' });
  }

  function pairManual(payload) {
    sendJson({
      type: 'pair:manual',
      host: payload.host,
      pairingPort: Number(payload.pairingPort),
      password: payload.password,
      connectPort: payload.connectPort ? Number(payload.connectPort) : null,
    });
  }

  function connectManual(host, port) {
    sendJson({ type: 'device:connect', host, port: Number(port) });
  }

  function selectDevice(serial) {
    const device = devices.value.find((item) => item.serial === serial);
    if (!device?.online) return;
    selectedSerial.value = serial;
  }

  function closeControl() {
    selectedSerial.value = null;
  }

  function pushToast(level, message, duration = 4_000) {
    if (!message) return;
    const id = ++toastSeq;
    toasts.value.push({ id, level, message });
    setTimeout(() => {
      toasts.value = toasts.value.filter((toast) => toast.id !== id);
    }, duration);
  }

  function dismissToast(id) {
    toasts.value = toasts.value.filter((toast) => toast.id !== id);
  }

  clockTimer = setInterval(() => (clock.value = Date.now()), 1_000);
  clockTimer.unref?.();

  return {
    connection,
    devices,
    health,
    pairing,
    toasts,
    addOpen,
    selectedSerial,
    selectedDevice,
    latency,
    lastError,
    reconnecting,
    isReconnecting,
    onlineCount,
    streamingCount,
    pairingActive,
    pairingRemaining,
    connect,
    sendJson,
    sendControl,
    refreshDevices,
    reconnectDevice,
    openAddDevice,
    closeAddDevice,
    retryPairing,
    cancelPairing,
    pairManual,
    connectManual,
    selectDevice,
    closeControl,
    pushToast,
    dismissToast,
  };
});
