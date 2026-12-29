import type { Bounds } from 'vega-scenegraph';
import type { GPUVegaCanvasContext, GPUVegaScene } from '../types/context.js';
import type { SceneTextItem } from '../types/scene.js';
import { BufferManager } from '../util/bufferManager.js';
import { VertexBufferManager } from '../util/vertexManager.js';
import { TextAtlas, type GlyphSlot } from '../util/textAtlas.js';
import { LabelCanvases } from '../util/labelCanvases.js';
import {
  NO_TURN,
  drawLabel,
  driftShift,
  glyphMetrics,
  labelTexture,
  textAnchor,
  type Drift,
  textCacheKey,
  turnOf,
  upright,
  type GlyphMetrics,
  type Turn,
} from '../util/textTexture.js';
import { blendKey } from '../util/blend.js';
import { linearSampler, textureBindGroup, viewOf } from '../util/webgpu.js';
import { blendPipelines, drawUniforms, getMarkResources, markItems, type MarkModule } from './util.js';
import { DrawRun } from '../util/drawRun.js';

const drawName = 'Text';

/** Per instance: quad rect, atlas sub-rect, anchor with cos and sin, opacity. */
const LABEL_LAYOUT: GPUVertexFormat[] = ['float32x4', 'float32x4', 'float32x4', 'float32'];
const LABEL_STRIDE = 13;

/**
 * Time spent rasterizing and uploading labels above which a mark stops
 * rasterizing the rotation into them. A rotated label costs roughly 0.15 ms, so
 * the choice is made for a whole draw from what the last one cost. Half a frame
 * of crisp labels and half of turned ones would be worse than either.
 */
const UPLOAD_BUDGET_MS = 2.5;

interface TextResources {
  device: GPUDevice;
  bufferManager: BufferManager;
  /** The glyph quads, one pipeline per blend mode. */
  pipelineFor: (blend: string) => GPURenderPipeline;
  atlas: TextAtlas;
  /** Whether a rotated label is still worth rasterizing at its angle. */
  exact: boolean;
  /**
   * Time this draw has spent rasterizing labels into the atlas. Counted with
   * the upload, since a label copied in from its canvas is rasterized at the
   * copy, where timing the upload alone never sees it.
   */
  rasterMs: number;
  /** Where a label is rasterized before it is copied into the atlas or a texture of its own. */
  labels: LabelCanvases;
}

function getResources(device: GPUDevice, ctx: GPUVegaCanvasContext, vb: Bounds): TextResources {
  return getMarkResources(ctx, 'text', device, vb, () => {
    const bufferManager = new BufferManager(device, drawName);
    const vertexManager = new VertexBufferManager([], LABEL_LAYOUT);
    // a blend is baked into the pipeline state, so each mode needs its own
    const pipelineFor = blendPipelines(ctx, device, `${drawName}`, drawName, vertexManager);
    const atlas = new TextAtlas(device, texture => ctx._renderer.deferDestroy(texture));
    return {
      device,
      bufferManager,
      pipelineFor,
      atlas,
      exact: true,
      rasterMs: 0,
      labels: new LabelCanvases(),
    };
  });
}

/** A label's place in the atlas, and the turn its quad still has to apply. */
interface Placement {
  slot: GlyphSlot;
  turn: Turn;
}

/** A label's metrics and atlas key, and everything they were worked out from. */
interface HeldLabel {
  style: string;
  x: number | undefined;
  y: number | undefined;
  radius: number | undefined;
  theta: number | undefined;
  dpi: number;
  vx: number;
  vy: number;
  turn: Turn;
  metrics: GlyphMetrics | null;
  key: string;
}

/** Kept per item, so a label that has not changed is not measured again. */
const heldLabels = new WeakMap<SceneTextItem, HeldLabel>();

/**
 * The label's metrics and atlas key, measured again only when something they
 * come from changed. Keyed by the scene item, since `raster` may be a copy.
 */
function labelOf(
  ctx: GPUVegaCanvasContext,
  item: SceneTextItem,
  raster: SceneTextItem,
  vb: Bounds,
  turn: Turn,
): HeldLabel {
  const dpi = ctx._uniforms.dpi || 1;
  const style = textCacheKey(raster);
  const held = heldLabels.get(item);
  if (
    held &&
    held.style === style &&
    held.x === raster.x &&
    held.y === raster.y &&
    held.radius === raster.radius &&
    held.theta === raster.theta &&
    held.dpi === dpi &&
    held.vx === vb.x1 &&
    held.vy === vb.y1 &&
    held.turn[0] === turn[0] &&
    held.turn[1] === turn[1]
  ) {
    return held;
  }
  const metrics = glyphMetrics(ctx, raster, vb, turn);
  // A turned raster is drawn straight into its cell, see getSlot, so an upright
  // label must never pick one up as its own.
  const turned = turn === NO_TURN ? '' : '|turned';
  const key = metrics ? `${style}|${dpi}|${metrics.anchorTexX}|${metrics.anchorTexY}${turned}` : '';
  const label: HeldLabel = {
    style,
    x: raster.x,
    y: raster.y,
    radius: raster.radius,
    theta: raster.theta,
    dpi,
    vx: vb.x1,
    vy: vb.y1,
    turn,
    metrics,
    key,
  };
  heldLabels.set(item, label);
  return label;
}

/** Slot for one rasterization of a label, drawn into the atlas on a miss. */
function getSlot(
  ctx: GPUVegaCanvasContext,
  res: TextResources,
  item: SceneTextItem,
  raster: SceneTextItem,
  vb: Bounds,
  turn: Turn,
): GlyphSlot | null {
  const dpi = ctx._uniforms.dpi || 1;
  const { metrics, key } = labelOf(ctx, item, raster, vb, turn);
  if (!metrics) {
    return null;
  }

  const cached = res.atlas.find(key);
  if (cached) {
    return cached;
  }
  const slot = res.atlas.alloc(key, metrics);
  if (!slot) {
    return null;
  }
  const t0 = performance.now();
  if (turn === NO_TURN) {
    res.atlas.put(slot, res.labels.draw(dpi, raster, metrics));
  } else {
    // A turned quad only shows while a drag is on, and the settling frame
    // redraws its label rasterized at the angle, so where it was drawn never
    // reaches a picture at rest. A drag redraws every label, and copying each
    // would cost it several times what drawing does.
    drawLabel(res.atlas.context, dpi, raster, metrics, slot.x, slot.y);
  }
  res.rasterMs += performance.now() - t0;
  return slot;
}

/**
 * Places a label, with the rotation rasterized in, or upright with the quad
 * turning it when this draw is not rasterizing rotations.
 *
 * A draw commits to one or the other for every label it has. Taking the
 * rasterized one just because it happened to still be in the atlas mixed the
 * two, and since the atlas recycles, a label swapped between them from frame to
 * frame and visibly shifted.
 */
function place(
  ctx: GPUVegaCanvasContext,
  res: TextResources,
  item: SceneTextItem,
  vb: Bounds,
  turn: Turn,
  exact: boolean,
): Placement | null {
  if (turn === NO_TURN || exact) {
    const slot = getSlot(ctx, res, item, item, vb, NO_TURN);
    return slot && { slot, turn: NO_TURN };
  }
  const slot = getSlot(ctx, res, item, upright(item), vb, turn);
  return slot && { slot, turn };
}

/**
 * Places one label's quad, in logical pixels. The offsets are not rounded here:
 * glyphMetrics already chose the anchor offset that lands the turned corner on
 * a whole device pixel.
 */
function labelRect(
  vb: Bounds,
  dpi: number,
  item: SceneTextItem,
  m: GlyphMetrics,
  shift: Drift,
): [number, number, number, number] {
  const [ax, ay] = textAnchor(item);
  const originPhysX = (ax - vb.x1) * dpi - m.anchorTexX + shift[0];
  const originPhysY = (ay - vb.y1) * dpi - m.anchorTexY + shift[1];
  return [
    vb.x1 + originPhysX / dpi,
    vb.y1 + originPhysY / dpi,
    vb.x1 + (originPhysX + m.physWidth) / dpi,
    vb.y1 + (originPhysY + m.physHeight) / dpi,
  ];
}

/**
 * Rotation and sub-pixel phase are baked into the atlas, so every label is a
 * plain axis-aligned quad on a whole device pixel and maps 1:1 without
 * resampling. The shader maps (position - vb) * dpi to device pixels.
 */
function draw(device: GPUDevice, ctx: GPUVegaCanvasContext, scene: GPUVegaScene, vb: Bounds): void {
  const items = markItems<SceneTextItem>(scene);
  if (items.length === 0) {
    return;
  }

  const res = getResources(device, ctx, vb);
  const dpi = ctx._uniforms.dpi || 1;
  const drift = ctx._textDrift?.get(scene);

  const settling = ctx._renderer.settling;
  // The option pins the cheaper path on, which nothing else can do: res.exact
  // only ever drops under load and the settling frame puts it back.
  const allowed = ctx._renderer.wgOptions.exactRotatedText !== false;
  const exact = allowed && (settling || res.exact);
  let deferred = false;
  res.rasterMs = 0;
  res.atlas.begin();
  // Atlas coordinates are filled in from the slots once the batch closes: the
  // room made for a label that does not fit moves every slot.
  const packed: number[] = [];
  const slots: GlyphSlot[] = [];
  // which labels draw together, recorded as they pack and drawn once the atlas
  // has its final size
  const runs: { blend: string; first: number; count: number }[] = [];
  const run = new DrawRun<number>(ctx._opaqueBackdrop, (labels, blend) => {
    runs.push({ blend, first: labels[0], count: labels.length });
  });
  const oversized: { texture: GPUTexture; data: Float32Array; blend: string }[] = [];

  for (const item of items) {
    const opacity = item.opacity == null ? 1 : item.opacity;
    if (opacity === 0 || (item.fontSize ?? 11) <= 0 || item.text == null || String(item.text).length === 0) {
      continue;
    }

    const [ax, ay] = textAnchor(item);
    const turn = turnOf(item);
    const blend = blendKey(item.blend);

    const placed = place(ctx, res, item, vb, turn, exact);
    deferred ||= placed !== null && placed.turn !== NO_TURN;
    if (placed) {
      const { slot } = placed;
      const [x1, y1, x2, y2] = labelRect(vb, dpi, item, slot, driftShift(ctx, item, vb, placed.turn, drift));
      run.add(slots.length, blend);
      slots.push(slot);
      packed.push(x1, y1, x2, y2, 0, 0, 0, 0, ax, ay, placed.turn[0], placed.turn[1], opacity);
      continue;
    }

    // A label the atlas cannot hold takes the same decision as the rest of the
    // draw, or it would be the one label that does not move with the others.
    const spun = turn !== NO_TURN && !exact;
    const raster = spun ? upright(item) : item;
    const metrics = glyphMetrics(ctx, raster, vb, spun ? turn : NO_TURN);
    if (!metrics) {
      continue;
    }
    const texture = labelTexture(device, res.labels.draw(dpi, raster, metrics), metrics);
    ctx._renderer.deferDestroy(texture);
    const [x1, y1, x2, y2] = labelRect(vb, dpi, item, metrics, driftShift(ctx, item, vb, spun ? turn : NO_TURN, drift));
    const [cos, sin] = spun ? turn : NO_TURN;
    oversized.push({
      texture,
      data: Float32Array.from([x1, y1, x2, y2, 0, 0, 1, 1, ax, ay, cos, sin, opacity]),
      blend,
    });
  }
  run.flush();

  const t0 = performance.now();
  res.atlas.flush();
  // A draw that grew the atlas rasterized and uploads every label in it, which
  // the next draw will not. A repack at the largest size can come every frame,
  // so that one counts.
  if (!settling && !res.atlas.grew && res.rasterMs + performance.now() - t0 > UPLOAD_BUDGET_MS) {
    res.exact = false;
  }
  if (deferred) {
    ctx._renderer.requestSettle();
  }

  const size = res.atlas.size;
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    const at = i * LABEL_STRIDE + 4;
    packed[at] = slot.x / size;
    packed[at + 1] = slot.y / size;
    packed[at + 2] = (slot.x + slot.physWidth) / size;
    packed[at + 3] = (slot.y + slot.physHeight) / size;
  }

  if (packed.length === 0 && oversized.length === 0) {
    return;
  }
  // every text pipeline shares the layouts, so one pair serves every blend
  const uniforms = drawUniforms(ctx, device);

  if (packed.length > 0) {
    const buffer = res.bufferManager.createInstanceBuffer(Float32Array.from(packed));
    const groups = [uniforms, textureGroup(device, res.atlas.texture)];
    for (const { blend, first, count } of runs) {
      ctx._renderQueue.enqueue({
        pipeline: res.pipelineFor(blend),
        drawCounts: [6, count, 0, first],
        vertexBuffers: [buffer],
        bindGroups: groups,
        clip: ctx._clip,
      });
    }
  }
  for (const extra of oversized) {
    ctx._renderQueue.enqueue({
      pipeline: res.pipelineFor(extra.blend),
      drawCounts: [6, 1],
      vertexBuffers: [res.bufferManager.createInstanceBuffer(extra.data)],
      bindGroups: [uniforms, textureGroup(device, extra.texture)],
      clip: ctx._clip,
    });
  }
}

const textureGroups = new WeakMap<GPUTexture, GPUBindGroup>();

/**
 * The group 1 bind group a label texture is sampled through, made once per
 * texture. The atlas outlives the frame, so its group does too, and an
 * oversized label's goes with its texture.
 */
function textureGroup(device: GPUDevice, texture: GPUTexture): GPUBindGroup {
  let group = textureGroups.get(texture);
  if (!group) {
    group = textureBindGroup(device, 'Text Texture Bind Group', linearSampler(device), viewOf(texture));
    textureGroups.set(texture, group);
  }
  return group;
}

export default { draw } satisfies MarkModule;
