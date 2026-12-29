import { expect, test } from '@playwright/test';
import { diffPngs } from './compare.js';
import { harnessUrl, waitForRender } from './drive.js';
import { shotToPng, type Shot } from './snapshot.js';

/**
 * A fresh renderer starts with a small text atlas. A first frame with more
 * labels than that holds used to leave every label past its edge to a texture
 * and an upload of its own, about a millisecond each, and only grow the atlas
 * for the frame after. movies-sort spent two of its two and a half seconds that
 * way, and a view that is embedded again gets a fresh renderer every time.
 *
 * 1200 labels need about twice the starting atlas at ratio 1 and seven times it
 * at ratio 2, and fit the largest one at both.
 */
const LABELS = 1200;
const COLUMNS = 20;

const SPEC = {
  width: 960,
  height: 760,
  padding: 0,
  autosize: 'none',
  data: [{ name: 'labels', transform: [{ type: 'sequence', start: 0, stop: LABELS, as: 'i' }] }],
  marks: [
    {
      type: 'text',
      from: { data: 'labels' },
      encode: {
        enter: {
          x: { signal: `(datum.i % ${COLUMNS}) * 48 + 2` },
          y: { signal: `floor(datum.i / ${COLUMNS}) * 12.6 + 2` },
          text: { signal: "'label ' + datum.i" },
          fontSize: { value: 8 },
          baseline: { value: 'top' },
          fill: { value: 'black' },
        },
      },
    },
  ],
};

/** One batch of labels is one flush, the rest is room for a texture a draw needs of its own. */
const FIRST_FRAME_UPLOADS = 2;

/** The labels are text in one font, so the two rasterize them the same way. */
const DIFF_BUDGET = 0.002;

test('a fresh renderer packs every label of its first frame in the atlas', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto(harnessUrl('spec', 'bar'));
  await waitForRender(page);

  const out = await page.evaluate(async spec => {
    interface View {
      runAsync(): Promise<unknown>;
      finalize(): void;
      scenegraph(): { root: unknown };
      _renderer: {
        captureFrame(): Promise<{ width: number; height: number; data: Uint8Array }>;
        renderAsync(scene: unknown): Promise<unknown>;
        canvas(): HTMLCanvasElement;
        wgOptions?: { offscreen: boolean };
      };
    }
    const vega = (
      window as unknown as {
        vega: { View: new (runtime: unknown, options: unknown) => View; parse(spec: unknown): unknown };
      }
    ).vega;
    const build = (renderer: string) => {
      const el = document.createElement('div');
      document.body.appendChild(el);
      const view = new vega.View(vega.parse(spec), { renderer, container: el, hover: false });
      if (view._renderer.wgOptions) {
        view._renderer.wgOptions.offscreen = true;
      }
      return view;
    };

    const uploads: number[] = [];
    const queue = (window as unknown as { GPUQueue: { prototype: GPUQueue } }).GPUQueue.prototype;
    const copy = queue.copyExternalImageToTexture;
    queue.copyExternalImageToTexture = function (
      this: GPUQueue,
      ...args: Parameters<GPUQueue['copyExternalImageToTexture']>
    ) {
      uploads.push(1);
      return copy.apply(this, args);
    };
    const view = build('webgpu');
    await view.runAsync();
    const first = uploads.splice(0).length;
    await view._renderer.renderAsync(view.scenegraph().root);
    const second = uploads.splice(0).length;
    await view._renderer.renderAsync(view.scenegraph().root);
    const third = uploads.splice(0).length;
    queue.copyExternalImageToTexture = copy;

    const frame = await view._renderer.captureFrame();
    let binary = '';
    for (let i = 0; i < frame.data.length; i += 0x8000) {
      binary += String.fromCharCode(...frame.data.subarray(i, i + 0x8000));
    }
    view.finalize();

    const reference = build('canvas');
    await reference.runAsync();
    const dataUrl = reference._renderer.canvas().toDataURL('image/png');
    reference.finalize();
    return {
      first,
      second,
      third,
      webgpu: { rawB64: btoa(binary), width: frame.width, height: frame.height } as Shot,
      canvas: { dataUrl } as Shot,
    };
  }, SPEC);

  const diff = diffPngs(shotToPng(out.webgpu), shotToPng(out.canvas), 'many-labels');
  console.log(
    `${LABELS} labels: ${out.first} uploads on the first frame, ${out.second} on the next, ${out.third} on the third, ` +
      `${(diff.diffRatio * 100).toFixed(3)}% of pixels differ from canvas`,
  );
  expect(out.first, 'the first frame should pack its labels rather than upload them one by one').toBeLessThanOrEqual(
    FIRST_FRAME_UPLOADS,
  );
  // at ratio 2 the atlas is at its largest, and whether the second frame clears it once for
  // what the first one packed depends on how wide the font is
  expect(out.second, 'the same scene again packs its labels at most once more').toBeLessThanOrEqual(1);
  expect(out.third, 'every label is in the atlas by now, so the same scene again uploads nothing').toBe(0);
  expect(diff.diffRatio, 'the labels the atlas grew for should land where canvas puts them').toBeLessThan(DIFF_BUDGET);
});

/**
 * Tall and wide labels in turns waste most of every row they share, so in the
 * order they come these fill the largest atlas with a tenth of them left over.
 * Packed tallest first they fit with room to spare. That takes two repacks to
 * grow and one at the largest size, and each moves every slot placed so far.
 */
test('the atlas moves each label with its slot when it packs them again', async ({ page }) => {
  await page.goto(harnessUrl('spec', 'bar'));
  await waitForRender(page);

  const out = await page.evaluate(() => {
    interface Slot {
      x: number;
      y: number;
      physWidth: number;
      physHeight: number;
    }
    interface Atlas {
      begin(): void;
      alloc(key: string, metrics: unknown): Slot | null;
      flush(): void;
      readonly context: CanvasRenderingContext2D;
      readonly texture: GPUTexture;
      readonly size: number;
    }
    type AtlasCtor = new (device: GPUDevice, release: (texture: GPUTexture) => void) => Atlas;
    const renderer = (
      window as unknown as {
        view: { _renderer: { device(): GPUDevice; _ctx: { _markCache: { text: { atlas: Atlas } } } } };
      }
    ).view._renderer;
    const Atlas = renderer._ctx._markCache.text.atlas.constructor as AtlasCtor;
    const released: GPUTexture[] = [];
    const atlas = new Atlas(renderer.device(), texture => released.push(texture));

    atlas.begin();
    const placed: { slot: Slot; colour: number[] }[] = [];
    let refused = 0;
    for (let i = 0; i < 120; i++) {
      const [w, h] = i % 2 === 0 ? [24, 260] : [260, 24];
      const slot = atlas.alloc(`label ${i}`, { physWidth: w, physHeight: h, anchorTexX: 0, anchorTexY: 0 });
      if (!slot) {
        refused++;
        continue;
      }
      // a colour of its own, drawn where the label would be
      const colour = [i, 255 - i, 128];
      atlas.context.setTransform(1, 0, 0, 1, 0, 0);
      atlas.context.fillStyle = `rgb(${colour.join(',')})`;
      atlas.context.fillRect(slot.x, slot.y, w, h);
      placed.push({ slot, colour });
    }
    atlas.flush();

    const misplaced: number[] = [];
    for (const [i, { slot, colour }] of placed.entries()) {
      const inside = slot.x + slot.physWidth <= atlas.size && slot.y + slot.physHeight <= atlas.size;
      const pixels = inside ? atlas.context.getImageData(slot.x, slot.y, slot.physWidth, slot.physHeight).data : [];
      for (let p = 0; p < pixels.length; p += 4) {
        if (pixels[p] !== colour[0] || pixels[p + 1] !== colour[1] || pixels[p + 2] !== colour[2]) {
          misplaced.push(i);
          break;
        }
      }
      if (!inside) {
        misplaced.push(i);
      }
    }
    const replaced = released.length;
    for (const texture of [...released, atlas.texture]) {
      texture.destroy();
    }
    return { refused, misplaced, size: atlas.size, replaced };
  });

  expect(out.refused, 'every label fits once they are packed tallest first').toBe(0);
  expect(out.size).toBe(2048);
  expect(out.replaced, 'two repacks to grow and one at the largest size').toBe(3);
  expect(out.misplaced, 'labels whose pixels are not where their slot says').toEqual([]);
});

/**
 * A thousand labels take about three fifths of the largest atlas. Drawn again
 * frame after frame, they used to clear it every frame: a clear empties it, the
 * next frame packs all of them again, and that looked like a batch the space
 * left could not take. Labels that are new every frame, like exact rotated text
 * while the view turns or data that changes, still need the room.
 */
test('the atlas keeps the same labels from frame to frame once they fill it', async ({ page }) => {
  await page.goto(harnessUrl('spec', 'bar'));
  await waitForRender(page);

  const out = await page.evaluate(() => {
    interface Atlas {
      begin(): void;
      find(key: string): unknown;
      alloc(key: string, metrics: unknown): unknown;
      flush(): void;
      readonly texture: GPUTexture;
      readonly size: number;
    }
    type AtlasCtor = new (device: GPUDevice, release: (texture: GPUTexture) => void) => Atlas;
    const renderer = (
      window as unknown as {
        view: { _renderer: { device(): GPUDevice; _ctx: { _markCache: { text: { atlas: Atlas } } } } };
      }
    ).view._renderer;
    const Atlas = renderer._ctx._markCache.text.atlas.constructor as AtlasCtor;
    const released: GPUTexture[] = [];
    const atlas = new Atlas(renderer.device(), texture => released.push(texture));
    const metrics = { physWidth: 100, physHeight: 25, anchorTexX: 0, anchorTexY: 0 };

    // a frame as the text mark draws one: labels it holds already are found, the rest packed
    const frame = (keys: string[]) => {
      const before = released.length;
      atlas.begin();
      let refused = 0;
      for (const key of keys) {
        if (!atlas.find(key) && !atlas.alloc(key, metrics)) {
          refused++;
        }
      }
      atlas.flush();
      return { cleared: released.length - before, refused };
    };
    const labels = (name: string) => Array.from({ length: 1000 }, (_, i) => `${name} ${i}`);

    const same = Array.from({ length: 6 }, () => frame(labels('same')));
    const fresh = Array.from({ length: 4 }, (_, f) => frame(labels(`frame ${f}`)));
    const size = atlas.size;
    for (const texture of [...released, atlas.texture]) {
      texture.destroy();
    }
    return { same, fresh, size };
  });

  expect(out.size).toBe(2048);
  expect(
    out.same.map(f => f.refused),
    'the same labels fit the atlas every frame',
  ).toEqual([0, 0, 0, 0, 0, 0]);
  // the first frame grows the atlas twice, and the second still clears once for what the first one packed
  expect(
    out.same.slice(2).map(f => f.cleared),
    'the same labels again should not clear the atlas',
  ).toEqual([0, 0, 0, 0]);
  // the first new frame comes without warning and drops the labels it does not use, the rest clear first
  expect(
    out.fresh.map(f => f.refused),
    'labels new every frame should find room',
  ).toEqual([0, 0, 0, 0]);
});
