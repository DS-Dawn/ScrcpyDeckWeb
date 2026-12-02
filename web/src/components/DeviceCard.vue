<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  ArrowUpRight,
  CircleAlert,
  LoaderCircle,
  MonitorOff,
  RotateCcw,
  Signal,
  Smartphone,
  Usb,
  Wifi,
  WifiOff,
} from '@lucide/vue';
import { streamManager } from '../lib/stream-manager.js';
import { useConsoleStore } from '../stores/console.js';

const props = defineProps({
  device: { type: Object, required: true },
});
const emit = defineEmits(['open']);
const store = useConsoleStore();
const canvasRef = ref(null);

const stats = computed(() => streamManager.stats[props.device.serial] || null);
const hasFrame = computed(() => Boolean(stats.value?.lastFrameAt));
const isOnline = computed(() => props.device.online);
const isStreaming = computed(() => props.device.session?.state === 'streaming');
const reconnecting = computed(() => store.isReconnecting(props.device.serial));

const statusInfo = computed(() => {
  const device = props.device;
  if (!device.online) {
    if (device.adbState === 'unauthorized') return { label: '未授权', tone: 'warn' };
    if (device.adbState === 'offline') return { label: '离线', tone: 'offline' };
    return { label: '未连接', tone: 'offline' };
  }
  if (device.session?.error) return { label: '异常', tone: 'error' };
  switch (device.session?.state) {
    case 'starting':
      return { label: '连接中', tone: 'warn' };
    case 'streaming':
      return { label: '投屏中', tone: 'online' };
    case 'error':
      return { label: '异常', tone: 'error' };
    case 'stopped':
      return { label: '已停止', tone: 'warn' };
    default:
      return { label: '在线', tone: 'idle' };
  }
});

const overlayText = computed(() => {
  if (!props.device.online) {
    if (props.device.adbState === 'unauthorized') return '请在手机上允许 USB 调试';
    if (reconnecting.value) return '正在唤醒无线调试并重新连接…';
    if (props.device.connection === 'wifi') {
      return '锁屏后无线调试可能被系统休眠。解锁手机后点“重新连接”。';
    }
    return '设备已离线，请检查数据线后重新连接。';
  }
  if (props.device.session?.error) return props.device.session.error;
  if (props.device.session?.state === 'starting') return '正在启动 scrcpy-server…';
  if (stats.value?.error) return stats.value.error;
  if (props.device.session?.state === 'streaming') return '等待第一帧画面…';
  return '准备投屏会话…';
});

const modelName = computed(() => props.device.model || props.device.serial);
const connectionLabel = computed(() => {
  if (props.device.connection === 'wifi') return 'Wi-Fi';
  if (props.device.connection === 'emulator') return '模拟器';
  return 'USB';
});
const connectionIcon = computed(() => {
  if (props.device.connection === 'wifi') return Wifi;
  if (props.device.connection === 'emulator') return Smartphone;
  return Usb;
});
const resolution = computed(() => {
  const width = stats.value?.width || props.device.session?.width;
  const height = stats.value?.height || props.device.session?.height;
  return width && height ? `${width}×${height}` : '—';
});
const shortSerial = computed(() => {
  const serial = props.device.serial;
  return serial.length > 34 ? `${serial.slice(0, 31)}…` : serial;
});
const lastSeen = computed(() => {
  if (!props.device.lastSeen) return null;
  const seconds = Math.max(0, Math.round((Date.now() - props.device.lastSeen) / 1000));
  if (seconds < 60) return `${seconds} 秒前`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  return `${Math.round(minutes / 60)} 小时前`;
});

function attach() {
  if (canvasRef.value) streamManager.attach(props.device.serial, canvasRef.value);
}
function detach() {
  if (canvasRef.value) streamManager.detach(props.device.serial, canvasRef.value);
}
function open() {
  if (!isOnline.value) return;
  emit('open');
}
function reconnect(event) {
  event.stopPropagation();
  store.reconnectDevice(props.device.serial);
}

onMounted(attach);
onBeforeUnmount(detach);
</script>

<template>
  <article
    class="device-card"
    :class="[`tone-${statusInfo.tone}`, { offline: !isOnline, streaming: isStreaming }]"
    role="button"
    tabindex="0"
    :aria-disabled="!isOnline"
    @click="open"
    @keydown.enter="open"
    @keydown.space.prevent="open"
  >
    <header class="card-head">
      <div class="device-identity">
        <span class="device-glyph" :class="statusInfo.tone">
          <Signal v-if="isStreaming" :size="15" />
          <Smartphone v-else :size="15" />
        </span>
        <div>
          <h3>{{ modelName }}</h3>
          <p class="serial" :title="device.serial">{{ shortSerial }}</p>
        </div>
      </div>
      <div class="status-badge" :class="statusInfo.tone">
        <span class="status-dot"></span>
        {{ statusInfo.label }}
      </div>
    </header>

    <div class="screen-well">
      <canvas ref="canvasRef" class="device-canvas" aria-label="设备实时画面"></canvas>

      <div v-if="!hasFrame || !isOnline" class="screen-placeholder">
        <div v-if="!isOnline" class="placeholder-icon">
          <WifiOff :size="28" />
        </div>
        <div v-else-if="device.session?.error || stats?.error" class="placeholder-icon error">
          <MonitorOff :size="28" />
        </div>
        <div v-else class="loader-ring">
          <LoaderCircle :size="28" />
        </div>
        <p class="placeholder-title">
          {{ isOnline ? (device.session?.error ? '投屏异常' : '正在建立连接') : '设备离线' }}
        </p>
        <p class="placeholder-copy">{{ overlayText }}</p>
        <button
          v-if="!isOnline || device.session?.error || stats?.error"
          class="small-action"
          :disabled="reconnecting"
          @click.stop="reconnect"
        >
          <LoaderCircle v-if="reconnecting" :size="13" class="spin" />
          <RotateCcw v-else :size="13" />
          {{ reconnecting ? '正在重连…' : '重新连接' }}
        </button>
      </div>

      <div v-if="hasFrame" class="screen-hud">
        <span class="hud-chip"><span class="live-dot"></span> LIVE</span>
        <span class="hud-chip mono">{{ stats?.fps || 0 }} FPS</span>
      </div>

      <div v-if="hasFrame && isOnline" class="screen-hover">
        <span>进入控制 <ArrowUpRight :size="15" /></span>
      </div>

      <div v-if="!isOnline" class="offline-hatch" aria-hidden="true"></div>
    </div>

    <footer class="card-foot">
      <div class="meta-row">
        <span class="meta-chip">
          <component :is="connectionIcon" :size="12" />
          {{ connectionLabel }}
        </span>
        <span v-if="device.android" class="meta-chip">Android {{ device.android }}</span>
        <span class="meta-chip mono" :title="resolution">{{ resolution }}</span>
      </div>
      <div class="card-foot-right">
        <span v-if="lastSeen && !isOnline" class="last-seen">{{ lastSeen }}</span>
        <span v-else-if="device.session?.error" class="error-mark"><CircleAlert :size="13" /></span>
        <button
          v-if="!isOnline || device.session?.error || device.session?.state === 'error'"
          class="reconnect-button"
          :disabled="reconnecting"
          :title="reconnecting ? '正在重新连接…' : '重新连接'"
          @click.stop="reconnect"
        >
          <LoaderCircle v-if="reconnecting" :size="14" class="spin" />
          <RotateCcw v-else :size="14" />
        </button>
        <ArrowUpRight v-else class="card-arrow" :size="16" />
      </div>
    </footer>
  </article>
</template>
