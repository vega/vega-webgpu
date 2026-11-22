import type { Bounds } from 'vega-scenegraph';
import type { GPUVegaCanvasContext, GPUVegaScene } from '../types/context.js';
import type { PathGeometry } from '../types/geometry.js';
import type { ItemTransform } from '../path/geometryForItem.js';
import type { FillStyle, SceneItem, StrokeStyle } from '../types/scene.js';
import { DASH_FLATNESS } from '../path/geometryForPath.js';
import { fillShape } from '../path/fillShape.js';
import { blendKey } from '../util/blend.js';
import { DrawRun } from '../util/drawRun.js';
import { joinChunks } from '../util/geometryBatch.js';
import { enqueueFills, fillOrigin, hasFill, type Fill } from './fill.js';
import {
  cachedShape,
  geometryCache,
  itemKey,
  dashPatternOf,
  enqueueOutline,
  fillResources,
  getMarkResources,
  markItems,
  segmentInstances,
  strokeEnds,
  strokeRuns,
  type FillResources,
  type GeometryCache,
  type MarkModule,
  paintOf,
  targetOf,
} from './util.js';

/** One item's shape, at the given curve flatness. */
type ShapeOf<T> = (ctx: GPUVegaCanvasContext, item: T, scale?: number) => PathGeometry;

interface ItemShapeMark<T> {
  type: string;
  /** Labels this mark's pipelines, buffers and bind groups. */
  name: string;
  shapeOf: ShapeOf<T>;
  /** The rotation and scale the item carries, for a mark whose items do. */
  transformOf?: (item: T) => ItemTransform;
  /**
   * Whether the traced shape is held between frames. Only for a mark whose
   * shape is settled by the fields `cachedShape` compares: an arc is drawn
   * from angles and radii it does not look at, so a held one would survive its
   * own shape changing.
   */
  cached?: boolean;
  /**
   * Whether an item's contours may cross or overlap each other, which a path
   * anyone can write may and an arc does not. The fill then takes its coverage
   * from sample points, see `fillResources`.
   */
  overlapping?: boolean;
}

interface Resources extends FillResources {
  cache: GeometryCache;
}

/**
 * arc and path: marks that trace one shape per item, fill it, and walk its
 * contours for the stroke.
 *
 * The two differ in where the shape comes from, whether the item carries a
 * transform of its own and whether the traced shape is worth holding. Paint
 * order, batching, the gradient routes and the outline are the same, and had
 * been written out twice.
 */
export function itemShapeMark<T extends SceneItem & FillStyle & StrokeStyle>({
  type,
  name,
  shapeOf,
  transformOf,
  cached,
  overlapping,
}: ItemShapeMark<T>): MarkModule {
  function draw(device: GPUDevice, ctx: GPUVegaCanvasContext, scene: GPUVegaScene, vb: Bounds): void {
    const items = markItems<T>(scene);
    if (items.length === 0) {
      return;
    }

    const res = getMarkResources<Resources>(ctx, type, device, vb, () => ({
      ...fillResources(ctx, device, vb, name, undefined, overlapping),
      cache: geometryCache(),
    }));
    const fillTarget = targetOf(ctx, device, name, res, res.bufferManager);
    const outlineTarget = targetOf(ctx, device, res.outline.name, res.outline, res.bufferManager);
    const origin = fillOrigin(vb);

    // Solid fills share one draw in paint order, and so do solid outlines. A
    // fill closes the outline run and an outline the fill run, which keeps each
    // item's fill under its own stroke and over the strokes before it. The links
    // of a network are paths with no fill, and as a draw each they were a
    // buffer, a bind group and a draw call per link and frame.
    const fills = new DrawRun<Fill>(ctx._opaqueBackdrop, (run, blend) => {
      enqueueFills(fillTarget, origin, run, null, blend, res.sampled);
    });
    const outlines = new DrawRun<Float32Array>(ctx._opaqueBackdrop, (chunks, blend) => {
      const data = joinChunks(chunks);
      if (data) {
        enqueueOutline(outlineTarget, data, null, blend);
      }
    });

    for (const item of items) {
      const blend = blendKey(item.blend);
      const fill = paintOf(item.fill, item.opacity, item.fillOpacity, item.bounds);
      const stroke = paintOf(item.stroke, item.opacity, item.strokeOpacity, item.bounds);

      const dash = dashPatternOf(item);
      const transform = transformOf?.(item);
      // Lazy, so a held fill never runs the generator, and shared, so the
      // stroke walks the contours the fill was built from.
      let held: PathGeometry | null = null;
      const shape = () => (held ??= shapeOf(ctx, item));

      if (hasFill(item)) {
        // The shape is generated around the origin, and the item centre is
        // where the fill is placed rather than part of it.
        const build = () => fillShape(shape(), transform);
        const filled: Fill = {
          shape: cached ? cachedShape(res.cache, itemKey(item), item, build) : build(),
          x: item.x || 0,
          y: item.y || 0,
          colour: fill.colour,
        };
        outlines.flush();
        if (fill.ramp) {
          fills.flush();
          enqueueFills(fillTarget, origin, [filled], fill.ramp, blend, res.sampled);
        } else {
          fills.add(filled, blend);
        }
      }
      // After the fill, which is the order canvas paints them in. Enqueued
      // ahead of it the fill covers the inner half of every dash.
      if (item.stroke) {
        const lines = dash ? shapeOf(ctx, item, DASH_FLATNESS).lines : shape().lines;
        const data = segmentInstances(
          strokeRuns(lines, item, { dx: item.x || 0, dy: item.y || 0, ...transform }),
          stroke.colour,
          item.strokeWidth ?? 1,
          strokeEnds(item),
        );
        if (data) {
          fills.flush();
          if (stroke.ramp) {
            outlines.flush();
            enqueueOutline(outlineTarget, data, stroke.ramp, blend);
          } else {
            outlines.add(data, blend);
          }
        }
      }
    }
    // at most one of the two holds anything, since each add flushed the other
    fills.flush();
    outlines.flush();
  }

  return { draw } satisfies MarkModule;
}
