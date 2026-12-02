/** Minimal Annex-B + SPS parser used for codec strings and rotation detection. */

function startCodeLength(data, offset) {
  if (data[offset] === 0 && data[offset + 1] === 0 && data[offset + 2] === 1) return 3;
  if (
    data[offset] === 0 &&
    data[offset + 1] === 0 &&
    data[offset + 2] === 0 &&
    data[offset + 3] === 1
  ) {
    return 4;
  }
  return 0;
}

export function splitAnnexB(data) {
  const nalus = [];
  if (!data || data.length < 3) return nalus;
  let i = 0;
  let currentStart = -1;
  while (i < data.length - 3) {
    const length = startCodeLength(data, i);
    if (length) {
      if (currentStart >= 0) {
        nalus.push({ type: data[currentStart] & 0x1f, data: data.subarray(currentStart, i) });
      }
      i += length;
      currentStart = i;
    } else {
      i += 1;
    }
  }
  if (currentStart >= 0 && currentStart < data.length) {
    nalus.push({ type: data[currentStart] & 0x1f, data: data.subarray(currentStart) });
  }
  return nalus;
}

function unescapeRbsp(data) {
  const out = new Uint8Array(data.length);
  let length = 0;
  for (let i = 0; i < data.length; i += 1) {
    if (i + 2 < data.length && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 3) {
      out[length++] = 0;
      out[length++] = 0;
      i += 2;
    } else {
      out[length++] = data[i];
    }
  }
  return out.subarray(0, length);
}

class BitReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.bit = 0;
  }

  u(bitCount) {
    let value = 0;
    for (let i = 0; i < bitCount; i += 1) {
      const byteIndex = this.bit >> 3;
      if (byteIndex >= this.bytes.length) throw new Error('SPS 数据不足');
      const bitIndex = 7 - (this.bit & 7);
      value = (value << 1) | ((this.bytes[byteIndex] >> bitIndex) & 1);
      this.bit += 1;
    }
    return value >>> 0;
  }

  ue() {
    let leadingZeros = 0;
    while (this.u(1) === 0) {
      leadingZeros += 1;
      if (leadingZeros > 31) throw new Error('SPS Exp-Golomb 无效');
    }
    if (leadingZeros === 0) return 0;
    return ((1 << leadingZeros) - 1 + this.u(leadingZeros)) >>> 0;
  }

  se() {
    const value = this.ue();
    return value & 1 ? (value + 1) / 2 : -(value / 2);
  }
}

const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

function skipScalingList(reader, size) {
  let lastScale = 8;
  let nextScale = 8;
  for (let i = 0; i < size; i += 1) {
    if (nextScale !== 0) {
      const delta = reader.se();
      nextScale = (lastScale + delta + 256) % 256;
    }
    lastScale = nextScale === 0 ? lastScale : nextScale;
  }
}

function parseSpsPayload(payload) {
  if (payload.length < 4) return null;
  const profileIdc = payload[0];
  const constraintFlags = payload[1];
  const levelIdc = payload[2];
  // The NAL header byte is already removed. RBSP starts after profile_idc,
  // constraint flags and level_idc; unescape before reading Exp-Golomb codes.
  const rbsp = unescapeRbsp(payload.subarray(3));
  const reader = new BitReader(rbsp);
  const seqParameterSetId = reader.ue();
  let chromaFormatIdc = 1;
  let separateColourPlane = 0;
  if (HIGH_PROFILES.has(profileIdc)) {
    chromaFormatIdc = reader.ue();
    if (chromaFormatIdc === 3) separateColourPlane = reader.u(1);
    reader.ue(); // bit_depth_luma_minus8
    reader.ue(); // bit_depth_chroma_minus8
    reader.u(1); // qpprime_y_zero_transform_bypass_flag
    if (reader.u(1)) {
      const count = chromaFormatIdc !== 3 ? 8 : 12;
      for (let i = 0; i < count; i += 1) {
        if (reader.u(1)) skipScalingList(reader, i < 6 ? 16 : 64);
      }
    }
  }
  reader.ue(); // log2_max_frame_num_minus4
  const picOrderCntType = reader.ue();
  if (picOrderCntType === 0) {
    reader.ue();
  } else if (picOrderCntType === 1) {
    reader.u(1);
    reader.se();
    reader.se();
    const cycle = reader.ue();
    for (let i = 0; i < cycle; i += 1) reader.se();
  }
  reader.ue(); // max_num_ref_frames
  reader.u(1); // gaps_in_frame_num_value_allowed_flag
  const widthMbsMinus1 = reader.ue();
  const heightMapUnitsMinus1 = reader.ue();
  const frameMbsOnly = reader.u(1);
  if (!frameMbsOnly) reader.u(1);
  reader.u(1); // direct_8x8_inference_flag
  let cropLeft = 0;
  let cropRight = 0;
  let cropTop = 0;
  let cropBottom = 0;
  if (reader.u(1)) {
    cropLeft = reader.ue();
    cropRight = reader.ue();
    cropTop = reader.ue();
    cropBottom = reader.ue();
  }
  reader.u(1); // vui_parameters_present_flag

  const subWidthC = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
  const subHeightC = chromaFormatIdc === 1 ? 2 : 1;
  const cropUnitX = separateColourPlane ? 1 : subWidthC;
  const cropUnitY = (separateColourPlane ? 1 : subHeightC) * (2 - frameMbsOnly);
  const width =
    (widthMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * cropUnitX;
  const height =
    (2 - frameMbsOnly) * (heightMapUnitsMinus1 + 1) * 16 - (cropTop + cropBottom) * cropUnitY;

  return {
    width,
    height,
    profileIdc,
    levelIdc,
    constraintFlags,
    seqParameterSetId,
    codec: `avc1.${profileIdc.toString(16).padStart(2, '0')}${constraintFlags
      .toString(16)
      .padStart(2, '0')}${levelIdc.toString(16).padStart(2, '0')}`,
  };
}

export function parseSps(data) {
  try {
    const spsNalu = splitAnnexB(data).find((nalu) => nalu.type === 7);
    if (!spsNalu) return null;
    const parsed = parseSpsPayload(spsNalu.data.subarray(1));
    if (!parsed || parsed.width < 16 || parsed.height < 16) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function containsSps(data) {
  try {
    return splitAnnexB(data).some((nalu) => nalu.type === 7);
  } catch {
    return false;
  }
}
