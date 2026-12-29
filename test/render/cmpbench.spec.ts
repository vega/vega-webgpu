/* eslint-disable @typescript-eslint/no-explicit-any -- bench scratch */
import { test, type Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { harnessUrl, waitForRender } from './drive.js';

// Temporary, for comparing main against the GPU fills branch. Not committed.
const SPECS = process.env.CPU_SPECS
  ? process.env.CPU_SPECS.split(',')
  : [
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

const WARMUP = 20;
const FRAMES = 60;

/**
 * Medians per frame rather than means, so a garbage collection or a clock
 * change in the middle does not move the number. `settled` is the same scene
 * again. `forced` makes the fill atlas forget what it holds before each frame,
 * so every fill is written, uploaded and drawn again. On main there is no
 * atlas, and the two modes are the same frame, which shows the noise.
 */
async function measure(page: Page, mode: 'settled' | 'forced') {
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
      const cpu: number[] = [];
      const wall: number[] = [];
      const gpu: number[] = [];
      for (let i = 0; i < warmup + frames; i++) {
        poison();
        r.markTimings = {};
        const t0 = performance.now();
        await render.call(r, scene);
        const t1 = performance.now();
        const t = r.markTimings as Record<string, number>;
        if (i < warmup) continue;
        wall.push(t1 - t0);
        cpu.push((t['_draw'] ?? 0) + (t['_submit'] ?? 0));
        if (r.gpuFrameTime) gpu.push(r.gpuFrameTime as number);
      }
      r.markTimings = null;
      const median = (xs: number[]) => {
        if (xs.length === 0) return 0;
        const s = [...xs].sort((a, b) => a - b);
        return s[Math.floor(s.length / 2)];
      };
      return { cpu: median(cpu), wall: median(wall), gpu: median(gpu), gpuSamples: gpu.length };
    },
    { mode, warmup: WARMUP, frames: FRAMES },
  );
}

test('main vs GPU fills, frame cost', async ({ page }) => {
  test.setTimeout(1_800_000);
  const results: Record<string, unknown> = {};
  await page.goto(harnessUrl('spec', 'bar'));
  await waitForRender(page, 45_000);
  results.adapter = await page.evaluate(async () => {
    const a = await navigator.gpu.requestAdapter();
    if (!a) return null;
    const i = a.info;
    return {
      vendor: i.vendor,
      architecture: i.architecture,
      device: i.device,
      description: i.description,
      timestamps: a.features.has('timestamp-query'),
    };
  });
  for (const spec of SPECS) {
    await page.goto(harnessUrl('spec', spec));
    await waitForRender(page, 45_000);
    const settled = await measure(page, 'settled');
    const forced = await measure(page, 'forced');
    const again = await measure(page, 'settled');
    results[spec] = { settled, forced, again };
  }

  // a projection that changes every frame: vega traces every shape again, main triangulates them again
  await page.goto(harnessUrl('spec', 'map-bind'));
  await waitForRender(page, 45_000);
  results['map-bind rotate'] = await page.evaluate(
    async ({ warmup, frames }) => {
      const w = window as unknown as {
        view: { _renderer: Record<string, any>; signal(n: string, v: unknown): unknown; runAsync(): Promise<unknown> };
      };
      const view = w.view;
      const r = view._renderer;
      let angle = 0;
      const cpu: number[] = [];
      const wall: number[] = [];
      const gpu: number[] = [];
      for (let i = 0; i < warmup + frames; i++) {
        angle = (angle + 3) % 360;
        r.markTimings = {};
        const t0 = performance.now();
        view.signal('rotate0', angle - 180);
        await view.runAsync();
        await r._renderPromise;
        const t1 = performance.now();
        const t = r.markTimings as Record<string, number>;
        if (i < warmup) continue;
        wall.push(t1 - t0);
        cpu.push((t['_draw'] ?? 0) + (t['_submit'] ?? 0));
        if (r.gpuFrameTime) gpu.push(r.gpuFrameTime as number);
      }
      r.markTimings = null;
      const median = (xs: number[]) => {
        if (xs.length === 0) return 0;
        const s = [...xs].sort((a, b) => a - b);
        return s[Math.floor(s.length / 2)];
      };
      return { cpu: median(cpu), wall: median(wall), gpu: median(gpu), gpuSamples: gpu.length };
    },
    { warmup: 10, frames: 40 },
  );

  writeFileSync(process.env.BENCH_OUT as string, JSON.stringify(results, null, 1));
});
