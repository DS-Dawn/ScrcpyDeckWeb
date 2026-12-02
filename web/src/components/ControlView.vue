<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import {
  ArrowLeft,
  Bell,
  House,
  Keyboard,
  LoaderCircle,
  Maximize2,
  Minimize2,
  MousePointer2,
  Power,
  RotateCcw,
  RotateCw,
  SquareStack,
  Volume1,
  Volume2,
  VolumeX,
  Wifi,
  X,
} from '@lucide/vue';
import { useConsoleStore } from '../stores/console.js';
import { streamManager } from '../lib/stream-manager.js';
import { audioManager, audioState } from '../lib/audio.js';
import {
  AndroidAction,
  AndroidKey,
  ControlType,
  encodeKeycode,
  encodeScroll,
  encodeSimple,
  encodeText,
  encodeTouch,
  isTextInputEvent,
  keycodeFromEvent,
  metaStateFromEvent,
} from '../lib/control.js';

const props = defineProps({
  device: { type: Object, required: true },
});
const store = useConsoleStore();
const overlayRef = ref(null);
const canvasRef = ref(null);
const immersive = ref(false);
const viewport = reactive({
  width: window.innerWidth,
  height: window.innerHeight,
});
const pointer = reactive({
  activeId: null,
  down: false,
  x: 0,
  y: 0,
});
const pressedKeys = new Map();

let moveFrame = 0;
let pendingMove = null;
let stopAudioWatch = null;

const stats = computed(() => streamManager.stats[props.device.serial] || null);
const sessionState = computed(() => props.device.session?.state || 'idle');
const canControl = computed(() => props.device.online && sessionState.value === 'streaming');
const hasFrame = computed(() => Boolean(stats.value?.lastFrameAt));
const reconnecting = computed(() => store.isReconnecting(props.device.serial));

const screenWidth = computed(
  () => stats.value?.width || props.device.session?.width || 1080,
);
const screenHeight = computed(
  () => stats.value?.height || props.device.session?.height || 1920,
);
const aspectRatio = computed(() => screenWidth.value / screenHeight.value);

const phoneStyle = computed(() => {
  const compact = viewport.width < 860;
  const horizontalPadding = compact ? 24 : 240;
  const verticalPadding = compact ? 150 : 150;
  const maxWidth = Math.max(220, viewport.width - horizontalPadding);
  const maxHeight = Math.max(300, viewport.height - verticalPadding);
  let width = maxWidth;
  let height = width / aspectRatio.value;
  if (height > maxHeight) {
    height = maxHeight;
    width = height * aspectRatio.value;
  }
  return {
    width: `${Math.round(width)}px`,
    height: `${Math.round(height)}px`,
  };
});

// Cinema mode: fit the video to the largest rectangle that still preserves
// the phone's aspect ratio. The wrapper (not the canvas) is letterboxed, so
// pointer coordinates continue to map exactly onto the video area.
const cinemaStyle = computed(() => {
  const vw = Math.max(1, viewport.width);
  const vh = Math.max(1, viewport.height);
  let width = vw;
  let height = width / aspectRatio.value;
  if (height > vh) {
    height = vh;
    width = height * aspectRatio.value;
  }
  return {
    width: `${Math.max(1, Math.floor(width))}px`,
    height: `${Math.max(1, Math.floor(height))}px`,
  };
});

const sessionBadge = computed(() => {
  if (!props.device.online) return { label: '离线', tone: 'error' };
  if (props.device.session?.error) return { label: '投屏异常', tone: 'error' };
  switch (sessionState.value) {
    case 'streaming':
      return { label: '控制中', tone: 'online' };
    case 'starting':
      return { label: '启动中', tone: 'warn' };
    case 'error':
      return { label: '投屏异常', tone: 'error' };
    case 'stopped':
      return { label: '已停止', tone: 'warn' };
    default:
      return { label: '连接中', tone: 'warn' };
  }
});

const resolutionLabel = computed(() => `${screenWidth.value} × ${screenHeight.value}`);
const connectionLabel = computed(() =>
  props.device.connection === 'wifi' ? 'Wi-Fi' : props.device.connection === 'emulator' ? '模拟器' : 'USB',
);
const placeholder = computed(() => {
  if (!props.device.online) {
    if (reconnecting.value) return '正在唤醒无线调试并重新连接…';
    return props.device.connection === 'wifi'
      ? '锁屏后无线调试可能被系统休眠。请解锁手机，确认无线调试仍开启，然后点“重新连接”。'
      : '设备已离线，请检查数据线后点“重新连接”。';
  }
  if (props.device.session?.error) return props.device.session.error;
  if (stats.value?.error) return stats.value.error;
  if (sessionState.value === 'starting') return '正在启动视频会话，请稍候…';
  if (hasFrame.value) return '';
  return '等待视频关键帧…';
});

function sendControl(payload) {
  if (!canControl.value) return false;
  return store.sendControl(props.device.serial, payload);
}

async function toggleAudioMute() {
  if (!audioState.supported) {
    store.pushToast('warn', audioState.error || '当前浏览器不支持音频播放');
    return;
  }
  await audioManager.resume();
  audioManager.toggleMute();
}

function resumeAudio() {
  audioManager.resume();
}

function screenPoint(event) {
  const canvas = canvasRef.value;
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return null;
  const x = ((event.clientX - rect.left) / rect.width) * screenWidth.value;
  const y = ((event.clientY - rect.top) / rect.height) * screenHeight.value;
  return {
    x: Math.max(0, Math.min(screenWidth.value - 1, x)),
    y: Math.max(0, Math.min(screenHeight.value - 1, y)),
  };
}

function touchMessage(action, point = { x: pointer.x, y: pointer.y }) {
  return encodeTouch({
    action,
    x: point.x,
    y: point.y,
    screenWidth: screenWidth.value,
    screenHeight: screenHeight.value,
    pointerId: 0,
    pressure: action === AndroidAction.UP || action === AndroidAction.CANCEL ? 0 : 1,
    actionButton: 0,
    buttons: 0,
  });
}

function flushMove() {
  moveFrame = 0;
  if (!pendingMove || !pointer.down) return;
  sendControl(touchMessage(AndroidAction.MOVE, pendingMove));
  pendingMove = null;
}

function queueMove(point) {
  pendingMove = point;
  if (!moveFrame) moveFrame = requestAnimationFrame(flushMove);
}

function onPointerDown(event) {
  if (event.button !== 0 || !canControl.value) return;
  // AudioContext is often created after the initial click that opened this
  // view, so resume it on the first interaction with the mirrored screen.
  audioManager.resume();
  const point = screenPoint(event);
  if (!point) return;
  event.preventDefault();
  pointer.activeId = event.pointerId;
  pointer.down = true;
  pointer.x = point.x;
  pointer.y = point.y;
  try {
    canvasRef.value.setPointerCapture(event.pointerId);
  } catch {
    // Ignore unsupported pointer capture.
  }
  sendControl(touchMessage(AndroidAction.DOWN, point));
}

function onPointerMove(event) {
  const point = screenPoint(event);
  if (!point) return;
  pointer.x = point.x;
  pointer.y = point.y;
  if (!pointer.down || pointer.activeId !== event.pointerId) return;
  event.preventDefault();
  queueMove(point);
}

function endPointer(event, action = AndroidAction.UP) {
  if (!pointer.down || pointer.activeId !== event.pointerId) return;
  const point = screenPoint(event) || { x: pointer.x, y: pointer.y };
  if (moveFrame) {
    cancelAnimationFrame(moveFrame);
    moveFrame = 0;
    pendingMove = null;
  }
  pointer.down = false;
  pointer.activeId = null;
  sendControl(touchMessage(action, point));
  try {
    canvasRef.value.releasePointerCapture(event.pointerId);
  } catch {
    // Ignore.
  }
}

function onPointerCancel(event) {
  endPointer(event, AndroidAction.CANCEL);
}

function onWheel(event) {
  if (!canControl.value) return;
  const point = screenPoint(event);
  if (!point) return;
  const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1;
  const vscroll = Math.max(-1, Math.min(1, (-event.deltaY * scale) / 100));
  const hscroll = Math.max(-1, Math.min(1, (-event.deltaX * scale) / 100));
  if (vscroll === 0 && hscroll === 0) return;
  sendControl(
    encodeScroll({
      x: point.x,
      y: point.y,
      screenWidth: screenWidth.value,
      screenHeight: screenHeight.value,
      hscroll,
      vscroll,
    }),
  );
}

function tapKey(keycode) {
  if (!canControl.value) return;
  sendControl(encodeKeycode({ action: AndroidAction.DOWN, keycode }));
  setTimeout(() => {
    sendControl(encodeKeycode({ action: AndroidAction.UP, keycode }));
  }, 24);
}

function sendBack() {
  tapKey(AndroidKey.BACK);
}

function sendRotate() {
  if (canControl.value) sendControl(encodeSimple(ControlType.ROTATE_DEVICE));
}

function sendNotificationPanel() {
  if (canControl.value) sendControl(encodeSimple(ControlType.EXPAND_NOTIFICATION_PANEL));
}

function onKeyDown(event) {
  if (event.key === 'Escape' && immersive.value) {
    event.preventDefault();
    exitImmersive();
    return;
  }
  if (!canControl.value) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.target instanceof HTMLElement) {
    const tag = event.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || event.target.isContentEditable) return;
  }

  let keycode = keycodeFromEvent(event);
  if (event.key === 'Escape') keycode = AndroidKey.BACK;

  if (keycode) {
    event.preventDefault();
    if (!event.repeat) pressedKeys.set(event.code || event.key, keycode);
    sendControl(
      encodeKeycode({
        action: AndroidAction.DOWN,
        keycode,
        repeat: event.repeat ? 1 : 0,
        metaState: metaStateFromEvent(event),
      }),
    );
    return;
  }

  if (isTextInputEvent(event)) {
    const payload = encodeText(event.key);
    if (payload) {
      event.preventDefault();
      sendControl(payload);
    }
  }
}

function onKeyUp(event) {
  const id = event.code || event.key;
  const keycode = pressedKeys.get(id);
  if (!keycode) return;
  event.preventDefault();
  pressedKeys.delete(id);
  sendControl(
    encodeKeycode({
      action: AndroidAction.UP,
      keycode,
      metaState: metaStateFromEvent(event),
    }),
  );
}

function releaseAllKeys() {
  for (const keycode of pressedKeys.values()) {
    sendControl(encodeKeycode({ action: AndroidAction.UP, keycode }));
  }
  pressedKeys.clear();
  if (pointer.down) {
    sendControl(touchMessage(AndroidAction.CANCEL));
    pointer.down = false;
    pointer.activeId = null;
  }
}

function onContextMenu(event) {
  event.preventDefault();
  sendBack();
}

function onResize() {
  viewport.width = window.innerWidth;
  viewport.height = window.innerHeight;
}

function onFullscreenChange() {
  if (!document.fullscreenElement && immersive.value) immersive.value = false;
  onResize();
}

function exitImmersive() {
  immersive.value = false;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

async function toggleFullscreen() {
  if (immersive.value) {
    exitImmersive();
    return;
  }
  immersive.value = true;
  onResize();
  try {
    await overlayRef.value?.requestFullscreen?.();
  } catch {
    // Page-level cinema mode still works if the browser rejects the
    // Fullscreen API (embedded webviews, iframe permissions, etc.).
    store.pushToast('warn', '浏览器未允许全屏，已切换到页面内影院模式');
  }
}

function close() {
  releaseAllKeys();
  pointer.down = false;
  immersive.value = false;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  store.closeControl();
}

onMounted(() => {
  nextTick(() => {
    if (canvasRef.value) streamManager.attach(props.device.serial, canvasRef.value);
  });
  audioManager.setActive(props.device.serial);
  audioManager.resume();
  window.addEventListener('pointerdown', resumeAudio, { once: true });
  stopAudioWatch = watch(
    () => props.device.serial,
    (serial) => audioManager.setActive(serial),
  );
  document.body.classList.add('control-open');
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', releaseAllKeys);
  window.addEventListener('resize', onResize);
  document.addEventListener('fullscreenchange', onFullscreenChange);
});

onBeforeUnmount(() => {
  if (canvasRef.value) streamManager.detach(props.device.serial, canvasRef.value);
  if (moveFrame) cancelAnimationFrame(moveFrame);
  audioManager.setActive(null);
  stopAudioWatch?.();
  window.removeEventListener('pointerdown', resumeAudio);
  document.body.classList.remove('control-open');
  window.removeEventListener('keydown', onKeyDown);
  window.removeEventListener('keyup', onKeyUp);
  window.removeEventListener('blur', releaseAllKeys);
  window.removeEventListener('resize', onResize);
  document.removeEventListener('fullscreenchange', onFullscreenChange);
});
</script>

<template>
  <Teleport to="body">
    <div
      ref="overlayRef"
      class="control-overlay"
      :class="{ immersive }"
      @contextmenu="onContextMenu"
    >
      <header class="control-head">
        <button class="control-back" @click="close">
          <ArrowLeft :size="18" />
          <span>设备列表</span>
        </button>

        <div class="control-identity">
          <span class="control-device-dot" :class="sessionBadge.tone"></span>
          <div>
            <h2>{{ device.model || device.serial }}</h2>
            <p>{{ device.serial }}</p>
          </div>
          <span class="status-badge" :class="sessionBadge.tone">{{ sessionBadge.label }}</span>
        </div>

        <div class="control-head-meta">
          <span class="head-chip"><Wifi :size="13" /> {{ connectionLabel }}</span>
          <span class="head-chip mono">{{ resolutionLabel }}</span>
          <span class="head-chip mono">{{ stats?.fps || 0 }} FPS</span>
          <button
            class="head-icon"
            :title="audioState.muted ? '取消静音' : '静音'"
            @click="toggleAudioMute"
          >
            <VolumeX v-if="audioState.muted" :size="17" />
            <Volume2 v-else :size="17" />
          </button>
          <button class="head-icon" title="影院模式（放大画面）" @click="toggleFullscreen">
            <Maximize2 :size="17" />
          </button>
          <button
            class="head-icon"
            :disabled="reconnecting"
            :title="reconnecting ? '正在重新连接…' : '重新连接'"
            @click="store.reconnectDevice(device.serial)"
          >
            <LoaderCircle v-if="reconnecting" :size="17" class="spin" />
            <RotateCcw v-else :size="17" />
          </button>
          <button class="head-icon" title="关闭控制" @click="close"><X :size="18" /></button>
        </div>
      </header>

      <div class="control-body" :class="{ immersive }">
        <div class="stage-column" :class="{ immersive }">
          <div class="phone-shell" :class="{ cinema: immersive }" :style="immersive ? cinemaStyle : phoneStyle">
            <div class="phone-screen" :class="{ cinema: immersive }">
              <canvas
                ref="canvasRef"
                class="control-canvas"
                :class="{ 'input-ready': canControl, cinema: immersive }"
                @pointerdown="onPointerDown"
                @pointermove="onPointerMove"
                @pointerup="endPointer($event)"
                @pointercancel="onPointerCancel"
                @wheel.prevent="onWheel"
              ></canvas>

              <div
                v-if="!hasFrame || !device.online || sessionBadge.tone === 'error'"
                class="control-placeholder"
              >
                <span class="placeholder-loader" :class="{ error: sessionBadge.tone === 'error' }">
                  <RotateCcw v-if="sessionBadge.tone === 'error'" :size="28" />
                  <span v-else class="loader-ring"><span></span></span>
                </span>
                <b>{{ sessionBadge.tone === 'error' ? '无法显示画面' : '正在连接画面' }}</b>
                <p>{{ placeholder }}</p>
                <button
                  v-if="sessionBadge.tone === 'error'"
                  class="primary-button small"
                  :disabled="reconnecting"
                  @click="store.reconnectDevice(device.serial)"
                >
                  <LoaderCircle v-if="reconnecting" :size="14" class="spin" />
                  <RotateCcw v-else :size="14" />
                  {{ reconnecting ? '正在重连…' : '重新连接' }}
                </button>
              </div>

              <div v-if="!canControl" class="control-input-shield"></div>
            </div>
          </div>

          <div class="control-hints">
            <span><MousePointer2 :size="13" /> 点击 / 拖拽</span>
            <span class="hint-sep"></span>
            <span>滚轮滑动</span>
            <span class="hint-sep"></span>
            <span><Keyboard :size="13" /> 键盘可直接输入</span>
            <span class="hint-sep"></span>
            <span><kbd>Esc</kbd> 返回</span>
            <span class="hint-sep"></span>
            <span>右键返回</span>
          </div>
        </div>

        <aside class="tool-rail" aria-label="设备快捷操作">
          <div class="tool-group">
            <button class="tool-button" title="返回键" @click="sendBack">
              <ArrowLeft :size="19" />
              <span class="tool-tip">返回键</span>
            </button>
            <button class="tool-button" title="主屏幕" @click="tapKey(AndroidKey.HOME)">
              <House :size="19" />
              <span class="tool-tip">主屏幕</span>
            </button>
            <button class="tool-button" title="最近任务" @click="tapKey(AndroidKey.APP_SWITCH)">
              <SquareStack :size="19" />
              <span class="tool-tip">最近任务</span>
            </button>
          </div>

          <div class="tool-divider"></div>

          <div class="tool-group">
            <button class="tool-button" title="音量减" @click="tapKey(AndroidKey.VOLUME_DOWN)">
              <Volume1 :size="19" />
              <span class="tool-tip">音量减</span>
            </button>
            <button class="tool-button" title="音量加" @click="tapKey(AndroidKey.VOLUME_UP)">
              <Volume2 :size="19" />
              <span class="tool-tip">音量加</span>
            </button>
            <button class="tool-button" title="电源键" @click="tapKey(AndroidKey.POWER)">
              <Power :size="19" />
              <span class="tool-tip">电源键</span>
            </button>
          </div>

          <div class="tool-divider"></div>

          <div class="tool-group">
            <button class="tool-button" title="旋转屏幕" @click="sendRotate">
              <RotateCw :size="19" />
              <span class="tool-tip">旋转屏幕</span>
            </button>
            <button class="tool-button" title="通知面板" @click="sendNotificationPanel">
              <Bell :size="19" />
              <span class="tool-tip">通知面板</span>
            </button>
            <button
              class="tool-button"
              :title="immersive ? '退出影院模式' : '影院模式（放大画面）'"
              @click="toggleFullscreen"
            >
              <Minimize2 v-if="immersive" :size="19" />
              <Maximize2 v-else :size="19" />
              <span class="tool-tip">{{ immersive ? '退出影院模式' : '影院模式' }}</span>
            </button>
          </div>

          <div class="tool-status">
            <span class="latency-dot" :class="{ live: canControl }"></span>
            <span>{{ canControl ? 'LIVE' : 'WAIT' }}</span>
          </div>
        </aside>
      </div>

      <div v-if="immersive" class="cinema-bar">
        <span class="cinema-name">{{ device.model || device.serial }}</span>
        <span class="cinema-fps">{{ stats?.fps || 0 }} FPS</span>
        <button
          class="cinema-button"
          :title="audioState.muted ? '取消静音' : '静音'"
          @click="toggleAudioMute"
        >
          <VolumeX v-if="audioState.muted" :size="17" />
          <Volume2 v-else :size="17" />
        </button>
        <button class="cinema-button" title="旋转屏幕" @click="sendRotate">
          <RotateCw :size="17" />
        </button>
        <button class="cinema-button" title="返回键" @click="sendBack">
          <ArrowLeft :size="17" />
        </button>
        <button class="cinema-button exit" title="退出影院模式 (Esc)" @click="exitImmersive">
          <Minimize2 :size="17" />
          <span>退出</span>
        </button>
      </div>
    </div>
  </Teleport>
</template>
