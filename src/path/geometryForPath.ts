import simplify from 'simplify-path';
import triangulate from 'triangulate-contours';
import { pathParse, pathRender } from 'vega-scenegraph';
import type { GPUVegaCanvasContext } from '../types/context.js';
import type { PathGeometry, Point } from '../types/geometry.js';
import { setVariant } from '../util/lru.js';
import { warnOnce } from '../util/warn.js';
import { ContourSink } from './contourSink.js';

const EMPTY: PathGeometry = { lines: [] };

/**
 * An svg path as polyline contours.
 *
 * The commands come from vega's own path renderer, which is what the canvas
 * `path` mark draws with, so its reading of a path is ours. That matters
 * because it is not the specified one in three places, and a conforming parser
 * disagrees with it in each: `S` reflects the running control point whatever
 * came before, `T` does too while its relative form `t` checks, and an arc with
 * a zero radius is dropped where the spec draws a line to its end. Reading the
 * same commands is the only way the two renderers agree on those.
 */
function contoursOf(path: string, scale: number, subdivideStraight = false, scaleX = 1, scaleY = 1): Point[][] {
  let commands;
  try {
    commands = pathParse(path);
  } catch {
    warnOnce('path', '[vega-webgpu] An svg path could not be parsed and is not drawn.');
    return [];
  }
  const sink = new ContourSink(scale, subdivideStraight);
  pathRender(sink, commands, 0, 0, scaleX, scaleY);
  return sink.contours();
}

/** Triangulates contours, or null when tess2 cannot. */
function tessellate(lines: Point[][]): ReturnType<typeof triangulate> | null {
  try {
    return triangulate(lines, { windingRule: WINDING_NONZERO });
  } catch {
    return null;
  }
}

// tess2's WINDING_NONZERO. canvas fills nonzero, and triangulate-contours asks
// for even-odd, which leaves the middle of a self-intersecting path hollow.
const WINDING_NONZERO = 1;

/** What a contour about to be dashed is flattened at. See geometryForPath. */
export const DASH_FLATNESS = 1;

const CURVE_FLATNESS = 4;
/** Douglas-Peucker tolerance in pixels. At 1.0 a gentle curve visibly facets. */
const CURVE_TOLERANCE = 0.1;

/**
 * The contours a generator draws, traced straight from its path calls where
 * geometryForPath reads them back out of a path string. `draw` is handed the
 * sink to draw into, in place of a canvas context.
 *
 * Nothing is cached here, since there is no string to key on. The caller holds
 * what comes back for as long as the item it was traced for has not changed.
 */
export function geometryForSink(
  context: GPUVegaCanvasContext,
  draw: (sink: ContourSink) => void,
  scale?: number,
): PathGeometry {
  const sink = new ContourSink(scale ?? CURVE_FLATNESS * (context._uniforms.dpi || 1));
  draw(sink);
  return { lines: sink.contours().map(contour => simplify(contour, CURVE_TOLERANCE)) };
}

/**
 * Traces an SVG path string into the contours a fill and an outline are drawn
 * from. Results are cached on the context, keyed by the path string.
 *
 * `scale` is how finely a bezier is flattened. The default follows the curve
 * closely, which is what every consumer wants but one: `arc-shapes` goes from
 * 0.211% of pixels to 0.058%, `gradient-strokes` 0.161% to 0.054%,
 * `path-shapes` 0.034% to 0.005% and `trail` 0.016% to 0.009%.
 *
 * Four rather than more. It is where the gain flattens out, and past it the
 * extra vertices start costing: at 8 a nearly straight run picks up enough
 * near-collinear joints that one of them loses a pixel, which took `line-shapes`
 * at dpr 2 from worst channel 71 to 134 while its pixel count did not move.
 *
 * A dash is the exception and takes DASH_FLATNESS instead. Its runs are
 * measured along this polyline, so its length has to be the one canvas measures
 * rather than the curve's, and canvas is not measuring the curve: at the
 * default here `mark-dashes` goes 0.037% to 0.055% and worst channel 115 to
 * 206, and a dashed rounded border 0.010% to 0.034%.
 */
export default function geometryForPath(
  context: GPUVegaCanvasContext,
  path: string | null | undefined,
  scale?: number,
  scaleX = 1,
  scaleY = 1,
): PathGeometry {
  if (!path) {
    return EMPTY;
  }

  // A chord's error is bounded in path units, so the same contour sits twice as
  // far from its own curve on a grid twice as fine. The flatness follows the
  // ratio, and a dash does not: it keeps the coarse contour whatever the ratio,
  // since it is measured along the polyline rather than drawn on it.
  const dpi = context._uniforms.dpi || 1;
  const flatness = scale ?? CURVE_FLATNESS * dpi;

  const variant = `${flatness}|${scaleX}|${scaleY}`;
  const cached = context._pathCache.get(path)?.get(variant);
  if (cached !== undefined) {
    return cached;
  }

  // get a list of polylines/contours from svg contents
  const flat = contoursOf(path, flatness, false, scaleX, scaleY);
  const lines = flat.map(contour => simplify(contour, CURVE_TOLERANCE));

  let triangles: number[] | undefined;
  const geom: PathGeometry = {
    lines,
    // Only a symbol and a clip path still fill with triangles, so the path is
    // not triangulated until one of them asks.
    get triangles() {
      return (triangles ??= trianglesOf(path, flat, lines, flatness, scaleX, scaleY));
    },
    // geometryForItem caches on this, and the flatness and scale shape it too
    key: { path, variant },
  };
  setVariant(context._pathCache, path, variant, geom);
  return geom;
}

/**
 * Triangulates the contours of a path, as flat [x, y] pairs. `flat` is the
 * contours as traced and `simplified` what they were reduced to.
 */
function trianglesOf(
  path: string,
  flat: Point[][],
  simplified: Point[][],
  flatness: number,
  scaleX: number,
  scaleY: number,
): number[] {
  // Simplifying can nudge a contour into a self intersection, which tess2
  // reaches an undefined identifier on and throws. Dropping the shape there
  // loses it silently, and a county went missing off the choropleth that way,
  // so fall back to the contour as traced.
  let lines = simplified;
  let tri = tessellate(lines);
  if (tri === null) {
    lines = flat;
    tri = tessellate(lines);
  }
  if (tri === null) {
    // tess2 reaches an undefined identifier on outlines it does not like, and
    // an exact one is more likely to be among them than the same shape carrying
    // redundant points along its straight runs. A county of four contours went
    // missing off the choropleth that way: exact it throws at 19/9/18/137
    // points, and the flattener's own shape simplified to 19/9/18/143 gives 188
    // triangles. So the last try before giving up is that shape.
    lines = contoursOf(path, flatness, true, scaleX, scaleY).map(contour => simplify(contour, CURVE_TOLERANCE));
    tri = tessellate(lines);
  }
  for (let coarse = flatness / 2; tri === null && coarse >= flatness / 8; coarse /= 2) {
    // A coarser curve is a shape it takes where the fine one throws, and giving
    // up curve accuracy beats giving up the mark: the second ribbon of `trail`
    // went missing at dpr 2, where the flatness is twice what it is at dpr 1.
    lines = contoursOf(path, coarse, false, scaleX, scaleY).map(contour => simplify(contour, CURVE_TOLERANCE));
    tri = tessellate(lines);
  }
  return flatTriangles(tri);
}

/** A triangulation as flat [x, y] pairs, and nothing where there is none. */
function flatTriangles(tri: ReturnType<typeof triangulate> | null): number[] {
  if (tri === null) {
    warnOnce('tessellation', '[vega-webgpu] A path could not be tessellated and is not drawn.');
    return [];
  }
  const triangles: number[] = [];
  const { cells, positions } = tri;
  for (let ci = 0; ci < cells.length; ci++) {
    const cell = cells[ci];
    const p1 = positions[cell[0]];
    const p2 = positions[cell[1]];
    const p3 = positions[cell[2]];
    triangles.push(p1[0], p1[1], p2[0], p2[1], p3[0], p3[1]);
  }
  return triangles;
}
