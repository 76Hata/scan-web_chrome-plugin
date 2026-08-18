import { i18nError } from '@/features/i18n/errors';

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
): Promise<string> {
  const width = Math.ceil(totalWidth * devicePixelRatio);
  const height = Math.ceil(totalHeight * devicePixelRatio);
  const canvas = createCanvas(width, height);
  const context = get2dContext(canvas);

  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);

  for (const slice of slices) {
    const bitmap = await loadImageBitmap(slice.dataUrl);
    const drawY = Math.round(slice.y * devicePixelRatio);
    context.drawImage(bitmap, 0, drawY);
    bitmap.close();
  }

  return canvasToDataUrl(canvas, 'image/png');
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
