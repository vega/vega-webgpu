import { expect, test } from '@playwright/test';
import { harnessUrl, waitForRender } from './drive.js';

interface TestRenderer {
  wgOptions?: { offscreen: boolean; shareDevice: boolean };
  render(scene: unknown): unknown;
  renderAsync(scene: unknown): Promise<unknown>;
  frame(): unknown;
  captureFrame(): Promise<unknown>;
  finalize(): void;
  device(): GPUDevice | null;
  _renderPromise: Promise<void>;
}

interface TestView {
  runAsync(): Promise<unknown>;
  initialize(el: HTMLElement): unknown;
  finalize(): void;
  scenegraph(): { root: unknown };
  _renderer: TestRenderer;
}

/** Renderers with a device of their own, the one finalize() destroys. */
const url = harnessUrl('spec', 'bar', 'webgpu', '&shareDevice=0');

/**
 * finalize() can come while a frame waits for its device, a resize handler and
 * a teardown in one callback for example. The frame has to give up there. On
 * the device that went it would fill the caches finalize() let go of again,
 * and a first device that only arrives after finalize() would stay.
 */
test('a frame waiting for its device stops at finalize', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(url);
  await waitForRender(page);
  const out = await page.evaluate(async () => {
    const counts = { buffers: 0, devices: 0, destroyed: 0 };
    const createBuffer = GPUDevice.prototype.createBuffer;
    GPUDevice.prototype.createBuffer = function (d: GPUBufferDescriptor) {
      counts.buffers++;
      return createBuffer.call(this, d);
    };
    const requestDevice = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = function (...a: unknown[]) {
      counts.devices++;
      return requestDevice.apply(this, a as never);
    };
    const destroy = GPUDevice.prototype.destroy;
    GPUDevice.prototype.destroy = function () {
      counts.destroyed++;
      return destroy.call(this);
    };
    const w = window as unknown as {
      view: TestView;
      vega: {
        View: new (runtime: unknown, options: unknown) => TestView;
        parse(spec: unknown): unknown;
      };
    };

    // a renderer that has its device
    const r = w.view._renderer;
    const scene = w.view.scenegraph().root;
    await r.renderAsync(scene);
    const before = { ...counts };
    r.render(scene);
    r.finalize();
    await r._renderPromise;
    const held = {
      buffers: counts.buffers - before.buffers,
      destroyed: counts.destroyed - before.destroyed,
      device: r.device() !== null,
    };

    // a renderer whose first frame is still asking for one
    const el = document.createElement('div');
    document.body.appendChild(el);
    const view = new w.vega.View(w.vega.parse({ width: 100, height: 100, marks: [] }), {
      renderer: 'webgpu',
      container: el,
      hover: false,
    });
    const fresh = view._renderer;
    if (fresh.wgOptions) {
      fresh.wgOptions.offscreen = true;
      fresh.wgOptions.shareDevice = false;
    }
    const requestAdapter = GPU.prototype.requestAdapter;
    GPU.prototype.requestAdapter = function (...a: unknown[]) {
      GPU.prototype.requestAdapter = requestAdapter;
      fresh.finalize();
      return requestAdapter.apply(this, a as never);
    };
    const start = { ...counts };
    await view.runAsync();
    const first = {
      devices: counts.devices - start.devices,
      destroyed: counts.destroyed - start.destroyed,
      device: fresh.device() !== null,
    };
    view.finalize();
    return { held, first };
  });
  console.log(JSON.stringify(out));
  expect(out.held.buffers, 'buffers made after finalize').toBe(0);
  expect(out.held.destroyed, 'devices finalize destroyed').toBe(1);
  expect(out.held.device, 'the renderer still has a device').toBe(false);
  expect(out.first.devices, 'the first frame asks for a device').toBe(1);
  expect(out.first.destroyed, 'and lets it go').toBe(1);
  expect(out.first.device, 'the renderer still has a device').toBe(false);
});

/**
 * A render, a frame() or a capture after finalize() would each ask for a new
 * device for a renderer that is going away, so none of them draws. vega
 * initializes the same renderer again when its view moves to a new element,
 * and from there it draws again.
 */
test('nothing draws after finalize until the renderer is initialized again', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(url);
  await waitForRender(page);
  const out = await page.evaluate(async () => {
    const counts = { buffers: 0, devices: 0, submits: 0 };
    const createBuffer = GPUDevice.prototype.createBuffer;
    GPUDevice.prototype.createBuffer = function (d: GPUBufferDescriptor) {
      counts.buffers++;
      return createBuffer.call(this, d);
    };
    const requestDevice = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = function (...a: unknown[]) {
      counts.devices++;
      return requestDevice.apply(this, a as never);
    };
    const submit = GPUQueue.prototype.submit;
    GPUQueue.prototype.submit = function (buffers: Iterable<GPUCommandBuffer>) {
      counts.submits++;
      return submit.call(this, buffers);
    };
    const view = (window as unknown as { view: TestView }).view;
    const r = view._renderer;
    const scene = view.scenegraph().root;
    await r.renderAsync(scene);

    r.finalize();
    const before = { ...counts };
    await r.renderAsync(scene);
    r.frame();
    await r._renderPromise;
    const captured = await r.captureFrame().then(
      () => true,
      () => false,
    );
    const after = {
      devices: counts.devices - before.devices,
      buffers: counts.buffers - before.buffers,
      submits: counts.submits - before.submits,
      device: r.device() !== null,
      captured,
    };

    const el = document.createElement('div');
    document.body.appendChild(el);
    view.initialize(el);
    const start = { ...counts };
    await view.runAsync();
    const again = {
      same: view._renderer === r,
      devices: counts.devices - start.devices,
      submits: counts.submits - start.submits,
    };
    view.finalize();
    r.finalize();
    return { after, again };
  });
  console.log(JSON.stringify(out));
  expect(out.after.devices, 'devices asked for after finalize').toBe(0);
  expect(out.after.buffers, 'buffers made after finalize').toBe(0);
  expect(out.after.submits, 'frames submitted after finalize').toBe(0);
  expect(out.after.device, 'the renderer has a device again').toBe(false);
  expect(out.after.captured, 'a capture after finalize goes through').toBe(false);
  expect(out.again.same, 'vega keeps the renderer when it initializes it again').toBe(true);
  expect(out.again.devices, 'initialized again it asks for a device').toBe(1);
  expect(out.again.submits, 'and draws').toBeGreaterThan(0);
});
