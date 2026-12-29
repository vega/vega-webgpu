import { test } from '@playwright/test';
import { harnessUrl, waitForRender } from './drive.js';

// Temporary probe, not committed.
test('what a frame puts into the fill atlas', async ({ page }) => {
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
      const boxes: { w: number; h: number; batch: number; page: number; turned: boolean; edges: number }[] = [];
      let items = 0;
      let split = 0;
      const add = a.add;
      a.add = function (shape: { edges: Float64Array }, ...rest: unknown[]) {
        const n = add.call(this, shape, ...rest);
        if (n) {
          items++;
          if (n > 1) split++;
          for (let j = 0; j < n; j++) {
            const b = this.boxes;
            const at = j * 9;
            boxes.push({ w: b[at + 4], h: b[at + 5], batch: b[at], page: b[at + 1], turned: b[at + 8] === 1, edges: j === 0 ? shape.edges.length / 4 : 0 });
          }
        }
        return n;
      };
      const passes: string[] = [];
      const begin = GPUCommandEncoder.prototype.beginRenderPass;
      GPUCommandEncoder.prototype.beginRenderPass = function (d: GPURenderPassDescriptor) {
        passes.push(d.label ?? '?');
        return begin.call(this, d);
      };
      await r.renderAsync(scene);
      a.add = add;
      GPUCommandEncoder.prototype.beginRenderPass = begin;
      const canvas = [r._canvas.width, r._canvas.height];
      const area = boxes.reduce((s, b) => s + b.w * b.h, 0);
      const count = (xs: string[]) => xs.reduce((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {} as Record<string, number>);
      const sorted = [...boxes].sort((x, y) => y.w * y.h - x.w * x.h);
      return {
        canvas,
        pageSize: [a.width, a.height],
        items,
        split,
        boxes: boxes.length,
        pages: new Set(boxes.map(b => b.batch * 8 + b.page)).size,
        perPage: boxes.reduce(
          (m, b) => {
            const k = b.batch * 8 + b.page;
            const e = (m[k] ??= { boxes: 0, area: 0, rows: {} as Record<number, number> });
            e.boxes++;
            e.area += b.w * b.h;
            const down = b.turned ? b.w : b.h;
            e.rows[down] = (e.rows[down] ?? 0) + 1;
            return m;
          },
          {} as Record<number, { boxes: number; area: number; rows: Record<number, number> }>,
        ),
        batches: Math.max(...boxes.map(b => b.batch)) + 1,
        turned: boxes.filter(b => b.turned).length,
        edges: boxes.reduce((s, b) => s + b.edges, 0),
        coverAreaInCanvases: +(area / (canvas[0] * canvas[1])).toFixed(1),
        medianBox: sorted[Math.floor(sorted.length / 2)],
        biggest: sorted.slice(0, 3),
        passes: count(passes),
      };
    });
    console.log('PROBE ' + spec + ' ' + JSON.stringify(out));
  }
});
