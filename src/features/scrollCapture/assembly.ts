import type { Pixels, SeamResult } from './seam';

// Assembly of band frames into output tiles. Each tile stays well inside the Canvas limits
// (65,535 px per side, 268,435,456 px area), so long conversations are written as several
// images instead of one canvas that would fail silently.

export const MAX_TILE_HEIGHT = 8192;
export const MAX_TILE_AREA = (32 * 1024 * 1024) / 4;

export const tileHeightFor = (width: number) =>
  Math.max(1, Math.min(MAX_TILE_HEIGHT, Math.floor(MAX_TILE_AREA / Math.max(1, width))));

/**
 * Rows of the next frame that are new. The seam offset is the distance between the tops of the
 * two frames, so the first `height - offset` rows were already written by the previous frame.
 * The first frame is written whole.
 */
export function planAppend(seam: SeamResult | null, frameHeight: number) {
  if (!seam) return { from: 0, to: frameHeight };
  const from = Math.min(frameHeight, Math.max(0, frameHeight - seam.offset));
  return { from, to: frameHeight };
}

export type Surface = {
  /** Copies `rows` rows of `frame` starting at `srcRow` to row `dstRow` of this surface. */
  put(frame: Pixels, srcRow: number, rows: number, dstRow: number): void;
  /** Encodes the first `height` rows. */
  encode(height: number): Promise<Blob>;
  release(): void;
};

export type Tile = {
  index: number;
  width: number;
  height: number;
  blob: Blob | null;
  error: boolean;
  storageKey?: string;
  bytes?: number;
};

export class TileWriter {
  readonly tileHeight: number;
  private surface: Surface | null = null;
  private used = 0;
  private tiles: Tile[] = [];
  rows = 0;
  storageFailed = false;

  constructor(
    readonly width: number,
    private readonly createSurface: (width: number, height: number) => Surface,
    tileHeight = tileHeightFor(width),
    private readonly persist?: (index: number, blob: Blob) => Promise<string>,
  ) {
    this.tileHeight = tileHeight;
  }

  get openTiles() {
    return this.surface ? 1 : 0;
  }

  get tileCount() {
    return this.tiles.length + this.openTiles;
  }

  async append(frame: Pixels, from: number, to: number) {
    let row = from;
    while (row < to && !this.storageFailed) {
      this.surface ??= this.createSurface(this.width, this.tileHeight);
      const rows = Math.min(to - row, this.tileHeight - this.used);
      this.surface.put(frame, row, rows, this.used);
      this.used += rows;
      this.rows += rows;
      row += rows;
      if (this.used === this.tileHeight) await this.close();
    }
  }

  private async close() {
    const surface = this.surface;
    if (!surface) return;
    const height = this.used;
    const index = this.tiles.length;
    this.surface = null;
    this.used = 0;
    let blob: Blob;
    try {
      blob = await surface.encode(height);
      if (!blob.size) throw new Error('empty_png');
    } catch {
      this.tiles.push({ index, width: this.width, height, blob: null, error: true });
      return;
    } finally {
      surface.release();
    }

    if (!this.persist) {
      this.tiles.push({ index, width: this.width, height, blob, error: false });
      return;
    }
    try {
      const storageKey = await this.persist(index, blob);
      this.tiles.push({
        index,
        width: this.width,
        height,
        blob: null,
        storageKey,
        bytes: blob.size,
        error: false,
      });
    } catch {
      this.storageFailed = true;
      this.tiles.push({ index, width: this.width, height, blob: null, error: true });
    }
  }

  async finish(): Promise<Tile[]> {
    if (this.used > 0) await this.close();
    else if (this.surface) {
      this.surface.release();
      this.surface = null;
    }
    return this.tiles;
  }
}
