import type { GlyphMetrics } from './textTexture.js';
import { imageTexture, uploadImage } from './webgpu.js';

/** Placement of one rasterized label inside the atlas, in device pixels. */
export interface GlyphSlot extends GlyphMetrics {
  x: number;
  y: number;
}

/** A slot and the last batch that looked it up or packed it. */
interface Packed extends GlyphSlot {
  batch: number;
}

/** Transparent gap between packed labels, so filtering cannot reach a neighbour. */
const PAD = 1;
const INITIAL_SIZE = 512;
const MAX_SIZE = 2048;

/**
 * Packs the labels of a frame into one canvas and uploads them in a single
 * copy. `copyExternalImageToTexture` costs about 1.2 ms whenever its source
 * canvas changed since the last copy, regardless of the region size, so a
 * texture per label made a rotating radial tree spend 250 ms a frame in the
 * driver.
 *
 * Slots survive across frames. Repacking or clearing mints a new texture, and
 * the one it replaces stays alive until the frame is submitted, so only the
 * batch currently being packed (which shares one bind group) has to be
 * protected. A repack moves that batch's slots too, so it reads where they are
 * once it closes, not when it asked for them. Dropping slots only ever drops
 * ones that batch has not used.
 */
export class TextAtlas {
  private readonly _max: number;
  private _canvas: HTMLCanvasElement;
  private _c2d: CanvasRenderingContext2D;
  private _slots = new Map<string, Packed>();
  /** Slots the last clear or eviction dropped. Packing one of them again is no new label. */
  private _dropped: ReadonlyMap<string, unknown> = new Map();
  private _texture: GPUTexture;
  private _shelves: Shelves;
  private _dirty: [x0: number, y0: number, x1: number, y1: number] | null = null;
  private _spilled = false;
  private _batch = 0;
  /** This batch made the atlas larger. */
  private _grew = false;
  /** This batch packed the slots again at the largest size, which it does once at most. */
  private _tightened = false;
  /** This batch dropped the slots it did not use, which it does once at most. */
  private _evicted = false;
  /** Area of the labels this batch packed that the atlas did not hold before. */
  private _batchArea = 0;
  private _lastBatchArea = 0;

  /** `release` takes a texture the atlas replaced, which a queued draw may still hold. */
  constructor(
    private readonly _device: GPUDevice,
    private readonly _release: (texture: GPUTexture) => void,
  ) {
    this._max = Math.min(MAX_SIZE, _device.limits.maxTextureDimension2D);
    const size = Math.min(INITIAL_SIZE, this._max);
    this._shelves = new Shelves(size);
    [this._canvas, this._c2d] = surface(size);
    this._texture = imageTexture(_device, 'Text Atlas', size, size);
  }

  get context(): CanvasRenderingContext2D {
    return this._c2d;
  }

  get texture(): GPUTexture {
    return this._texture;
  }

  get size(): number {
    return this._shelves.size;
  }

  /**
   * Whether this batch made the atlas larger, so its flush uploads all of it
   * and not just what the batch added. That happens twice at most.
   */
  get grew(): boolean {
    return this._grew;
  }

  /**
   * Starts a batch of lookups that will share one bind group. At the largest
   * size the atlas is cleared first when the new labels of the last batch would
   * not fit in what is left, which is cheaper than making room halfway through.
   * Labels a clear dropped that come back are not new, or a frame that packs
   * them all again would clear the atlas for the next one, and so on.
   */
  begin(): void {
    this._lastBatchArea = this._batchArea;
    this._batchArea = 0;
    this._batch++;
    this._grew = false;
    this._tightened = false;
    this._evicted = false;
    if (this.size < this._max) {
      return;
    }
    const free = Math.max(0, this.size - this._shelves.bottom) * this.size;
    if (!this._spilled && free >= this._lastBatchArea) {
      return;
    }
    this._clear();
  }

  /** Slot for a label already packed. */
  find(key: string): GlyphSlot | undefined {
    const slot = this._slots.get(key);
    if (slot) {
      slot.batch = this._batch;
    }
    return slot;
  }

  /**
   * Reserves space for a label. When there is none left the atlas doubles. At
   * the largest size it packs what it holds again tallest first, which leaves
   * less room between the shelves than the order the labels came in, and then
   * drops the slots this batch has not used, each once a batch. Returns null
   * when the label does not fit even so, and the caller falls back to a texture
   * of its own.
   */
  alloc(key: string, metrics: GlyphMetrics): GlyphSlot | null {
    const { physWidth: w, physHeight: h } = metrics;
    // larger than the largest atlas, so no room made helps
    if (w + PAD > this._max || h + PAD > this._max) {
      return null;
    }
    let placed = this._shelves.place(w, h);
    while (!placed && this._makeRoom()) {
      placed = this._shelves.place(w, h);
    }
    if (!placed) {
      this._spilled = true;
      return null;
    }
    if (!this._dropped.has(key)) {
      this._batchArea += w * h;
    }
    const slot: Packed = { ...metrics, x: placed[0], y: placed[1], batch: this._batch };
    this._slots.set(key, slot);
    this._markDirty(slot.x, slot.y, slot.x + w, slot.y + h);
    return slot;
  }

  /**
   * Copies a label into its slot from the top-left of `source`, where
   * LabelCanvases drew it. Pixel for pixel: a label drawn straight into the
   * atlas leaves its transform and alpha behind, so both go back first, and the
   * slot is fresh space, so drawing over it is a plain copy.
   */
  put(slot: GlyphSlot, source: HTMLCanvasElement): void {
    const { x, y, physWidth: w, physHeight: h } = slot;
    this._c2d.setTransform(1, 0, 0, 1, 0, 0);
    this._c2d.globalAlpha = 1;
    this._c2d.drawImage(source, 0, 0, w, h, x, y, w, h);
  }

  /** Uploads whatever was drawn since the last flush. */
  flush(): void {
    const dirty = this._dirty;
    if (!dirty) {
      return;
    }
    this._dirty = null;
    const [x0, y0, x1, y1] = dirty;
    uploadImage(this._device, this._canvas, this._texture, x1 - x0, y1 - y0, [x0, y0]);
  }

  /** One more way to make room for a label, or false when none is left. */
  private _makeRoom(): boolean {
    if (this.size < this._max) {
      return this._repack(Math.min(this.size * 2, this._max), false);
    }
    if (!this._tightened) {
      this._tightened = true;
      if (this._repack(this.size, false)) {
        return true;
      }
    }
    if (!this._evicted) {
      this._evicted = true;
      return this._repack(this.size, true);
    }
    return false;
  }

  /**
   * Packs the slots into a new atlas of `size`, tallest first, copying the
   * pixels across rather than drawing the labels again. Packed that way, a set
   * that fitted at half the size always fits. At the same size it might not,
   * or might leave no more room than before, and then nothing changes and this
   * returns false. `evict` keeps only the slots this batch has used, and is
   * false when that would drop none.
   */
  private _repack(size: number, evict: boolean): boolean {
    const same = size === this.size;
    let entries = [...this._slots];
    if (evict) {
      const kept = entries.filter(([, slot]) => slot.batch === this._batch);
      if (kept.length === entries.length) {
        return false;
      }
      entries = kept;
    }
    entries.sort(([, a], [, b]) => b.physHeight - a.physHeight);
    const slots = entries.map(([, slot]) => slot);
    const shelves = new Shelves(size);
    const spots: [x: number, y: number][] = [];
    for (const slot of slots) {
      const spot = shelves.place(slot.physWidth, slot.physHeight);
      if (!spot) {
        return false;
      }
      spots.push(spot);
    }
    if (same && !evict && shelves.bottom >= this._shelves.bottom) {
      return false;
    }
    if (evict) {
      this._dropped = this._slots;
      this._slots = new Map(entries);
    }

    const old = this._canvas;
    [this._canvas, this._c2d] = surface(size);
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      const [x, y] = spots[i];
      this._c2d.drawImage(old, slot.x, slot.y, slot.physWidth, slot.physHeight, x, y, slot.physWidth, slot.physHeight);
      slot.x = x;
      slot.y = y;
    }
    this._startPacking(shelves);
    // the new texture is empty, so everything moved goes up with the batch
    if (slots.length > 0) {
      this._markDirty(0, 0, size, shelves.bottom);
    }
    this._grew ||= !same;
    return true;
  }

  /** Starts over at the same size. */
  private _clear(): void {
    this._c2d.setTransform(1, 0, 0, 1, 0, 0);
    this._c2d.clearRect(0, 0, this.size, this.size);
    this._startPacking(new Shelves(this.size));
    this._dropped = this._slots;
    this._slots = new Map();
    this._spilled = false;
  }

  /** A blank texture for `shelves`. The one it replaces is held until submit. */
  private _startPacking(shelves: Shelves): void {
    this._release(this._texture);
    this._shelves = shelves;
    this._texture = imageTexture(this._device, 'Text Atlas', shelves.size, shelves.size);
    this._dirty = null;
  }

  private _markDirty(x0: number, y0: number, x1: number, y1: number): void {
    if (!this._dirty) {
      this._dirty = [x0, y0, x1, y1];
      return;
    }
    this._dirty[0] = Math.min(this._dirty[0], x0);
    this._dirty[1] = Math.min(this._dirty[1], y0);
    this._dirty[2] = Math.max(this._dirty[2], x1);
    this._dirty[3] = Math.max(this._dirty[3], y1);
  }
}

/**
 * Rows of labels in a square of `size`, filled left to right. A label that
 * does not fit on the row starts a new one below the tallest label so far.
 */
class Shelves {
  private _y = 0;
  private _height = 0;
  private _x = 0;

  constructor(readonly size: number) {}

  /** Where the packing ends. Everything below is free. */
  get bottom(): number {
    return this._y + this._height;
  }

  place(w: number, h: number): [x: number, y: number] | null {
    if (w + PAD > this.size || h + PAD > this.size) {
      return null;
    }
    if (this._x + w + PAD > this.size) {
      this._y += this._height + PAD;
      this._height = 0;
      this._x = 0;
    }
    if (this._y + h + PAD > this.size) {
      return null;
    }
    const x = this._x;
    const y = this._y;
    this._x += w + PAD;
    this._height = Math.max(this._height, h);
    return [x, y];
  }
}

/** A square canvas to pack into. */
function surface(size: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  return [canvas, canvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D];
}
