import type { SceneTextItem } from '../types/scene.js';
import { drawLabel, type GlyphMetrics } from './textTexture.js';

/** Smallest canvas side, so the shortest labels share a canvas. */
const MIN_SIDE = 16;

/**
 * Where a label is rasterized before it is copied into its atlas cell or a
 * texture of its own, always at the top-left of a canvas.
 *
 * Where on a canvas a label is drawn changes its pixels (see drawLabel). Drawn
 * straight into its atlas cell, a label looked different after a drag than in a
 * fresh view, only because the atlas had grown and put it somewhere else. Drawn
 * at the top-left, where its glyphs land still depends on its own anchor, but
 * no longer on its atlas cell, so every view draws the same label the same way.
 *
 * Nothing here is freed while the text resources live, so a one-off huge label
 * keeps a canvas of up to four times its area. The old single scratch never
 * shrank either. Dropping unused sizes needs a frame boundary, which a mark's
 * draw does not see.
 *
 * One canvas per power-of-two size. Copying out of a canvas snapshots all of it,
 * and a single scratch grown to the largest label made every copy cost several
 * times what drawing the label does. None is ever resized either, since that
 * recreates its backing store and invalidates the external image reference the
 * GPU copy takes (an OperationError on Linux Dawn).
 */
export class LabelCanvases {
  private readonly _canvases = new Map<string, CanvasRenderingContext2D>();

  /** Draws the label at the top-left of a canvas at least its size, and returns the canvas. */
  draw(dpi: number, raster: SceneTextItem, m: GlyphMetrics): HTMLCanvasElement {
    const c2d = this._canvasFor(m.physWidth, m.physHeight);
    // only the label's own region is ever copied, so only that has to be clear
    c2d.setTransform(1, 0, 0, 1, 0, 0);
    c2d.clearRect(0, 0, m.physWidth, m.physHeight);
    drawLabel(c2d, dpi, raster, m, 0, 0);
    return c2d.canvas;
  }

  private _canvasFor(width: number, height: number): CanvasRenderingContext2D {
    const w = sideFor(width);
    const h = sideFor(height);
    const key = `${w}x${h}`;
    const held = this._canvases.get(key);
    if (held) {
      return held;
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    // on the cpu like the atlas, so copying a label in is a blit rather than a
    // readback. A gpu canvas also rasterizes a glyph's edge a level or so apart.
    const c2d = canvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
    this._canvases.set(key, c2d);
    return c2d;
  }
}

/** The power of two at or above `n`. */
function sideFor(n: number): number {
  return Math.max(MIN_SIDE, 2 ** Math.ceil(Math.log2(n)));
}
