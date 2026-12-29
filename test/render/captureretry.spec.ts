import { expect, test } from '@playwright/test';
import { harnessUrl, waitForRender, type Capture } from './drive.js';

interface TestRenderer {
  captureFrame(): Promise<Capture>;
  device(): GPUDevice | null;
  draw: (...args: unknown[]) => void;
  deviceLostReason: string | null;
  _captureOnce(timeoutMs: number): Promise<Capture>;
  _dropDevice(): void;
}

/**
 * A capture whose frame fails takes the frame again on a new device, when the
 * view has one of its own. The device it gives up can be perfectly fine, a mark
 * that threw for example, so it has to be destroyed, since nothing draws with it
 * any more. That is no loss of the device, so it is not reported as one.
 */
test('a capture retry destroys the device it gives up', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(harnessUrl('spec', 'bar', 'webgpu', '&shareDevice=0'));
  await waitForRender(page);
  const out = await page.evaluate(async () => {
    const counts = { devices: 0, destroyed: 0 };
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
    const r = (window as unknown as { view: { _renderer: TestRenderer } }).view._renderer;
    const before = r.device();
    r.draw = function () {
      delete (r as Partial<TestRenderer>).draw;
      throw new Error('a mark that throws once');
    };
    const shot = await r.captureFrame();
    // the loss of the destroyed device arrives after the capture
    await new Promise(res => setTimeout(res, 200));
    return {
      width: shot.width,
      replaced: r.device() !== before,
      devices: counts.devices,
      destroyed: counts.destroyed,
      lost: r.deviceLostReason,
    };
  });
  console.log(JSON.stringify(out));
  expect(out.width, 'the retry captured the frame').toBeGreaterThan(0);
  expect(out.replaced, 'the retry drew on a new device').toBe(true);
  expect(out.devices, 'devices asked for').toBe(1);
  expect(out.destroyed, 'devices destroyed').toBe(1);
  expect(out.lost, 'reported as a lost device').toBeNull();
});

/** A readback whose mapping fails destroys its buffer, which nothing else holds. */
test('a failed readback destroys its buffer', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(harnessUrl('spec', 'bar'));
  await waitForRender(page);
  const out = await page.evaluate(async () => {
    const readback = { made: 0, destroyed: 0 };
    const isReadback = (buffer: GPUBuffer) => buffer.label === 'Capture Readback';
    const createBuffer = GPUDevice.prototype.createBuffer;
    GPUDevice.prototype.createBuffer = function (d: GPUBufferDescriptor) {
      const buffer = createBuffer.call(this, d);
      if (isReadback(buffer)) {
        readback.made++;
      }
      return buffer;
    };
    const destroy = GPUBuffer.prototype.destroy;
    GPUBuffer.prototype.destroy = function () {
      if (isReadback(this)) {
        readback.destroyed++;
      }
      return destroy.call(this);
    };
    const mapAsync = GPUBuffer.prototype.mapAsync;
    GPUBuffer.prototype.mapAsync = function (...a: unknown[]) {
      if (!isReadback(this)) {
        return mapAsync.apply(this, a as never);
      }
      GPUBuffer.prototype.mapAsync = mapAsync;
      return Promise.reject(new Error('a mapping that fails once'));
    };
    const r = (window as unknown as { view: { _renderer: TestRenderer } }).view._renderer;
    const shot = await r.captureFrame();
    return { width: shot.width, ...readback };
  });
  console.log(JSON.stringify(out));
  expect(out.width, 'the retry captured the frame').toBeGreaterThan(0);
  expect(out.made, 'readback buffers made').toBe(2);
  expect(out.destroyed, 'readback buffers destroyed').toBe(2);
});

/**
 * A frame that finds its device gone once it has one gives the frame up, and
 * the capture waiting on it goes to the next frame rather than failing. That
 * capture can be a retry's, which has no retry left.
 */
test('a capture outlives a frame that lost its device', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(harnessUrl('spec', 'bar'));
  await waitForRender(page);
  const out = await page.evaluate(async () => {
    const r = (window as unknown as { view: { _renderer: TestRenderer } }).view._renderer;
    const capture = r._captureOnce(30_000);
    // the frame for the capture now waits for its device, which goes
    r._dropDevice();
    try {
      const shot = await capture;
      return { width: shot.width, error: null };
    } catch (err) {
      return { width: 0, error: String(err) };
    }
  });
  console.log(JSON.stringify(out));
  expect(out.error, 'the capture failed').toBeNull();
  expect(out.width, 'the capture has the frame').toBeGreaterThan(0);
});
