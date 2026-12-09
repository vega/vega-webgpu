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
    /** What ten renders of the unchanged scene create and destroy. */
    const render10 = async () => {
      const from = snap();
      const r = view._renderer;
      const scene = (view as unknown as { scenegraph: () => { root: unknown } }).scenegraph().root;
      for (let i = 0; i < 10; i++) {
        (r.render as (s: unknown) => unknown).call(r, scene);
        await (r._renderPromise as Promise<void>);
      }
      const to = snap();
      return {
        buffers: to.buffers - from.buffers,
        mb: +((to.bufferBytes - from.bufferBytes) / 1e6).toFixed(1),
        destroyed: to.destroyed - from.destroyed,
        bindGroups: to.bindGroups - from.bindGroups,
      };
    };

    // The first ten fill the pool, and the next ten are what a chart redrawing on
    // hover costs from then on.
    const firstBefore = await render10();
    const settledBefore = await render10();
    const beforeSwap = snap();

    view.renderer('canvas');
    await view.runAsync();
    view.renderer('webgpu');
    offscreen();
    await view.runAsync();
    const afterSwap = snap();

    const firstAfter = await render10();
    const settledAfter = await render10();

    return {
      firstBefore,
      settledBefore,
      swap: {
        devicesRequested: afterSwap.devices - beforeSwap.devices,
        buffers: afterSwap.buffers - beforeSwap.buffers,
      },
      firstAfter,
      settledAfter,
      totalDevices: snap().devices,
    };
  });
  console.log(JSON.stringify(out, null, 1));
  // A buffer goes back into the pool and the next frame writes into it, so a
  // frame that draws what the last one drew creates nothing, and nothing can
  // pile up. Without the frame pool a hovered chart climbed into the gigabytes.
  for (const [when, settled] of [
    ['before a swap', out.settledBefore],
    ['after a swap', out.settledAfter],
  ] as const) {
    expect(settled.buffers, `ten settled renders ${when} create buffers`).toBeLessThanOrEqual(10);
    expect(settled.bindGroups, `ten settled renders ${when} create bind groups`).toBeLessThanOrEqual(10);
    expect(settled.buffers - settled.destroyed, `buffers pile up ${when}`).toBeLessThanOrEqual(10);
  }
  expect(out.swap.buffers, 'the swap itself redraws').toBeGreaterThan(0);
  expect(out.totalDevices, 'and it reuses the device rather than asking for another').toBeLessThanOrEqual(2);
});

/**
 * What a frame creates while the view pans, which is the case a chart spends
 * its time in: the marks move and nothing is added. A frame is one submit.
 * The buffers are the same sizes frame to frame and come out of the pool, and
 * the uniforms do not change, so their bind groups are the held ones.
 */
test('a pan creates next to nothing a frame', async ({ page }) => {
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
  expect(out.buffersPerFrame, 'buffers a frame while panning').toBeLessThan(2);
  expect(out.bindGroupsPerFrame, 'bind groups a frame while panning').toBeLessThan(1);
});

/**
 * What a resize leaves behind. The resolution is part of every set of uniforms,
 * so a new size makes all of them new, and the ones held for the old size have
 * to go rather than stay until a cap is reached.
 */
test('a resize lets go of what the old size held', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto(harnessUrl('spec', 'jobs'));
  await waitForRender(page, 90_000);
  const out = await page.evaluate(async () => {
    const counts = { buffers: 0, destroyed: 0 };
    const origBuf = GPUDevice.prototype.createBuffer;
    GPUDevice.prototype.createBuffer = function (d: GPUBufferDescriptor) {
      counts.buffers++;
      return origBuf.call(this, d);
    };
    const origDestroy = GPUBuffer.prototype.destroy;
    GPUBuffer.prototype.destroy = function () {
      counts.destroyed++;
      return origDestroy.call(this);
    };
    const view = (
      window as unknown as {
        view: {
          width(w?: number): number;
          runAsync(): Promise<unknown>;
          scenegraph(): { root: unknown };
          _renderer: { render(s: unknown): unknown; _renderPromise: Promise<void> };
        };
      }
    ).view;
    const live = () => counts.buffers - counts.destroyed;
    const resize = async (w: number) => {
      view.width(w);
      await view.runAsync();
      for (let i = 0; i < 3; i++) {
        view._renderer.render(view.scenegraph().root);
        await view._renderer._renderPromise;
      }
    };
    const width = view.width();
    await resize(width);
    const before = live();
    for (let i = 1; i <= 10; i++) {
      await resize(width + i * 10);
    }
    await resize(width);
    return { before, after: live() };
  });
  console.log('RESIZE ' + JSON.stringify(out));
  expect(out.after - out.before, 'buffers still alive after ten sizes and back').toBeLessThanOrEqual(10);
});

/**
 * Gradients, the masks a stroked trail is drawn through and the uniforms of a
 * mark under a clip path are held by what they carry, apart from the plain
 * uniforms the cases above count. The group a layered blend mode is folded
 * back through is held by the textures it reads. A settled frame reuses them,
 * and a resize, which changes all of them, lets the old ones go. A gradient's
 * params and a trail's mask follow their item's box, which a resize leaves
 * alone, so the first item also moves a pixel a frame for a while.
 */
// whether moving the first item makes anything new, which the item under the clip and the backdrop rect do not
for (const [scene, moveMakes] of [
  ['gradient-alpha', true],
  ['trail-stroked', true],
  ['clip-path-round', false],
  ['blend-readback', false],
] as const) {
  test(`${scene} holds its bind groups and lets go of them on a resize or a move`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.goto(harnessUrl('scene', scene));
    await waitForRender(page, 90_000);
    const out = await page.evaluate(async () => {
      const counts = { buffers: 0, destroyed: 0, bindGroups: 0 };
      const origBuf = GPUDevice.prototype.createBuffer;
      GPUDevice.prototype.createBuffer = function (d: GPUBufferDescriptor) {
        counts.buffers++;
        return origBuf.call(this, d);
      };
      const origDestroy = GPUBuffer.prototype.destroy;
      GPUBuffer.prototype.destroy = function () {
        counts.destroyed++;
        return origDestroy.call(this);
      };
      const origGroup = GPUDevice.prototype.createBindGroup;
      GPUDevice.prototype.createBindGroup = function (d: GPUBindGroupDescriptor) {
        counts.bindGroups++;
        return origGroup.call(this, d);
      };
      const r = (
        window as unknown as {
          renderer: {
            renderAsync(s: unknown): Promise<unknown>;
            resize(w: number, h: number, origin: readonly number[]): unknown;
            _lastRender: { scene: unknown };
            _width: number;
            _height: number;
            _origin: readonly number[];
          };
        }
      ).renderer;
      const scene = r._lastRender.scene;
      const render = async (times: number) => {
        for (let i = 0; i < times; i++) {
          await r.renderAsync(scene);
        }
      };
      const { _width: width, _height: height, _origin: origin } = r;
      const resize = async (w: number) => {
        r.resize(w, height, origin);
        await render(3);
      };
      const live = () => counts.buffers - counts.destroyed;
      interface Node {
        marktype?: string;
        items?: Node[];
        x?: number;
        bounds?: { translate(dx: number, dy: number): unknown };
      }
      // the first item of the first mark that is not a group
      const first = (node: Node): Node | undefined => {
        if (node.marktype && node.marktype !== 'group') {
          return node.items?.[0];
        }
        for (const child of node.items ?? []) {
          const found = first(child);
          if (found) {
            return found;
          }
        }
        return undefined;
      };
      const item = first(scene as Node);
      if (!item) {
        throw new Error('the scene has no item to move');
      }

      await render(10);
      const from = { ...counts };
      await render(10);
      const settled = { buffers: counts.buffers - from.buffers, bindGroups: counts.bindGroups - from.bindGroups };
      const before = live();
      for (let i = 1; i <= 10; i++) {
        await resize(width + i * 10);
      }
      await resize(width);
      const resized = live() - before;

      const still = live();
      const made = counts.buffers;
      for (let i = 0; i < 30; i++) {
        item.x = (item.x ?? 0) + 1;
        item.bounds?.translate(1, 0);
        await render(1);
      }
      await render(3);
      return { settled, resized, moved: live() - still, made: counts.buffers - made };
    });
    console.log(`${scene.toUpperCase()} ${JSON.stringify(out)}`);
    expect(out.settled.buffers, 'ten settled renders create buffers').toBeLessThanOrEqual(10);
    expect(out.settled.bindGroups, 'ten settled renders create bind groups').toBeLessThanOrEqual(10);
    expect(out.resized, 'buffers still alive after ten sizes and back').toBeLessThanOrEqual(10);
    expect(out.moved, 'buffers still alive after thirty frames of a moving item').toBeLessThanOrEqual(10);
    if (moveMakes) {
      expect(out.made, 'the move makes new buffers, so the check above means something').toBeGreaterThan(10);
    }
  });
}
