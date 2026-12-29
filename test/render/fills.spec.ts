import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, harnessUrl, waitForRender } from './drive.js';

/**
 * The fill atlas between frames, which no comparison with canvas can see: both
 * a page drawn again for nothing and a page not drawn again when it had to be
 * give a frame that looks right the first time.
 */
interface Harness {
  renderer: {
    device: () => GPUDevice;
    drewOffFrame: () => boolean;
    _fills: ({ release(): void } | undefined)[];
    _lastRender: { scene: Scene };
    renderAsync: (scene: unknown) => Promise<unknown>;
    captureFrame: () => Promise<{ data: Uint8Array }>;
  };
  __fillPasses: number;
  __gpuErrors: string[];
}

interface Scene {
  marktype?: string;
  items?: Scene[];
  x?: number;
  fill?: string;
}

/** Counts the passes that draw into the atlas, and records what the device complains about. */
async function watch(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as Harness;
    w.__fillPasses = 0;
    w.__gpuErrors = [];
    const begin = GPUCommandEncoder.prototype.beginRenderPass;
    GPUCommandEncoder.prototype.beginRenderPass = function (descriptor: GPURenderPassDescriptor) {
      if (descriptor.label === 'Fill Coverage') {
        w.__fillPasses++;
      }
      return begin.call(this, descriptor);
    };
    w.renderer.device().onuncapturederror = event => {
      w.__gpuErrors.push((event as GPUUncapturedErrorEvent).error.message);
    };
  });
}

/**
 * Draws the scene again and says how many atlas passes that took and what the
 * frame holds. `fresh` lets go of everything the atlas holds first, so the
 * frame is one that had nothing to reuse.
 */
function redraw(
  page: Page,
  fresh = false,
): Promise<{ passes: number; frame: string; errors: string[]; offFrame: boolean }> {
  return page.evaluate(async drop => {
    const w = window as unknown as Harness;
    const r = w.renderer;
    const release = (): void => {
      for (const atlas of drop ? r._fills : []) {
        atlas?.release();
      }
    };
    release();
    const before = w.__fillPasses;
    await r.renderAsync(r._lastRender.scene);
    const passes = w.__fillPasses - before;
    const offFrame = r.drewOffFrame();
    // captureFrame draws a frame of its own, which has to start with nothing held as well
    release();
    const shot = await r.captureFrame();
    let sum = 0;
    for (let i = 0; i < shot.data.length; i++) {
      sum = (sum * 31 + shot.data[i]) >>> 0;
    }
    return { passes, frame: `${shot.data.length}:${sum}`, errors: w.__gpuErrors, offFrame };
  }, fresh);
}

test('a fill that has not changed is not drawn into the atlas again', async ({ page }) => {
  const errors = collectPageErrors(page, { withConsole: true });
  await page.goto(harnessUrl('scene', 'path-shapes'));
  await waitForRender(page);
  await watch(page);

  const fresh = await redraw(page, true);
  expect(fresh.passes, 'a frame with nothing held has to fill its page').toBeGreaterThan(0);
  const first = await redraw(page);
  const second = await redraw(page);
  // captureFrame draws the frame once more, so a still frame is drawn four times here
  expect(first.passes, 'the same scene filled its page again').toBe(0);
  expect(second.passes, 'and again on the frame after').toBe(0);
  expect(first.frame, 'a frame that reused its page is not the one that filled it').toBe(fresh.frame);
  expect(second.frame, 'nor is the frame after').toBe(fresh.frame);

  // one item moved by a fraction of a pixel, which changes what it covers
  await page.evaluate(() => {
    const scene = (window as unknown as Harness).renderer._lastRender.scene;
    const paths = scene.items![0].items!.find(mark => mark.marktype === 'path')!;
    paths.items![0].x! += 0.4;
  });
  const moved = await redraw(page);
  expect(moved.passes, 'a moved item has to be drawn into the atlas').toBeGreaterThan(0);
  expect(moved.frame, 'and the frame has to show it').not.toBe(first.frame);

  // a colour is no part of the coverage, so it costs no pass and still shows
  await page.evaluate(() => {
    const scene = (window as unknown as Harness).renderer._lastRender.scene;
    const paths = scene.items![0].items!.find(mark => mark.marktype === 'path')!;
    paths.items![0].fill = '#d62728';
  });
  const recoloured = await redraw(page);
  expect(recoloured.passes, 'a colour change filled the page again').toBe(0);
  expect(recoloured.frame, 'and the new colour has to reach the frame').not.toBe(moved.frame);

  expect(recoloured.errors, 'the device reported an error').toEqual([]);
  expect(errors, errors.join('\n')).toEqual([]);
});

/**
 * Single sampled as well, since the pass in the middle of the frame ends the
 * frame's own pass and resumes it, and that pass resolves only where it is
 * multisampled.
 */
for (const [query, what] of [
  ['', 'multisampled'],
  ['&sampleCount=1', 'single sampled'],
]) {
  test(`a frame with more fills than the atlas holds starts over on its pages, ${what}`, async ({ page }) => {
    test.setTimeout(120_000);
    const errors = collectPageErrors(page, { withConsole: true });
    await page.goto(harnessUrl('scene', 'fill-atlas-pages', 'webgpu', query));
    await waitForRender(page);
    await watch(page);

    // Eighty boxes the size of the frame are more than eight pages hold at any
    // pixel ratio, so the frame has to fill a page, paint from it and fill it
    // again. Whether what it painted is right is what scene.spec.ts compares.
    const first = await redraw(page, true);
    expect(first.passes, 'the frame filled no page a second time').toBeGreaterThan(8);
    // none of it draws into a mask or a layer, so the frame builds neither
    expect(first.offFrame, 'filling the atlas again counted as drawing off the frame').toBe(false);

    // A page filled again holds the last batch, so the first may not be reused
    // there. A frame that did would differ from the one drawn with nothing held.
    const second = await redraw(page);
    const third = await redraw(page);
    expect(second.frame, 'a frame after one that started over drew something else').toBe(first.frame);
    expect(third.frame, 'and so did the one after').toBe(first.frame);

    expect(third.errors, 'the device reported an error').toEqual([]);
    expect(errors, errors.join('\n')).toEqual([]);
  });
}

test('the layers of a stacked area take strips of a page, so the frame fills no page twice', async ({ page }) => {
  test.setTimeout(180_000);
  const errors = collectPageErrors(page, { withConsole: true });
  await page.goto(harnessUrl('spec', 'jobs'));
  await waitForRender(page, 90_000);
  await page.evaluate(() => {
    const w = window as unknown as Harness & { view: { _renderer: Harness['renderer'] } };
    w.renderer = w.view._renderer;
  });
  await watch(page);

  // Every layer is a thin band across the frame. Their boxes come to far more
  // than eight pages, the strips they are cut into fit in fewer.
  const fresh = await redraw(page, true);
  expect(fresh.passes, 'a frame with nothing held has to fill its pages').toBeGreaterThan(0);
  expect(fresh.passes, 'the frame filled a page a second time').toBeLessThanOrEqual(8);

  const still = await redraw(page);
  expect(still.passes, 'the same strips were drawn into the atlas again').toBe(0);
  expect(still.frame, 'a frame that reused its strips is not the one that filled them').toBe(fresh.frame);

  expect(still.errors, 'the device reported an error').toEqual([]);
  expect(errors, errors.join('\n')).toEqual([]);
});
