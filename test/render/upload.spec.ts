import { expect, test } from '@playwright/test';
import { harnessUrl, waitForRender } from './drive.js';

/**
 * A frame uploads the vertex and instance rows of all its marks with one
 * writeBuffer. Dawn sends a write under 4 MiB through its staging ring, at
 * about three times the cost per byte, and a write per mark kept a chart of
 * many mid-sized marks under that cut on every one of them. A frame of 1 to
 * 4 MiB goes up as 4 MiB for the same reason.
 */
const MARKS = 4;
const POINTS = 8000;
const FAST_WRITE = 4 * 1024 * 1024;

const SPEC = {
  width: 400,
  height: 300,
  padding: 5,
  background: 'white',
  data: [
    {
      name: 'points',
      transform: [
        { type: 'sequence', start: 0, stop: POINTS, as: 'i' },
        { type: 'formula', as: 'x', expr: '(datum.i * 7919) % 400' },
        { type: 'formula', as: 'y', expr: '(datum.i * 104729) % 300' },
      ],
    },
  ],
  marks: [
    // squares, since a large mark of plain circles may keep its rows on the GPU
    ...['steelblue', 'orange', 'seagreen', 'firebrick'].slice(0, MARKS).map((fill, m) => ({
      type: 'symbol',
      from: { data: 'points' },
      encode: {
        enter: {
          x: { field: 'x', offset: m },
          y: { field: 'y' },
          shape: { value: 'square' },
          size: { value: 16 },
          fill: { value: fill },
        },
      },
    })),
    {
      type: 'rect',
      from: { data: 'points' },
      encode: {
        enter: {
          x: { field: 'x' },
          y: { field: 'y' },
          width: { value: 3 },
          height: { value: 3 },
          fill: { value: 'black' },
          fillOpacity: { value: 0.2 },
        },
      },
    },
    {
      type: 'rule',
      from: { data: 'points' },
      encode: { enter: { x: { field: 'x' }, y: { value: 0 }, y2: { value: 4 }, stroke: { value: 'gray' } } },
    },
  ],
};

test('a frame uploads its rows with one write', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(harnessUrl('spec', 'bar'));
  await waitForRender(page, 90_000);

  const out = await page.evaluate(
    async ({ spec }) => {
      interface View {
        runAsync(): Promise<unknown>;
        finalize(): void;
        _renderer: {
          captureFrame(): Promise<unknown>;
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

      const el = document.createElement('div');
      document.body.appendChild(el);
      const view = new vega.View(vega.parse(spec), { renderer: 'webgpu', container: el, hover: false });
      if (view._renderer.wgOptions) {
        view._renderer.wgOptions.offscreen = true;
      }
      await view.runAsync();
      // the first frame also writes the geometry the marks keep
      await view._renderer.captureFrame();

      const device = view._renderer.device()!;
      const errors: string[] = [];
      device.addEventListener('uncapturederror', e => {
        errors.push((e as GPUUncapturedErrorEvent).error.message);
      });
      const writes: { label: string; bytes: number }[] = [];
      const write = device.queue.writeBuffer.bind(device.queue);
      device.queue.writeBuffer = ((buffer: GPUBuffer, offset: number, data: BufferSource, ...rest: number[]) => {
        if (buffer.usage & GPUBufferUsage.VERTEX) {
          writes.push({ label: buffer.label, bytes: rest[1] ?? data.byteLength });
        }
        return write(buffer, offset, data, ...rest);
      }) as typeof device.queue.writeBuffer;

      await view._renderer.captureFrame();
      view.finalize();
      view._renderer.finalize?.();
      return { writes, errors };
    },
    { spec: SPEC },
  );

  console.log(JSON.stringify(out));
  expect(out.errors, 'GPU validation errors').toEqual([]);
  expect(
    out.writes.map(w => w.label),
    'one write for the rows of every mark',
  ).toEqual(['Frame Upload']);
  expect(out.writes[0].bytes, 'a frame of 1 to 4 MiB goes up as 4 MiB').toBe(FAST_WRITE);
});
