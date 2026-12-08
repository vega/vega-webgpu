import { expect, test } from '@playwright/test';
import { harnessUrl, waitForRender, type Capture } from './drive.js';

/**
 * The line mark holds each curve's instances between frames and builds them
 * again only when a point or a style field changed. A slider that moves every
 * point and one that only bends the curves both have to come out the same as a
 * view that started at those values.
 */
test('held curves follow the sliders', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto(harnessUrl('spec', 'tree-radial-bundle'));
  await waitForRender(page, 90_000);

  const out = await page.evaluate(async () => {
    interface View {
      signal(name: string, value: unknown): View;
      runAsync(): Promise<unknown>;
      finalize(): void;
      _renderer: { captureFrame(): Promise<Capture>; finalize?(): void; wgOptions?: { offscreen: boolean } };
    }
    const w = window as unknown as {
      view: View;
      vega: {
        View: new (runtime: unknown, options: unknown) => View;
        parse(spec: unknown): unknown;
        loader(options: unknown): unknown;
      };
    };
    // past the settle frame, which draws the labels again at full quality
    const shoot = async (view: View) => {
      await new Promise(res => setTimeout(res, 400));
      return view._renderer.captureFrame();
    };
    const set = async (view: View, values: Record<string, number>) => {
      for (const [name, value] of Object.entries(values)) {
        view.signal(name, value);
      }
      await view.runAsync();
    };
    const differ = (a: Capture, b: Capture) => {
      if (a.width !== b.width || a.height !== b.height) {
        return -1;
      }
      let pixels = 0;
      for (let i = 0; i < a.data.length; i += 4) {
        if (
          a.data[i] !== b.data[i] ||
          a.data[i + 1] !== b.data[i + 1] ||
          a.data[i + 2] !== b.data[i + 2] ||
          a.data[i + 3] !== b.data[i + 3]
        ) {
          pixels++;
        }
      }
      return pixels;
    };

    const view = w.view;
    const start = await shoot(view);
    await set(view, { rotate: 40 });
    await set(view, { tension: 0.5 });
    const moved = await shoot(view);

    const spec = await fetch('/test/specs-valid/tree-radial-bundle.vg.json').then(r => r.json());
    const el = document.createElement('div');
    document.body.appendChild(el);
    const fresh = new w.vega.View(w.vega.parse(spec), {
      renderer: 'webgpu',
      container: el,
      hover: false,
      loader: w.vega.loader({ baseURL: '/test/' }),
    });
    if (fresh._renderer.wgOptions) {
      fresh._renderer.wgOptions.offscreen = true;
    }
    await set(fresh, { rotate: 40, tension: 0.5 });
    const expected = await shoot(fresh);
    fresh.finalize();
    fresh._renderer.finalize?.();

    return {
      size: `${start.width}x${start.height}`,
      moved: differ(start, moved),
      fresh: differ(moved, expected),
    };
  });

  console.log(JSON.stringify(out));
  expect(out.moved, 'the sliders change the frame').toBeGreaterThan(1000);
  expect(out.fresh, 'pixels that differ from a view started at those values').toBe(0);
});
