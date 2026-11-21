import { expect, test } from '@playwright/test';
import { harnessUrl, waitForRender } from './drive.js';

test('buffers are not leaked across renders and renderer swaps', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto(harnessUrl('spec', 'jobs'));
  await waitForRender(page, 90_000);
  const out = await page.evaluate(async () => {
    const counts = { buffers: 0, bufferBytes: 0, destroyed: 0, bindGroups: 0, devices: 0 };
    const origBuf = GPUDevice.prototype.createBuffer;
    GPUDevice.prototype.createBuffer = function (d: GPUBufferDescriptor) {
      counts.buffers++;
      counts.bufferBytes += d.size;
      return origBuf.call(this, d);
    };
    const origGroup = GPUDevice.prototype.createBindGroup;
    GPUDevice.prototype.createBindGroup = function (d: GPUBindGroupDescriptor) {
      counts.bindGroups++;
      return origGroup.call(this, d);
    };
    const origDestroy = GPUBuffer.prototype.destroy;
    GPUBuffer.prototype.destroy = function () {
      counts.destroyed++;
      return origDestroy.call(this);
    };
    const origReq = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = function (...a: unknown[]) {
      counts.devices++;
      return origReq.apply(this, a as never);
    };

    const view = (
      window as unknown as {
        view: {
          renderer: (t: string) => unknown;
          runAsync: () => Promise<unknown>;
          _renderer: Record<string, unknown>;
        };
      }
    ).view;

    // vega builds a fresh renderer on every swap back, and it starts from the
    // defaults rather than the options the harness applied to the first one
    const offscreen = () => {
      const options = (view as unknown as { _renderer?: { wgOptions?: { offscreen: boolean } } })._renderer?.wgOptions;
      if (options) {
        options.offscreen = true;
      }
    };

    const snap = () => ({ ...counts });
    const render10 = async () => {
      const r = view._renderer;
      const scene = (view as unknown as { scenegraph: () => { root: unknown } }).scenegraph().root;
      for (let i = 0; i < 10; i++) {
        (r.render as (s: unknown) => unknown).call(r, scene);
        await (r._renderPromise as Promise<void>);
      }
    };

    const start = snap();
    await render10();
    const afterFirst = snap();

    view.renderer('canvas');
    await view.runAsync();
    view.renderer('webgpu');
    offscreen();
    await view.runAsync();
    const afterSwap = snap();

    await render10();
    const afterSecond = snap();

    return {
      per10RendersBefore: {
        buffers: afterFirst.buffers - start.buffers,
        mb: +((afterFirst.bufferBytes - start.bufferBytes) / 1e6).toFixed(1),
        destroyed: afterFirst.destroyed - start.destroyed,
        bindGroups: afterFirst.bindGroups - start.bindGroups,
      },
      swap: {
        devicesRequested: afterSwap.devices - afterFirst.devices,
        buffers: afterSwap.buffers - afterFirst.buffers,
      },
      per10RendersAfter: {
        buffers: afterSecond.buffers - afterSwap.buffers,
        mb: +((afterSecond.bufferBytes - afterSwap.bufferBytes) / 1e6).toFixed(1),
        destroyed: afterSecond.destroyed - afterSwap.destroyed,
        bindGroups: afterSecond.bindGroups - afterSwap.bindGroups,
      },
      totalDevices: afterSecond.devices,
    };
  });
  console.log(JSON.stringify(out, null, 1));
  // Buffers are still made per draw, they just have to be given back. Without
  // that a hovered chart climbed into the gigabytes.
  const before = out.per10RendersBefore;
  const after = out.per10RendersAfter;
  expect(before.destroyed / Math.max(before.buffers, 1), 'buffers made before a swap are released').toBeGreaterThan(
    0.8,
  );
  expect(after.destroyed / Math.max(after.buffers, 1), 'buffers made after a swap are released').toBeGreaterThan(0.8);
  expect(out.swap.buffers, 'the swap itself redraws').toBeGreaterThan(0);
  expect(out.totalDevices, 'and it reuses the device rather than asking for another').toBeLessThanOrEqual(2);
});

/**
 * What a frame creates while the view pans, which is the case a chart spends
 * its time in: the marks move and nothing is added. A frame is one submit.
 */
test('a pan reports what each frame creates', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto(harnessUrl('spec', 'scatter-plot-panzoom'));
  await waitForRender(page, 90_000);
  await page.evaluate(() => {
    const counts = { buffers: 0, bindGroups: 0, frames: 0 };
    (window as unknown as { __counts: typeof counts }).__counts = counts;
    const origBuf = GPUDevice.prototype.createBuffer;
    GPUDevice.prototype.createBuffer = function (d: GPUBufferDescriptor) {
      counts.buffers++;
      return origBuf.call(this, d);
    };
    const origGroup = GPUDevice.prototype.createBindGroup;
    GPUDevice.prototype.createBindGroup = function (d: GPUBindGroupDescriptor) {
      counts.bindGroups++;
      return origGroup.call(this, d);
    };
    const origSubmit = GPUQueue.prototype.submit;
    GPUQueue.prototype.submit = function (buffers: Iterable<GPUCommandBuffer>) {
      counts.frames++;
      return origSubmit.call(this, buffers);
    };
  });
  const box = await page.locator('canvas.marks').first().boundingBox();
  expect(box, 'the view has a canvas to drag on').toBeTruthy();
  const { x, y, width, height } = box as { x: number; y: number; width: number; height: number };
  const settle = () =>
    page.evaluate(async () => {
      await (window as unknown as { view: { runAsync(): Promise<unknown> } }).view.runAsync();
      await new Promise(r => setTimeout(r, 50));
    });
  const drag = async (steps: number) => {
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.down();
    for (let i = 1; i <= steps; i++) {
      await page.mouse.move(x + width / 2 + i * 3, y + height / 2 + i * 2);
      await settle();
    }
    await page.mouse.up();
    await settle();
  };
  const read = () => page.evaluate(() => ({ ...(window as unknown as { __counts: Record<string, number> }).__counts }));

  // the first drag builds what panning needs
  await drag(5);
  const start = await read();
  await drag(20);
  const end = await read();
  const frames = end.frames - start.frames;
  const out = {
    frames,
    buffersPerFrame: +((end.buffers - start.buffers) / Math.max(frames, 1)).toFixed(2),
    bindGroupsPerFrame: +((end.bindGroups - start.bindGroups) / Math.max(frames, 1)).toFixed(2),
  };
  console.log('PAN ' + JSON.stringify(out));
  expect(frames, 'the drag redraws').toBeGreaterThan(5);
});
