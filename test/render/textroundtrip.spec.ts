import { expect, test } from '@playwright/test';
import { harnessUrl, waitForRender, type Capture } from './drive.js';
import { renderDpr } from './specs.js';

/**
 * Labels dragged to a state have to come out as a fresh view draws them there.
 *
 * Canvas places glyphs through a float32 matrix, so the same label drawn at
 * another spot on a canvas can land a glyph in another subpixel bucket. Labels
 * used to be drawn straight into their atlas cell. A dragged view's atlas has
 * held other labels and packed them again, so it puts a label in another cell
 * than a fresh view does, and the two drew it differently: up to 61 pixels and
 * 71 levels off. A label the atlas had no room for went to a gpu canvas of its
 * own, which rasterizes a level apart from the cpu atlas.
 *
 * `tree-radial-bundle` has 220 rotated labels, which is enough to move labels
 * about in the atlas. Each ratio caught a case the other did not, so this needs
 * both runs of the suite.
 */

interface View {
  signal(name: string, value: unknown): View;
  runAsync(): Promise<unknown>;
  finalize(): void;
  _renderer: {
    captureFrame(): Promise<Capture>;
    finalize(): void;
    wgOptions: { offscreen: boolean };
  };
}

/** Where a frame differs from another, as a pixel count and the box around them. */
interface Difference {
  pixels: number;
  worst: number;
  box: number[];
}

test('labels dragged to a state match a fresh view of it', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto(harnessUrl('spec', 'tree-radial-bundle', 'webgpu', '&offscreen=1'));
  await waitForRender(page);

  const out = await page.evaluate(async (): Promise<{ fresh: Difference; back: Difference }> => {
    const w = window as unknown as {
      view: View;
      vega: {
        View: new (runtime: unknown, options: unknown) => View;
        parse(spec: unknown): unknown;
        loader(options: unknown): unknown;
      };
    };
    const { vega } = w;
    // Past the settle delay, so a drag has had its full quality frame and the
    // next draw starts from the atlas a user would have.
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
    const differ = (a: Capture, b: Capture): Difference => {
      let pixels = 0;
      let worst = 0;
      const box = [Infinity, Infinity, -Infinity, -Infinity];
      for (let i = 0; i < a.data.length; i += 4) {
        let d = 0;
        for (let c = 0; c < 4; c++) {
          d = Math.max(d, Math.abs(a.data[i + c] - b.data[i + c]));
        }
        if (d === 0) {
          continue;
        }
        const x = (i / 4) % a.width;
        const y = Math.floor(i / 4 / a.width);
        pixels++;
        worst = Math.max(worst, d);
        box[0] = Math.min(box[0], x);
        box[1] = Math.min(box[1], y);
        box[2] = Math.max(box[2], x);
        box[3] = Math.max(box[3], y);
      }
      return { pixels, worst, box: pixels ? box : [] };
    };

    const view = w.view;
    const first = await shoot(view);
    // every slider out and back, each stop seen the way a user would see it
    const settled: Record<string, number>[] = [{ rotate: 40 }, { rotate: 0 }, { tension: 0.5 }, { tension: 0.85 }];
    for (const step of settled) {
      await set(view, step);
      await shoot(view);
    }
    const dragged: Record<string, number>[] = [{ textSize: 9 }, { textSize: 8 }, { rotate: 40 }, { tension: 0.5 }];
    for (const step of dragged) {
      await set(view, step);
    }
    const there = await shoot(view);

    const spec = await fetch('../specs-valid/tree-radial-bundle.vg.json').then(r => r.json());
    const el = document.createElement('div');
    document.body.appendChild(el);
    const fresh = new vega.View(vega.parse(spec), {
      renderer: 'webgpu',
      container: el,
      hover: false,
      loader: vega.loader({ baseURL: '../' }),
    });
    fresh._renderer.wgOptions.offscreen = true;
    await set(fresh, { rotate: 40, tension: 0.5 });
    const expected = await shoot(fresh);
    fresh.finalize();
    fresh._renderer.finalize();
    el.remove();

    await set(view, { rotate: 0, tension: 0.85 });
    const back = await shoot(view);
    return { fresh: differ(there, expected), back: differ(back, first) };
  });

  console.log(`TEXT ROUND TRIP dpr ${renderDpr} ${JSON.stringify(out)}`);
  expect(out.fresh.pixels, 'dragged to rotate 40, tension 0.5, against a fresh view there').toBe(0);
  expect(out.back.pixels, 'dragged back to the start, against the first frame').toBe(0);
});
