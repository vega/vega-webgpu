/** A position in an item's own coordinates. */
export type Point = [number, number];

/**
 * Contours as coordinates: every point's x and y one after the other in `xy`,
 * and where each contour ends, as a count of points, in `ends`.
 */
export interface FlatContours {
  xy: Float64Array;
  ends: Uint32Array;
}

/** The geometry of an SVG path, produced by geometryForPath. */
export interface PathGeometry {
  /** Polyline contours, which a fill takes its edges from and an outline walks. */
  readonly lines: Point[][];
  /**
   * The same contours as coordinates, where they were traced that way. A fill
   * takes its edges from these, so `lines` is only made for an outline.
   */
  readonly flat?: FlatContours;
  /**
   * Flat [x, y] pairs forming fill triangles, built when first read. Only a
   * path traced from a string has them, which is what a symbol and a clip path
   * are, the two that still fill with triangles.
   */
  readonly triangles?: number[];
  /** The path and the flatness and scale it was traced at, for geometryForItem to cache on. */
  key?: { path: string; variant: string };
}

/** Per-item fill/stroke triangle buffers, produced by geometryForItem. */
export interface ItemGeometry {
  /** Flat [x, y] pairs for the fill. */
  fillTriangles: Float32Array;
  /** Flat [x, y] pairs for the extruded stroke outline. */
  strokeTriangles: Float32Array;
  /** Number of fill vertices. */
  fillCount: number;
  /** Number of stroke vertices. */
  strokeCount: number;
}
