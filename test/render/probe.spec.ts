/* eslint-disable @typescript-eslint/no-explicit-any -- bench scratch */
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
      const add = a.add;
      a.add = function (shape: { edges: Float64Array }, ...rest: unknown[]) {
        const ok = add.call(this, shape, ...rest);
        if (ok) {
          const p = this.placed;
          boxes.push({ w: p.w, h: p.h, batch: p.batch, page: p.page, turned: p.turned, edges: shape.edges.length / 4 });
        }
        return ok;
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
        items: boxes.length,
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
