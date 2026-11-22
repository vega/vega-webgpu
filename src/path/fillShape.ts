import type { PathGeometry, Point } from '../types/geometry.js';
import { IDENTITY, type ItemTransform } from './geometryForItem.js';

/**
 * What a fill is drawn from: the edges of its contours, each as x0, y0, x1, y1
 * in the item's own coordinates, and the box they span. Never written again
 * once built, which is what lets the fill atlas tell an unchanged item by the
 * array it is handed.
 *
 * The edges are doubles. A zoomed map has coordinates in the millions, and a
 * 32 bit float no longer places those to a fraction of a pixel.
 */
export interface FillShape {
  edges: Float64Array;
  /** x1, y1, x2, y2 */
  bounds: [number, number, number, number];
  /**
   * Whether the atlas holds the shape turned, with x running down the rows of
   * its page. An edge is drawn as a quad from the side of its box to itself,
   * over the rows it spans, so the cost of a shape is the height of its edges
   * times how far each sits from that side. A wave that swings up and down a
   * hundred pixels at every step has thousands of tall edges. Turned, the same
   * edges are short, and the whole shape costs about its own box.
   */
  turned: boolean;
}

const held = new WeakMap<PathGeometry, { transform: ItemTransform; shape: FillShape }>();

/**
 * The edges a traced path fills, scaled and turned the way the item carries
 * it. Where the item sits is left out, so the same path at another place is the
 * same shape. Kept beside the path it was built from, so an item that has not
 * changed hands back the array it had the frame before.
 */
export function fillShape(geom: PathGeometry, transform: ItemTransform = IDENTITY): FillShape {
  const kept = held.get(geom);
  if (kept && sameTransform(kept.transform, transform)) {
    return kept.shape;
  }
  const shape = edgesOf(geom.lines, transform);
  held.set(geom, { transform, shape });
  return shape;
}

function sameTransform(a: ItemTransform, b: ItemTransform): boolean {
  return a.angle === b.angle && a.scaleX === b.scaleX && a.scaleY === b.scaleY;
}

/**
 * Every contour as edges, closed the way a fill closes a subpath that was left
 * open. A point that is not finite is left out, as canvas ignores a lineTo
 * that carries one, and what is left of the contour is still filled.
 */
function edgesOf(lines: readonly (readonly Point[])[], { angle, scaleX, scaleY }: ItemTransform): FillShape {
  let count = 0;
  for (const line of lines) {
    count += line.length;
  }
  const edges = new Float64Array(count * 4);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  let i = 0;
  for (const line of lines) {
    const start = i;
    let has = false;
    let fx = 0;
    let fy = 0;
    let px = 0;
    let py = 0;
    for (const point of line) {
      const sx = point[0] * scaleX;
      const sy = point[1] * scaleY;
      const x = sx * cos - sy * sin;
      const y = sx * sin + sy * cos;
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        continue;
      }
      if (has) {
        edges[i++] = px;
        edges[i++] = py;
        edges[i++] = x;
        edges[i++] = y;
      } else {
        has = true;
        fx = x;
        fy = y;
      }
      px = x;
      py = y;
      if (x < x1) x1 = x;
      if (x > x2) x2 = x;
      if (y < y1) y1 = y;
      if (y > y2) y2 = y;
    }
    if (i > start && (px !== fx || py !== fy)) {
      edges[i++] = px;
      edges[i++] = py;
      edges[i++] = fx;
      edges[i++] = fy;
    }
  }
  const used = i === edges.length ? edges : edges.slice(0, i);
  return { edges: used, bounds: [x1, y1, x2, y2], turned: cheaperTurned(used, x1, y1) };
}

/**
 * Whether the quads of these edges cover less with the shape turned: the
 * height of every edge times its distance from the left of the box, against
 * its width times its distance from the top.
 */
function cheaperTurned(edges: Float64Array, left: number, top: number): boolean {
  let upright = 0;
  let turned = 0;
  for (let i = 0; i < edges.length; i += 4) {
    const dx = Math.abs(edges[i + 2] - edges[i]);
    const dy = Math.abs(edges[i + 3] - edges[i + 1]);
    upright += dy * ((edges[i] + edges[i + 2]) / 2 - left);
    turned += dx * ((edges[i + 1] + edges[i + 3]) / 2 - top);
  }
  return turned < upright;
}
