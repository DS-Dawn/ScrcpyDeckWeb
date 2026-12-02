<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import {
  AlertTriangle,
  Check,
  ChevronRight,
  KeyRound,
  Link2,
  LoaderCircle,
  RefreshCw,
  ScanLine,
  ShieldCheck,
  Smartphone,
  Wifi,
  WifiOff,
  X,
} from '@lucide/vue';
import { useConsoleStore } from '../stores/console.js';

const store = useConsoleStore();
const manualOpen = ref(false);
const manualTab = ref('pair');
const submitting = ref(false);
const manualError = ref(null);
const autoCloseTimer = ref(null);

const form = reactive({
  host: '',
  pairingPort: '',
  password: '',
  connectPort: '',
  directPort: '',
});

const pairing = computed(() => store.pairing);
const phase = computed(() => pairing.value?.phase || 'preparing');
const qrDataUrl = computed(() => pairing.value?.qrDataUrl || null);
const terminal = computed(() => ['error', 'expired', 'cancelled'].includes(phase.value));
const connected = computed(() => phase.value === 'connected');
const busy = computed(() =>
  ['preparing', 'waiting', 'pairing', 'paired', 'connecting'].includes(phase.value),
);

const phaseMeta = computed(() => {
  switch (phase.value) {
    case 'preparing':
      return { tone: 'wait', title: '准备配对', copy: '正在启动局域网发现服务…' };
    case 'waiting':
      return {
        tone: 'wait',
        title: '等待扫码',
        copy: '在手机「无线调试 → 使用二维码配对设备」页面内扫描',
      };
    case 'pairing':
      return { tone: 'wait', title: '正在配对', copy: pairing.value?.message || '正在交换配对密钥…' };
    case 'paired':
      return { tone: 'wait', title: '配对成功', copy: '正在等待无线调试连接端口…' };
    case 'connecting':
      return { tone: 'wait', title: '正在连接', copy: pairing.value?.message || '正在通过局域网连接设备…' };
    case 'connected':
      return { tone: 'success', title: '连接成功', copy: '设备已加入控制台，正在启动投屏' };
    case 'expired':
      return { tone: 'error', title: '二维码已过期', copy: '请重新生成二维码后再扫描' };
    case 'error':
      return { tone: 'error', title: '配对未完成', copy: pairing.value?.error || '请重试，或使用手动连接' };
    case 'cancelled':
      return { tone: 'muted', title: '已取消', copy: '可以重新开始配对' };
    default:
      return { tone: 'wait', title: '准备配对', copy: '正在生成二维码…' };
  }
});

const remainingText = computed(() => {
  const ms = store.pairingRemaining;
  if (ms === null || ms === undefined) return null;
  const seconds = Math.ceil(ms / 1000);
  const mm = String(Math.floor(seconds / 60)).padStart(2, '0');
  const ss = String(seconds % 60).padStart(2, '0');
  return `${mm}:${ss}`;
});

const adbMissing = computed(
  () =>
    store.connection === 'open' &&
    store.health &&
    !store.health.adb?.available,
);

watch(
  () => phase.value,
  (next, previous) => {
    if (next === 'connected' && previous !== 'connected') {
      clearTimeout(autoCloseTimer.value);
      autoCloseTimer.value = setTimeout(() => {
        store.closeAddDevice({ cancel: false });
      }, 2_400);
    }
    if (['error', 'connected', 'expired', 'cancelled'].includes(next)) {
      submitting.value = false;
    }
  },
);

function close() {
  clearTimeout(autoCloseTimer.value);
  store.closeAddDevice();
}

function retry() {
  manualError.value = null;
  submitting.value = false;
  store.retryPairing();
}

function toggleManual() {
  manualOpen.value = !manualOpen.value;
}

function submitManualPair() {
  manualError.value = null;
  if (!form.host.trim()) {
    manualError.value = '请输入手机 IP 地址';
    return;
  }
  if (!form.pairingPort || !form.password) {
    manualError.value = '请填写配对端口和配对码';
    return;
  }
  submitting.value = true;
  store.pairManual({
    host: form.host.trim(),
    pairingPort: form.pairingPort,
    password: form.password,
    connectPort: form.connectPort || null,
  });
  setTimeout(() => {
    submitting.value = false;
  }, 60_000);
}

function submitDirectConnect() {
  manualError.value = null;
  if (!form.host.trim() || !form.directPort) {
    manualError.value = '请输入 IP 地址和无线调试连接端口';
    return;
  }
  store.connectManual(form.host.trim(), form.directPort);
  store.pushToast('info', '正在尝试直接连接设备…');
  setTimeout(() => store.closeAddDevice({ cancel: false }), 900);
}

function onKeydown(event) {
  if (event.key === 'Escape') close();
}

function onBackdrop(event) {
  if (event.target === event.currentTarget) close();
}

onMounted(() => {
  document.body.classList.add('modal-open');
  window.addEventListener('keydown', onKeydown);
});

onBeforeUnmount(() => {
  document.body.classList.remove('modal-open');
  window.removeEventListener('keydown', onKeydown);
  clearTimeout(autoCloseTimer.value);
});
</script>

<template>
  <Teleport to="body">
    <div class="modal-backdrop" @mousedown="onBackdrop">
      <section class="add-modal" role="dialog" aria-modal="true" aria-labelledby="add-title">
        <button class="modal-close" aria-label="关闭" @click="close"><X :size="18" /></button>

        <header class="modal-head">
          <div class="eyebrow"><Wifi :size="14" /> WIRELESS PAIRING</div>
          <h2 id="add-title">扫码添加设备</h2>
          <p>无需数据线。手机与电脑处于同一局域网，扫描一次即可完成配对。</p>
        </header>

        <div class="add-grid">
          <div class="qr-column">
            <div class="qr-shell" :class="{ connected }">
              <img v-if="qrDataUrl" :src="qrDataUrl" alt="Android 无线调试配对二维码" />
              <div v-else class="qr-loading">
                <LoaderCircle :size="34" />
                <span>生成二维码…</span>
              </div>
              <span class="qr-corner tl"></span>
              <span class="qr-corner tr"></span>
              <span class="qr-corner bl"></span>
              <span class="qr-corner br"></span>
              <div v-if="connected" class="qr-success">
                <span class="success-check"><Check :size="28" /></span>
                配对成功
              </div>
            </div>

            <div class="phase-card" :class="phaseMeta.tone">
              <span class="phase-icon">
                <Check v-if="phaseMeta.tone === 'success'" :size="18" />
                <AlertTriangle v-else-if="phaseMeta.tone === 'error'" :size="18" />
                <LoaderCircle v-else-if="busy" :size="18" class="spin" />
                <WifiOff v-else :size="18" />
              </span>
              <div class="phase-copy">
                <b>{{ phaseMeta.title }}</b>
                <p>{{ phaseMeta.copy }}</p>
              </div>
              <span v-if="remainingText && (phase === 'waiting' || phase === 'pairing')" class="countdown">
                {{ remainingText }}
              </span>
            </div>

            <div class="qr-foot">
              <span v-if="pairing?.serviceName" class="service-name">
                配对服务 <code>{{ pairing.serviceName }}</code>
              </span>
              <button v-if="terminal" class="ghost-button compact" @click="retry">
                <RefreshCw :size="14" />
                重新生成
              </button>
            </div>
          </div>

          <div class="instructions">
            <div v-if="adbMissing" class="inline-warning">
              <AlertTriangle :size="16" />
              <div>
                <b>adb 当前不可用</b>
                <p>请先安装 platform-tools，并确认终端执行 <code>adb version</code> 成功。</p>
              </div>
            </div>

            <div class="step-list">
              <div class="step" :class="{ current: phase === 'preparing' || phase === 'waiting' }">
                <span class="step-index">01</span>
                <div>
                  <b>打开无线调试</b>
                  <p>设置 → 开发者选项 → 无线调试，打开开关并保持页面开启。</p>
                </div>
                <Smartphone :size="17" />
              </div>
              <div class="step" :class="{ current: phase === 'pairing' }">
                <span class="step-index">02</span>
                <div>
                  <b>选择二维码配对</b>
                  <p>点按「使用二维码配对设备」，用该页面内的扫码器扫描左侧二维码。不要用系统相机，也不要切出设置页面。</p>
                </div>
                <ScanLine :size="17" />
              </div>
              <div class="step" :class="{ current: ['paired', 'connecting', 'connected'].includes(phase) }">
                <span class="step-index">03</span>
                <div>
                  <b>自动连接并投屏</b>
                  <p>配对完成后会自动发现连接端口，设备将出现在控制台并开始投屏。</p>
                </div>
                <Wifi :size="17" />
              </div>
            </div>

            <div class="network-note">
              <ShieldCheck :size="16" />
              <p>mDNS 不跨子网；VPN、AP 隔离或访客 Wi-Fi 可能导致无法自动发现。</p>
            </div>

            <button class="manual-toggle" @click="toggleManual">
              <KeyRound :size="15" />
              无法扫码？使用 IP 手动连接
              <ChevronRight :size="15" :class="{ rotated: manualOpen }" />
            </button>

            <div v-if="manualOpen" class="manual-panel">
              <div class="manual-tabs">
                <button :class="{ active: manualTab === 'pair' }" @click="manualTab = 'pair'">配对码模式</button>
                <button :class="{ active: manualTab === 'connect' }" @click="manualTab = 'connect'">已配对，直接连接</button>
              </div>

              <form v-if="manualTab === 'pair'" class="manual-form" @submit.prevent="submitManualPair">
                <label class="field span-2">
                  <span>手机 IP</span>
                  <input v-model="form.host" placeholder="192.168.1.42" autocomplete="off" />
                </label>
                <label class="field">
                  <span>配对端口 <em>配对码弹窗里</em></span>
                  <input v-model="form.pairingPort" inputmode="numeric" placeholder="如 37123" />
                </label>
                <label class="field">
                  <span>配对码</span>
                  <input v-model="form.password" inputmode="numeric" placeholder="6 位数字" />
                </label>
                <label class="field span-2">
                  <span>连接端口 <em>可选，留空自动识别</em></span>
                  <input v-model="form.connectPort" inputmode="numeric" placeholder="留空即可" />
                </label>
                <p class="form-hint span-2">
                  只需填写配对端口和配对码。配对成功后会自动通过 mDNS 查找无线调试的连接端口；
                  自动识别失败时，再填主页显示的端口。
                </p>
                <p v-if="manualError" class="form-error span-2">{{ manualError }}</p>
                <button class="primary-button span-2" type="submit" :disabled="submitting">
                  <LoaderCircle v-if="submitting" :size="16" class="spin" />
                  <Link2 v-else :size="16" />
                  {{ submitting ? '正在配对…' : '开始配对' }}
                </button>
              </form>

              <form v-else class="manual-form" @submit.prevent="submitDirectConnect">
                <label class="field">
                  <span>手机 IP</span>
                  <input v-model="form.host" placeholder="192.168.1.42" autocomplete="off" />
                </label>
                <label class="field">
                  <span>连接端口</span>
                  <input v-model="form.directPort" inputmode="numeric" placeholder="如 40551" />
                </label>
                <p class="form-hint span-2">
                  适用于已在手机无线调试中完成过配对的设备，直接执行 <code>adb connect</code>。
                </p>
                <p v-if="manualError" class="form-error span-2">{{ manualError }}</p>
                <button class="primary-button span-2" type="submit">
                  <Link2 :size="16" />
                  直接连接
                </button>
              </form>
            </div>
          </div>
        </div>

        <footer class="modal-foot">
          <span><span class="footer-dot"></span> 二维码每 2 分钟刷新一次，配对码仅保存在本机内存</span>
          <button class="ghost-button" @click="close">{{ connected ? '完成' : '取消' }}</button>
        </footer>
      </section>
    </div>
  </Teleport>
</template>
