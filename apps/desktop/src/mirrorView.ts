export const MIN_MIRROR_ZOOM = 1;
export const MAX_MIRROR_ZOOM = 4;

export interface Size {
  w: number;
  h: number;
}

export interface Point {
  x: number;
  y: number;
}

/** Computes the largest rectangle with the source aspect ratio that fits inside the viewport. */
export function computeFitSize(viewport: Size, source: Size): Size {
  if (
    viewport.w <= 0 ||
    viewport.h <= 0 ||
    source.w <= 0 ||
    source.h <= 0 ||
    !Number.isFinite(viewport.w) ||
    !Number.isFinite(viewport.h)
  ) {
    return { w: 0, h: 0 };
  }
  const scale = Math.min(viewport.w / source.w, viewport.h / source.h);
  return { w: source.w * scale, h: source.h * scale };
}

export function clampMirrorZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return MIN_MIRROR_ZOOM;
  return Math.max(MIN_MIRROR_ZOOM, Math.min(MAX_MIRROR_ZOOM, zoom));
}

/** Keeps the zoomed canvas covering the viewport without letting it be dragged fully away. */
export function clampMirrorPan(pan: Point, canvasSize: Size, viewport: Size): Point {
  const maxX = Math.max(0, (canvasSize.w - viewport.w) / 2);
  const maxY = Math.max(0, (canvasSize.h - viewport.h) / 2);
  const x = Math.max(-maxX, Math.min(maxX, Number.isFinite(pan.x) ? pan.x : 0));
  const y = Math.max(-maxY, Math.min(maxY, Number.isFinite(pan.y) ? pan.y : 0));
  return { x: x === 0 ? 0 : x, y: y === 0 ? 0 : y };
}

/**
 * Zooms around a point in viewport coordinates (e.g. the mouse cursor) so the content
 * under that point stays fixed while the canvas grows/shrinks around it.
 */
export function zoomMirrorAtPoint(args: {
  zoom: number;
  pan: Point;
  factor: number;
  point: Point;
  viewport: Size;
  source: Size;
}): { zoom: number; pan: Point } {
  const { zoom, pan, factor, point, viewport, source } = args;
  const fit = computeFitSize(viewport, source);
  const currentZoom = clampMirrorZoom(zoom);
  const nextZoom = clampMirrorZoom(currentZoom * factor);
  if (fit.w <= 0 || fit.h <= 0) {
    return { zoom: nextZoom, pan: { x: 0, y: 0 } };
  }

  const currentCanvas = { w: fit.w * currentZoom, h: fit.h * currentZoom };
  const nextCanvas = { w: fit.w * nextZoom, h: fit.h * nextZoom };
  const currentLeft = (viewport.w - currentCanvas.w) / 2 + pan.x;
  const currentTop = (viewport.h - currentCanvas.h) / 2 + pan.y;
  const nx = currentCanvas.w > 0 ? (point.x - currentLeft) / currentCanvas.w : 0.5;
  const ny = currentCanvas.h > 0 ? (point.y - currentTop) / currentCanvas.h : 0.5;

  const nextPan = {
    x: point.x - nx * nextCanvas.w - (viewport.w - nextCanvas.w) / 2,
    y: point.y - ny * nextCanvas.h - (viewport.h - nextCanvas.h) / 2,
  };
  return { zoom: nextZoom, pan: clampMirrorPan(nextPan, nextCanvas, viewport) };
}

/**
 * Zoom level at which one stream pixel maps to one physical desktop pixel
 * (Retina/HiDPI-aware) so text can be inspected pixel-perfectly.
 */
export function oneToOneMirrorZoom(viewport: Size, source: Size, dpr: number): number {
  const fit = computeFitSize(viewport, source);
  if (fit.w <= 0 || fit.h <= 0 || source.w <= 0 || source.h <= 0) return MIN_MIRROR_ZOOM;
  const effectiveDpr = dpr > 0 ? dpr : 1;
  const cssWidthForNativePixels = source.w / effectiveDpr;
  return clampMirrorZoom(cssWidthForNativePixels / fit.w);
}
