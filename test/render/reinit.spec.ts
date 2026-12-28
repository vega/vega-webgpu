import { expect, test } from '@playwright/test';
import { collectPageErrors, harnessUrl, waitForRender, type Capture, type HarnessWindow } from './drive.js';

interface TestRenderer {
  wgOptions: { offscreen: boolean };
  render(scene: unknown, markTypes?: string[]): TestRenderer;
  renderAsync(scene: unknown): Promise<unknown>;
  captureFrame(): Promise<Capture>;
  canvas(): HTMLCanvasElement | null;
  device(): GPUDevice | null;
  finalize(): void;
  deviceGeneration: number;
}

interface TestView {
  initialize(el: HTMLElement): unknown;
  runAsync(): Promise<unknown>;
  finalize(): void;
  scenegraph(): { root: unknown };
  _renderer: TestRenderer;
}

/**
 * vega initializes a renderer again when its view moves to a new element, also
 * while the first frame waits for its device. The frame has to configure the
 * new canvas, not the one it started with.
 */
test('initialize() during the first device request configures the new canvas', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = collectPageErrors(page, { withConsole: true, limit: 300 });
  await page.goto(harnessUrl('spec', 'bar'));
  await waitForRender(page);
  const out = await page.evaluate(async () => {
    const w = window as unknown as HarnessWindow & {
      vega: { View: new (runtime: unknown, options: unknown) => TestView; parse(spec: unknown): unknown };
    };
    const spec = await fetch('/test/specs-valid/bar.vg.json').then(res => res.json());
    const first = document.createElement('div');
    const second = document.createElement('div');
    document.body.append(first, second);
    const view = new w.vega.View(w.vega.parse(spec), { renderer: 'webgpu', container: first, hover: false });
    const r = view._renderer;
    r.wgOptions.offscreen = true;
    const render = r.render;
    r.render = function (this: TestRenderer, scene: unknown, markTypes?: string[]) {
      r.render = render;
      // the frame is now waiting for its device
      render.call(this, scene, markTypes);
      view.initialize(second);
      return this;
    };
    await view.runAsync();

    const canvas = r.canvas();
    const configured = (c: HTMLCanvasElement | null) =>
      (
        c?.getContext('webgpu') as (GPUCanvasContext & { getConfiguration?(): GPUCanvasConfiguration | null }) | null
      )?.getConfiguration?.()?.device ?? null;
    const moved = canvas !== null && second.contains(canvas);
    const onNew = configured(canvas) === r.device();
    const generation = r.deviceGeneration;

    // a frame on the new canvas after the one that waited
    await r.renderAsync(view.scenegraph().root);
    const shot = await r.captureFrame();
    const ink = w.__ink(shot);

    view.finalize();
    r.finalize();
    return { moved, onNew, ink, retried: r.deviceGeneration !== generation };
  });
  console.log(JSON.stringify(out));
  expect(out.moved, 'the renderer draws into the second element').toBe(true);
  expect(out.onNew, 'the canvas it draws into is configured with its device').toBe(true);
  expect(out.ink, 'and has the chart on it').toBeGreaterThan(0.01);
  expect(out.retried, 'the capture had to take a new device').toBe(false);
  expect(errors, 'errors on the page').toEqual([]);
});
