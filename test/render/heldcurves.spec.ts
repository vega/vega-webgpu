import { expect, test } from '@playwright/test';
import { harnessUrl, waitForRender, type Capture } from './drive.js';

/**
 * The line mark holds each curve's instances between frames and builds them
 * again only when a point or a style field changed. A slider that moves every
 * point and one that only bends the curves both have to come out the same as a
 * view that started at those values. So does a cap that changes while the
 * points stay the same, and a round cap is the only one drawn from the stubs
 * a curve holds, so a held curve has to move them along with it.
 *
 * Both views leave the labels out. Rotated labels after a drag differ from a
 * fresh view's by a few pixels at dpr 2, on main as well, and that is not
 * what this checks.
 */
test('held curves follow the sliders and the cap', async ({ page }) => {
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
    interface Mark {
      type: string;
      marks?: Mark[];
      encode?: { update?: Record<string, unknown> };
    }
    const vega = (
      window as unknown as {
        vega: {
          View: new (runtime: unknown, options: unknown) => View;
          parse(spec: unknown): unknown;
          loader(options: unknown): unknown;
        };
      }
    ).vega;
    const spec = await fetch('/test/specs-valid/tree-radial-bundle.vg.json').then(r => r.json());
    spec.marks = spec.marks.filter((mark: Mark) => mark.type !== 'text');
    // a signal, so the cap can change while the points stay the same
    spec.signals.push({ name: 'cap', value: 'butt' });
    const line = (spec.marks as Mark[]).flatMap(mark => mark.marks ?? []).find(mark => mark.type === 'line');
    if (!line?.encode?.update) {
      throw new Error('tree-radial-bundle has no line mark to put a cap on');
    }
    line.encode.update.strokeCap = { signal: 'cap' };

    const set = async (view: View, values: Record<string, unknown>) => {
      for (const [name, value] of Object.entries(values)) {
        view.signal(name, value);
      }
      await view.runAsync();
    };
    const build = async (values: Record<string, unknown>) => {
      const el = document.createElement('div');
      document.body.appendChild(el);
      const view = new vega.View(vega.parse(spec), {
        renderer: 'webgpu',
        container: el,
        hover: false,
        loader: vega.loader({ baseURL: '/test/' }),
      });
      if (view._renderer.wgOptions) {
        view._renderer.wgOptions.offscreen = true;
      }
      await set(view, values);
      return view;
    };
    const done = (view: View) => {
      view.finalize();
      view._renderer.finalize?.();
    };
    // past the settle frame a drag ends with
    const shoot = async (view: View) => {
      await new Promise(res => setTimeout(res, 400));
      return view._renderer.captureFrame();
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
    /** Pixels that differ from a view started at the values the held one has now. */
    const againstFresh = async (shot: Capture, values: Record<string, unknown>) => {
      const fresh = await build(values);
      const expected = await shoot(fresh);
      done(fresh);
      return differ(shot, expected);
    };

    const view = await build({});
    const start = await shoot(view);
    await set(view, { rotate: 40 });
    await set(view, { tension: 0.5 });
    const moved = await shoot(view);
    const movedFresh = await againstFresh(moved, { rotate: 40, tension: 0.5 });

    await set(view, { cap: 'round' });
    const round = await shoot(view);
    const roundFresh = await againstFresh(round, { rotate: 40, tension: 0.5, cap: 'round' });
    await set(view, { rotate: 80 });
    const turned = await shoot(view);
    const turnedFresh = await againstFresh(turned, { rotate: 80, tension: 0.5, cap: 'round' });
    await set(view, { cap: 'butt' });
    const butt = await shoot(view);
    const buttFresh = await againstFresh(butt, { rotate: 80, tension: 0.5, cap: 'butt' });
    done(view);

    return {
      size: `${start.width}x${start.height}`,
      moved: differ(start, moved),
      movedFresh,
      capped: differ(moved, round),
      roundFresh,
      turnedFresh,
      uncapped: differ(turned, butt),
      buttFresh,
    };
  });

  console.log(JSON.stringify(out));
  expect(out.moved, 'the sliders change the frame').toBeGreaterThan(1000);
  expect(out.movedFresh, 'pixels that differ from a view started at those values').toBe(0);
  expect(out.capped, 'a round cap changes the frame').toBeGreaterThan(0);
  expect(out.roundFresh, 'pixels that differ from a view started with round caps').toBe(0);
  expect(out.turnedFresh, 'pixels that differ after a slider with round caps').toBe(0);
  expect(out.uncapped, 'taking the round cap away changes the frame').toBeGreaterThan(0);
  expect(out.buttFresh, 'pixels that differ once the cap is back to butt').toBe(0);
});
