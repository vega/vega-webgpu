import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, harnessUrl, waitForRender, type Capture, type HarnessWindow } from './drive.js';

interface TestRenderer {
  wgOptions: { offscreen: boolean; shareDevice: boolean };
  renderAsync(scene: unknown): Promise<unknown>;
  captureFrame(): Promise<Capture>;
  canvas(): HTMLCanvasElement | null;
  device(): GPUDevice | null;
  finalize(): void;
  deviceGeneration: number;
  deviceLostReason: string | null;
  draw: (...args: unknown[]) => void;
}

interface TestView {
  runAsync(): Promise<unknown>;
  finalize(): void;
  scenegraph(): { root: unknown };
  _renderer: TestRenderer;
}

interface TestWindow extends HarnessWindow {
  view: TestView;
  vega: {
    View: new (runtime: unknown, options: unknown) => TestView;
    parse(spec: unknown): unknown;
    loader(options: unknown): unknown;
  };
  vegaWebGPURenderer: { sharedDevice(): Promise<GPUDevice | null>; webgpuAvailable(): Promise<boolean> };
  /** A view of a spec from test/specs-valid, after its first frame. */
  __build(name: string, el?: HTMLElement): Promise<TestView>;
  /** Finalizes a view and its renderer, which vega's finalize does not reach. */
  __done(view: TestView): void;
  /** Whether `device` was lost within `ms`. */
  __lostWithin(device: GPUDevice, ms: number): Promise<boolean>;
  /** Counts the devices asked for and destroyed from here on. */
  __counts(): { devices: number; destroyed: number };
}

/** Opens the bar harness and puts the helpers above on the page. With 'canvas' there is no page device yet. */
async function open(page: Page, renderer = 'webgpu') {
  await page.goto(harnessUrl('spec', 'bar', renderer));
  await waitForRender(page, 90_000);
  await page.evaluate(() => {
    const w = window as unknown as TestWindow;
    const specs = new Map<string, unknown>();
    w.__build = async (name, el) => {
      if (!specs.has(name)) {
        specs.set(name, await fetch(`/test/specs-valid/${name}.vg.json`).then(res => res.json()));
      }
      const container = el ?? document.body.appendChild(document.createElement('div'));
      const view = new w.vega.View(w.vega.parse(specs.get(name)), {
        renderer: 'webgpu',
        container,
        hover: false,
        loader: w.vega.loader({ baseURL: '/test/' }),
      });
      view._renderer.wgOptions.offscreen = true;
      await view.runAsync();
      return view;
    };
    w.__done = view => {
      view.finalize();
      view._renderer.finalize();
    };
    w.__lostWithin = (device, ms) =>
      Promise.race([device.lost.then(() => true), new Promise<boolean>(res => setTimeout(() => res(false), ms))]);
    w.__counts = () => {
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
      return counts;
    };
  });
}

/** Every view draws with the device sharedDevice() gives, and none asks for its own. */
test('the views on a page draw with one device', async ({ page }) => {
  test.setTimeout(180_000);
  await open(page);
  const out = await page.evaluate(async () => {
    const w = window as unknown as TestWindow;
    const counts = w.__counts();
    const device = await w.vegaWebGPURenderer.sharedDevice();
    const views = [w.view, await w.__build('arc'), await w.__build('scatter-plot')];
    const ink = [];
    for (const view of views) {
      ink.push(w.__ink(await view._renderer.captureFrame()));
    }
    return {
      device: device !== null,
      asked: counts.devices,
      same: views.map(view => view._renderer.device() === device),
      ink,
    };
  });
  console.log(JSON.stringify(out));
  expect(out.device, 'sharedDevice() gives a device').toBe(true);
  expect(out.asked, 'devices the new views asked for').toBe(0);
  expect(out.same, 'each view draws with the page device').toEqual([true, true, true]);
  for (const ink of out.ink) {
    expect(ink, 'a view drew nothing').toBeGreaterThan(0.01);
  }
});

/**
 * vega-embed, and Deneb through it, builds the view again in its container on
 * every change. A renderer that has to ask for a device leaves it empty for a few frames.
 */
test('a view built again in its container draws without an empty frame', async ({ page }) => {
  test.setTimeout(180_000);
  const errors = collectPageErrors(page, { withConsole: true, limit: 300 });
  await open(page);
  const out = await page.evaluate(async () => {
    const w = window as unknown as TestWindow;
    // so the first submit after a rebuild is the new view's
    w.__done(w.view);
    let submits = 0;
    let watch = -1;
    let firstAt = 0;
    const submit = GPUQueue.prototype.submit;
    GPUQueue.prototype.submit = function (buffers: Iterable<GPUCommandBuffer>) {
      submits++;
      if (submits === watch) {
        firstAt = performance.now();
      }
      return submit.call(this, buffers);
    };
    const el = document.body.appendChild(document.createElement('div'));

    const rebuild = async (old: TestView | null) => {
      old?.finalize();
      el.innerHTML = '';
      const from = submits;
      watch = from + 1;
      const start = performance.now();
      let empty = 0;
      // each animation frame before the first submit shows an empty container
      const drawn = new Promise<void>(resolve => {
        const tick = () => {
          if (submits > from) {
            resolve();
            return;
          }
          empty++;
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      const view = await w.__build('bar', el);
      await drawn;
      return { view, empty, ms: firstAt - start };
    };

    let view = (await rebuild(null)).view;
    const empty = [];
    const ms = [];
    for (let i = 0; i < 6; i++) {
      const next = await rebuild(view);
      view = next.view;
      empty.push(next.empty);
      ms.push(+next.ms.toFixed(1));
    }
    const ink = w.__ink(await view._renderer.captureFrame());
    w.__done(view);
    return { empty, ms, ink };
  });
  console.log(`REEMBED ${JSON.stringify(out)}`);
  expect(out.empty, 'empty frames on each rebuild').toEqual([0, 0, 0, 0, 0, 0]);
  expect(out.ink, 'the last view drew nothing').toBeGreaterThan(0.01);
  expect(errors).toEqual([]);
});

/** finalize() frees every buffer and texture the view made, and leaves the page device to the others. */
test('finalizing a view frees what it made and keeps the others drawing', async ({ page }) => {
  test.setTimeout(180_000);
  await open(page);
  const out = await page.evaluate(async () => {
    const w = window as unknown as TestWindow;
    const device = (await w.vegaWebGPURenderer.sharedDevice()) as GPUDevice;
    const other = await w.__build('arc');
    const before = w.__ink(await other._renderer.captureFrame());

    // only the view below draws while these count
    const made = new Set<GPUBuffer | GPUTexture>();
    const gone = new Set<GPUBuffer | GPUTexture>();
    const createBuffer = GPUDevice.prototype.createBuffer;
    GPUDevice.prototype.createBuffer = function (d: GPUBufferDescriptor) {
      const buffer = createBuffer.call(this, d);
      made.add(buffer);
      return buffer;
    };
    const createTexture = GPUDevice.prototype.createTexture;
    GPUDevice.prototype.createTexture = function (d: GPUTextureDescriptor) {
      const texture = createTexture.call(this, d);
      made.add(texture);
      return texture;
    };
    const destroyBuffer = GPUBuffer.prototype.destroy;
    GPUBuffer.prototype.destroy = function () {
      gone.add(this);
      return destroyBuffer.call(this);
    };
    const destroyTexture = GPUTexture.prototype.destroy;
    GPUTexture.prototype.destroy = function () {
      gone.add(this);
      return destroyTexture.call(this);
    };
    const unconfigured = new Set<GPUCanvasContext>();
    const unconfigure = GPUCanvasContext.prototype.unconfigure;
    GPUCanvasContext.prototype.unconfigure = function () {
      unconfigured.add(this);
      return unconfigure.call(this);
    };
    // gradients, labels and a clip, most of what a view keeps
    const view = await w.__build('legends');
    for (let i = 0; i < 3; i++) {
      await view._renderer.renderAsync(view.scenegraph().root);
    }
    await view._renderer.captureFrame();
    w.__done(view);
    GPUDevice.prototype.createBuffer = createBuffer;
    GPUDevice.prototype.createTexture = createTexture;
    const kept = [...made].filter(r => !gone.has(r)).map(r => r.label);
    const canvas = unconfigured.has(view._renderer.canvas()?.getContext('webgpu') as GPUCanvasContext);

    const lost = await w.__lostWithin(device, 200);
    await other.runAsync();
    await other._renderer.renderAsync(other.scenegraph().root);
    const after = w.__ink(await other._renderer.captureFrame());
    const fresh = await w.__build('bar');
    return {
      made: made.size,
      kept,
      canvas,
      lost,
      same: other._renderer.device() === device && fresh._renderer.device() === device,
      before,
      after,
      fresh: w.__ink(await fresh._renderer.captureFrame()),
    };
  });
  console.log(JSON.stringify(out));
  expect(out.made, 'the view made buffers and textures, so the check below means something').toBeGreaterThan(10);
  expect(out.kept, 'what the view made and finalize left').toEqual([]);
  expect(out.canvas, 'finalize let go of the canvas texture').toBe(true);
  expect(out.lost, 'finalize took the page device').toBe(false);
  expect(out.same, 'the other views draw with the page device').toBe(true);
  expect(out.after, 'the other view drew the same').toBeCloseTo(out.before, 3);
  expect(out.fresh, 'a view built after it drew nothing').toBeGreaterThan(0.01);
});

/** Every view on a lost page device comes back on one new device, and so does a view built after. */
test('a lost page device recovers every view on it', async ({ page }) => {
  test.setTimeout(180_000);
  await open(page);
  const out = await page.evaluate(async () => {
    const w = window as unknown as TestWindow;
    const views = [w.view, await w.__build('arc'), await w.__build('scatter-plot')];
    const before = [];
    for (const view of views) {
      before.push(+w.__ink(await view._renderer.captureFrame()).toFixed(4));
    }
    const lost = (await w.vegaWebGPURenderer.sharedDevice()) as GPUDevice;
    lost.destroy();
    // each view draws again on its own once the loss arrives
    const deadline = performance.now() + 10_000;
    while (views.some(view => !view._renderer.device() || view._renderer.device() === lost)) {
      if (performance.now() > deadline) {
        break;
      }
      await new Promise(res => setTimeout(res, 50));
    }
    const device = await w.vegaWebGPURenderer.sharedDevice();
    const after = [];
    for (const view of views) {
      after.push(+w.__ink(await view._renderer.captureFrame()).toFixed(4));
    }
    const fresh = await w.__build('bar');
    return {
      replaced: device !== null && device !== lost,
      same: views.map(view => view._renderer.device() === device),
      reasons: views.map(view => view._renderer.deviceLostReason?.split(':')[0] ?? null),
      before,
      after,
      fresh: fresh._renderer.device() === device,
      freshInk: w.__ink(await fresh._renderer.captureFrame()),
    };
  });
  console.log(JSON.stringify(out));
  expect(out.replaced, 'the page has a new device').toBe(true);
  expect(out.same, 'each view draws with the new device').toEqual([true, true, true]);
  expect(out.reasons, 'each view heard of the loss').toEqual(['destroyed', 'destroyed', 'destroyed']);
  for (let i = 0; i < out.before.length; i++) {
    expect(out.after[i], 'the picture came back after the loss').toBeCloseTo(out.before[i], 3);
  }
  expect(out.fresh, 'a view built after the loss draws with the new device').toBe(true);
  expect(out.freshInk, 'and draws').toBeGreaterThan(0.01);
});

/**
 * A capture retry on the page device takes the frame again on it. The device is
 * fine, a mark threw, and the other views draw with it.
 */
test('a capture retry keeps the page device', async ({ page }) => {
  test.setTimeout(120_000);
  await open(page);
  const out = await page.evaluate(async () => {
    const w = window as unknown as TestWindow;
    const counts = w.__counts();
    const r = w.view._renderer;
    const before = r.device();
    r.draw = function () {
      delete (r as Partial<TestRenderer>).draw;
      throw new Error('a mark that throws once');
    };
    const shot = await r.captureFrame();
    await new Promise(res => setTimeout(res, 200));
    return { width: shot.width, same: r.device() === before, ...counts, lost: r.deviceLostReason };
  });
  console.log(JSON.stringify(out));
  expect(out.width, 'the retry captured the frame').toBeGreaterThan(0);
  expect(out.same, 'the retry drew on the page device').toBe(true);
  expect(out.devices, 'devices asked for').toBe(0);
  expect(out.destroyed, 'devices destroyed').toBe(0);
  expect(out.lost, 'reported as a lost device').toBeNull();
});

/** Off, a view takes a device of its own. On again, it destroys that one, which is no loss, and takes the page one. */
test('shareDevice can change between frames', async ({ page }) => {
  test.setTimeout(120_000);
  await open(page);
  const out = await page.evaluate(async () => {
    const w = window as unknown as TestWindow;
    const counts = w.__counts();
    const shared = await w.vegaWebGPURenderer.sharedDevice();
    const r = w.view._renderer;
    const scene = w.view.scenegraph().root;
    r.wgOptions.shareDevice = false;
    await r.renderAsync(scene);
    const own = r.device() as GPUDevice;
    const offInk = w.__ink(await r.captureFrame());
    r.wgOptions.shareDevice = true;
    await r.renderAsync(scene);
    return {
      own: own !== shared,
      offInk,
      back: r.device() === shared,
      onInk: w.__ink(await r.captureFrame()),
      ownLost: await w.__lostWithin(own, 2000),
      ...counts,
      lost: r.deviceLostReason,
    };
  });
  console.log(JSON.stringify(out));
  expect(out.own, 'off, the view draws with a device of its own').toBe(true);
  expect(out.offInk, 'and draws').toBeGreaterThan(0.01);
  expect(out.back, 'on again, it draws with the page device').toBe(true);
  expect(out.onInk, 'and draws').toBeGreaterThan(0.01);
  expect(out.ownLost, 'its own device is gone').toBe(true);
  expect(out.devices, 'devices asked for').toBe(1);
  expect(out.destroyed, 'devices destroyed').toBe(1);
  expect(out.lost, 'reported as a lost device').toBeNull();
});

/**
 * A failed request for the page device is not kept, and neither is a device
 * that is lost by the time it arrives, so the next frame asks again and draws.
 */
test('the page device is asked for again after a failure or a loss on arrival', async ({ page }) => {
  test.setTimeout(120_000);
  await open(page, 'canvas');
  const out = await page.evaluate(async () => {
    const w = window as unknown as TestWindow;
    const counts = w.__counts();
    const requestAdapter = GPU.prototype.requestAdapter;
    const noAdapter = () => {
      GPU.prototype.requestAdapter = async function () {
        GPU.prototype.requestAdapter = requestAdapter;
        return null;
      };
    };
    noAdapter();
    const unavailable = await w.vegaWebGPURenderer.webgpuAvailable();
    const available = await w.vegaWebGPURenderer.webgpuAvailable();
    noAdapter();
    const none = await w.vegaWebGPURenderer.sharedDevice();

    let dead: GPUDevice | null = null;
    const requestDevice = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = async function (...a: unknown[]) {
      GPUAdapter.prototype.requestDevice = requestDevice;
      dead = (await requestDevice.apply(this, a as never)) as GPUDevice;
      dead.destroy();
      await dead.lost;
      return dead;
    };
    const view = await w.__build('bar');
    const r = view._renderer;
    const deadline = performance.now() + 10_000;
    while ((!r.device() || r.device() === dead) && performance.now() < deadline) {
      await new Promise(res => setTimeout(res, 50));
    }
    // before the capture, whose retry would ask again too
    const recovered = r.device() !== null && r.device() === (await w.vegaWebGPURenderer.sharedDevice());
    return { unavailable, available, none, recovered, ink: w.__ink(await r.captureFrame()), devices: counts.devices };
  });
  console.log(JSON.stringify(out));
  expect(out.unavailable, 'webgpuAvailable() without an adapter').toBe(false);
  expect(out.available, 'webgpuAvailable() with one').toBe(true);
  expect(out.none, 'sharedDevice() without an adapter').toBeNull();
  expect(out.recovered, 'the view draws with a new page device').toBe(true);
  expect(out.ink, 'and draws').toBeGreaterThan(0.01);
  expect(out.devices, 'devices asked for, the lost one and the next').toBe(2);
});

/** A view finalized while the first page device is on its way leaves that device to the page. */
test('finalize while the page device is on its way keeps it for the page', async ({ page }) => {
  test.setTimeout(120_000);
  await open(page, 'canvas');
  const out = await page.evaluate(async () => {
    const w = window as unknown as TestWindow;
    const counts = w.__counts();
    const el = document.body.appendChild(document.createElement('div'));
    const view = new w.vega.View(w.vega.parse({ width: 100, height: 100, marks: [] }), {
      renderer: 'webgpu',
      container: el,
      hover: false,
    });
    view._renderer.wgOptions.offscreen = true;
    const requestAdapter = GPU.prototype.requestAdapter;
    GPU.prototype.requestAdapter = function (...a: unknown[]) {
      GPU.prototype.requestAdapter = requestAdapter;
      view._renderer.finalize();
      return requestAdapter.apply(this, a as never);
    };
    await view.runAsync();
    const held = view._renderer.device() !== null;
    const device = await w.vegaWebGPURenderer.sharedDevice();
    const other = await w.__build('arc');
    return {
      held,
      kept: device !== null && other._renderer.device() === device,
      ink: w.__ink(await other._renderer.captureFrame()),
      ...counts,
    };
  });
  console.log(JSON.stringify(out));
  expect(out.held, 'the finalized view still has a device').toBe(false);
  expect(out.kept, 'the next view draws with the device that arrived').toBe(true);
  expect(out.ink, 'and draws').toBeGreaterThan(0.01);
  expect(out.devices, 'devices asked for').toBe(1);
  expect(out.destroyed, 'devices destroyed').toBe(0);
});

/** The loss of a device that arrives lost after finalize() is nothing a finalized view recovers from. */
test('a view finalized before its lost device arrives does not reinitialize', async ({ page }) => {
  test.setTimeout(120_000);
  const warnings: string[] = [];
  page.on('console', msg => {
    if (msg.type() === 'warning') {
      warnings.push(msg.text());
    }
  });
  await open(page, 'canvas');
  const out = await page.evaluate(async () => {
    const w = window as unknown as TestWindow;
    const counts = w.__counts();
    const el = document.body.appendChild(document.createElement('div'));
    const view = new w.vega.View(w.vega.parse({ width: 100, height: 100, marks: [] }), {
      renderer: 'webgpu',
      container: el,
      hover: false,
    });
    view._renderer.wgOptions.offscreen = true;
    const requestDevice = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = async function (...a: unknown[]) {
      GPUAdapter.prototype.requestDevice = requestDevice;
      const dead = (await requestDevice.apply(this, a as never)) as GPUDevice;
      view._renderer.finalize();
      dead.destroy();
      await dead.lost;
      return dead;
    };
    await view.runAsync();
    await new Promise(res => setTimeout(res, 200));
    return { held: view._renderer.device() !== null, devices: counts.devices };
  });
  console.log(JSON.stringify(out));
  expect(
    warnings.filter(text => text.includes('reinitializing')),
    'warnings of a recovery',
  ).toEqual([]);
  expect(out.held, 'the finalized view still has a device').toBe(false);
  expect(out.devices, 'devices asked for').toBe(1);
});

/**
 * A view lets go of held uniforms and bind groups that two of its frames did not
 * draw with. Its own frames, so another view drawing does not age them.
 */
test('a still view keeps what it holds while another view draws', async ({ page }) => {
  test.setTimeout(180_000);
  await open(page);
  const out = await page.evaluate(async () => {
    const w = window as unknown as TestWindow;
    const counts = { buffers: 0, bindGroups: 0 };
    const createBuffer = GPUDevice.prototype.createBuffer;
    GPUDevice.prototype.createBuffer = function (d: GPUBufferDescriptor) {
      counts.buffers++;
      return createBuffer.call(this, d);
    };
    const createBindGroup = GPUDevice.prototype.createBindGroup;
    GPUDevice.prototype.createBindGroup = function (d: GPUBindGroupDescriptor) {
      counts.bindGroups++;
      return createBindGroup.call(this, d);
    };
    const since = (from: typeof counts) => ({
      buffers: counts.buffers - from.buffers,
      bindGroups: counts.bindGroups - from.bindGroups,
    });
    const busy = w.view;
    let from = { ...counts };
    const still = await w.__build('legends');
    const cold = since(from);
    const draw = async (view: TestView, times: number) => {
      for (let i = 0; i < times; i++) {
        await view._renderer.renderAsync(view.scenegraph().root);
      }
    };
    await draw(still, 3);

    from = { ...counts };
    await draw(still, 3);
    const settled = since(from);

    const after = { buffers: 0, bindGroups: 0 };
    for (let i = 0; i < 3; i++) {
      await draw(busy, 4);
      from = { ...counts };
      await draw(still, 1);
      const frame = since(from);
      after.buffers += frame.buffers;
      after.bindGroups += frame.bindGroups;
    }
    return { cold, settled, after };
  });
  console.log(JSON.stringify(out));
  expect(out.cold.bindGroups, 'the first frame makes bind groups, so the checks below mean something').toBeGreaterThan(
    out.settled.bindGroups + 5,
  );
  expect(out.after.buffers, 'buffers the still view made again').toBeLessThanOrEqual(out.settled.buffers + 1);
  expect(out.after.bindGroups, 'bind groups the still view made again').toBeLessThanOrEqual(out.settled.bindGroups + 1);
});
