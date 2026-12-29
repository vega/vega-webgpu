import { test } from '@playwright/test';
import { harnessUrl, waitForRender } from './drive.js';

// Temporary probe, not committed. Box area if each item were cut into strips
// across the direction the coverage is summed in.
test('strip box area', async ({ page }) => {
  test.setTimeout(300_000);
  for (const spec of (process.env.PROBE_SPECS ?? 'jobs').split(',')) {
    await page.goto(harnessUrl('spec', spec));
    await waitForRender(page, 45_000);
    const out = await page.evaluate(async () => {
      const w = window as unknown as { view: { _renderer: Record<string, any>; scenegraph: () => { root: unknown } } };
      const r = w.view._renderer;
      const scene = w.view.scenegraph().root;
      await r.renderAsync(scene);
      const a = r._fills[0];
      const items: { e: Float64Array; sx: number; sy: number; ox: number; oy: number; turned: boolean; w: number; h: number }[] = [];
      const add = a.add;
      a.add = function (shape: { edges: Float64Array }, dx: number, dy: number, originX: number, originY: number, clip: unknown) {
        const ok = add.call(this, shape, dx, dy, originX, originY, clip);
        if (ok) {
          const p = this.placed;
          items.push({ e: shape.edges, sx: this.scaleX, sy: this.scaleY, ox: (dx - originX) * this.scaleX, oy: (dy - originY) * this.scaleY, turned: p.turned, w: p.w, h: p.h });
        }
        return ok;
      };
      await r.renderAsync(scene);
      a.add = add;
      const canvas = r._canvas.width * r._canvas.height;
      const boxArea = items.reduce((s, it) => s + it.w * it.h, 0);
      const result: Record<string, number> = { items: items.length, box: +(boxArea / canvas).toFixed(2) };
      for (const step of [16, 32, 64, 128]) {
        let area = 0;
        let boxes = 0;
        for (const it of items) {
          // strips run across the summing direction: rows of canvas x for a turned item, of canvas y otherwise
          const lo = new Map<number, number>();
          const hi = new Map<number, number>();
          const e = it.e;
          for (let i = 0; i < e.length; i += 4) {
            let ax = e[i] * it.sx + it.ox, ay = e[i + 1] * it.sy + it.oy, bx = e[i + 2] * it.sx + it.ox, by = e[i + 3] * it.sy + it.oy;
            if (!it.turned) { [ax, ay, bx, by] = [ay, ax, by, bx]; }
            // now a* is the strip axis, b* the extent axis
            const s0 = Math.floor(Math.min(ax, bx) / step), s1 = Math.floor(Math.max(ax, bx) / step);
            for (let s = s0; s <= s1; s++) {
              const from = Math.max(s * step, Math.min(ax, bx)), to = Math.min((s + 1) * step, Math.max(ax, bx));
              const at = (v: number) => (ax === bx ? ay : ay + ((by - ay) * (v - ax)) / (bx - ax));
              const y0 = at(from), y1 = at(to);
              lo.set(s, Math.min(lo.get(s) ?? Infinity, y0, y1));
              hi.set(s, Math.max(hi.get(s) ?? -Infinity, y0, y1));
            }
          }
          for (const [s, l] of lo) {
            const extent = Math.ceil(hi.get(s)!) - Math.floor(l);
            if (extent > 0) { area += step * extent; boxes++; }
          }
        }
        result['strip' + step] = +(area / canvas).toFixed(2);
        result['boxes' + step] = boxes;
      }
      return result;
    });
    console.log('STRIPS ' + spec + ' ' + JSON.stringify(out));
  }
});
