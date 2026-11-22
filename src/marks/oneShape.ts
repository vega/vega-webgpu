import type { Bounds } from 'vega-scenegraph';
import type { GPUVegaCanvasContext, GPUVegaScene } from '../types/context.js';
import type { PathGeometry } from '../types/geometry.js';
import type { SceneAreaItem } from '../types/scene.js';
import { DASH_FLATNESS } from '../path/geometryForPath.js';
import { fillShape } from '../path/fillShape.js';
import { blendKey } from '../util/blend.js';
import { enqueueFills, fillOrigin, hasFill } from './fill.js';
import {
  dashPatternOf,
  enqueueMaskedOutline,
  enqueueOutline,
  fillResources,
  getMarkResources,
  segmentInstances,
  strokeEnds,
  strokeRuns,
  strokeReach,
  type MarkModule,
  paintOf,
  targetOf,
} from './util.js';

/** The whole mark's shape, built from every one of its items. */
type ShapeOf = (ctx: GPUVegaCanvasContext, items: SceneAreaItem[], scale?: number) => PathGeometry;

interface OneShapeMark {
  type: string;
  /** Labels this mark's pipelines, buffers and bind groups. */
  name: string;
  shapeOf: ShapeOf;
  /**
   * Whether the mark's contours overlap each other. vega writes one closed
   * contour per trail segment and consecutive contours overlap, where an area
   * is a single contour. An area interpolated as a trail is drawn as one, so
   * it counts whatever the mark says.
   *
   * The fill then takes its coverage from sample points, see `fillResources`.
   * The stroke is resolved through a coverage mask before it is composited,
   * since two antialiased fringes land on the same pixel where canvas fills
   * the union of the bands once.
   */
  overlapping: boolean;
}

/**
 * area and trail are the two marks whose items are one shape rather than one
 * each: the mark carries a single set of styles, the fill is one shape, and
 * the stroke is one walk of its contours.
 */
export function oneShapeMark({ type, name, shapeOf, overlapping }: OneShapeMark): MarkModule {
  function draw(device: GPUDevice, ctx: GPUVegaCanvasContext, scene: GPUVegaScene, vb: Bounds): void {
    const items = scene.items as SceneAreaItem[];
    if (!items?.length) {
      return;
    }

    const item = items[0];
    const overlaps = overlapping || item.interpolate === 'trail';
    // each way of filling has pipelines of its own
    const res = getMarkResources(ctx, overlaps ? `${type}:overlapping` : type, device, vb, () =>
      fillResources(ctx, device, vb, name, undefined, overlaps),
    );

    const blend = blendKey(item.blend);
    const bounds = scene.bounds ?? item.bounds;
    const fill = paintOf(item.fill, item.opacity, item.fillOpacity, bounds);
    const stroke = paintOf(item.stroke, item.opacity, item.strokeOpacity, bounds);

    const dash = dashPatternOf(item);
    const shapeGeom = shapeOf(ctx, items);

    if (hasFill(item)) {
      const fillTarget = targetOf(ctx, device, name, res, res.bufferManager);
      const filled = { shape: fillShape(shapeGeom), x: 0, y: 0, colour: fill.colour };
      enqueueFills(fillTarget, fillOrigin(vb), [filled], fill.ramp, blend, res.sampled);
    }

    // After the fill, which is the order canvas paints them in.
    if (item.stroke) {
      const lines = dash ? shapeOf(ctx, items, DASH_FLATNESS).lines : shapeGeom.lines;
      const data = segmentInstances(strokeRuns(lines, item), stroke.colour, item.strokeWidth ?? 1, strokeEnds(item));
      if (data) {
        const outline = targetOf(ctx, device, res.outline.name, res.outline, res.bufferManager);
        // A ramp cannot be read back out of a coverage mask, so a gradient
        // stroke goes band by band whatever the mark asked for.
        if (!overlaps || stroke.ramp) {
          enqueueOutline(outline, data, stroke.ramp, blend);
        } else {
          enqueueMaskedOutline(outline, data, blend, stroke.colour, strokeReach(item));
        }
      }
    }
  }

  return { draw } satisfies MarkModule;
}
