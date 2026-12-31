export type MirrorWSFrameKind = 1 | 2 | 3 | 4 | 5 | 6;

export interface ParsedMirrorWSFrame {
  kind: MirrorWSFrameKind;
  width?: number;
  height?: number;
  ptsUs?: number;
  data?: Uint8Array;
}

/**
 * Decodes a binary WebSocket frame emitted by usbmode-mirror-helper:
 * - 1 (Session):  [1, width(u32), height(u32)]
 * - 2 (Config):   [2, payload...]
 * - 3 (KeyFrame): [3, ptsUs(u64), payload...]
 * - 4 (Delta):    [4, ptsUs(u64), payload...]
 * - 5 (Audio):    [5, pcm_s16le...]   (48 kHz stereo raw PCM)
 * - 6 (Clipboard):[6, utf8 text...]
 */
export function parseMirrorWSFrame(buf: ArrayBuffer): ParsedMirrorWSFrame | null {
  const bytes = new Uint8Array(buf);
  if (bytes.length < 1) return null;
  const view = new DataView(buf);
  const kind = bytes[0] as MirrorWSFrameKind;
  if (kind === 1) {
    if (bytes.length < 9) return null;
    return {
      kind: 1,
      width: view.getUint32(1, false),
      height: view.getUint32(5, false),
    };
  }
  if (kind === 2) {
    return {
      kind: 2,
      data: bytes.subarray(1),
    };
  }
  if (kind === 3 || kind === 4) {
    if (bytes.length < 9) return null;
    const hi = view.getUint32(1, false);
    const lo = view.getUint32(5, false);
    return {
      kind,
      ptsUs: hi * 0x1_0000_0000 + lo,
      data: bytes.subarray(9),
    };
  }
  if (kind === 5 || kind === 6) {
    return { kind, data: bytes.subarray(1) };
  }
  return null;
}

/**
 * Extracts the WebCodecs avc1.PPCCLL codec string from an H.264 Annex-B SPS NAL unit.
 * Falls back to Baseline Level 4.1 (`avc1.42E029`) if SPS bytes are not found.
 */
export function extractH264CodecString(annexB: Uint8Array): string {
  for (let i = 0; i + 7 < annexB.length; i++) {
    let startLen = 0;
    if (annexB[i] === 0 && annexB[i + 1] === 0 && annexB[i + 2] === 1) {
      startLen = 3;
    } else if (
      i + 8 < annexB.length &&
      annexB[i] === 0 &&
      annexB[i + 1] === 0 &&
      annexB[i + 2] === 0 &&
      annexB[i + 3] === 1
    ) {
      startLen = 4;
    }
    if (startLen > 0) {
      const nalIdx = i + startLen;
      if ((annexB[nalIdx] & 0x1f) === 7 && nalIdx + 3 < annexB.length) {
        const hex = (n: number) => n.toString(16).padStart(2, '0').toUpperCase();
        return `avc1.${hex(annexB[nalIdx + 1])}${hex(annexB[nalIdx + 2])}${hex(annexB[nalIdx + 3])}`;
      }
    }
  }
  return 'avc1.42E029';
}

/**
 * Maps a DOM pointer position on the rendered <canvas> rect to clamped Android device pixels.
 */
export function mapCanvasPointerToDevice(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  deviceW: number,
  deviceH: number
): { x: number; y: number } | null {
  if (rect.width <= 0 || rect.height <= 0 || deviceW <= 0 || deviceH <= 0) return null;
  const rx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const ry = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
  return {
    x: Math.min(deviceW - 1, Math.floor(rx * deviceW)),
    y: Math.min(deviceH - 1, Math.floor(ry * deviceH)),
  };
}
