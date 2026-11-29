import bezier from 'adaptive-bezier-curve';
import type { FlatContours, Point } from '../types/geometry.js';

/**
 * Traces the path calls a generator makes into polyline contours, flattening
 * the curves and leaving the straight runs alone.
 *
 * It stands where a canvas context would, so anything that draws a path can
 * be traced without writing it out as a string and parsing that back: vega's
 * own path renderer, which is how an svg path is read, and a d3 generator
 * handed this as its context, which is how a geographic shape is.
 *
 * A straight run keeps its two points at any flatness. The flattener this
 * replaced normalized every command to a cubic first, so a lineTo arrived as a
 * bezier with its control points on its own ends and was subdivided like any
 * other curve. The subdivision does not land on the ends, so the corners moved:
 * at a fine setting a step line's corner at (256.5, 65) came back as
 * (256.5, 64.93) and the join built there lost its tip.
 *
 * The points go into one array of coordinates rather than an array each. A map
 * traces a few hundred thousand of them a frame, and as arrays of their own
 * they were most of what the garbage collector had to do. `contours` makes the
 * arrays for a caller that wants them, and `takeFlat` hands over the
 * coordinates as they are.
 *
 * `subdivideStraight` gives back what that flattener produced, redundant points
 * and repeats and all, for the one caller that wants it: see trianglesOf in
 * geometryForPath.
 */
export class ContourSink {
  private xy = new Float64Array(1024);
  /** Points written, and where the open contour starts among them. */
  private count = 0;
  private start = 0;
  /** Where each finished contour ends, as a count of points. */
  private ends: number[] = [];
  private px = 0;
  private py = 0;
  private sx = 0;
  private sy = 0;
  /** Whether a subpath has been started, which an arc joins and otherwise starts. */
  private started = false;
  /** What adaptive-bezier-curve writes a curve into, which it wants as points. */
  private readonly curve: Point[] = [];

  constructor(
    private readonly flatness: number,
    private readonly subdivideStraight = false,
  ) {}

  /** The contours traced so far, a point array each. */
  contours(): Point[][] {
    this.flush();
    return pointContours(this.xy, this.ends);
  }

  /** The contours traced so far as coordinates, and a sink as good as new for what is traced next. */
  takeFlat(): FlatContours {
    this.flush();
    const flat: FlatContours = { xy: this.xy.slice(0, this.count * 2), ends: Uint32Array.from(this.ends) };
    this.reset();
    return flat;
  }

  /** Forgets everything traced so far. */
  reset(): void {
    this.count = 0;
    this.start = 0;
    this.ends = [];
    this.px = this.py = this.sx = this.sy = 0;
    this.started = false;
  }

  moveTo(x: number, y: number): void {
    this.flush();
    this.px = this.sx = x;
    this.py = this.sy = y;
    this.started = true;
  }

  lineTo(x: number, y: number): void {
    if (this.subdivideStraight) {
      this.bezierCurveTo(this.px, this.py, x, y, x, y);
      return;
    }
    this.pushPoint(this.px, this.py);
    this.pushPoint(x, y);
    this.px = x;
    this.py = y;
  }

  bezierCurveTo(x1: number, y1: number, x2: number, y2: number, x: number, y: number): void {
    const curve = this.curve;
    curve.length = 0;
    bezier([this.px, this.py], [x1, y1], [x2, y2], [x, y], this.flatness, curve);
    // Both ends come back, so the point shared with the previous segment
    // repeats. The subdivided form keeps those on purpose, since it exists to
    // hand tess2 the shape the old flattener did, down to the repeats.
    let first = 0;
    if (!this.subdivideStraight && this.count > this.start && curve.length > 0) {
      const at = (this.count - 1) * 2;
      if (this.xy[at] === curve[0][0] && this.xy[at + 1] === curve[0][1]) {
        first = 1;
      }
    }
    for (let k = first; k < curve.length; k++) {
      this.write(curve[k][0], curve[k][1]);
    }
    this.px = x;
    this.py = y;
  }

  quadraticCurveTo(cx: number, cy: number, x: number, y: number): void {
    const { px, py } = this;
    // the cubic a quadratic raises to, which is what the old parser emitted
    this.bezierCurveTo(
      px + (2 / 3) * (cx - px),
      py + (2 / 3) * (cy - py),
      x + (2 / 3) * (cx - x),
      y + (2 / 3) * (cy - y),
      x,
      y,
    );
  }

  /**
   * A circular arc the way a canvas context draws one: joined to the subpath
   * by a straight line where there is one, and a subpath of its own otherwise.
   * d3 draws a geographic point with it.
   */
  arc(cx: number, cy: number, r: number, start: number, end: number, counterclockwise = false): void {
    const x0 = cx + r * Math.cos(start);
    const y0 = cy + r * Math.sin(start);
    if (this.started) {
      this.lineTo(x0, y0);
    } else {
      this.moveTo(x0, y0);
    }
    let sweep = end - start;
    if (counterclockwise) {
      sweep = sweep <= -TAU ? -TAU : -(((-sweep % TAU) + TAU) % TAU);
    } else {
      sweep = sweep >= TAU ? TAU : ((sweep % TAU) + TAU) % TAU;
    }
    if (sweep === 0 || !(r > 0)) {
      return;
    }
    // chords that stay within a quarter of the flattening tolerance of the arc
    const step = 2 * Math.acos(Math.max(0, 1 - 0.25 / (this.flatness * r)));
    const n = Math.max(2, Math.ceil(Math.abs(sweep) / Math.max(step, 1e-3)));
    this.pushPoint(this.px, this.py);
    // Each point is the one before turned by one step, which is two products
    // where a cosine and a sine each were. A globe draws every earthquake as a
    // circle, so that was most of what tracing one cost. The last point is
    // worked out exactly, so whatever the turns drift does not reach the end.
    const turnCos = Math.cos(sweep / n);
    const turnSin = Math.sin(sweep / n);
    let ux = Math.cos(start);
    let uy = Math.sin(start);
    for (let k = 1; k < n; k++) {
      const turned = ux * turnCos - uy * turnSin;
      uy = ux * turnSin + uy * turnCos;
      ux = turned;
      this.px = cx + r * ux;
      this.py = cy + r * uy;
      this.pushPoint(this.px, this.py);
    }
    this.px = cx + r * Math.cos(start + sweep);
    this.py = cy + r * Math.sin(start + sweep);
    this.pushPoint(this.px, this.py);
  }

  closePath(): void {
    this.lineTo(this.sx, this.sy);
  }

  /** Adds a point to the open contour, unless it is the one already at its end. */
  private pushPoint(x: number, y: number): void {
    if (this.count > this.start) {
      const at = (this.count - 1) * 2;
      if (this.xy[at] === x && this.xy[at + 1] === y) {
        return;
      }
    }
    this.write(x, y);
  }

  private write(x: number, y: number): void {
    const at = this.count * 2;
    if (at + 2 > this.xy.length) {
      const grown = new Float64Array(this.xy.length * 2);
      grown.set(this.xy);
      this.xy = grown;
    }
    this.xy[at] = x;
    this.xy[at + 1] = y;
    this.count++;
  }

  private flush(): void {
    if (this.count > this.start) {
      this.ends.push(this.count);
      this.start = this.count;
    }
  }
}

const TAU = 2 * Math.PI;

/** Contours as coordinates, made into a point array each. */
export function pointContours(xy: Float64Array, ends: ArrayLike<number>): Point[][] {
  const out: Point[][] = [];
  let from = 0;
  for (let c = 0; c < ends.length; c++) {
    const to = ends[c];
    const points: Point[] = new Array(to - from);
    for (let k = from; k < to; k++) {
      points[k - from] = [xy[k * 2], xy[k * 2 + 1]];
    }
    out.push(points);
    from = to;
  }
  return out;
}
