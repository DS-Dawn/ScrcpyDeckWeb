/**
 * scrcpy 3.x control message serialization, browser side.
 * All integers are big endian. Type values mirror scrcpy's
 * app/src/control_msg.h.
 */
export const ControlType = Object.freeze({
  INJECT_KEYCODE: 0,
  INJECT_TEXT: 1,
  INJECT_TOUCH_EVENT: 2,
  INJECT_SCROLL_EVENT: 3,
  BACK_OR_SCREEN_ON: 4,
  EXPAND_NOTIFICATION_PANEL: 5,
  EXPAND_SETTINGS_PANEL: 6,
  COLLAPSE_PANELS: 7,
  GET_CLIPBOARD: 8,
  SET_CLIPBOARD: 9,
  SET_DISPLAY_POWER: 10,
  ROTATE_DEVICE: 11,
  RESET_VIDEO: 17,
});

export const AndroidAction = Object.freeze({
  DOWN: 0,
  UP: 1,
  MOVE: 2,
  CANCEL: 3,
});

export const AndroidKey = Object.freeze({
  HOME: 3,
  BACK: 4,
  CALL: 5,
  END_CALL: 6,
  VOLUME_UP: 24,
  VOLUME_DOWN: 25,
  POWER: 26,
  CAMERA: 27,
  ENTER: 66,
  BACKSPACE: 67,
  TAB: 61,
  SPACE: 62,
  MENU: 82,
  PAGE_UP: 92,
  PAGE_DOWN: 93,
  ESCAPE: 111,
  DELETE: 112,
  APP_SWITCH: 187,
  SLEEP: 223,
  WAKEUP: 224,
  ARROW_UP: 19,
  ARROW_DOWN: 20,
  ARROW_LEFT: 21,
  ARROW_RIGHT: 22,
  MOVE_HOME: 122,
  MOVE_END: 123,
  INSERT: 124,
  F1: 131,
});

export const META_SHIFT_ON = 0x01;
export const META_ALT_ON = 0x02;
export const META_CTRL_ON = 0x1000;
export const META_META_ON = 0x10000;
export const META_CAPS_LOCK_ON = 0x100000;

const encoder = new TextEncoder();

function build(size, type) {
  const buffer = new Uint8Array(size);
  const view = new DataView(buffer.buffer);
  buffer[0] = type;
  return { buffer, view };
}

function writePosition(view, offset, x, y, screenWidth, screenHeight) {
  view.setInt32(offset, Math.round(x), false);
  view.setInt32(offset + 4, Math.round(y), false);
  view.setUint16(offset + 8, Math.max(0, Math.min(65535, Math.round(screenWidth))), false);
  view.setUint16(offset + 10, Math.max(0, Math.min(65535, Math.round(screenHeight))), false);
}

/** 32-byte INJECT_TOUCH_EVENT. */
export function encodeTouch({
  action,
  x,
  y,
  screenWidth,
  screenHeight,
  pointerId = 0,
  pressure = 1,
  actionButton = 0,
  buttons = 0,
}) {
  const { buffer, view } = build(32, ControlType.INJECT_TOUCH_EVENT);
  view.setUint8(1, action & 0xff);
  view.setBigUint64(2, BigInt.asUintN(64, BigInt(pointerId)), false);
  writePosition(view, 10, x, y, screenWidth, screenHeight);
  const pressureFixed = Math.max(0, Math.min(0xffff, Math.round(pressure * 0xffff)));
  view.setUint16(22, pressureFixed, false);
  view.setUint32(24, actionButton >>> 0, false);
  view.setUint32(28, buttons >>> 0, false);
  return buffer;
}

/** 14-byte INJECT_KEYCODE. */
export function encodeKeycode({ action, keycode, repeat = 0, metaState = 0 }) {
  const { buffer, view } = build(14, ControlType.INJECT_KEYCODE);
  view.setUint8(1, action & 0xff);
  view.setUint32(2, keycode >>> 0, false);
  view.setUint32(6, repeat >>> 0, false);
  view.setUint32(10, metaState >>> 0, false);
  return buffer;
}

function truncateUtf8(text, maxBytes) {
  const chunks = [];
  let size = 0;
  for (const char of String(text)) {
    const bytes = encoder.encode(char);
    if (size + bytes.length > maxBytes) break;
    chunks.push(bytes);
    size += bytes.length;
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** INJECT_TEXT: u8 type, u32 length, UTF-8 bytes (scrcpy caps at 300 bytes). */
export function encodeText(text) {
  const payload = truncateUtf8(text, 300);
  if (payload.length === 0) return null;
  const buffer = new Uint8Array(5 + payload.length);
  const view = new DataView(buffer.buffer);
  view.setUint8(0, ControlType.INJECT_TEXT);
  view.setUint32(1, payload.length, false);
  buffer.set(payload, 5);
  return buffer;
}

/** 21-byte INJECT_SCROLL_EVENT. h/v scroll are normalized to [-1, 1]. */
export function encodeScroll({
  x,
  y,
  screenWidth,
  screenHeight,
  hscroll = 0,
  vscroll = 0,
  buttons = 0,
}) {
  const { buffer, view } = build(21, ControlType.INJECT_SCROLL_EVENT);
  writePosition(view, 1, x, y, screenWidth, screenHeight);
  const h = Math.max(-1, Math.min(1, hscroll));
  const v = Math.max(-1, Math.min(1, vscroll));
  view.setInt16(13, Math.max(-32768, Math.min(32767, Math.round(h * 32768))), false);
  view.setInt16(15, Math.max(-32768, Math.min(32767, Math.round(v * 32768))), false);
  view.setUint32(17, buttons >>> 0, false);
  return buffer;
}

export function encodeBackOrScreenOn(action) {
  const buffer = new Uint8Array(2);
  buffer[0] = ControlType.BACK_OR_SCREEN_ON;
  buffer[1] = action & 0xff;
  return buffer;
}

export function encodeSimple(type) {
  const buffer = new Uint8Array(1);
  buffer[0] = type;
  return buffer;
}

export function encodeSetDisplayPower(on) {
  const buffer = new Uint8Array(2);
  buffer[0] = ControlType.SET_DISPLAY_POWER;
  buffer[1] = on ? 1 : 0;
  return buffer;
}

/** Add the WebSocket serial routing envelope to a raw scrcpy message. */
export function wrapControlFrame(serial, payload) {
  const serialBytes = encoder.encode(serial);
  if (serialBytes.length > 0xffff) throw new Error('设备序列号过长');
  const out = new Uint8Array(3 + serialBytes.length + payload.length);
  const view = new DataView(out.buffer);
  view.setUint8(0, 2);
  view.setUint16(1, serialBytes.length, false);
  out.set(serialBytes, 3);
  out.set(payload, 3 + serialBytes.length);
  return out;
}

export function decodeVideoMessage(arrayBuffer) {
  if (!(arrayBuffer instanceof ArrayBuffer) || arrayBuffer.byteLength < 12) {
    throw new Error('视频消息过短');
  }
  const view = new DataView(arrayBuffer);
  if (view.getUint8(0) !== 1) throw new Error('未知的二进制消息');
  const serialLength = view.getUint16(1, false);
  if (arrayBuffer.byteLength < 3 + serialLength + 9) throw new Error('视频消息头损坏');
  const serial = new TextDecoder().decode(new Uint8Array(arrayBuffer, 3, serialLength));
  let offset = 3 + serialLength;
  const flags = view.getUint8(offset);
  offset += 1;
  const pts = Number(view.getBigUint64(offset, false));
  offset += 8;
  return {
    serial,
    key: Boolean(flags & 1),
    config: Boolean(flags & 2),
    reset: Boolean(flags & 4),
    pts,
    data: new Uint8Array(arrayBuffer, offset),
  };
}

const SPECIAL_KEYS = {
  Enter: AndroidKey.ENTER,
  NumpadEnter: AndroidKey.ENTER,
  Backspace: AndroidKey.BACKSPACE,
  Tab: AndroidKey.TAB,
  Escape: AndroidKey.ESCAPE,
  Delete: AndroidKey.DELETE,
  Insert: AndroidKey.INSERT,
  Home: AndroidKey.MOVE_HOME,
  End: AndroidKey.MOVE_END,
  PageUp: AndroidKey.PAGE_UP,
  PageDown: AndroidKey.PAGE_DOWN,
  ArrowUp: AndroidKey.ARROW_UP,
  ArrowDown: AndroidKey.ARROW_DOWN,
  ArrowLeft: AndroidKey.ARROW_LEFT,
  ArrowRight: AndroidKey.ARROW_RIGHT,
  F1: AndroidKey.F1,
  F2: 132,
  F3: 133,
  F4: 134,
  F5: 135,
  F6: 136,
  F7: 137,
  F8: 138,
  F9: 139,
  F10: 140,
  F11: 141,
  F12: 142,
};

export function metaStateFromEvent(event) {
  let meta = 0;
  if (event.shiftKey) meta |= META_SHIFT_ON;
  if (event.altKey) meta |= META_ALT_ON;
  if (event.ctrlKey) meta |= META_CTRL_ON;
  if (event.metaKey) meta |= META_META_ON;
  if (event.getModifierState?.('CapsLock')) meta |= META_CAPS_LOCK_ON;
  return meta;
}

export function keycodeFromEvent(event) {
  return SPECIAL_KEYS[event.key] ?? SPECIAL_KEYS[event.code] ?? null;
}

export function isTextInputEvent(event) {
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.isComposing || event.key === 'Process') return false;
  return typeof event.key === 'string' && [...event.key].length === 1;
}
