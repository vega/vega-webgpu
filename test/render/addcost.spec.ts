/* eslint-disable @typescript-eslint/no-explicit-any -- bench scratch */
import { test } from '@playwright/test';
import { harnessUrl, waitForRender } from './drive.js';

// Temporary, not committed: what add costs on a forced frame.
test('add cost on forced frames', async ({ page }) => {
  test.setTimeout(300_000);
  for (const spec of (process.env.PROBE_SPECS ?? 'contour-map').split(',')) {
    await page.goto(harnessUrl('spec', spec));
    await waitForRender(page, 45_000);
    const out = await page.evaluate(async () => {
      const w = window as unknown as { view: { _renderer: Record<string, any>; scenegraph: () => { root: unknown } } };
      const r = w.view._renderer;
      const scene = w.view.scenegraph().root;
      await r.renderAsync(scene);
      const atlases = (r._fills as any[]).filter(Boolean);
      const a = atlases[0];
      const add = a.add;
      let t = 0;
      let calls = 0;
      let boxes = 0;
      for (const x of atlases)
        x.add = function (...args: unknown[]) {
          const t0 = performance.now();
          const n = add.apply(this, args);
          t += performance.now() - t0;
          calls++;
          boxes += n;
          return n;
        };
      const times: number[] = [];
      const frames: number[] = [];
      let floats = 0;
      for (let i = 0; i < 50; i++) {
        for (const x of atlases) for (const p of x.pages) for (let k = 0; k < p.shapes.length; k++) p.shapes[k] = null;
        t = 0;
        calls = 0;
        boxes = 0;
        const f0 = performance.now();
        await r.renderAsync(scene);
        frames.push(performance.now() - f0);
        times.push(t);
        floats =
          a.pages.reduce((s: number, p: { length: number }) => s + p.length, 0) +
          [...a.later.values()].reduce((s: number, run: { length: number }) => s + run.length, 0);
      }
      const med = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)];
      return {
        atlases: atlases.length,
        addMs: +med(times.slice(10)).toFixed(2),
        frameMs: +med(frames.slice(10)).toFixed(2),
        calls,
        boxes,
        edgeFloats: floats,
      };
    });
    console.log('ADDCOST ' + spec + ' ' + JSON.stringify(out));
  }
});
