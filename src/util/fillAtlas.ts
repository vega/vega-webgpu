import type { ClipRect, GPUVegaCanvasContext } from '../types/context.js';
import type { FillShape } from '../path/fillShape.js';
import { COVERAGE_FORMAT, SAMPLES_FORMAT, markPipeline } from '../marks/util.js';
import { uploadBuffer } from './bufferManager.js';
import type { RGBA } from './color.js';
import { clampClip, type RenderQueue } from './renderQueue.js';
import { VertexBufferManager } from './vertexManager.js';
import { groupLayout } from './webgpu.js';

/** Floats per edge instance: both ends, then the item's box on the page. */
const EDGE_STRIDE = 8;
/** Floats per cover instance: the box, where it starts on the canvas and on the page, the colour, and whether it is turned. */
export const COVER_STRIDE = 13;
/** Floats a placement is told apart by: scale, shift, box, whether it is turned, and which strip it is. */
const RECORD_STRIDE = 10;
/** Numbers kept per box an `add` gave out: the fields of `placed`. */
const BOX_STRIDE = 9;

/**
 * Rows of the page a strip of a long item spans. One of the shelf heights, so
 * a full strip packs without a gap below it.
 */
const STRIP = 27;
/**
 * How far past its rows an edge still counts for a strip. More than the
 * coverage pass moves an end when it snaps it to a row, and than a 32 bit
 * float is off by on a page.
 */
const STRIP_MARGIN = 1 / 64;
/** An item is cut into strips only where they come to at most this share of its box. */
const STRIP_SHARE = 0.5;

/** A page is at least this many texels a side, and never smaller than the canvas. */
const MIN_PAGE = 1024;
/**
 * Pages a frame may fill before it starts over on the first. Eight canvases
 * of boxes is more than a chart has, and it is what the atlas costs at most.
 */
const MAX_PAGES = 8;
/**
 * How far outside its box an edge may reach before it is cut to the box here
 * rather than left to the vertex stage, which works in 32 bit floats.
 */
const FAR = 16384;

/** Shelf heights, so items of about the same height share a row of the page. */
function heightClass(h: number): number {
  let c = 8;
  while (c < h) {
    c = Math.ceil(c * 1.5);
  }
  return c;
}

/** Edge instances being gathered for one pass over one page. */
interface EdgeRun {
  edges: Float32Array;
  length: number;
}

function reserve(run: EdgeRun, floats: number): void {
  if (run.length + floats <= run.edges.length) {
    return;
  }
  let size = Math.max(4096, run.edges.length * 2);
  while (size < run.length + floats) {
    size *= 2;
  }
  const grown = new Float32Array(size);
  // all of it, since a page steps over edges past `length` that are still in place
  grown.set(run.edges);
  run.edges = grown;
}

/** Where Page.fit put the last box. */
const fitted = { x: 0, y: 0 };

/**
 * A long item cut across the page rows into strips, each as wide as its own
 * edges reach. A thin diagonal band, like the layers of a stacked area, then
 * takes the area it covers on the page rather than the box around all of it.
 */
interface StripLayout {
  /** The corner of the item's box, in device pixels from the pixel its offset is in. */
  left: number;
  top: number;
  /** Per strip: where it starts and ends along the rows, and across them, from that corner. */
  spans: Int32Array;
  /** Where each strip's edges start in `subset`, and one past the last. */
  starts: Uint32Array;
  /** The edges of every strip in turn, as where each starts in the shape's edges. */
  subset: Uint32Array;
}

interface CachedStrips {
  sx: number;
  sy: number;
  fx: number;
  fy: number;
  turned: boolean;
  layout: StripLayout | null;
}

/** The strips a shape was cut into last, kept as long as its edges are. */
const stripCache = new WeakMap<Float64Array, CachedStrips>();

/**
 * The strips of a shape at this scale and offset, or null where it is not
 * worth cutting. Only the offset within a pixel changes them, so a shape that
 * moves by whole pixels keeps its strips.
 */
function stripsOf(
  shape: FillShape,
  sx: number,
  sy: number,
  ox: number,
  oy: number,
  turned: boolean,
): StripLayout | null {
  const fx = ox - Math.floor(ox);
  const fy = oy - Math.floor(oy);
  const cached = stripCache.get(shape.edges);
  if (
    cached &&
    cached.sx === sx &&
    cached.sy === sy &&
    cached.fx === fx &&
    cached.fy === fy &&
    cached.turned === turned
  ) {
    return cached.layout;
  }
  const layout = cutStrips(shape, sx, sy, fx, fy, turned);
  stripCache.set(shape.edges, { sx, sy, fx, fy, turned, layout });
  return layout;
}

/**
 * Cuts a shape across the rows it takes on the page, every STRIP rows. A
 * strip holds the edges that reach its rows, and spans across as far as they
 * do there: left of them the winding of a closed contour sums to nothing, and
 * right of them nothing is left to add, so every pixel of the box outside the
 * strips is one the fill does not cover.
 */
function cutStrips(
  shape: FillShape,
  sx: number,
  sy: number,
  fx: number,
  fy: number,
  turned: boolean,
): StripLayout | null {
  const { edges, bounds } = shape;
  const left = Math.floor(bounds[0] * sx + fx);
  const top = Math.floor(bounds[1] * sy + fy);
  const width = Math.ceil(bounds[2] * sx + fx) - left;
  const height = Math.ceil(bounds[3] * sy + fy) - top;
  const length = turned ? width : height;
  const breadth = turned ? height : width;
  const count = Math.ceil(length / STRIP);
  if (!(count >= 3 && breadth > 0)) {
    return null;
  }
  const low = new Float64Array(count).fill(Infinity);
  const high = new Float64Array(count).fill(-Infinity);
  const lists: number[][] = Array.from({ length: count }, () => []);
  for (let i = 0; i < edges.length; i += 4) {
    const ax = edges[i] * sx + fx - left;
    const ay = edges[i + 1] * sy + fy - top;
    const bx = edges[i + 2] * sx + fx - left;
    const by = edges[i + 3] * sy + fy - top;
    const ua = turned ? ax : ay;
    const va = turned ? ay : ax;
    const ub = turned ? bx : by;
    const vb = turned ? by : bx;
    if (!Number.isFinite(ua + va + ub + vb)) {
      return null;
    }
    const k0 = Math.max(0, Math.floor((Math.min(ua, ub) - STRIP_MARGIN) / STRIP));
    const k1 = Math.min(count - 1, Math.floor((Math.max(ua, ub) + STRIP_MARGIN) / STRIP));
    for (let k = k0; k <= k1; k++) {
      let v0 = va;
      let v1 = vb;
      if (ua !== ub) {
        const p = (k * STRIP - STRIP_MARGIN - ua) / (ub - ua);
        const q = ((k + 1) * STRIP + STRIP_MARGIN - ua) / (ub - ua);
        const from = Math.max(0, Math.min(p, q));
        const to = Math.min(1, Math.max(p, q));
        if (from > to) {
          continue;
        }
        v0 = va + (vb - va) * from;
        v1 = va + (vb - va) * to;
      }
      low[k] = Math.min(low[k], v0, v1);
      high[k] = Math.max(high[k], v0, v1);
      lists[k].push(i);
    }
  }
  const spans: number[] = [];
  const kept: number[][] = [];
  let area = 0;
  for (let k = 0; k < count; k++) {
    if (lists[k].length === 0) {
      continue;
    }
    const e0 = Math.max(0, Math.floor(low[k] - STRIP_MARGIN));
    const e1 = Math.min(breadth, Math.ceil(high[k] + STRIP_MARGIN));
    if (e1 <= e0) {
      continue;
    }
    const s0 = k * STRIP;
    const s1 = Math.min(length, s0 + STRIP);
    area += (s1 - s0) * (e1 - e0);
    spans.push(s0, s1, e0, e1);
    kept.push(lists[k]);
  }
  if (area > STRIP_SHARE * length * breadth) {
    return null;
  }
  const starts = new Uint32Array(kept.length + 1);
  for (let k = 0; k < kept.length; k++) {
    starts[k + 1] = starts[k] + kept[k].length;
  }
  const subset = new Uint32Array(starts[kept.length]);
  for (let k = 0; k < kept.length; k++) {
    subset.set(kept[k], starts[k]);
  }
  return { left, top, spans: Int32Array.from(spans), starts, subset };
}

/**
 * One texture of the atlas, the rows items are packed into, and the edges the
 * frame's first pass draws into it.
 *
 * Those edges are kept between frames beside what each run of them was written
 * from. An item placed where it was the frame before, from the same array of
 * edges, has nothing to write, and a page whose every item is like that is
 * neither uploaded nor drawn: the texture still holds it.
 */
class Page implements EdgeRun {
  /** The area the edges sum to, and the winding at sample points, see shaders/fillCoverage.ts. */
  texture: GPUTexture | null = null;
  samples: GPUTexture | null = null;
  view: GPUTextureView | null = null;
  samplesView: GPUTextureView | null = null;
  group: GPUBindGroup | null = null;
  buffer: GPUBuffer | null = null;

  edges = new Float32Array(0);
  length = 0;
  /** Placements this frame, and how many of last frame's are still on record. */
  count = 0;
  held = 0;
  /** Whether a placement this frame differs from the one on record. */
  dirty = false;
  /** Whether the texture holds something other than the first pass of a frame. */
  stale = true;

  private readonly shapes: Float64Array[] = [];
  private readonly values: number[] = [];
  private readonly starts: number[] = [];
  private readonly sizes: number[] = [];

  private nextY = 0;
  private readonly shelves = new Map<number, { x: number; y: number }>();
  /** What is left at the bottom once no whole shelf fits, as one last row. */
  private last: { x: number; y: number; rows: number } | null = null;

  /** Starts a frame, or a later pass of one, with nothing packed. */
  repack(): void {
    this.nextY = 0;
    this.shelves.clear();
    this.last = null;
  }

  begin(): void {
    this.held = this.count;
    this.count = 0;
    this.length = 0;
    this.dirty = false;
    // what a longer frame left past the last one is of no use, and holds its shapes alive
    this.shapes.length = this.held;
    this.starts.length = this.held;
    this.sizes.length = this.held;
    this.values.length = this.held * RECORD_STRIDE;
    this.repack();
  }

  /** A place for a box, as its left and top, or null when the page is full. */
  fit(w: number, h: number, width: number, height: number): { x: number; y: number } | null {
    const rows = heightClass(h);
    let shelf = this.shelves.get(rows);
    if (!shelf || shelf.x + w > width) {
      if (this.nextY + rows <= height) {
        shelf = { x: 0, y: this.nextY };
        this.nextY += rows;
        this.shelves.set(rows, shelf);
      } else {
        // A shelf of its class no longer fits, and the box itself may: a box
        // nearly as high as the page would otherwise never share one.
        if (!this.last && this.nextY < height) {
          this.last = { x: 0, y: this.nextY, rows: height - this.nextY };
          this.nextY = height;
        }
        shelf = this.last ?? undefined;
        if (!shelf || h > this.last!.rows || shelf.x + w > width) {
          return null;
        }
      }
    }
    // one object for every box, read before the next is placed
    fitted.x = shelf.x;
    fitted.y = shelf.y;
    shelf.x += w;
    return fitted;
  }

  /**
   * Whether the next placement is the one on record at this point of the page,
   * in which case its edges are already in place and are stepped over.
   */
  reuse(shape: Float64Array, values: readonly number[]): boolean {
    const k = this.count;
    if (k >= this.held || this.shapes[k] !== shape || this.starts[k] !== this.length) {
      return false;
    }
    const at = k * RECORD_STRIDE;
    for (let i = 0; i < RECORD_STRIDE; i++) {
      if (this.values[at + i] !== values[i]) {
        return false;
      }
    }
    this.length += this.sizes[k];
    this.count++;
    return true;
  }

  /** Puts a placement on record, once its edges are written from `start` on. */
  record(shape: Float64Array, values: readonly number[], start: number): void {
    const k = this.count++;
    const at = k * RECORD_STRIDE;
    this.shapes[k] = shape;
    this.starts[k] = start;
    this.sizes[k] = this.length - start;
    for (let i = 0; i < RECORD_STRIDE; i++) {
      this.values[at + i] = values[i];
    }
    this.dirty = true;
  }

  release(): void {
    this.texture?.destroy();
    this.samples?.destroy();
    this.buffer?.destroy();
    this.texture = null;
    this.samples = null;
    this.view = null;
    this.samplesView = null;
    this.group = null;
    this.buffer = null;
    this.stale = true;
    this.count = 0;
    this.edges = new Float32Array(0);
    this.shapes.length = 0;
  }
}

/**
 * Where the fills of a frame get their coverage from.
 *
 * Every filled item is given a box on a page, the size of its own box on the
 * canvas in device pixels, and its contour edges are drawn into that box by
 * the coverage shader. One pass per page, ahead of the frame, draws them all.
 * The frame then paints each item with one quad that reads its box back. So a
 * fill costs the processor its edges and nothing else, and an item meets the
 * frame once, with the area of each pixel it covers, the way canvas fills it.
 *
 * A frame with more boxes than the pages hold starts over on the first page.
 * What was placed before that is painted first, then a pass in the middle of
 * the frame fills the pages again for what follows.
 */
export class FillAtlas {
  /**
   * Where the last `add` put its item: the pass, the page, the box on the
   * canvas, where it starts on the page, and whether the page holds it turned.
   */
  readonly placed = { batch: 0, page: 0, x: 0, y: 0, w: 0, h: 0, pageX: 0, pageY: 0, turned: false };

  /** Every box the last `add` gave out, BOX_STRIDE numbers each, for `select`. */
  private readonly boxes: number[] = [];
  private boxCount = 0;
  private readonly pages: Page[] = [];
  private readonly later = new Map<number, EdgeRun>();
  private readonly vertexManager = new VertexBufferManager([], ['float32x4', 'float32x4']);
  private readonly values: number[] = new Array(RECORD_STRIDE).fill(0);
  private size: GPUBindGroup | null = null;
  private sizeBuffer: GPUBuffer | null = null;
  private width = 0;
  private height = 0;
  private canvas: [number, number] = [0, 0];
  /** The clip the last item was cut by, and what it came to on the canvas, since a mark's items share one. */
  private clip: ClipRect | undefined;
  private clipBox: ClipRect | null = null;
  private scaleX = 1;
  private scaleY = 1;
  private batch = 0;
  private current = 0;
  /** The last batch whose pass is in the queue. */
  private scheduled = 0;
  /** Whether the frame that was begun got as far as its first pass. */
  private drawn = true;

  constructor(
    private readonly ctx: GPUVegaCanvasContext,
    readonly device: GPUDevice,
  ) {}

  /** Starts a frame on a canvas of this many device pixels, drawn from this many logical ones. */
  begin(canvasWidth: number, canvasHeight: number, resolution: readonly [number, number]): void {
    const width = Math.max(MIN_PAGE, canvasWidth);
    const height = Math.max(MIN_PAGE, canvasHeight);
    if (width !== this.width || height !== this.height) {
      this.release();
      this.width = width;
      this.height = height;
    }
    this.canvas = [canvasWidth, canvasHeight];
    this.clip = undefined;
    // what the rasterizer scales by, which is not the pixel ratio where the
    // canvas rounded its size
    this.scaleX = resolution[0] > 0 ? canvasWidth / resolution[0] : 1;
    this.scaleY = resolution[1] > 0 ? canvasHeight / resolution[1] : 1;
    this.batch = 0;
    this.current = 0;
    this.scheduled = 0;
    this.later.clear();
    for (const page of this.pages) {
      if (page.count === 0 && page.texture) {
        // nothing was placed on it last frame
        page.release();
      }
      if (!this.drawn) {
        // the frame before gave up before its pass, so what is on record was never drawn
        page.stale = true;
      }
      page.begin();
    }
    this.drawn = false;
  }

  /**
   * Gives a shape a box on a page and its edges to the pass that fills it.
   * `dx`, `dy` is where the item sits in its group and `originX`, `originY`
   * where the canvas origin is in the group's coordinates. Comes back with how
   * many boxes it took, none when nothing of it is inside the clip, and
   * `placed` says where the last one went.
   *
   * With `split` a long item may take a strip of boxes, see StripLayout, and
   * `select` picks each in turn. A caller that has room for one cover per item
   * leaves it out.
   */
  add(
    shape: FillShape,
    dx: number,
    dy: number,
    originX: number,
    originY: number,
    clip: ClipRect | undefined,
    split = false,
  ): number {
    this.boxCount = 0;
    const { edges, bounds } = shape;
    if (edges.length === 0) {
      return 0;
    }
    const sx = this.scaleX;
    const sy = this.scaleY;
    const ox = (dx - originX) * sx;
    const oy = (dy - originY) * sy;
    const left = Math.floor(bounds[0] * sx + ox);
    const top = Math.floor(bounds[1] * sy + oy);
    const right = Math.ceil(bounds[2] * sx + ox);
    const bottom = Math.ceil(bounds[3] * sy + oy);
    let cl = 0;
    let ct = 0;
    let cr = this.canvas[0];
    let cb = this.canvas[1];
    if (clip) {
      if (clip !== this.clip) {
        this.clip = clip;
        this.clipBox = clampClip(clip, this.canvas);
      }
      const box = this.clipBox;
      if (!box) {
        return 0;
      }
      cl = box[0];
      ct = box[1];
      cr = cl + box[2];
      cb = ct + box[3];
    }
    const x = Math.max(left, cl);
    const y = Math.max(top, ct);
    const w = Math.min(right, cr) - x;
    const h = Math.min(bottom, cb) - y;
    // also where a bound is not a number
    if (!(w > 0 && h > 0)) {
      return 0;
    }
    const cut = x > left || y > top || x + w < right || y + h < bottom;

    // Turned, the box lies on the page with its width down the rows. A page is
    // as wide and as high as the canvas at least, which a box turned on a
    // canvas that is not square can be too long for, and then it stays upright.
    // A strip is short enough to turn on any page.
    const turned = shape.turned && h <= this.width;
    const layout = split ? stripsOf(shape, sx, sy, ox, oy, turned) : null;
    if (!layout) {
      this.put(edges, x, y, w, h, ox, oy, turned && w <= this.height, -1, cut, null, 0, 0);
      return 1;
    }
    // where the layout's corner is on the canvas, counted the way the layout counts it
    const baseX = layout.left + Math.floor(ox);
    const baseY = layout.top + Math.floor(oy);
    const { spans, starts, subset } = layout;
    for (let k = 0; k + 1 < starts.length; k++) {
      const s0 = spans[k * 4];
      const s1 = spans[k * 4 + 1];
      const e0 = spans[k * 4 + 2];
      const e1 = spans[k * 4 + 3];
      const x0 = Math.max(x, baseX + (turned ? s0 : e0));
      const y0 = Math.max(y, baseY + (turned ? e0 : s0));
      const x1 = Math.min(x + w, baseX + (turned ? s1 : e1));
      const y1 = Math.min(y + h, baseY + (turned ? e1 : s1));
      if (x1 > x0 && y1 > y0) {
        this.put(edges, x0, y0, x1 - x0, y1 - y0, ox, oy, turned, k, true, subset, starts[k], starts[k + 1]);
      }
    }
    return this.boxCount;
  }

  /** Makes box `index` of the last `add` the one `placed` and `writeCover` speak of. */
  select(index: number): void {
    const boxes = this.boxes;
    const at = index * BOX_STRIDE;
    const placed = this.placed;
    placed.batch = boxes[at];
    placed.page = boxes[at + 1];
    placed.x = boxes[at + 2];
    placed.y = boxes[at + 3];
    placed.w = boxes[at + 4];
    placed.h = boxes[at + 5];
    placed.pageX = boxes[at + 6];
    placed.pageY = boxes[at + 7];
    placed.turned = boxes[at + 8] === 1;
  }

  /**
   * Places one box of an item, the box `x`, `y`, `w`, `h` on the canvas, and
   * writes its edges, or those of `subset` from `from` to `to`, to its pass.
   */
  private put(
    edges: Float64Array,
    x: number,
    y: number,
    w: number,
    h: number,
    ox: number,
    oy: number,
    turned: boolean,
    strip: number,
    cut: boolean,
    subset: Uint32Array | null,
    from: number,
    to: number,
  ): void {
    const across = turned ? h : w;
    const down = turned ? w : h;
    const at = this.place(across, down);
    const placed = this.placed;
    placed.batch = this.batch;
    placed.page = this.current;
    placed.x = x;
    placed.y = y;
    placed.w = w;
    placed.h = h;
    placed.pageX = at.x;
    placed.pageY = at.y;
    placed.turned = turned;
    const boxes = this.boxes;
    const b = this.boxCount++ * BOX_STRIDE;
    boxes[b] = this.batch;
    boxes[b + 1] = this.current;
    boxes[b + 2] = x;
    boxes[b + 3] = y;
    boxes[b + 4] = w;
    boxes[b + 5] = h;
    boxes[b + 6] = at.x;
    boxes[b + 7] = at.y;
    boxes[b + 8] = turned ? 1 : 0;

    const values = this.values;
    values[0] = this.scaleX;
    values[1] = this.scaleY;
    values[2] = ox - x;
    values[3] = oy - y;
    values[4] = at.x;
    values[5] = at.y;
    values[6] = at.x + across;
    values[7] = at.y + down;
    values[8] = turned ? 1 : 0;
    values[9] = strip;

    if (this.batch > 0) {
      writeEdges(this.laterRun(), edges, values, cut, turned, subset, from, to);
      return;
    }
    const page = this.pages[this.current];
    if (!page.reuse(edges, values)) {
      const start = page.length;
      writeEdges(page, edges, values, cut, turned, subset, from, to);
      page.record(edges, values, start);
    }
  }

  /** Writes the cover instance for the box `placed` speaks of. */
  writeCover(out: Float32Array, offset: number, colour: RGBA): void {
    const { x, y, w, h, pageX, pageY, turned } = this.placed;
    out[offset] = x / this.scaleX;
    out[offset + 1] = y / this.scaleY;
    out[offset + 2] = w / this.scaleX;
    out[offset + 3] = h / this.scaleY;
    out[offset + 4] = x;
    out[offset + 5] = y;
    out[offset + 6] = pageX;
    out[offset + 7] = pageY;
    out[offset + 8] = colour[0];
    out[offset + 9] = colour[1];
    out[offset + 10] = colour[2];
    out[offset + 11] = colour[3];
    out[offset + 12] = turned ? 1 : 0;
  }

  /**
   * Queues the pass that fills the pages again for `batch`, ahead of the first
   * draw that reads them. The frame's first batch needs none, it is drawn
   * before the frame starts.
   */
  schedule(queue: RenderQueue, batch: number): void {
    if (batch <= this.scheduled) {
      return;
    }
    this.scheduled = batch;
    queue.enqueuePasses(encoder => this.encode(encoder, batch));
  }

  /** The bind group a cover draw reads a page through. */
  group(index: number): GPUBindGroup {
    const page = this.textured(index);
    page.group ??= this.device.createBindGroup({
      label: `Fill Coverage ${index} Bind Group`,
      layout: groupLayout(this.device, 'coverage'),
      entries: [
        { binding: 0, resource: page.view as GPUTextureView },
        { binding: 1, resource: page.samplesView as GPUTextureView },
      ],
    });
    return page.group;
  }

  /**
   * Encodes the passes that fill the pages for one batch of placements. The
   * first is the frame's own and runs ahead of it, and skips a page that
   * already holds what it would draw. A later one runs where the frame reached
   * the end of the pages, and always draws.
   *
   * `stamp` is the timestamp the frame's time is measured from. The first pass
   * encoded here takes it, and true comes back when one did, so the time a
   * frame is said to cost includes filling its atlas.
   */
  encode(encoder: GPUCommandEncoder, batch: number, stamp?: GPURenderPassTimestampWrites): boolean {
    let stamped = false;
    if (batch === 0) {
      this.drawn = true;
    }
    for (let i = 0; i < this.pages.length; i++) {
      const page = this.pages[i];
      let buffer: GPUBuffer | null = null;
      let length: number;
      if (batch === 0) {
        if (page.count === 0 || !(page.dirty || page.stale || page.count !== page.held)) {
          continue;
        }
        buffer = this.upload(page);
        length = page.length;
        page.stale = false;
      } else {
        // A run with no edges is still drawn, which clears the page: its
        // items have boxes there, and they have to read nothing.
        const run = this.later.get(batch * MAX_PAGES + i);
        if (!run) {
          continue;
        }
        length = run.length;
        if (length > 0) {
          buffer = uploadBuffer(
            this.device,
            'Fill Edges',
            run.edges.subarray(0, length),
            GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
          );
        }
        page.stale = true;
      }
      const pass = encoder.beginRenderPass({
        label: 'Fill Coverage',
        timestampWrites: stamp && !stamped ? stamp : undefined,
        colorAttachments: [
          {
            view: this.textured(i).view as GPUTextureView,
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          },
          {
            view: page.samplesView as GPUTextureView,
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      if (buffer && length > 0) {
        pass.setPipeline(
          markPipeline(
            this.ctx,
            this.device,
            'Fill Coverage',
            'FillCoverage',
            this.vertexManager,
            undefined,
            'normal',
            'fill-coverage',
          ),
        );
        pass.setBindGroup(0, this.sizeGroup());
        pass.setVertexBuffer(0, buffer);
        pass.draw(6, length / EDGE_STRIDE);
      }
      pass.end();
      stamped = stamp !== undefined;
    }
    return stamped;
  }

  /** Lets go of every texture and buffer, for a canvas that changed size or a device that is being dropped. */
  release(): void {
    for (const page of this.pages) {
      page.release();
    }
    this.sizeBuffer?.destroy();
    this.sizeBuffer = null;
    this.size = null;
  }

  /** A box on the page being filled, moving to the next one, or the next pass, where it does not fit. */
  private place(w: number, h: number): { x: number; y: number } {
    if (w > this.width || h > this.height) {
      // no page holds it, and looking for one would never end
      throw new Error(`[vega-webgpu] A fill of ${w}x${h} does not fit a page of the fill atlas.`);
    }
    for (;;) {
      const page = (this.pages[this.current] ??= new Page());
      const at = page.fit(w, h, this.width, this.height);
      if (at) {
        return at;
      }
      this.current++;
      if (this.current === MAX_PAGES) {
        this.batch++;
        this.current = 0;
        for (const each of this.pages) {
          each.repack();
        }
      }
    }
  }

  private laterRun(): EdgeRun {
    const key = this.batch * MAX_PAGES + this.current;
    let run = this.later.get(key);
    if (!run) {
      run = { edges: new Float32Array(0), length: 0 };
      this.later.set(key, run);
    }
    return run;
  }

  private textured(index: number): Page {
    const page = (this.pages[index] ??= new Page());
    if (!page.texture) {
      page.texture = this.device.createTexture({
        label: `Fill Coverage ${index}`,
        size: [this.width, this.height, 1],
        format: COVERAGE_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      page.samples = this.device.createTexture({
        label: `Fill Coverage Samples ${index}`,
        size: [this.width, this.height, 1],
        format: SAMPLES_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      page.view = page.texture.createView();
      page.samplesView = page.samples.createView();
      page.group = null;
      page.stale = true;
    }
    return page;
  }

  /** The page's own edge buffer, grown where it has to be and written again. */
  private upload(page: Page): GPUBuffer {
    const bytes = page.length * 4;
    if (!page.buffer || page.buffer.size < bytes) {
      // a queued draw of the frame before may still read the old one
      const old = page.buffer;
      if (old) {
        this.ctx._renderer.deferDestroy(old);
      }
      page.buffer = this.device.createBuffer({
        label: 'Fill Edges',
        size: Math.max(bytes, 4096, old ? old.size * 2 : 0),
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
    }
    if (bytes > 0) {
      this.device.queue.writeBuffer(page.buffer, 0, page.edges.buffer as ArrayBuffer, page.edges.byteOffset, bytes);
    }
    return page.buffer;
  }

  private sizeGroup(): GPUBindGroup {
    if (!this.size) {
      this.sizeBuffer = uploadBuffer(
        this.device,
        'Fill Page Size',
        new Float32Array([this.width, this.height, 0, 0]),
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        true,
      );
      this.size = this.device.createBindGroup({
        label: 'Fill Page Size Bind Group',
        layout: groupLayout(this.device, 'page'),
        entries: [{ binding: 0, resource: { buffer: this.sizeBuffer } }],
      });
    }
    return this.size;
  }
}

/**
 * Appends a shape's edges to a run, moved onto the page: `values` is the scale,
 * the shift into the item's box and the box on the page, as a placement records
 * them. A turned shape goes in with its two axes swapped.
 *
 * An item the clip cuts into leaves out the edges that cannot reach its box:
 * the ones above it, below it and left of it, since an edge only counts for
 * what lies on its left. One that reaches far outside is cut to the box before
 * it is written, because a zoomed map has coordinates a 32 bit float no longer
 * places to a fraction of a pixel.
 */
function writeEdges(
  run: EdgeRun,
  edges: Float64Array,
  values: readonly number[],
  cut: boolean,
  turned: boolean,
  subset: Uint32Array | null,
  from: number,
  to: number,
): void {
  const [sx, sy, tx, ty, l, t, r, b] = values;
  const count = subset ? to - from : edges.length / 4;
  // an edge cut to the box can come back as three
  reserve(run, count * EDGE_STRIDE * (cut ? 3 : 1));
  const out = run.edges;
  let o = run.length;
  for (let n = 0; n < count; n++) {
    const i = subset ? subset[from + n] : n * 4;
    const ax = edges[i] * sx + tx;
    const ay = edges[i + 1] * sy + ty;
    const bx = edges[i + 2] * sx + tx;
    const by = edges[i + 3] * sy + ty;
    const x0 = (turned ? ay : ax) + l;
    const y0 = (turned ? ax : ay) + t;
    const x1 = (turned ? by : bx) + l;
    const y1 = (turned ? bx : by) + t;
    if (cut) {
      if ((y0 <= t && y1 <= t) || (y0 >= b && y1 >= b) || (x0 <= l && x1 <= l)) {
        continue;
      }
      if (
        Math.min(x0, x1) < l - FAR ||
        Math.max(x0, x1) > r + FAR ||
        Math.min(y0, y1) < t - FAR ||
        Math.max(y0, y1) > b + FAR
      ) {
        o = writeCutEdge(out, o, x0, y0, x1, y1, l, t, r, b);
        continue;
      }
    }
    out[o] = x0;
    out[o + 1] = y0;
    out[o + 2] = x1;
    out[o + 3] = y1;
    out[o + 4] = l;
    out[o + 5] = t;
    out[o + 6] = r;
    out[o + 7] = b;
    o += EDGE_STRIDE;
  }
  run.length = o;
}

/**
 * One edge cut to the rows of its box, and then by its sides. The part left of
 * the box counts for nothing in it and is dropped. The part right of it counts
 * for the whole row whatever its slope, so it is stood upright just past the
 * right side.
 */
function writeCutEdge(
  out: Float32Array,
  offset: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  l: number,
  t: number,
  r: number,
  b: number,
): number {
  if (y0 === y1) {
    return offset;
  }
  const at = (limit: number, from: number, to: number): number => (limit - from) / (to - from);
  // the stretch of the edge inside the rows, as a range of its own parameter
  let u0 = 0;
  let u1 = 1;
  const top = at(t, y0, y1);
  const bottom = at(b, y0, y1);
  u0 = Math.max(u0, Math.min(top, bottom));
  u1 = Math.min(u1, Math.max(top, bottom));
  if (!(u1 > u0)) {
    return offset;
  }
  const stops = [u0, u1];
  if (x0 !== x1) {
    for (const side of [l, r]) {
      const u = at(side, x0, x1);
      if (u > u0 && u < u1) {
        stops.push(u);
      }
    }
    stops.sort((p, q) => p - q);
  }
  let o = offset;
  for (let i = 0; i + 1 < stops.length; i++) {
    const from = stops[i];
    const to = stops[i + 1];
    const middle = x0 + (x1 - x0) * ((from + to) / 2);
    if (middle < l) {
      continue;
    }
    const upright = middle > r;
    out[o] = upright ? r + 1 : x0 + (x1 - x0) * from;
    out[o + 1] = y0 + (y1 - y0) * from;
    out[o + 2] = upright ? r + 1 : x0 + (x1 - x0) * to;
    out[o + 3] = y0 + (y1 - y0) * to;
    out[o + 4] = l;
    out[o + 5] = t;
    out[o + 6] = r;
    out[o + 7] = b;
    o += EDGE_STRIDE;
  }
  return o;
}
