<script setup>
import { computed, onMounted, ref } from 'vue';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Check,
  MonitorSmartphone,
  Plus,
  RefreshCw,
  ScanQrCode,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Wifi,
  WifiOff,
  X,
  Zap,
} from '@lucide/vue';
import { useConsoleStore } from './stores/console.js';
import DeviceCard from './components/DeviceCard.vue';
import AddDeviceModal from './components/AddDeviceModal.vue';
import ControlView from './components/ControlView.vue';
import { HAS_WEBCODECS, streamManager } from './lib/stream-manager.js';

const store = useConsoleStore();
const filter = ref('all');

if (import.meta.env.DEV || new URLSearchParams(window.location.search).has('debug')) {
  window.__scrcpyDebug = { store, streamManager };
}

onMounted(() => {
  store.connect();
});

const sortedDevices = computed(() => {
  const list = [...store.devices];
  list.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return (a.model || a.serial).localeCompare(b.model || b.serial, 'zh-CN');
  });
  return list;
});

const filteredDevices = computed(() => {
  if (filter.value === 'online') return sortedDevices.value.filter((device) => device.online);
  if (filter.value === 'streaming') {
    return sortedDevices.value.filter((device) => device.session?.state === 'streaming');
  }
  return sortedDevices.value;
});

const connectionInfo = computed(() => {
  switch (store.connection) {
    case 'open':
      return { label: '实时连接', tone: 'online' };
    case 'reconnecting':
      return { label: '正在重连', tone: 'warn' };
    case 'connecting':
      return { label: '建立连接', tone: 'warn' };
    default:
      return { label: '连接断开', tone: 'offline' };
  }
});

const adbMissing = computed(
  () => store.health && !store.health.adb?.available && store.connection === 'open',
);
const adbRuntimeLabel = computed(() => {
  if (!store.health?.adb) return '检测 adb 中…';
  return store.health.adb.available ? store.health.adb.version : 'ADB 不可用';
});

const jarMissing = computed(() => store.health && store.health.scrcpy && !store.health.scrcpy.jarPresent);
const showEmpty = computed(() => sortedDevices.value.length === 0);
const filterTabs = computed(() => [
  { id: 'all', label: '全部', count: store.devices.length },
  { id: 'online', label: '在线', count: store.onlineCount },
  { id: 'streaming', label: '投屏中', count: store.streamingCount },
]);
</script>

<template>
  <div class="app-shell">
    <div class="ambient ambient-a"></div>
    <div class="ambient ambient-b"></div>
    <div class="grid-overlay" aria-hidden="true"></div>

    <header class="topbar">
      <div class="brand">
        <div class="brand-mark">
          <MonitorSmartphone :size="22" :stroke-width="1.8" />
          <span class="brand-spark"></span>
        </div>
        <div class="brand-type">
          <div class="brand-line"><b>SCRCPY</b><span>DECK</span></div>
          <small>局域网多设备控制台</small>
        </div>
      </div>

      <div class="topbar-center">
        <div class="connection-pill" :class="connectionInfo.tone">
          <span class="pulse-dot"></span>
          {{ connectionInfo.label }}
        </div>
        <div v-if="store.latency !== null" class="latency-pill">
          <Activity :size="13" />
          {{ store.latency }} ms
        </div>
      </div>

      <div class="topbar-actions">
        <button class="icon-button" title="刷新设备" aria-label="刷新设备" @click="store.refreshDevices()">
          <RefreshCw :size="18" />
        </button>
        <button class="primary-button" @click="store.openAddDevice()">
          <Plus :size="18" :stroke-width="2.2" />
          添加设备
        </button>
      </div>
    </header>

    <main class="page">
      <section class="hero" :class="{ compact: sortedDevices.length }">
        <div class="hero-copy">
          <div class="eyebrow"><Sparkles :size="14" /> WIRELESS DEBUG CONSOLE</div>
          <h1>所有设备，<br /><span>一屏掌控。</span></h1>
          <p>通过局域网扫描、配对并实时控制多台 Android 设备。视频流由 scrcpy-server 直出，不转码，不绕云。</p>
        </div>
        <div class="hero-side">
          <div class="metric-card">
            <div class="metric-icon green"><Smartphone :size="17" /></div>
            <div>
              <strong>{{ String(store.onlineCount).padStart(2, '0') }}</strong>
              <span>在线设备</span>
            </div>
          </div>
          <div class="metric-card">
            <div class="metric-icon blue"><Zap :size="17" /></div>
            <div>
              <strong>{{ String(store.streamingCount).padStart(2, '0') }}</strong>
              <span>正在投屏</span>
            </div>
          </div>
          <div class="metric-card wide">
            <div class="metric-icon dim"><ShieldCheck :size="17" /></div>
            <div>
              <strong class="small-value">{{ adbRuntimeLabel }}</strong>
              <span>ADB 运行时</span>
            </div>
          </div>
        </div>
      </section>

      <div v-if="adbMissing || jarMissing || !HAS_WEBCODECS" class="notice-stack">
        <div v-if="adbMissing" class="notice notice-amber">
          <AlertTriangle :size="18" />
          <div>
            <b>未检测到 adb</b>
            <span>安装 Android platform-tools 并把 adb 加入 PATH，或设置 ADB_PATH 后重启服务。</span>
          </div>
        </div>
        <div v-if="jarMissing" class="notice notice-red">
          <AlertTriangle :size="18" />
          <div>
            <b>缺少 scrcpy-server.jar</b>
            <span>运行 <code>npm run fetch-server</code> 下载对应版本，或按 README 放置到 server/bin。</span>
          </div>
        </div>
        <div v-if="!HAS_WEBCODECS" class="notice notice-red">
          <AlertTriangle :size="18" />
          <div>
            <b>浏览器不支持 WebCodecs</b>
            <span>首版视频解码基于 WebCodecs，请使用最新版 Chrome 或 Edge 打开本页面。</span>
          </div>
        </div>
      </div>

      <section class="device-section">
        <div class="section-head">
          <div>
            <div class="section-kicker">DEVICES / {{ String(store.devices.length).padStart(2, '0') }}</div>
            <h2>设备矩阵</h2>
          </div>
          <div class="filter-tabs" role="tablist" aria-label="设备筛选">
            <button
              v-for="tab in filterTabs"
              :key="tab.id"
              class="filter-tab"
              :class="{ active: filter === tab.id }"
              role="tab"
              :aria-selected="filter === tab.id"
              @click="filter = tab.id"
            >
              {{ tab.label }} <span>{{ tab.count }}</span>
            </button>
          </div>
        </div>

        <div v-if="filteredDevices.length" class="device-grid">
          <DeviceCard
            v-for="device in filteredDevices"
            :key="device.serial"
            :device="device"
            @open="store.selectDevice(device.serial)"
          />
        </div>

        <div v-else-if="showEmpty" class="empty-state">
          <div class="empty-visual">
            <div class="empty-phone">
              <div class="empty-phone-screen">
                <ScanQrCode :size="52" :stroke-width="1.1" />
                <span class="scan-line"></span>
              </div>
              <div class="empty-phone-speaker"></div>
            </div>
            <div class="empty-orbit orbit-one"></div>
            <div class="empty-orbit orbit-two"></div>
          </div>
          <div class="empty-copy">
            <div class="eyebrow"><Wifi :size="14" /> 从一次扫码开始</div>
            <h2>还没有连接任何设备</h2>
            <p>打开手机的无线调试，扫描二维码即可完成配对。首次配对后，同一网络下会自动恢复连接。</p>
            <div class="empty-steps">
              <div><span>01</span> 开启开发者选项与无线调试</div>
              <div><span>02</span> 点击「添加设备」生成二维码</div>
              <div><span>03</span> 手机扫码，画面即刻出现</div>
            </div>
            <button class="primary-button large" @click="store.openAddDevice()">
              <ScanQrCode :size="19" />
              扫码添加第一台设备
              <ArrowUpRight :size="17" />
            </button>
          </div>
        </div>

        <div v-else class="empty-filter">
          <WifiOff :size="24" />
          <p>当前筛选下没有设备</p>
          <button class="ghost-button" @click="filter = 'all'">查看全部设备</button>
        </div>
      </section>
    </main>

    <footer class="footer">
      <div class="footer-left">
        <span class="footer-dot"></span>
        scrcpy-server {{ store.health?.scrcpy?.version || '3.3.4' }}
        <span class="footer-sep">/</span>
        H.264 Annex-B
        <span class="footer-sep">/</span>
        WebSocket 直连
      </div>
      <div class="footer-right">
        <ShieldCheck :size="13" />
        控制流量仅在本机与设备之间传输
      </div>
    </footer>

    <AddDeviceModal v-if="store.addOpen" />
    <ControlView v-if="store.selectedDevice" :device="store.selectedDevice" />

    <div class="toast-stack" aria-live="polite">
      <TransitionGroup name="toast">
        <div
          v-for="toast in store.toasts"
          :key="toast.id"
          class="toast"
          :class="toast.level"
        >
          <span class="toast-icon">
            <Check v-if="toast.level === 'success'" :size="15" />
            <AlertTriangle v-else-if="toast.level === 'error'" :size="15" />
            <Activity v-else :size="15" />
          </span>
          <span>{{ toast.message }}</span>
          <button class="toast-close" @click="store.dismissToast(toast.id)"><X :size="13" /></button>
        </div>
      </TransitionGroup>
    </div>
  </div>
</template>
