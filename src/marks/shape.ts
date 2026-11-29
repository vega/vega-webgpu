import type { Bounds } from 'vega-scenegraph';
import type { GPUVegaCanvasContext, GPUVegaScene } from '../types/context.js';
import type { PathGeometry } from '../types/geometry.js';
import type { SceneShapeItem } from '../types/scene.js';
import { ShapeTracer } from '../path/shapes.js';
import { fillShape, type FillShape } from '../path/fillShape.js';
import { itemTurn } from '../path/geometryForItem.js';
import { blendKey, needsBackdrop } from '../util/blend.js';
import type { Point } from '../types/geometry.js';
import { Color, type RGBA } from '../util/color.js';
import type { FillAtlas } from '../util/fillAtlas.js';
import { groupLayout } from '../util/webgpu.js';
import { enqueueFills, fillOrigin, hasFill } from './fill.js';
import {
  SEGMENT_STRIDE,
  segmentCount,
  segmentInstances,
  writeCoverInstance,
  writeSegments,
  enqueueOutline,
  getMarkResources,
  markItems,
  cacheFill,
  cachedFill,
  geometryCache,
  sameColor,
  type GeometryCache,
  fillResources,
  type FillResources,
  strokeEnds,
  strokeRuns,
  type MarkModule,
  paintOf,
  targetOf,
  type Paint,
} from './util.js';

const drawName = 'Shape';

/** Floats per cover row: the thirteen FillAtlas.writeCover writes, padded to the four vectors the shader reads. */
const COVER_ROW = 16;

/** What a cached shape keeps beside its fill, for the outline. */
interface ShapeOutline {
  /**
   * What the outline is built from, so a hit never re-runs the shape generator.
   * Its `lines` are only made for an item that is stroked.
   */
  geom: PathGeometry;
  /** What the outline is cut and ended by, which the fill geometry says nothing about. */
  outline: string;
  stroke: RGBA;
  strokeIsGradient: boolean;
  /** Whether the edges of a fill were built. An item with none, a border or a graticule, has no use for them. */
  filled: boolean;
  /** The instance the item last wrote from in the held buffer, while what it wrote there still stands. */
  at?: number;
  /** How many it wrote, the cover of its fill and the segments of its outline together. */
  count: number;
  /** Whether the first of them is a cover, and whether the segments of its outline are there. */
  covered: boolean;
  stroked: boolean;
}

/**
 * Everything the stroke outline is built from beyond the contours and the
 * colour. The held buffer is only reused while this is unchanged, so a dash,
 * a cap or a join toggled on an existing item redraws: none of them moves a
 * vertex of the fill, and a cap or a join does not even change the segment
 * count the hold falls back on.
 */
function outlineSignature(item: SceneShapeItem): string {
  return [
    item.strokeDash?.join(' ') ?? '',
    item.strokeDashOffset ?? 0,
    item.strokeCap ?? '',
    item.strokeJoin ?? '',
    item.strokeMiterLimit ?? '',
  ].join('|');
}

interface ShapeResources extends FillResources {
  /** Where the instances of a scene are gathered before they are uploaded. */
  instances: InstanceBuffer;
  /**
   * Per scene, because resources are shared by every mark of a type while the
   * render queue runs their draws at the end of the frame. One buffer between
   * them would leave every draw reading whichever mark wrote last.
   */
  held: WeakMap<GPUVegaScene, HeldPaint>;
  cache: GeometryCache<ShapeOutline>;
}

function getResources(device: GPUDevice, ctx: GPUVegaCanvasContext, vb: Bounds): ShapeResources {
  return getMarkResources(ctx, 'shape', device, vb, () => ({
    ...fillResources(ctx, device, vb, drawName, `${drawName}Stroke`),
    instances: new InstanceBuffer(),
    held: new WeakMap(),
    cache: geometryCache<ShapeOutline>(),
  }));
}

/** One item of the mark, and what of it goes where this frame. */
interface Part {
  item: SceneShapeItem;
  blend: string;
  shape: FillShape;
  geom: PathGeometry;
  kept: ShapeOutline | null;
  fill: Paint;
  stroke: Paint;
  /** The fill is a cover in the held buffer. A fill that is not is drawn on its own. */
  covered: boolean;
  ownFill: boolean;
  /** The outline is in the held buffer. One that is not is drawn on its own. */
  stroked: boolean;
  /** Instances the item has in the held buffer. */
  count: number;
}

/** A stretch of the held buffer one draw paints. */
interface PaintRun {
  blend: string;
  start: number;
  count: number;
  /** The page of the fill atlas its covers read, or -1 while it has none. */
  page: number;
  batch: number;
}

/**
 * A shape is filled and then stroked before the next one is filled, which is
 * the order canvas paints them in and the one that shows wherever two shapes
 * share a border: the later fill covers the inner half of the earlier stroke.
 *
 * So the cover quad of each fill and the segments of its outline go into one
 * buffer in that order, and one draw paints a run of items from it. A draw per
 * fill and one per outline would be the same picture at twice the items in
 * draws, which a map of three thousand counties cannot afford.
 *
 * The buffer is the scene's own and is only written again when an outline or
 * the order changed. A cover in it carries nothing but the number of its row,
 * and the rows, where a fill's colour and its place in the fill atlas are, sit
 * in a second small buffer. A hover that recolours one county writes one row.
 *
 * What cannot share a draw is drawn on its own in its place: a fill or a
 * stroke from a ramp, which brings its own bind group, and an item whose blend
 * needs the backdrop, which has to meet the frame alone.
 */
function draw(device: GPUDevice, ctx: GPUVegaCanvasContext, scene: GPUVegaScene, vb: Bounds): void {
  const items = markItems<SceneShapeItem>(scene);
  if (items.length === 0) {
    return;
  }

  const res = getResources(device, ctx, vb);

  const useCache = ctx._renderer.wgOptions.cacheShapes ?? true;
  const fillTarget = targetOf(ctx, device, drawName, res, res.bufferManager);
  const outlineTarget = targetOf(ctx, device, res.outline.name, res.outline, res.bufferManager);
  const origin = fillOrigin(vb);

  const parts: Part[] = [];
  // The buffer only has to be written again when an outline in it moved or
  // changed colour, or an item joined, left or changed place, which on a
  // stroked choropleth is the difference between rewriting a few hundred
  // thousand segments a frame and rewriting none.
  let stands = true;
  let instances = 0;
  let rows = 0;
  const tracer = new ShapeTracer(ctx);
  try {
    for (const item of items) {
      const blend = blendKey(item.blend);
      const fill = paintOf(item.fill, item.opacity, item.fillOpacity, item.bounds);
      const stroke = paintOf(item.stroke, item.opacity, item.strokeOpacity, item.bounds);
      let shapeGeom: PathGeometry | null = null;
      const geom = () => (shapeGeom ??= tracer.trace(item));
      const filled = hasFill(item);
      const [traced, outlineGeom, unchanged, kept] = tracedShape(res, item, stroke, filled, useCache, geom);

      // One draw per item, see needsBackdrop.
      const layered = needsBackdrop(blend, ctx._opaqueBackdrop);
      const covered = filled && !fill.ramp && !layered;
      const stroked = !stroke.ramp && !layered;
      const inPlace =
        kept !== null &&
        kept.at === instances &&
        kept.covered === covered &&
        kept.stroked === stroked &&
        (unchanged || !stroked);
      stands &&= inPlace;
      const count = inPlace ? kept.count : 0;
      instances += count;
      if (covered) {
        rows++;
      }
      parts.push({
        item,
        blend,
        shape: traced,
        geom: outlineGeom,
        kept,
        fill,
        stroke,
        covered,
        ownFill: filled && !covered,
        stroked,
        count,
      });
    }
  } finally {
    tracer.done();
  }

  const state = heldPaint(res, scene);
  stands &&= instances * SEGMENT_STRIDE === state.length;
  const buffer = heldBuffer(device, ctx, res, state, parts, stands);
  const rowGroup = rows > 0 ? coverRows(device, ctx, state, rows) : null;

  const queue = ctx._renderQueue;
  const uniforms = outlineTarget.uniforms;
  let atlas: FillAtlas | null = null;
  let run: PaintRun | null = null;
  const flush = (): void => {
    const drawn = run;
    run = null;
    if (!drawn || !buffer) {
      return;
    }
    const drawCounts: [number, number, number, number] = [6, drawn.count, 0, drawn.start];
    const vertexBuffers = [buffer];
    if (!atlas || !rowGroup || drawn.page < 0) {
      // Nothing in the run reads a page, so it draws as the outlines it is. A
      // cover the atlas gave no box, clipped away whole, draws nothing there.
      const pipeline = res.outline.pipelineFor(drawn.blend);
      queue.enqueue({ pipeline, drawCounts, vertexBuffers, bindGroups: [uniforms], clip: ctx._clip });
      return;
    }
    atlas.schedule(queue, drawn.batch);
    queue.enqueue({
      pipeline: res.outline.coverPipelineFor(drawn.blend),
      drawCounts,
      vertexBuffers,
      bindGroups: [uniforms, atlas.group(drawn.page), rowGroup],
      clip: ctx._clip,
    });
  };

  let at = 0;
  let row = 0;
  // the rows that differ from what the row buffer holds
  let firstRow = rows;
  let lastRow = -1;
  for (const part of parts) {
    const { item, blend, fill, stroke } = part;
    // vega translates to the item before it calls the generator, so a shape
    // given an x or a y is filled there rather than at the origin
    const x = item.x || 0;
    const y = item.y || 0;
    if (part.ownFill) {
      flush();
      enqueueFills(fillTarget, origin, [{ shape: part.shape, x, y, colour: fill.colour }], fill.ramp, blend);
    }
    if (part.count > 0) {
      if (run !== null && (run as PaintRun).blend !== blend) {
        flush();
      }
      let page = -1;
      let batch = 0;
      if (part.covered) {
        atlas ??= ctx._renderer.fillAtlas(device);
        if (atlas.add(part.shape, x, y, origin[0], origin[1], ctx._clip)) {
          atlas.writeCover(coverRow, 0, fill.colour);
          page = atlas.placed.page;
          batch = atlas.placed.batch;
          // a draw reads one page, so a run that crosses onto the next is split there
          const open = run as PaintRun | null;
          if (open !== null && open.page >= 0 && (open.page !== page || open.batch !== batch)) {
            flush();
          }
        } else {
          coverRow.fill(0);
        }
        if (keepRow(state.rows, row, coverRow)) {
          firstRow = Math.min(firstRow, row);
          lastRow = row;
        }
        row++;
      }
      run ??= { blend, start: at, count: 0, page: -1, batch: 0 };
      if (page >= 0) {
        run.page = page;
        run.batch = batch;
      }
      run.count += part.count;
      at += part.count;
    }
    if (!part.stroked) {
      // A ramp is per item and brings its own bind group, and a layered blend
      // meets the frame alone, so neither outline can be in the held buffer.
      const own = stroke.colour[3] > 0 ? outlineInstances(item, part.geom, stroke.colour) : null;
      if (own) {
        flush();
        enqueueOutline(outlineTarget, own, stroke.ramp, blend);
      }
    }
  }
  flush();

  if (lastRow >= firstRow && state.rowBuffer) {
    device.queue.writeBuffer(
      state.rowBuffer,
      firstRow * COVER_ROW * 4,
      state.rows as Float32Array<ArrayBuffer>,
      firstRow * COVER_ROW,
      (lastRow - firstRow + 1) * COVER_ROW,
    );
  }
}

/** The row being written, before it is compared with the one the buffer holds. */
const coverRow = new Float32Array(COVER_ROW);

/** Copies a row into the rows a scene holds, and says whether that changed it. */
function keepRow(rows: Float32Array, row: number, values: Float32Array): boolean {
  const at = row * COVER_ROW;
  let changed = false;
  for (let i = 0; i < COVER_ROW; i++) {
    if (rows[at + i] !== values[i]) {
      rows[at + i] = values[i];
      changed = true;
    }
  }
  return changed;
}

/**
 * Appends one item's outline, contour by contour, as segment instances. A dash
 * splits each contour into its drawn runs first, which is the only way a shape
 * can carry one: its stroke is an extruded ribbon everywhere else.
 */
function pushOutline(out: InstanceBuffer, item: SceneShapeItem, geom: PathGeometry): void {
  const width = item.strokeWidth ?? 1;
  const color = Color.from(item.stroke, item.opacity, item.strokeOpacity);
  const runs = color[3] > 0 ? outlineRuns(item, geom) : null;
  if (!runs) {
    return;
  }
  const needed = segmentCount(runs) * SEGMENT_STRIDE;
  out.length = writeSegments(out.reserve(needed), out.length, runs, color, width, strokeEnds(item));
}

/**
 * The drawn runs of one item's outline, or null when it has none.
 *
 * Placed the way the fill is: vega translates to the item and rotates before it
 * calls the generator and strokes the path it filled, so an outline walked off
 * the raw contours was drawn at the origin whatever the item's x, y and angle
 * said. A geo shape has nothing to place, so a choropleth's contours are not
 * copied.
 */
function outlineRuns(item: SceneShapeItem, geom: PathGeometry): readonly (readonly Point[])[] | null {
  if (!item.stroke || (item.strokeWidth ?? 1) <= 0) {
    return null;
  }
  const runs = strokeRuns(geom.lines, item, { dx: item.x || 0, dy: item.y || 0, angle: itemTurn(item) });
  return segmentCount(runs) === 0 ? null : runs;
}

/** The same runs as their own instance buffer, for an outline drawn on its own. */
function outlineInstances(item: SceneShapeItem, geom: PathGeometry, color: RGBA): Float32Array | null {
  const runs = outlineRuns(item, geom);
  if (!runs) {
    return null;
  }
  return segmentInstances(runs, color, item.strokeWidth ?? 1, strokeEnds(item));
}

/** What a scene keeps on the GPU between frames. */
interface HeldPaint {
  /** The covers and segments of its items, in paint order. */
  buffer: GPUBuffer | null;
  capacity: number;
  /** Floats of it in use, which is what a frame has to add up to for it to stand. */
  length: number;
  /** The cover rows as the row buffer holds them, so a frame only uploads the ones that changed. */
  rows: Float32Array;
  rowBuffer: GPUBuffer | null;
  rowGroup: GPUBindGroup | null;
}

function heldPaint(res: ShapeResources, scene: GPUVegaScene): HeldPaint {
  let state = res.held.get(scene);
  if (!state) {
    state = { buffer: null, capacity: 0, length: -1, rows: new Float32Array(0), rowBuffer: null, rowGroup: null };
    res.held.set(scene, state);
  }
  return state;
}

/**
 * The scene's own instance buffer, written again only when `stands` is false:
 * a cover instance for each fill that shares the draw, then the segments of
 * that item's outline. Null when the scene has nothing to put in one.
 *
 * writeBuffer is ordered on the queue, so a rewrite lands after the previous
 * frame's draws have read it.
 */
function heldBuffer(
  device: GPUDevice,
  ctx: GPUVegaCanvasContext,
  res: ShapeResources,
  state: HeldPaint,
  parts: Part[],
  stands: boolean,
): GPUBuffer | null {
  if (stands) {
    return state.buffer;
  }
  const out = res.instances;
  out.length = 0;
  let row = 0;
  for (const part of parts) {
    const start = out.length;
    if (part.covered) {
      out.length = writeCoverInstance(out.reserve(SEGMENT_STRIDE), out.length, row++);
    }
    if (part.stroked) {
      pushOutline(out, part.item, part.geom);
    }
    part.count = (out.length - start) / SEGMENT_STRIDE;
    const kept = part.kept;
    if (kept) {
      kept.at = start / SEGMENT_STRIDE;
      kept.count = part.count;
      kept.covered = part.covered;
      kept.stroked = part.stroked;
    }
  }
  state.length = out.length;
  if (out.length === 0) {
    return null;
  }
  const bytes = out.length * 4;
  if (!state.buffer || state.capacity < bytes) {
    if (state.buffer) {
      // a draw the frame before queued may still read it
      ctx._renderer.deferDestroy(state.buffer);
    }
    const capacity = Math.max(bytes, 4096, state.capacity * 2);
    state.buffer = device.createBuffer({
      label: `${drawName} Instances`,
      size: capacity,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    state.capacity = capacity;
  }
  device.queue.writeBuffer(state.buffer, 0, out.data.buffer as ArrayBuffer, 0, bytes);
  return state.buffer;
}

/**
 * The group the scene's cover rows are read through, with room for `count` of
 * them. A buffer made new holds nothing, and its rows are set to what no row
 * equals so that the frame writes every one.
 */
function coverRows(device: GPUDevice, ctx: GPUVegaCanvasContext, state: HeldPaint, count: number): GPUBindGroup {
  if (state.rowGroup && state.rows.length >= count * COVER_ROW) {
    return state.rowGroup;
  }
  if (state.rowBuffer) {
    ctx._renderer.deferDestroy(state.rowBuffer);
  }
  const held = Math.max(count, 64, (state.rows.length / COVER_ROW) * 2);
  state.rows = new Float32Array(held * COVER_ROW).fill(NaN);
  state.rowBuffer = device.createBuffer({
    label: `${drawName} Cover Rows`,
    size: held * COVER_ROW * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  state.rowGroup = device.createBindGroup({
    label: `${drawName} Cover Rows Bind Group`,
    layout: groupLayout(device, 'covers'),
    entries: [{ binding: 0, resource: { buffer: state.rowBuffer } }],
  });
  return state.rowGroup;
}

/**
 * A float buffer the shape mark keeps between frames, to gather a scene's
 * instances in. Outlines run to hundreds of thousands of segments on a stroked
 * choropleth, so growing a plain array a number at a time and converting it
 * back cost more than everything else the mark does.
 */
class InstanceBuffer {
  data = new Float32Array(0);
  length = 0;

  /** Room for `n` more floats, returning the buffer to write into. */
  reserve(n: number): Float32Array {
    if (this.length + n > this.data.length) {
      let size = Math.max(4096, this.data.length * 2);
      while (size < this.length + n) {
        size *= 2;
      }
      const grown = new Float32Array(size);
      grown.set(this.data.subarray(0, this.length));
      this.data = grown;
    }
    return this.data;
  }
}

/** What an item with no fill carries in place of its edges. */
const NO_FILL: FillShape = { edges: new Float64Array(0), bounds: [0, 0, 0, 0], turned: false };

/**
 * The shape an item fills and the contours its outline walks, traced again
 * only when the item changed.
 */
function tracedShape(
  res: ShapeResources,
  item: SceneShapeItem,
  strokePaint: Paint,
  filled: boolean,
  useCache: boolean,
  geom: () => PathGeometry,
): [shape: FillShape, geom: PathGeometry, unchanged: boolean, kept: ShapeOutline | null] {
  const stroke = strokePaint.colour;
  const strokeIsGradient = strokePaint.ramp !== null;

  const outline = outlineSignature(item);
  // Keyed by the item itself, which vega keeps across re-renders of the same
  // tuple. A datum id is not unique: a county split across several polygons is
  // several items sharing one id, and they would then share one entry.
  const entry = useCache ? cachedFill(res.cache, item, item) : undefined;
  // an entry traced while the item had no fill has no edges to hand back
  if (entry && (entry.extra.filled || !filled)) {
    const kept = entry.extra;
    const unchanged =
      outline === kept.outline && strokeIsGradient === kept.strokeIsGradient && sameColor(stroke, kept.stroke);
    kept.outline = outline;
    kept.stroke = stroke;
    kept.strokeIsGradient = strokeIsGradient;
    return [entry.shape, kept.geom, unchanged, kept];
  }

  const shapeGeom = geom();
  // vega rotates before it calls the generator, so a shape given an angle is
  // filled turned
  const traced = filled ? fillShape(shapeGeom, { angle: itemTurn(item), scaleX: 1, scaleY: 1 }) : NO_FILL;

  if (!useCache) {
    return [traced, shapeGeom, false, null];
  }
  const kept: ShapeOutline = {
    geom: shapeGeom,
    outline,
    stroke,
    strokeIsGradient,
    filled,
    count: 0,
    covered: false,
    stroked: false,
  };
  cacheFill(res.cache, item, item, traced, kept);
  return [traced, shapeGeom, false, kept];
}

export default { draw } satisfies MarkModule;
