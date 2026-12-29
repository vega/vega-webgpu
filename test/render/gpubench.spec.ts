/* eslint-disable @typescript-eslint/no-explicit-any -- bench scratch */
import { test, type Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { harnessUrl, waitForRender } from './drive.js';

// Temporary, for comparing main against the GPU fills branch. Not committed.
const SPECS = [
  'choropleth',
  'choropleth-stroked',
  'map-fit',
  'map',
  'jobs',
  'stacked-area',
  'isocontour-precipitation',
  'contour-map',
  'horizon',
  'violin-plot',
  'area',
  'bar',
  'scatter-plot',
];

/**
 * Gpu time of each frame on its own: the timer's last reading is cleared, the
 * frame is drawn, and the page yields until the timer has read that frame's
 * stamps back. A tight loop never yields, and the readings then lag behind.
 */
async function measure(page: Page, mode: 'settled' | 'forced', warmup: number, frames: number) {
  return page.evaluate(
    async ({ mode, warmup, frames }) => {
      const w = window as unknown as {
        view: { _renderer: Record<string, any>; scenegraph: () => { root: unknown } };
      };
      const r = w.view._renderer;
      const scene = w.view.scenegraph().root;
      const render = r.renderAsync as (s: unknown) => Promise<unknown>;
      const poison = () => {
        if (mode !== 'forced') return;
        for (const atlas of r._fills ?? []) {
          for (const p of atlas?.pages ?? []) {
            for (let k = 0; k < p.shapes.length; k++) p.shapes[k] = null;
          }
        }
      };
      const gpu: number[] = [];
      for (let i = 0; i < warmup + frames; i++) {
        poison();
        const timer = r._gpuTimer;
        if (timer) timer.lastMs = 0;
        await render.call(r, scene);
        for (let k = 0; k < 200 && (r._gpuTimer?.reading || !r._gpuTimer?.lastMs); k++) {
          await new Promise(res => setTimeout(res, 0));
        }
        if (i >= warmup && r._gpuTimer?.lastMs) gpu.push(r._gpuTimer.lastMs as number);
      }
      gpu.sort((a, b) => a - b);
      return {
        gpu: gpu.length ? gpu[Math.floor(gpu.length / 2)] : 0,
        p10: gpu.length ? gpu[Math.floor(gpu.length * 0.1)] : 0,
        p90: gpu.length ? gpu[Math.floor(gpu.length * 0.9)] : 0,
        samples: gpu.length,
      };
    },
    { mode, warmup, frames },
  );
}

test('main vs GPU fills, gpu time', async ({ page }) => {
  test.setTimeout(1_800_000);
  const results: Record<string, unknown> = {};
  for (const spec of SPECS) {
    await page.goto(harnessUrl('spec', spec));
    await waitForRender(page, 45_000);
    results[spec] = {
      settled: await measure(page, 'settled', 10, 40),
      forced: await measure(page, 'forced', 10, 40),
      again: await measure(page, 'settled', 5, 40),
    };
  }
  await page.goto(harnessUrl('spec', 'map-bind'));
  await waitForRender(page, 45_000);
  results['map-bind rotate'] = await page.evaluate(async () => {
    const w = window as unknown as {
      view: { _renderer: Record<string, any>; signal(n: string, v: unknown): unknown; runAsync(): Promise<unknown> };
    };
    const view = w.view;
    const r = view._renderer;
    let angle = 0;
    const gpu: number[] = [];
    for (let i = 0; i < 50; i++) {
      angle = (angle + 3) % 360;
      if (r._gpuTimer) r._gpuTimer.lastMs = 0;
      view.signal('rotate0', angle - 180);
      await view.runAsync();
      await r._renderPromise;
      for (let k = 0; k < 200 && (r._gpuTimer?.reading || !r._gpuTimer?.lastMs); k++) {
        await new Promise(res => setTimeout(res, 0));
      }
      if (i >= 10 && r._gpuTimer?.lastMs) gpu.push(r._gpuTimer.lastMs as number);
    }
    gpu.sort((a, b) => a - b);
    return {
      gpu: gpu.length ? gpu[Math.floor(gpu.length / 2)] : 0,
      p10: gpu.length ? gpu[Math.floor(gpu.length * 0.1)] : 0,
      p90: gpu.length ? gpu[Math.floor(gpu.length * 0.9)] : 0,
      samples: gpu.length,
    };
  });
  writeFileSync(process.env.BENCH_OUT as string, JSON.stringify(results, null, 1));
});
