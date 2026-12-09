import { expect, test } from '@playwright/test';
import { harnessUrl, waitForRender, type Capture } from './drive.js';

/**
 * A large mark of circles holds its rows on the GPU and rewrites only the
 * items vega reported through `dirty()`. Every step below has to come out the
 * same as a view that started at those values: a brush that recolours some,
 * a size, a raised item, a sort vega does in place, items removed and added,
 * an item that stops being a circle and comes back, and one that recolours all.
 *
 * A capture draws the scene again with nothing reported, which builds every
 * row from scratch. Reporting the root first makes it take the held rows, so
 * the capture shows what the last frame left in them.
 */
const POINTS = 3000;

const SPEC = {
  width: 400,
  height: 300,
  padding: 5,
  background: 'white',
  signals: [
    { name: 'lo', value: 0 },
    { name: 'hi', value: 0 },
    { name: 'grow', value: -1 },
    { name: 'raise', value: -1 },
    { name: 'square', value: -1 },
    { name: 'order', value: 'ascending' },
    { name: 'count', value: POINTS },
  ],
  data: [
    {
      name: 'points',
      transform: [
        { type: 'sequence', start: 0, stop: POINTS + 500, as: 'i' },
        { type: 'formula', as: 'x', expr: '(datum.i * 7919) % 400' },
        { type: 'formula', as: 'y', expr: '(datum.i * 104729) % 300' },
        { type: 'filter', expr: 'datum.i < count' },
      ],
    },
  ],
  marks: [
    {
      type: 'symbol',
      from: { data: 'points' },
      sort: { field: 'datum.i', order: { signal: 'order' } },
      encode: {
        enter: {
          x: { field: 'x' },
          y: { field: 'y' },
          fillOpacity: { value: 0.8 },
          stroke: { signal: "datum.i % 7 == 0 ? 'black' : null" },
        },
        update: {
          size: { signal: 'datum.i == grow ? 900 : 64' },
          fill: {
            signal: "datum.i >= lo && datum.i < hi ? 'firebrick' : ['steelblue', 'orange', 'seagreen'][datum.i % 3]",
          },
          zindex: { signal: 'datum.i == raise ? 1 : 0' },
          shape: { signal: "datum.i == square ? 'square' : 'circle'" },
        },
      },
    },
  ],
};

test('held circles follow what vega reports', async ({ page }) => {
  test.setTimeout(240_000);
  await page.goto(harnessUrl('spec', 'bar'));
  await waitForRender(page, 90_000);

  const out = await page.evaluate(
    async ({ spec, points }) => {
      interface View {
        signal(name: string, value: unknown): View;
        runAsync(): Promise<unknown>;
        finalize(): void;
        scenegraph(): { root: { items: unknown[] } };
        _renderer: {
          captureFrame(): Promise<Capture>;
          dirty(item: unknown): void;
          device(): GPUDevice | null;
          finalize?(): void;
          wgOptions?: { offscreen: boolean };
        };
      }
      const vega = (
        window as unknown as {
          vega: { View: new (runtime: unknown, options: unknown) => View; parse(spec: unknown): unknown };
        }
      ).vega;

      const errors: string[] = [];
      const set = async (view: View, values: Record<string, unknown>) => {
        for (const [name, value] of Object.entries(values)) {
          view.signal(name, value);
        }
        await view.runAsync();
      };
      const build = async (values: Record<string, unknown>) => {
        const el = document.createElement('div');
        document.body.appendChild(el);
        const view = new vega.View(vega.parse(spec), { renderer: 'webgpu', container: el, hover: false });
        if (view._renderer.wgOptions) {
          view._renderer.wgOptions.offscreen = true;
        }
        await set(view, values);
        view._renderer.device()?.addEventListener('uncapturederror', e => {
          errors.push((e as GPUUncapturedErrorEvent).error.message);
        });
        return view;
      };
      const done = (view: View) => {
        view.finalize();
        view._renderer.finalize?.();
      };
      // nothing in the scene asks for a settle frame, which would build every row again
      const shoot = (view: View, held: boolean) => {
        if (held) {
          view._renderer.dirty(view.scenegraph().root.items[0]);
        }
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

      const values: Record<string, unknown> = {};
      const view = await build(values);
      const device = view._renderer.device()!;
      let bytes = 0;
      const write = device.queue.writeBuffer.bind(device.queue);
      device.queue.writeBuffer = ((buffer: GPUBuffer, offset: number, data: BufferSource, ...rest: number[]) => {
        bytes += data.byteLength;
        return write(buffer, offset, data, ...rest);
      }) as typeof device.queue.writeBuffer;

      const steps: { name: string; changed: number; fresh: number; bytes: number }[] = [];
      // a capture with nothing reported builds every row, which is what a rebuild uploads
      bytes = 0;
      let last = await shoot(view, false);
      const full = bytes;
      const step = async (name: string, change: Record<string, unknown>) => {
        Object.assign(values, change);
        bytes = 0;
        await set(view, change);
        const written = bytes;
        const shot = await shoot(view, true);
        const fresh = await build(values);
        const expected = await shoot(fresh, false);
        done(fresh);
        steps.push({ name, changed: differ(last, shot), fresh: differ(shot, expected), bytes: written });
        last = shot;
      };

      await step('brush', { lo: 100, hi: 400 });
      await step('brush moved', { lo: 300, hi: 700 });
      await step('one size', { grow: 42 });
      await step('raised', { raise: 42 });
      await step('sorted in place', { order: 'descending' });
      await step('removed', { count: points - 500 });
      await step('added', { count: points + 500 });
      await step('a square', { square: 10 });
      await step('a circle again', { square: -1 });
      await step('brush moved again', { lo: 0, hi: 200 });
      await step('all recoloured', { lo: 0, hi: points + 500 });
      done(view);
      return { steps, errors, full };
    },
    { spec: SPEC, points: POINTS },
  );

  console.log(JSON.stringify(out, null, 1));
  expect(out.errors, 'GPU validation errors').toEqual([]);
  for (const step of out.steps) {
    expect(step.changed, `${step.name} changes the frame`).toBeGreaterThan(0);
    expect(step.fresh, `${step.name}: pixels that differ from a view started there`).toBe(0);
  }
  const bytes = Object.fromEntries(out.steps.map(s => [s.name, s.bytes]));
  // a brush uploads the rows it recoloured, and a change of items all of them
  expect(bytes['brush'], 'a brush writes a fraction of the rows').toBeLessThan(out.full / 2);
  expect(bytes['brush moved again'], 'and so does the next one').toBeLessThan(out.full / 2);
  expect(bytes['removed'], 'removed items write every row').toBeGreaterThan(out.full / 2);
});
