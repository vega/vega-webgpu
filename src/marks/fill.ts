import type { Bounds } from 'vega-scenegraph';
import type { FillShape } from '../path/fillShape.js';
import type { FillStyle } from '../types/scene.js';
import type { RGBA } from '../util/color.js';
import { COVER_STRIDE } from '../util/fillAtlas.js';
import { enqueueDraw, instanceScratch, type DrawTarget, type Ramp } from './util.js';

/** One item's fill: its shape, where the item sits in its group, and its colour. */
export interface Fill {
  shape: FillShape;
  x: number;
  y: number;
  colour: RGBA;
}

/** Where the canvas origin sits in the coordinates of the group being drawn. */
export type FillOrigin = readonly [x: number, y: number];

/** The origin for a mark, from the bounds it is handed to draw in. */
export function fillOrigin(vb: Bounds): FillOrigin {
  return [vb.x1, vb.y1];
}

/**
 * Whether an item has a fill to draw at all. An item with none takes no box in
 * the fill atlas.
 */
export function hasFill(item: FillStyle & { opacity?: number }): boolean {
  return Boolean(item.fill) && item.fill !== 'transparent' && (item.opacity ?? 1) * (item.fillOpacity ?? 1) > 0;
}

/**
 * Queues fills in paint order: each one's edges go to the fill atlas, and one
 * instanced draw paints them all through the coverage it holds.
 *
 * The draw reads one page, so a run that crosses onto the next page is split
 * there. Where the atlas had to start over, the pass that fills it again is
 * queued ahead of the first draw that reads the new contents.
 */
export function enqueueFills(
  target: DrawTarget,
  origin: FillOrigin,
  fills: readonly Fill[],
  ramp: Ramp | null,
  blend: string,
): void {
  const { ctx, device } = target;
  const atlas = ctx._renderer.fillAtlas(device);
  const placed = atlas.placed;
  let rows = instanceScratch(fills.length * COVER_STRIDE);
  let count = 0;
  let batch = 0;
  let page = 0;
  const flush = (): void => {
    if (count === 0) {
      return;
    }
    atlas.schedule(ctx._renderQueue, batch);
    const data = rows.subarray(0, count * COVER_STRIDE);
    enqueueDraw(target, ramp, blend, [6, count], [target.bufferManager.createInstanceBuffer(data)], atlas.group(page));
    count = 0;
  };
  for (const fill of fills) {
    const boxes = atlas.add(fill.shape, fill.x, fill.y, origin[0], origin[1], ctx._clip, true);
    for (let j = 0; j < boxes; j++) {
      if (boxes > 1) {
        atlas.select(j);
      }
      if (placed.batch !== batch || placed.page !== page) {
        flush();
        batch = placed.batch;
        page = placed.page;
      }
      if ((count + 1) * COVER_STRIDE > rows.length) {
        // an item cut into strips takes a cover for each
        const grown = instanceScratch(rows.length * 2);
        grown.set(rows.subarray(0, count * COVER_STRIDE));
        rows = grown;
      }
      atlas.writeCover(rows, count * COVER_STRIDE, fill.colour);
      count++;
    }
  }
  flush();
}
