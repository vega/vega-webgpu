import { expect, test, type Page } from '@playwright/test';
import { maxChannelDelta, renderInHarness, type RenderResult } from './compare.js';
import { harnessUrl } from './drive.js';
import { shotToPng, type Shot } from './snapshot.js';

/**
 * The two renderer options the harness can set. Nothing else in the suite
 * passes either, so the whole corpus runs at the default sample count and
 * through the shape cache, and both alternatives go untested.
 *
 * Each case also reads the option back off the renderer, since a knob that
 * never arrives leaves two identical renders and would pass on its own.
 */
interface Applied extends RenderResult {
  sampleCount: number;
  cacheShapes: boolean;
  shapeCacheEntries: number;
}

/** Renders through the harness, then reads what the options actually became. */
async function render(page: Page, url: string): Promise<Applied> {
  const result = await renderInHarness(page, url, 'webgpu');
  const state = await page.evaluate(() => {
    // a spec publishes its view and a fixture its renderer
    const w = window as unknown as {
      view?: { _renderer?: Record<string, unknown> };
      renderer?: Record<string, unknown>;
    };
    const r = w.view?._renderer ?? w.renderer;
    const options = r?.wgOptions as { sampleCount: number; cacheShapes: boolean };
    const ctx = r?._ctx as {
      _sampleCount: number;
      _markCache: Record<string, { cache?: Map<unknown, unknown> }>;
    };
    return {
      sampleCount: ctx._sampleCount,
      cacheShapes: options.cacheShapes,
      shapeCacheEntries: ctx._markCache.shape?.cache?.size ?? 0,
    };
  });
  return { ...result, ...state };
}

const specUrl = (spec: string, extra: string) => harnessUrl('spec', spec, 'webgpu', extra);
const sceneUrl = (scene: string, samples: number) => harnessUrl('scene', scene, 'webgpu', `&sampleCount=${samples}`);

/** Pipelines bake the sample count, so a change has to reach them and redraw. */
test('a changed sample count reaches the pipelines', async ({ page }) => {
  test.setTimeout(120_000);
  // A symbol with a path of its own, which is triangulated and takes its
  // coverage from MSAA. A filled path, arc, area, shape or trail no longer
  // does: its coverage is worked out in the fill atlas, whatever the sample
  // count, so `stacked-area` draws the same at one sample as at four.
  const msaa = await render(page, sceneUrl('symbol-custom', 4));
  const single = await render(page, sceneUrl('symbol-custom', 1));

  expect(msaa.sampleCount, 'the default is multisampled').toBeGreaterThan(1);
  expect(single.sampleCount, 'sampleCount=1 reached the context').toBe(1);
  // MSAA is where that edge gets its coverage, so one sample has to change the
  // picture rather than be quietly ignored
  expect(
    maxChannelDelta(msaa.png, single.png),
    'sampleCount=1 drew the same edges as the multisampled default',
  ).toBeGreaterThan(0);
});

/**
 * The same change on a renderer that has already drawn. Every pipeline is keyed
 * by the sample count, so the next frame has to find the ones for the new count
 * while the marks keep what they hold, and draw what a renderer set to it from
 * the start draws.
 */
test('a sample count changed between frames draws like one set from the start', async ({ page }) => {
  test.setTimeout(120_000);
  const single = await render(page, sceneUrl('symbol-custom', 1));
  const msaa = await render(page, sceneUrl('symbol-custom', 4));
  const switched = await page.evaluate(async () => {
    const w = window as unknown as {
      renderer: { wgOptions: { sampleCount: number }; _ctx: { _sampleCount: number } };
      __snapshot: () => Promise<unknown>;
    };
    w.renderer.wgOptions.sampleCount = 1;
    const shot = await w.__snapshot();
    return { shot, samples: w.renderer._ctx._sampleCount };
  });
  const png = shotToPng(switched.shot as Shot);

  expect(switched.samples, 'the change reached the context').toBe(1);
  expect(maxChannelDelta(msaa.png, png), 'the next frame still drew multisampled').toBeGreaterThan(0);
  expect(maxChannelDelta(single.png, png), 'it drew differently from a renderer set to one sample').toBe(0);
});

/**
 * The same switch on scenes that draw through the clip mask, the trail's stroke
 * mask and its composite, the blend composite, and a fill painted through the
 * fill atlas. `symbol-custom` builds none of them. One of those left at the
 * old count fails validation and the frame comes out blank, and only a fresh
 * renderer to compare with shows that. The switch leaves blend-readback's
 * pixels as they were, so there is no check that the picture changed.
 */
for (const scene of ['group-mark-clip-path', 'trail-overlap', 'blend-readback', 'area-shapes']) {
  for (const [from, to] of [
    [4, 1],
    [1, 4],
  ]) {
    test(`${scene} switched from ${from} to ${to} samples draws like one set to ${to}`, async ({ page }) => {
      test.setTimeout(120_000);
      const fresh = await renderInHarness(page, sceneUrl(scene, to), 'webgpu');
      await renderInHarness(page, sceneUrl(scene, from), 'webgpu');
      const switched = await page.evaluate(async n => {
        const w = window as unknown as {
          renderer: { wgOptions: { sampleCount: number }; _ctx: { _sampleCount: number } };
          __snapshot: () => Promise<unknown>;
        };
        w.renderer.wgOptions.sampleCount = n;
        const shot = await w.__snapshot();
        return { shot, samples: w.renderer._ctx._sampleCount };
      }, to);

      expect(switched.samples, 'the change reached the context').toBe(to);
      expect(
        maxChannelDelta(fresh.png, shotToPng(switched.shot as Shot)),
        `it drew differently from a renderer set to ${to} samples`,
      ).toBe(0);
    });
  }
}

/** The cache is geometry reuse, so it must be reachable and must not change the picture. */
test('the shape cache can be turned off and does not change the picture', async ({ page }) => {
  test.setTimeout(120_000);
  const cached = await render(page, specUrl('choropleth-stroked', '&cacheShapes=1'));
  const uncached = await render(page, specUrl('choropleth-stroked', '&cacheShapes=0'));

  expect(cached.cacheShapes, 'cacheShapes=1 leaves the cache on').toBe(true);
  expect(cached.shapeCacheEntries, 'and the shapes are cached').toBeGreaterThan(1000);
  expect(uncached.cacheShapes, 'cacheShapes=0 reached the renderer').toBe(false);
  expect(uncached.shapeCacheEntries, 'and nothing was cached').toBe(0);
  expect(
    maxChannelDelta(cached.png, uncached.png),
    'the shape cache changed the render, so it is not returning the geometry it stored',
  ).toBe(0);
});
