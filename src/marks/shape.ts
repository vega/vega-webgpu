import type { Bounds } from 'vega-scenegraph';
import type { GPUVegaCanvasContext, GPUVegaScene } from '../types/context.js';
import type { PathGeometry } from '../types/geometry.js';
import type { SceneShapeItem } from '../types/scene.js';
import { shape } from '../path/shapes.js';
import { fillShape, type FillShape } from '../path/fillShape.js';
import { itemTurn } from '../path/geometryForItem.js';
import { blendKey, needsBackdrop } from '../util/blend.js';
import type { Point } from '../types/geometry.js';
import { Color, type RGBA } from '../util/color.js';
import { DrawRun } from '../util/drawRun.js';
import { enqueueFills, fillOrigin, hasFill, type Fill } from './fill.js';
import {
  SEGMENT_STRIDE,
  segmentCount,
  segmentInstances,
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

/** What a cached shape keeps beside its fill, for the outline. */
interface ShapeOutline {
  /** Contours the outline is built from, so a hit never re-runs the shape generator. */
  lines: Point[][];
  /** What the outline is cut and ended by, which the fill geometry says nothing about. */
  outline: string;
  stroke: RGBA;
  strokeIsGradient: boolean;
  /** Whether the edges of a fill were built. An item with none, a border or a graticule, has no use for them. */
  filled: boolean;
  /** Segments the item last wrote into the held outline buffer, while its outline is unchanged. */
  count?: number;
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
  outlines: OutlineBuffer;
  /**
   * Per scene, because resources are shared by every mark of a type while the
   * render queue runs their draws at the end of the frame. One buffer between
   * them would leave every draw reading whichever mark wrote last.
   */
  outlineState: WeakMap<GPUVegaScene, OutlineState>;
  cache: GeometryCache<ShapeOutline>;
}

function getResources(device: GPUDevice, ctx: GPUVegaCanvasContext, vb: Bounds): ShapeResources {
  return getMarkResources(ctx, 'shape', device, vb, () => ({
    ...fillResources(ctx, device, vb, drawName, `${drawName}Stroke`),
    outlines: new OutlineBuffer(),
    outlineState: new WeakMap(),
    cache: geometryCache<ShapeOutline>(),
  }));
}

function draw(device: GPUDevice, ctx: GPUVegaCanvasContext, scene: GPUVegaScene, vb: Bounds): void {
  const items = markItems<SceneShapeItem>(scene);
  if (items.length === 0) {
    return;
  }

  const res = getResources(device, ctx, vb);

  const useCache = ctx._renderer.wgOptions.cacheShapes ?? true;
  const fillTarget = targetOf(ctx, device, drawName, res, res.bufferManager);
  const origin = fillOrigin(vb);

  // Solid fills share one draw in paint order, and a gradient fill or an outline
  // drawn on its own closes the run.
  const run = new DrawRun<Fill>(ctx._opaqueBackdrop, (fills, blend) => {
    enqueueFills(fillTarget, origin, fills, null, blend);
  });
  const outlineTarget = targetOf(ctx, device, res.outline.name, res.outline, res.bufferManager);
  // Outlines draw after the fills, from one buffer the scene keeps, as segments
  // with their own coverage, so a 0.2 px country border comes out even.
  const pending: { item: SceneShapeItem; lines: Point[][]; blend: string; kept: ShapeOutline | null }[] = [];
  // An outline only has to be rebuilt when something it is drawn from moved or
  // changed colour, which on a stroked choropleth is the difference between
  // rewriting a few hundred thousand segments a frame and rewriting none.
  let outlinesHeld = true;

  for (const item of items) {
    const blend = blendKey(item.blend);
    const fill = paintOf(item.fill, item.opacity, item.fillOpacity, item.bounds);
    const stroke = paintOf(item.stroke, item.opacity, item.strokeOpacity, item.bounds);
    let shapeGeom: PathGeometry | null = null;
    const geom = () => (shapeGeom ??= shape(ctx, item));
    const filled = hasFill(item);
    const [traced, lines, unchanged, kept] = tracedShape(res, item, stroke, filled, useCache, geom);

    if (filled) {
      // vega translates to the item before it calls the generator, so a shape
      // given an x or a y is filled there rather than at the origin
      const painted: Fill = { shape: traced, x: item.x || 0, y: item.y || 0, colour: fill.colour };
      if (fill.ramp) {
        run.flush();
        enqueueFills(fillTarget, origin, [painted], fill.ramp, blend);
      } else {
        run.add(painted, blend);
      }
    }
    // One draw per item, see needsBackdrop.
    const layered = needsBackdrop(blend, ctx._opaqueBackdrop);
    if (stroke.ramp || layered) {
      // A ramp is per item, so this one cannot join the held buffer below: its
      // own draw carries its own bind group. Neither can a layered blend, since
      // the held buffer draws after every fill where canvas strokes each item
      // before it fills the next.
      const own = stroke.colour[3] > 0 ? outlineInstances(item, lines, stroke.colour) : null;
      if (own) {
        run.flush();
        enqueueOutline(outlineTarget, own, stroke.ramp, blend);
      }
      if (kept) {
        kept.count = undefined;
      }
    } else {
      outlinesHeld &&= unchanged && kept?.count !== undefined;
      pending.push({ item, lines, blend, kept });
    }
  }
  run.flush();

  const state = res.outlineState.get(scene) ?? { buffer: null, capacity: 0, length: -1 };
  res.outlineState.set(scene, state);
  const heldCount = outlinesHeld ? pending.reduce((n, { kept }) => n + (kept?.count ?? 0), 0) : -1;
  const heldOutline = heldCount * SEGMENT_STRIDE === state.length && state.buffer !== null;
  // Which stretch of the buffer carries which blend, so one buffer can still
  // serve a mark whose items do not agree on it. A held buffer is not written,
  // so its stretches come from the counts the items wrote last time.
  const outlines = res.outlines;
  outlines.length = 0;
  const outlineRuns: { blend: string; start: number; count: number }[] = [];
  let segments = 0;
  for (const { item, lines, blend, kept } of pending) {
    let count = kept?.count ?? 0;
    if (!heldOutline) {
      const before = outlines.length;
      pushOutline(outlines, item, lines);
      count = (outlines.length - before) / SEGMENT_STRIDE;
      if (kept) {
        kept.count = count;
      }
    }
    const last = outlineRuns[outlineRuns.length - 1];
    if (last && last.blend === blend) {
      last.count += count;
    } else if (count > 0) {
      outlineRuns.push({ blend, start: segments, count });
    }
    segments += count;
  }
  state.length = segments * SEGMENT_STRIDE;

  if (segments > 0) {
    const buffer = outlineBuffer(device, state, outlines, heldOutline);
    for (const run of outlineRuns) {
      ctx._renderQueue.enqueue({
        pipeline: res.outline.pipelineFor(run.blend),
        drawCounts: [6, run.count, 0, run.start],
        vertexBuffers: [buffer],
        bindGroups: [outlineTarget.uniforms],
        clip: ctx._clip,
      });
    }
  }
}

/**
 * Appends one item's outline, contour by contour, as segment instances. A dash
 * splits each contour into its drawn runs first, which is the only way a shape
 * can carry one: its stroke is an extruded ribbon everywhere else.
 */
function pushOutline(out: OutlineBuffer, item: SceneShapeItem, lines: Point[][]): void {
  const width = item.strokeWidth ?? 1;
  const color = Color.from(item.stroke, item.opacity, item.strokeOpacity);
  const runs = outlineRuns(item, lines);
  if (!runs || color[3] <= 0) {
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
function outlineRuns(item: SceneShapeItem, lines: Point[][]): readonly (readonly Point[])[] | null {
  if (!item.stroke || (item.strokeWidth ?? 1) <= 0) {
    return null;
  }
  const runs = strokeRuns(lines, item, { dx: item.x || 0, dy: item.y || 0, angle: itemTurn(item) });
  return segmentCount(runs) === 0 ? null : runs;
}

/** The same runs as their own instance buffer, for an outline drawn on its own. */
function outlineInstances(item: SceneShapeItem, lines: Point[][], color: RGBA): Float32Array | null {
  const runs = outlineRuns(item, lines);
  if (!runs) {
    return null;
  }
  return segmentInstances(runs, color, item.strokeWidth ?? 1, strokeEnds(item));
}

interface OutlineState {
  buffer: GPUBuffer | null;
  capacity: number;
  length: number;
}

/**
 * The scene's own outline buffer, rewritten only when the outline changed.
 * writeBuffer is ordered on the queue, so a rewrite lands after the previous
 * frame's draws have read it.
 */
function outlineBuffer(device: GPUDevice, state: OutlineState, outlines: OutlineBuffer, held: boolean): GPUBuffer {
  if (state.buffer && held) {
    return state.buffer;
  }
  const bytes = new Uint8Array(outlines.data.buffer, 0, outlines.length * 4);
  if (!state.buffer || state.capacity < bytes.byteLength) {
    let capacity = Math.max(bytes.byteLength, 4096);
    if (state.buffer) {
      capacity = Math.max(capacity, state.capacity * 2);
    }
    state.buffer = device.createBuffer({
      label: `${drawName} Outline`,
      size: capacity,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    state.capacity = capacity;
  }
  device.queue.writeBuffer(state.buffer, 0, bytes, 0, bytes.byteLength);
  return state.buffer;
}

/**
 * A float buffer the shape mark keeps between frames. Outlines run to hundreds
 * of thousands of segments on a stroked choropleth, so growing a plain array a
 * number at a time and converting it back cost more than everything else the
 * mark does.
 */
class OutlineBuffer {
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
): [shape: FillShape, lines: Point[][], unchanged: boolean, kept: ShapeOutline | null] {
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
    return [entry.shape, kept.lines, unchanged, kept];
  }

  const shapeGeom = geom();
  // vega rotates before it calls the generator, so a shape given an angle is
  // filled turned
  const traced = filled ? fillShape(shapeGeom, { angle: itemTurn(item), scaleX: 1, scaleY: 1 }) : NO_FILL;

  if (!useCache) {
    return [traced, shapeGeom.lines, false, null];
  }
  const kept: ShapeOutline = { lines: shapeGeom.lines, outline, stroke, strokeIsGradient, filled };
  cacheFill(res.cache, item, item, traced, kept);
  return [traced, shapeGeom.lines, false, kept];
}

export default { draw } satisfies MarkModule;
