import type { Bounds } from 'vega-scenegraph';
import type { GPUVegaCanvasContext, GPUVegaScene } from '../types/context.js';
import type { SceneSymbolExt } from '../types/scene.js';
import geometryForItem, { itemTurn } from '../path/geometryForItem.js';
import { symbol as symbolShapeGeometry } from '../path/shapes.js';
import { DASH_FLATNESS } from '../path/geometryForPath.js';
import { BufferManager, bufferPool, HeldBuffers, uploadBuffer } from '../util/bufferManager.js';
import { LruMap } from '../util/lru.js';
import { blendKey, needsBackdrop } from '../util/blend.js';
import { maxScatterRows, scatterRows } from '../util/scatterRows.js';
import { Color } from '../util/color.js';
import { hasSdf, sdfMiter } from '../shaders/symbolSdf.js';
import { joinStyleOf } from '../util/join.js';
import { VertexBufferManager } from '../util/vertexManager.js';
import {
  outlinePipelines,
  type OutlinePipelines,
  dashPatternOf,
  enqueueOutline,
  segmentInstances,
  strokeRuns,
  vertexData,
  getMarkResources,
  instanceScratch,
  markItems,
  blendPipelines,
  markPipeline,
  strokeEnds,
  type MarkModule,
  drawUniforms,
  enqueueFill,
  paintColour,
  rampOf,
  targetOf,
  type DrawTarget,
  type Ramp,
} from './util.js';
import { DrawRun } from '../util/drawRun.js';

const drawName = 'Symbol';
// Bounds the triangulated-shape cache. `size` is continuous, so a size-encoded
// chart would otherwise mint a GPU buffer per distinct size, forever.
const MAX_SHAPE_CACHE = 256;

/** Cached triangulated fill/stroke geometry for one (shape, size, strokeWidth). */
interface ShapeGeometry {
  fill: GPUBuffer | null;
  fillCount: number;
  stroke: GPUBuffer | null;
  strokeCount: number;
}

interface SymbolResources {
  device: GPUDevice;
  bufferManager: BufferManager;
  // Analytic circle path (crisp, the common scatter-plot case).
  circlePipelineFor: (blend: string) => GPURenderPipeline;
  // Triangulated shapes, instanced per (shape, size).
  shapePipelineFor: (blend: string) => GPURenderPipeline;
  shapeCache: LruMap<string, ShapeGeometry>;
  /** Pipelines for an outline drawn through the segment shader. */
  outline: OutlinePipelines;
  sdfVertexManager: VertexBufferManager;
  quadGeometry: GPUBuffer;
  // Per-vertex-colored triangles for gradient-filled symbols (rare, e.g. a
  // legend swatch): one non-instanced draw per item.
  colorVertexManager: VertexBufferManager;
  solidPipelineFor: (blend: string) => GPURenderPipeline;
  gradientPipelineFor: (blend: string) => GPURenderPipeline;
  /** Circle rows of the large marks, by heldKey. */
  held: HeldBuffers<HeldCircles>;
}

function getResources(device: GPUDevice, ctx: GPUVegaCanvasContext, vb: Bounds): SymbolResources {
  return getMarkResources(ctx, 'symbol', device, vb, () => {
    const bufferManager = new BufferManager(device, drawName);
    const circleVertexManager = new VertexBufferManager(
      ['float32x2'], // position
      // center, radius, fill color, stroke color, stroke width
      ['float32x2', 'float32', 'unorm16x4', 'unorm16x4', 'float32'],
    );
    const circlePipelineFor = blendPipelines(ctx, device, drawName, drawName, circleVertexManager);
    const shapeVertexManager = new VertexBufferManager(
      ['float32x2'], // geometry position (centered on origin)
      ['float32x2', 'unorm16x4', 'float32'], // instance center, color, angle
    );
    const shapePipelineFor = blendPipelines(ctx, device, `${drawName}Shape`, 'SymbolShape', shapeVertexManager);
    const sdfVertexManager = new VertexBufferManager(
      ['float32x2'], // unit quad position
      // center, size, fill color, stroke color, stroke width, angle
      ['float32x2', 'float32', 'unorm16x4', 'unorm16x4', 'float32', 'float32'],
    );
    // One square for both the circle and the sdf quads: nothing culls, so the
    // winding the two used to differ by was never observable.
    const quadGeometry = bufferManager.createGeometryBuffer(
      Float32Array.from([-1, -1, -1, 1, 1, -1, 1, -1, -1, 1, 1, 1]),
      true,
    );
    const colorVertexManager = new VertexBufferManager(['float32x2', 'float32x4']); // position, color
    const solidPipelineFor = blendPipelines(ctx, device, `${drawName}Solid`, 'SolidFill', colorVertexManager);
    // a dashed outline draws as segments, the way a dashed line and a dashed
    // group border already do
    const outline = outlinePipelines(ctx, device, `${drawName}Dash`);
    // a gradient fill under a blend needs its own pipeline too
    const gradientPipelineFor = blendPipelines(ctx, device, `${drawName}Gradient`, 'GradientFill', colorVertexManager);
    return {
      device,
      bufferManager,
      circlePipelineFor,
      shapePipelineFor,
      // a draw queued this frame may still read an evicted one, so the pool frees it later
      shapeCache: new LruMap<string, ShapeGeometry>(MAX_SHAPE_CACHE, ({ fill, stroke }) => {
        if (fill) {
          bufferPool(device).hold(fill);
        }
        if (stroke) {
          bufferPool(device).hold(stroke);
        }
      }),
      outline,
      sdfVertexManager,
      quadGeometry,
      colorVertexManager,
      solidPipelineFor,
      gradientPipelineFor,
      held: new HeldBuffers(bufferPool(device)),
    };
  });
}

function draw(device: GPUDevice, ctx: GPUVegaCanvasContext, scene: GPUVegaScene, vb: Bounds): void {
  const items = markItems<SceneSymbolExt>(scene);
  if (items.length === 0) {
    return;
  }

  const res = getResources(device, ctx, vb);
  // every symbol pipeline shares the layout, so one group serves each shape and blend
  const uniforms = drawUniforms(ctx, device);
  if (items.length >= HELD_MIN_ITEMS && drawHeldCircles(ctx, device, res, uniforms, scene, items)) {
    return;
  }
  // Built for the first dashed or gradient symbol, and kept for the rest.
  let outline: DrawTarget | null = null;
  let gradient: DrawTarget | null = null;
  const outlineTarget = () => (outline ??= targetOf(ctx, device, res.outline.name, res.outline, res.bufferManager));
  const gradientTarget = () =>
    (gradient ??= targetOf(
      ctx,
      device,
      `${drawName}Fill`,
      { pipelineFor: res.solidPipelineFor, gradientPipelineFor: res.gradientPipelineFor },
      res.bufferManager,
    ));

  const run = new DrawRun<SceneSymbolExt>(ctx._opaqueBackdrop, (symbols, runBlend) => {
    const shape = symbolShape(symbols[0]);
    if (shape === 'circle') {
      const instanceBuffer = res.bufferManager.createInstanceBuffer(quadInstances(symbols, true));
      ctx._renderQueue.enqueue({
        pipeline: res.circlePipelineFor(runBlend),
        drawCounts: [6, symbols.length],
        vertexBuffers: [res.quadGeometry, instanceBuffer],
        bindGroups: [uniforms],
        clip: ctx._clip,
      });
    } else if (hasSdf(shape)) {
      const pipeline = markPipeline(
        ctx,
        device,
        `${drawName}Sdf ${shape}`,
        `SymbolSdf:${shape}`,
        res.sdfVertexManager,
        undefined,
        runBlend,
      );
      const instanceBuffer = res.bufferManager.createInstanceBuffer(quadInstances(symbols, false));
      ctx._renderQueue.enqueue({
        pipeline,
        drawCounts: [6, symbols.length],
        vertexBuffers: [res.quadGeometry, instanceBuffer],
        bindGroups: [uniforms],
        clip: ctx._clip,
      });
    } else {
      drawShapeGroup(ctx, res, uniforms, runBlend, symbols);
    }
  });

  for (const item of items) {
    const blend = blendKey(item.blend);
    // A dashed outline cannot come from a shader that draws the whole ring, so
    // the shape is walked and dashed. The fill still goes through the normal
    // run, with the stroke taken off it so it is not drawn solid underneath.
    const dash = dashPatternOf(item);
    // A ramp cannot come out of the distance function either, so a gradient
    // stroke takes the same walk a dash does, and so does a join it cannot draw.
    const strokeRamp = rampOf(item.stroke, item.bounds);
    const fillRamp = rampOf(item.fill, item.bounds);
    if (dash || strokeRamp || walksJoin(item)) {
      run.flush();
      // The fill first, which is the order canvas paints them in. Drawn after
      // the dash it covers the inner half of every run.
      const filled = { ...item, stroke: undefined } as SceneSymbolExt;
      if (fillRamp) {
        drawGradientSymbol(ctx, gradientTarget(), filled, fillRamp, blend);
      } else if (item.fill) {
        run.add(filled, blend, runKey(filled));
        run.flush();
      }
      drawSymbolOutline(ctx, outlineTarget(), item, blend, dash, strokeRamp);
      continue;
    }
    // Gradient fills need the gradient pipeline and are drawn one at a time.
    if (fillRamp) {
      run.flush();
      drawGradientSymbol(ctx, gradientTarget(), item, fillRamp, blend);
      continue;
    }
    run.add(item, blend, runKey(item));
  }
  run.flush();
}

/** vega's defaults, which a symbol that sets neither is drawn with. */
const symbolShape = (item: SceneSymbolExt): string => item.shape || 'circle';

/**
 * Whether a stroked shape's outline is walked rather than drawn by its distance
 * function, which can only miter. That is a shape whose sharpest corner the
 * item's limit would cut. Not the triangulated mesh, whose bevel on a wedge
 * sticks out of its base.
 */
function walksJoin(item: SceneSymbolExt): boolean {
  const shape = symbolShape(item);
  if (!hasSdf(shape) || !strokeWidthOf(item)) {
    return false;
  }
  const { style, miterLimit } = joinStyleOf(item);
  return style === 'miter' && sdfMiter(shape) > miterLimit;
}
const symbolSize = (item: SceneSymbolExt): number => item.size ?? 64;

/**
 * What a symbol shares a draw on, beside its blend. A circle and a shape with a
 * distance function are one instanced quad each, so a run can hold any mix of
 * sizes, stroke widths and angles. A triangulated shape shares its geometry
 * buffer, so those have to agree as well.
 */
function runKey(item: SceneSymbolExt): string {
  const shape = symbolShape(item);
  return shape === 'circle' || hasSdf(shape) ? shape : `${shape}|${symbolSize(item)}|${strokeWidthOf(item)}`;
}

/** The width a triangulated symbol's shared geometry is built at. */
function strokeWidthOf(item: SceneSymbolExt): number {
  return item.stroke ? (item.strokeWidth ?? 1) : 0;
}

/**
 * A symbol's outline, dashed. Its shape is a path like any other, so the same
 * contour walk serves. Scale is already baked in by `size`, so only the item's
 * rotation and position apply. A line legend's swatch is a `symbol` with
 * `shape: 'stroke'` and a dash, which is where this shows.
 */
function drawSymbolOutline(
  ctx: GPUVegaCanvasContext,
  target: DrawTarget,
  item: SceneSymbolExt,
  blend: string,
  pattern: number[] | null,
  ramp: Ramp | null,
): void {
  if (!item.stroke) {
    return;
  }
  // A dash is measured along the contour, so it takes the coarse one whatever
  // the ratio. A solid outline is only drawn on it and takes the fine one.
  const geom = symbolShapeGeometry(ctx, symbolShape(item), symbolSize(item), pattern ? DASH_FLATNESS : undefined);
  const data = segmentInstances(
    strokeRuns(geom.lines, item, { dx: item.x || 0, dy: item.y || 0, angle: itemTurn(item) }),
    paintColour(item.stroke, item.opacity, item.strokeOpacity, ramp),
    item.strokeWidth ?? 1,
    strokeEnds(item),
  );
  if (!data) {
    return;
  }
  enqueueOutline(target, data, ramp, blend);
}

function drawShapeGroup(
  ctx: GPUVegaCanvasContext,
  res: SymbolResources,
  bindGroup: GPUBindGroup,
  blend: string,
  group: SceneSymbolExt[],
): void {
  const first = group[0];
  const shape = symbolShape(first);
  const size = symbolSize(first);
  const key = `${shape}|${size}|${strokeWidthOf(first)}`;
  // A shape with no distance function is triangulated, and this used to draw it
  // through the one pipeline whatever the item asked for, so it never blended.
  const pipeline = res.shapePipelineFor(blend);
  const geom = getShapeGeometry(res, ctx, key, shape, size, first.strokeWidth ?? 1);

  if (geom.fill && geom.fillCount > 0) {
    const instances = instanceData(group, false);
    if (instances.count > 0) {
      ctx._renderQueue.enqueue({
        pipeline,
        drawCounts: [geom.fillCount, instances.count],
        vertexBuffers: [geom.fill, res.bufferManager.createInstanceBuffer(instances.data)],
        bindGroups: [bindGroup],
        clip: ctx._clip,
      });
    }
  }

  if (geom.stroke && geom.strokeCount > 0) {
    const instances = instanceData(group, true);
    if (instances.count > 0) {
      ctx._renderQueue.enqueue({
        pipeline,
        drawCounts: [geom.strokeCount, instances.count],
        vertexBuffers: [geom.stroke, res.bufferManager.createInstanceBuffer(instances.data)],
        bindGroups: [bindGroup],
        clip: ctx._clip,
      });
    }
  }
}

/** Draws one gradient-filled symbol: gradient fill + solid stroke, triangulated. */
function drawGradientSymbol(
  ctx: GPUVegaCanvasContext,
  target: DrawTarget,
  item: SceneSymbolExt,
  ramp: Ramp,
  blend: string,
): void {
  const pathGeom = symbolShapeGeometry(ctx, symbolShape(item), symbolSize(item));
  const geometry = geometryForItem(ctx, item, pathGeom, false, item.x || 0, item.y || 0, {
    angle: itemTurn(item),
    scaleX: 1,
    scaleY: 1,
  });
  const fillData = vertexData(
    geometry.fillTriangles,
    geometry.fillCount,
    paintColour(item.fill, item.opacity, item.fillOpacity, ramp),
  );
  const strokeData = vertexData(
    geometry.strokeTriangles,
    geometry.strokeCount,
    Color.from(item.stroke, item.opacity, item.strokeOpacity),
  );
  if (fillData.length > 0) {
    enqueueFill(target, fillData, ramp, blend);
  }
  if (strokeData.length > 0) {
    enqueueFill(target, strokeData, null, blend);
  }
}

/** Words per triangulated shape instance: centre, colour as unorm16x4, angle. */
const SHAPE_WORDS = 5;

/** Instance rows for the items of a run that carry the paint being drawn. */
function instanceData(group: SceneSymbolExt[], stroke: boolean): { data: Float32Array; count: number } {
  const out = instanceScratch(group.length * SHAPE_WORDS);
  const words = new Uint32Array(out.buffer, out.byteOffset, out.length);
  let count = 0;
  for (const item of group) {
    const paint = stroke ? item.stroke : item.fill;
    if (!paint || paint === 'transparent') {
      continue;
    }
    const base = count * SHAPE_WORDS;
    out[base] = item.x || 0;
    out[base + 1] = item.y || 0;
    Color.writeUnorm16(words, base + 2, paint, item.opacity, stroke ? item.strokeOpacity : item.fillOpacity);
    out[base + 4] = itemTurn(item);
    count++;
  }
  return { data: out.subarray(0, count * SHAPE_WORDS), count };
}

function getShapeGeometry(
  res: SymbolResources,
  ctx: GPUVegaCanvasContext,
  key: string,
  shape: string,
  size: number,
  strokeWidth: number,
): ShapeGeometry {
  const cached = res.shapeCache.get(key);
  if (cached) {
    return cached;
  }
  const pathGeom = symbolShapeGeometry(ctx, shape, size);
  // Origin-centered fill + stroke triangles (dx/dy default to 0).
  const geometry = geometryForItem(ctx, { fill: '#000', stroke: '#000', strokeWidth, opacity: 1 }, pathGeom);
  // Held across frames, so these stay out of the frame pool. A pooled buffer is
  // destroyed two frames after the one that made it, and the cache went on
  // handing out the destroyed one: `[Buffer "Symbol Geometry Buffer"] used in
  // submit while destroyed` on every frame after the third.
  const entry: ShapeGeometry = {
    fill:
      geometry.fillCount > 0
        ? res.bufferManager.createGeometryBuffer(geometry.fillTriangles.subarray(0, geometry.fillCount * 2), true)
        : null,
    fillCount: geometry.fillCount,
    stroke:
      geometry.strokeCount > 0
        ? res.bufferManager.createGeometryBuffer(geometry.strokeTriangles.subarray(0, geometry.strokeCount * 2), true)
        : null,
    strokeCount: geometry.strokeCount,
  };
  res.shapeCache.set(key, entry);
  return entry;
}

/** Words per circle instance: centre, radius, fill and stroke as unorm16x4, width. */
const CIRCLE_WORDS = 8;
/** Words per sdf instance: centre, side, fill, stroke, width, angle. */
const SDF_WORDS = 9;

/**
 * Instance rows for the symbols drawn as one quad each: a circle, sized by its
 * radius, or a shape with a distance function, sized by its side and turned.
 */
function quadInstances(items: SceneSymbolExt[], circle: boolean): Float32Array {
  const stride = circle ? CIRCLE_WORDS : SDF_WORDS;
  const result = instanceScratch(items.length * stride);
  const words = new Uint32Array(result.buffer, result.byteOffset, result.length);
  for (let i = 0, len = items.length; i < len; i++) {
    const item = items[i];
    const { fill, stroke, strokeWidth = 1, opacity = 1, fillOpacity = 1, strokeOpacity = 1 } = item;
    const base = i * stride;
    const side = Math.sqrt(symbolSize(item));
    result[base] = item.x || 0;
    result[base + 1] = item.y || 0;
    result[base + 2] = circle ? side / 2 : side;
    Color.writeUnorm16(words, base + 3, fill, opacity, fillOpacity);
    Color.writeUnorm16(words, base + 5, stroke, opacity, strokeOpacity);
    result[base + 7] = stroke ? strokeWidth : 0;
    if (!circle) {
      result[base + 8] = itemTurn(item);
    }
  }
  return result;
}

/**
 * Marks with fewer items draw through the frame pool every frame. A small mark
 * costs little to build again, and a chart with many of them would otherwise
 * hold a buffer per mark.
 */
const HELD_MIN_ITEMS = 1024;

/** A mark's circle rows, held on the GPU between frames. */
interface HeldCircles {
  buffer: GPUBuffer;
  /** The items in the order of their rows. A copy, since vega sorts a mark's items in place. */
  items: SceneSymbolExt[];
  blend: string;
  /** The `now` of the frame that last brought the rows up to date. */
  at: number;
}

const heldKeys = new WeakMap<GPUVegaScene, string>();
let nextHeldKey = 0;

function heldKey(scene: GPUVegaScene): string {
  let key = heldKeys.get(scene);
  if (key === undefined) {
    key = String(nextHeldKey++);
    heldKeys.set(scene, key);
  }
  return key;
}

/**
 * A symbol the circle draw takes as it is: no dash, gradient or walked join,
 * which the item loop splits out of the run. What it reads is also all the
 * circle rows are made of, so an item vega did not report keeps both.
 */
function plainCircle(item: SceneSymbolExt): boolean {
  return (
    symbolShape(item) === 'circle' &&
    !dashPatternOf(item) &&
    !rampOf(item.fill, item.bounds) &&
    !rampOf(item.stroke, item.bounds) &&
    !walksJoin(item)
  );
}

/** The blend a mark of plain circles draws in as one run, or null for a mark that is not one. */
function oneCircleRun(items: SceneSymbolExt[], opaqueBackdrop: boolean): string | null {
  const blend = blendKey(items[0].blend);
  if (needsBackdrop(blend, opaqueBackdrop)) {
    return null;
  }
  for (const item of items) {
    if (!plainCircle(item) || blendKey(item.blend) !== blend) {
      return null;
    }
  }
  return blend;
}

let slotScratch = new Uint32Array(0);
const changedScratch: SceneSymbolExt[] = [];

/**
 * Draws a large mark of plain circles from rows held on the GPU, rewriting
 * only the rows of the items vega reported since the frame before.
 *
 * vega stamps every item it changes through the renderer's `dirty()`, see
 * FrameChanges. A brush recolours a few thousand of a mark's points per move,
 * and leaves every point alone on half of them, where the item loop rebuilt
 * and uploaded all rows every frame. The held rows are taken only when the
 * mark drew in the frame before and its items are the same ones in the same
 * order, compared item by item: vega reports an added or removed item, but
 * sorts a mark's items in place without reporting the ones that only moved.
 *
 * Returns false for a mark that is not one run of plain circles, which the
 * item loop draws.
 */
function drawHeldCircles(
  ctx: GPUVegaCanvasContext,
  device: GPUDevice,
  res: SymbolResources,
  uniforms: GPUBindGroup,
  scene: GPUVegaScene,
  items: SceneSymbolExt[],
): boolean {
  const key = heldKey(scene);
  const { since, now } = ctx._changes;
  let held = res.held.get(key);
  // drawn once already this frame, or in the frame before and brought up to date
  const current =
    held !== undefined &&
    (held.at === now ||
      (held.at === since &&
        !needsBackdrop(held.blend, ctx._opaqueBackdrop) &&
        updateHeld(device, held, items, scene, since)));
  if (held && current) {
    held.at = now;
  } else {
    const blend = oneCircleRun(items, ctx._opaqueBackdrop);
    if (blend === null || items.length * CIRCLE_WORDS * 4 > device.limits.maxStorageBufferBindingSize) {
      res.held.delete(key);
      return false;
    }
    const rows = quadInstances(items, true);
    let buffer = held?.buffer;
    if (buffer && buffer.size === rows.byteLength) {
      device.queue.writeBuffer(buffer, 0, rows);
    } else {
      const usage = GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
      buffer = uploadBuffer(device, `${drawName} Held Circles`, rows, usage, true);
    }
    held = { buffer, items: items.slice(), blend, at: now };
    res.held.set(key, held);
  }
  ctx._renderQueue.enqueue({
    pipeline: res.circlePipelineFor(held.blend),
    drawCounts: [6, held.items.length],
    vertexBuffers: [res.quadGeometry, held.buffer],
    bindGroups: [uniforms],
    clip: ctx._clip,
  });
  return true;
}

/**
 * Brings held rows up to date with the items vega reported since `since`, and
 * says whether it could. It cannot for different items or a different order,
 * or a reported item that is no longer a plain circle in the same blend.
 */
function updateHeld(
  device: GPUDevice,
  held: HeldCircles,
  items: SceneSymbolExt[],
  scene: GPUVegaScene,
  since: number,
): boolean {
  const count = items.length;
  const before = held.items;
  if (count !== before.length) {
    return false;
  }
  if (!((scene._changed ?? -1) > since)) {
    for (let i = 0; i < count; i++) {
      if (items[i] !== before[i]) {
        return false;
      }
    }
    return true;
  }
  if (slotScratch.length < count) {
    slotScratch = new Uint32Array(count);
  }
  // A slot is one more word per row, so past this many writing every row is
  // less. A pan that moves every point stops collecting there.
  const most = Math.min(Math.floor((count * CIRCLE_WORDS) / (CIRCLE_WORDS + 1)), maxScatterRows(device));
  const changed = changedScratch;
  changed.length = 0;
  let all = false;
  for (let i = 0; i < count; i++) {
    const item = items[i];
    if (item !== before[i]) {
      return false;
    }
    if ((item._changed ?? -1) > since) {
      if (!plainCircle(item) || blendKey(item.blend) !== held.blend) {
        return false;
      }
      if (all) {
        continue;
      }
      if (changed.length === most) {
        all = true;
        changed.length = 0;
        continue;
      }
      slotScratch[changed.length] = i;
      changed.push(item);
    }
  }
  if (all) {
    device.queue.writeBuffer(held.buffer, 0, quadInstances(items, true));
  } else if (changed.length > 0) {
    scatterRows(device, held.buffer, slotScratch.subarray(0, changed.length), quadInstances(changed, true));
  }
  changed.length = 0;
  return true;
}

export default { draw } satisfies MarkModule;
