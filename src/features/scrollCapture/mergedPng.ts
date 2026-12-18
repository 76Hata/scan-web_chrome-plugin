import { QUALITY_PRESETS } from '@/features/capture/constants';
import { applyGrayscale } from '@/features/capture/exportCapture';
import type { QualityPreset } from '@/features/capture/schema';
import type { Tile } from './assembly';
import { createPngWriter, PNG_MAX_DIMENSION } from './pngWriter';

/** Largest edge of the canvas that resizes one split PNG for the selected quality. */
const MAX_CANVAS_EDGE = 16_384;
/** Output rows read back from the browser per step of the merged PNG. */
export const MERGE_BAND_ROWS = 256;
/** Source rows drawn above and below each band, so a scaled band is filtered like a whole tile. */
const BAND_SOURCE_PAD = 2;
/** Output rows of the band canvas reserved above and below the band for that padding. */
const BAND_OUTPUT_PAD = 4;

export const mergeFailureMessages = {
  capture_incomplete: '撮影結果が不完全です。',
  invalid_tiles: '分割PNGの連番、寸法、または一時保存データを確認できません。',
  canvas_dimension_limit: '幅または高さが画像変換用Canvasの上限（16,384 px）を超えています。',
  png_dimension_limit: '幅または高さがPNG形式の上限（2,147,483,647 px）を超えています。',
  tile_decode_failed: '一時保存した分割PNGを読み込めませんでした。',
  canvas_encode_failed: 'ブラウザーで画像の描画または画素の読み出しに失敗しました。',
  png_encode_failed: 'PNGの圧縮処理でエラーが発生しました。',
  png_output_failed:
    '生成したPNGをブラウザー内に保持できませんでした（メモリーまたはディスクの空き不足の可能性があります）。',
} as const;

type MergeFailure = keyof typeof mergeFailureMessages;
type MergePlan = {
  width: number;
  height: number;
  tiles: { key: string; height: number; bytes: number | undefined }[];
};

export function planMergedPng(
  complete: boolean,
  tiles: readonly Tile[],
  preset: QualityPreset = 'balanced',
): MergePlan | { reason: MergeFailure } {
  if (!complete) return { reason: 'capture_incomplete' };
  const width = tiles[0]?.width ?? 0;
  if (!Number.isSafeInteger(width) || width <= 0) return { reason: 'invalid_tiles' };
  let height = 0;
  const inputs: MergePlan['tiles'] = [];
  const keys = new Set<string>();
  for (const [index, tile] of tiles.entries()) {
    if (
      tile.index !== index ||
      tile.error ||
      tile.width !== width ||
      !Number.isSafeInteger(tile.height) ||
      tile.height <= 0 ||
      !tile.storageKey ||
      keys.has(tile.storageKey)
    ) {
      return { reason: 'invalid_tiles' };
    }
    keys.add(tile.storageKey);
    inputs.push({ key: tile.storageKey, height: tile.height, bytes: tile.bytes });
    height += tile.height;
  }
  const { width: outWidth, height: outHeight } = outputSize(width, height, preset);
  if (outWidth > PNG_MAX_DIMENSION || outHeight > PNG_MAX_DIMENSION) {
    return { reason: 'png_dimension_limit' };
  }
  return { width, height, tiles: inputs };
}

function outputSize(width: number, height: number, preset: QualityPreset) {
  const { scale } = QUALITY_PRESETS[preset];
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** One split PNG at the selected quality, through a canvas of the tile's output size. */
export async function resizeTilePng(
  tile: Tile,
  png: Blob,
  preset: QualityPreset,
): Promise<{ png: Blob } | { reason: MergeFailure }> {
  let canvas: OffscreenCanvas | undefined;
  try {
    const size = outputSize(tile.width, tile.height, preset);
    if (size.width > MAX_CANVAS_EDGE || size.height > MAX_CANVAS_EDGE) {
      return { reason: 'canvas_dimension_limit' };
    }
    const { grayscale } = QUALITY_PRESETS[preset];
    canvas = new OffscreenCanvas(size.width, size.height);
    const context = canvas.getContext('2d');
    if (!context) return { reason: 'canvas_encode_failed' };
    let bitmap: ImageBitmap;
    try {
      if (!png.size || (tile.bytes !== undefined && png.size !== tile.bytes)) {
        return { reason: 'invalid_tiles' };
      }
      bitmap = await createImageBitmap(png);
    } catch (error) {
      console.error('ScanWeb: split PNG could not be decoded', error);
      return { reason: 'tile_decode_failed' };
    }
    try {
      if (bitmap.width !== tile.width || bitmap.height !== tile.height) {
        return { reason: 'invalid_tiles' };
      }
      context.drawImage(bitmap, 0, 0, size.width, size.height);
    } finally {
      bitmap.close();
    }
    if (grayscale) applyGrayscale(context, size.width, size.height);
    const resized = await canvas.convertToBlob({ type: 'image/png' });
    return resized.size && resized.type === 'image/png'
      ? { png: resized }
      : { reason: 'canvas_encode_failed' };
  } catch (error) {
    console.error('ScanWeb: split PNG could not be resized', error);
    return { reason: 'canvas_encode_failed' };
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

/** Resolves on the next task, so the page can render between bands (not throttled like timers). */
function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

/**
 * Writes the stored tiles, top to bottom, into one PNG without a canvas of the merged size.
 * Each tile is decoded on its own and read back in bands of {@link MERGE_BAND_ROWS} output rows
 * through a band-sized canvas; the rows are filtered and deflated as they arrive (pngWriter.ts).
 * A tile fills the output rows between its rounded top and bottom edges at the quality scale,
 * the rows it would fill on one canvas of the merged size. At most one decoded tile and one
 * band of pixels are held at a time.
 */
export async function renderMergedPng(
  plan: MergePlan,
  read: (key: string) => Promise<Blob>,
  preset: QualityPreset = 'balanced',
): Promise<{ png: Blob } | { reason: MergeFailure }> {
  const size = outputSize(plan.width, plan.height, preset);
  const { scale, grayscale } = QUALITY_PRESETS[preset];
  let writer: ReturnType<typeof createPngWriter>;
  try {
    writer = createPngWriter(size.width, size.height);
  } catch (error) {
    console.error('ScanWeb: merged PNG size is outside the PNG format', error);
    return { reason: 'png_dimension_limit' };
  }
  const bandHeight = MERGE_BAND_ROWS + 2 * BAND_OUTPUT_PAD;
  let canvas: OffscreenCanvas | undefined;
  try {
    canvas = new OffscreenCanvas(size.width, bandHeight);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return { reason: 'canvas_encode_failed' };
    let y = 0;
    for (const tile of plan.tiles) {
      let bitmap: ImageBitmap;
      try {
        const blob = await read(tile.key);
        if (!blob.size || (tile.bytes !== undefined && blob.size !== tile.bytes)) {
          return { reason: 'invalid_tiles' };
        }
        bitmap = await createImageBitmap(blob);
      } catch (error) {
        console.error('ScanWeb: stored tile could not be decoded', error);
        return { reason: 'tile_decode_failed' };
      }
      try {
        if (bitmap.width !== plan.width || bitmap.height !== tile.height) {
          return { reason: 'invalid_tiles' };
        }
        const top = Math.round(y * scale);
        y += tile.height;
        const bottom = y === plan.height ? size.height : Math.round(y * scale);
        // Output rows per source row of this tile.
        const rowScale = (bottom - top) / tile.height;
        for (let band = top; band < bottom; band += MERGE_BAND_ROWS) {
          const rows = Math.min(MERGE_BAND_ROWS, bottom - band);
          const from = Math.max(0, Math.floor((band - top) / rowScale) - BAND_SOURCE_PAD);
          const to = Math.min(
            tile.height,
            Math.ceil((band + rows - top) / rowScale) + BAND_SOURCE_PAD,
          );
          // Canvas row BAND_OUTPUT_PAD is output row `band`.
          const destTop = top + from * rowScale - band + BAND_OUTPUT_PAD;
          context.clearRect(0, 0, size.width, bandHeight);
          context.drawImage(
            bitmap,
            0,
            from,
            plan.width,
            to - from,
            0,
            destTop,
            size.width,
            (to - from) * rowScale,
          );
          if (grayscale) applyGrayscale(context, size.width, bandHeight);
          const pixels = context.getImageData(0, BAND_OUTPUT_PAD, size.width, rows).data;
          try {
            writer.write(pixels, rows);
          } catch (error) {
            console.error('ScanWeb: merged PNG rows could not be compressed', error);
            return { reason: 'png_encode_failed' };
          }
          await nextTask();
        }
      } finally {
        bitmap.close();
      }
    }
    try {
      return { png: writer.finish() };
    } catch (error) {
      console.error('ScanWeb: merged PNG could not be finished', error);
      return {
        reason:
          error instanceof Error && error.message === 'png_row_mismatch'
            ? 'png_encode_failed'
            : 'png_output_failed',
      };
    }
  } catch (error) {
    console.error('ScanWeb: merged PNG could not be drawn', error);
    return { reason: 'canvas_encode_failed' };
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}
