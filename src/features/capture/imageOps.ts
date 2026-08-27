import { i18nError } from '@/features/i18n/errors';
import type { FixedChromeRegion } from './pageDom';

type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;
type AnyContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

function createCanvas(width: number, height: number): AnyCanvas {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(width, height);
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  throw i18nError('error.canvas');
}

function get2dContext(canvas: AnyCanvas): AnyContext {
  const context = canvas.getContext('2d');
  if (context === null) {
    throw i18nError('error.canvas');
  }
  return context as AnyContext;
}

async function canvasToDataUrl(canvas: AnyCanvas, type = 'image/png'): Promise<string> {
  if ('toDataURL' in canvas) {
    return canvas.toDataURL(type);
  }
  const blob = await canvas.convertToBlob({ type });
  return blobToDataUrl(blob);
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
        return;
      }
      reject(i18nError('error.dataUrl'));
    };
    reader.onerror = () => reject(i18nError('error.dataUrl'));
    reader.readAsDataURL(blob);
  });
}

export async function loadImageBitmap(dataUrl: string): Promise<ImageBitmap> {
  const response = await fetch(dataUrl);
  const blob = await response.blob();
  return createImageBitmap(blob);
}

export async function stitchVertical(
  slices: Array<{ dataUrl: string; y: number }>,
  totalWidth: number,
  totalHeight: number,
  devicePixelRatio: number,
  fixedChrome: FixedChromeRegion[] = [],
  chromeSourceDataUrl?: string,
): Promise<string> {
  const width = Math.ceil(totalWidth * devicePixelRatio);
  const height = Math.ceil(totalHeight * devicePixelRatio);
  const canvas = createCanvas(width, height);
  const context = get2dContext(canvas);

  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);

  // 1) スクロール本体のみ結合（固定 UI は穴あけして除外）
  for (const slice of slices) {
    const bitmap = await loadImageBitmap(slice.dataUrl);
    const drawY = Math.round(slice.y * devicePixelRatio);
    drawSliceExcludingChrome(context, bitmap, drawY, fixedChrome, devicePixelRatio, width);
    bitmap.close();
  }

  // 2) 固定 UI を1回だけ重ねる（外観ショット優先、なければ先頭スライス）
  if (fixedChrome.length > 0) {
    const chromeUrl = chromeSourceDataUrl ?? slices[0]?.dataUrl;
    if (chromeUrl !== undefined) {
      const chromeBitmap = await loadImageBitmap(chromeUrl);
      await paintFixedChromeOnce(
        context,
        chromeBitmap,
        fixedChrome,
        devicePixelRatio,
        width,
        height,
      );
      chromeBitmap.close();
    }
  }

  return canvasToDataUrl(canvas, 'image/png');
}

function drawSliceExcludingChrome(
  context: AnyContext,
  bitmap: ImageBitmap,
  drawY: number,
  chrome: FixedChromeRegion[],
  dpr: number,
  canvasWidth: number,
): void {
  if (chrome.length === 0) {
    context.drawImage(bitmap, 0, drawY);
    return;
  }

  context.save();
  context.beginPath();
  context.rect(0, drawY, canvasWidth, bitmap.height);
  for (const region of chrome) {
    const rx = Math.round(region.x * dpr);
    const ry = drawY + Math.round(region.y * dpr);
    const rw = Math.round(region.width * dpr);
    const rh = Math.round(region.height * dpr);
    context.rect(rx, ry, rw, rh);
  }
  context.clip('evenodd');
  context.drawImage(bitmap, 0, drawY);
  context.restore();
}

async function paintFixedChromeOnce(
  context: AnyContext,
  chromeBitmap: ImageBitmap,
  chrome: FixedChromeRegion[],
  dpr: number,
  canvasWidth: number,
  canvasHeight: number,
): Promise<void> {
  for (const region of chrome) {
    const sx = Math.round(region.x * dpr);
    const sy = Math.round(region.y * dpr);
    const sw = Math.max(1, Math.round(region.width * dpr));
    const sh = Math.max(1, Math.round(region.height * dpr));
    if (sx >= canvasWidth || sy >= canvasHeight) {
      continue;
    }

    // ビューポート上の位置に1回だけ描画（ページ先頭＝外観どおり）
    // 下部バーはページ末尾に置く
    const destY = region.kind === 'bottom' ? Math.max(0, canvasHeight - sh) : sy;
    context.drawImage(chromeBitmap, sx, sy, sw, sh, sx, destY, sw, sh);

    // 左右メニューは下方向を背景色で伸ばし、メニュー項目の重複を避ける
    if (region.kind === 'side-left' || region.kind === 'side-right') {
      const fillY = destY + sh;
      if (fillY < canvasHeight) {
        const fillColor = sampleFillColor(chromeBitmap, sx, sy, sw, sh);
        context.fillStyle = fillColor;
        context.fillRect(sx, fillY, sw, canvasHeight - fillY);
      }
    }
  }
}

function sampleFillColor(
  bitmap: ImageBitmap,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
): string {
  const sampleCanvas = createCanvas(1, 1);
  const sampleContext = get2dContext(sampleCanvas);
  const px = Math.min(bitmap.width - 1, Math.max(0, sx + Math.floor(sw / 2)));
  const py = Math.min(bitmap.height - 1, Math.max(0, sy + sh - 2));
  sampleContext.drawImage(bitmap, px, py, 1, 1, 0, 0, 1, 1);
  if (!('getImageData' in sampleContext)) {
    return '#ffffff';
  }
  const data = sampleContext.getImageData(0, 0, 1, 1).data;
  const r = data[0] ?? 255;
  const g = data[1] ?? 255;
  const b = data[2] ?? 255;
  const a = (data[3] ?? 255) / 255;
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export type PageRect = { x: number; y: number; width: number; height: number };

/** ビューポートと選択範囲の交差を、キャプチャ画像内の src と結果画像内の dest に変換する */
export function intersectionInViewport(
  scrollX: number,
  scrollY: number,
  viewportWidth: number,
  viewportHeight: number,
  region: PageRect,
): {
  srcX: number;
  srcY: number;
  width: number;
  height: number;
  destX: number;
  destY: number;
} | null {
  const left = Math.max(region.x, scrollX);
  const top = Math.max(region.y, scrollY);
  const right = Math.min(region.x + region.width, scrollX + viewportWidth);
  const bottom = Math.min(region.y + region.height, scrollY + viewportHeight);
  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) {
    return null;
  }
  return {
    srcX: left - scrollX,
    srcY: top - scrollY,
    width,
    height,
    destX: left - region.x,
    destY: top - region.y,
  };
}

export async function composeRegionFromTiles(
  tiles: Array<{ dataUrl: string; scrollX: number; scrollY: number }>,
  region: PageRect,
  viewportWidth: number,
  viewportHeight: number,
  devicePixelRatio: number,
): Promise<{ dataUrl: string; width: number; height: number }> {
  const width = Math.max(1, Math.round(region.width * devicePixelRatio));
  const height = Math.max(1, Math.round(region.height * devicePixelRatio));
  const canvas = createCanvas(width, height);
  const context = get2dContext(canvas);
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);

  for (const tile of tiles) {
    const hit = intersectionInViewport(
      tile.scrollX,
      tile.scrollY,
      viewportWidth,
      viewportHeight,
      region,
    );
    if (hit === null) {
      continue;
    }
    const bitmap = await loadImageBitmap(tile.dataUrl);
    context.drawImage(
      bitmap,
      Math.round(hit.srcX * devicePixelRatio),
      Math.round(hit.srcY * devicePixelRatio),
      Math.round(hit.width * devicePixelRatio),
      Math.round(hit.height * devicePixelRatio),
      Math.round(hit.destX * devicePixelRatio),
      Math.round(hit.destY * devicePixelRatio),
      Math.round(hit.width * devicePixelRatio),
      Math.round(hit.height * devicePixelRatio),
    );
    bitmap.close();
  }

  return {
    dataUrl: await canvasToDataUrl(canvas, 'image/png'),
    width,
    height,
  };
}

export async function cropImage(
  dataUrl: string,
  rect: { x: number; y: number; width: number; height: number },
  devicePixelRatio: number,
): Promise<{ dataUrl: string; width: number; height: number }> {
  const bitmap = await loadImageBitmap(dataUrl);
  const width = Math.max(1, Math.round(rect.width * devicePixelRatio));
  const height = Math.max(1, Math.round(rect.height * devicePixelRatio));
  const canvas = createCanvas(width, height);
  const context = get2dContext(canvas);

  context.drawImage(
    bitmap,
    Math.round(rect.x * devicePixelRatio),
    Math.round(rect.y * devicePixelRatio),
    width,
    height,
    0,
    0,
    width,
    height,
  );
  bitmap.close();

  return {
    dataUrl: await canvasToDataUrl(canvas, 'image/png'),
    width,
    height,
  };
}
