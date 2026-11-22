import bezier from 'adaptive-bezier-curve';
import type { Point } from '../types/geometry.js';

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
 * `subdivideStraight` gives back what that flattener produced, redundant points
 * and repeats and all, for the one caller that wants it: see trianglesOf in
 * geometryForPath.
 */
export class ContourSink {
  private readonly out: Point[][] = [];
  private points: Point[] = [];
  private px = 0;
  private py = 0;
  private sx = 0;
  private sy = 0;
  /** Whether a subpath has been started, which an arc joins and otherwise starts. */
  private started = false;

  constructor(
    private readonly flatness: number,
    private readonly subdivideStraight = false,
  ) {}

  /** The contours traced so far. */
  contours(): Point[][] {
    this.flush();
    return this.out;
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
    pushPoint(this.points, this.px, this.py);
    pushPoint(this.points, x, y);
    this.px = x;
    this.py = y;
  }

  bezierCurveTo(x1: number, y1: number, x2: number, y2: number, x: number, y: number): void {
    const points = this.points;
    const from = points.length;
    bezier([this.px, this.py], [x1, y1], [x2, y2], [x, y], this.flatness, points);
    // Both ends come back, so the point shared with the previous segment
    // repeats. The subdivided form keeps those on purpose, since it exists to
    // hand tess2 the shape the old flattener did, down to the repeats.
    if (!this.subdivideStraight && from > 0 && samePoint(points[from - 1], points[from])) {
      points.splice(from, 1);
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
    pushPoint(this.points, this.px, this.py);
    for (let k = 1; k <= n; k++) {
      const a = start + (sweep * k) / n;
      this.px = cx + r * Math.cos(a);
      this.py = cy + r * Math.sin(a);
      pushPoint(this.points, this.px, this.py);
    }
  }

  closePath(): void {
    this.lineTo(this.sx, this.sy);
  }

  private flush(): void {
    if (this.points.length > 0) {
      this.out.push(this.points);
      this.points = [];
    }
  }
}

const TAU = 2 * Math.PI;

function samePoint(a: Point, b: Point): boolean {
  return a[0] === b[0] && a[1] === b[1];
}

function pushPoint(points: Point[], x: number, y: number): void {
  const last = points[points.length - 1];
  if (!last || last[0] !== x || last[1] !== y) {
    points.push([x, y]);
  }
}
