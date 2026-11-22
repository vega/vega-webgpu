import { expect, test } from '@playwright/test';
import { harnessUrl, waitForRender } from './drive.js';

/**
 * The shape mark caches the traced geometry per item. A key shared by two
 * items makes them fight over one entry, so both rebuild every frame and each
 * can read the other's geometry.
 */
test('shape geometry is cached one entry per item', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(harnessUrl('spec', 'choropleth-stroked'));
  await waitForRender(page, 90_000);
  const out = await page.evaluate(async () => {
    const view = (
      window as unknown as { view: { _renderer: Record<string, unknown>; scenegraph: () => { root: unknown } } }
    ).view;
    const r = view._renderer;
    const scene = view.scenegraph().root;
    (r.render as (s: unknown) => unknown).call(r, scene);
    await (r._renderPromise as Promise<void>);

    let items = 0;
    const seen = new Set<unknown>();
    const walk = (n: { marktype?: string; items?: unknown[] }) => {
      if (!n || typeof n !== 'object' || seen.has(n)) return;
      seen.add(n);
      if (n.marktype === 'shape') items += n.items?.length ?? 0;
      for (const it of (n.items ?? []) as { items?: unknown[] }[]) {
        for (const c of (it.items ?? []) as never[]) walk(c);
      }
    };
    walk(scene as never);

    const res = (r._ctx as { _markCache: Record<string, { cache?: Map<unknown, unknown> }> })._markCache.shape;
    return { items, entries: res?.cache?.size ?? -1 };
  });
  console.log(`shape items ${out.items}, cache entries ${out.entries}`);
  expect(out.items).toBeGreaterThan(1000);
  expect(out.entries, 'every item needs its own entry, or they rebuild every frame').toBe(out.items);
});

/** A shape item, as the test below reaches into the scenegraph to change one. */
interface StrokeItem {
  marktype?: string;
  items?: StrokeItem[];
  strokeWidth?: number;
  strokeDash?: number[];
  strokeCap?: string;
}

/**
 * The shape mark keeps its outline buffer between frames and rewrites it only
 * when something it is drawn from changed. What decided that was the fill
 * geometry's own inputs, which say nothing about the dash pattern, the cap or
 * the join, so toggling one of those on an existing mark redrew the outline it
 * had before. A cap keeps the segment count, so the length check behind the
 * hold does not catch it either.
 */
test('a shape outline follows a change of stroke cap', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(harnessUrl('spec', 'map-fit-stroked'));
  await waitForRender(page, 90_000);
  const out = await page.evaluate(async () => {
    const w = window as unknown as {
      view: { _renderer: Record<string, unknown>; scenegraph: () => { root: StrokeItem } };
      __snapshot: () => Promise<{ rawB64?: string; dataUrl?: string }>;
    };
    const r = w.view._renderer;
    const scene = w.view.scenegraph().root;

    const items: StrokeItem[] = [];
    const seen = new Set<unknown>();
    const walk = (n: StrokeItem) => {
      if (!n || typeof n !== 'object' || seen.has(n)) return;
      seen.add(n);
      if (n.marktype === 'shape') items.push(...(n.items ?? []));
      for (const it of n.items ?? []) {
        for (const c of it.items ?? []) walk(c);
      }
    };
    walk(scene);

    const draw = async () => {
      (r.render as (s: unknown) => unknown).call(r, scene);
      await (r._renderPromise as Promise<void>);
      const shot = await w.__snapshot();
      return shot.rawB64 ?? shot.dataUrl ?? '';
    };

    for (const item of items) {
      item.strokeWidth = 4;
      item.strokeDash = [10, 8];
    }
    const butt = await draw();
    for (const item of items) {
      item.strokeCap = 'round';
    }
    const round = await draw();
    return { items: items.length, drew: butt.length, changed: butt !== round };
  });
  console.log(`shape items ${out.items}, frame ${out.drew} chars, changed ${out.changed}`);
  expect(out.items, 'the spec has to have stroked shapes in it').toBeGreaterThan(100);
  expect(out.drew, 'and the frame has to have been read').toBeGreaterThan(1000);
  expect(out.changed, 'a round cap at every dash end has to reach the frame').toBe(true);
});

/** A shape item, as the test below reaches into the scenegraph to recolour one. */
interface PaintItem {
  marktype?: string;
  items?: PaintItem[];
  fill?: string;
  stroke?: string;
}

/**
 * A shape's fill and its outline are drawn from one buffer, the cover of each
 * fill ahead of that item's segments, and a stroked map has hundreds of
 * thousands of segments in it. A fill that changes colour, which is every
 * hover on a choropleth, must not write that buffer again: the cover only
 * names a row, and the colour is in the row. A stroke that changes colour does
 * write it, which is what the two are measured against.
 */
test('a shape fill that changes colour does not rewrite the outlines', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(harnessUrl('spec', 'choropleth-stroked'));
  await waitForRender(page, 90_000);
  const out = await page.evaluate(async () => {
    const w = window as unknown as {
      view: { _renderer: Record<string, unknown>; scenegraph: () => { root: PaintItem } };
      __snapshot: () => Promise<{ rawB64?: string; dataUrl?: string }>;
    };
    const r = w.view._renderer;
    const scene = w.view.scenegraph().root;

    const items: PaintItem[] = [];
    const seen = new Set<unknown>();
    const walk = (n: PaintItem) => {
      if (!n || typeof n !== 'object' || seen.has(n)) return;
      seen.add(n);
      if (n.marktype === 'shape') items.push(...(n.items ?? []));
      for (const it of n.items ?? []) {
        for (const c of it.items ?? []) walk(c);
      }
    };
    walk(scene);

    let written = 0;
    const origWrite = GPUQueue.prototype.writeBuffer;
    GPUQueue.prototype.writeBuffer = function (
      this: GPUQueue,
      buffer: GPUBuffer,
      offset: number,
      data: BufferSource,
      dataOffset?: number,
      size?: number,
    ) {
      const each = (data as { BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT ?? 1;
      written += size !== undefined ? size * each : data.byteLength - (dataOffset ?? 0) * each;
      return origWrite.call(this, buffer, offset, data as ArrayBuffer, dataOffset, size);
    } as typeof origWrite;

    const draw = async () => {
      written = 0;
      (r.render as (s: unknown) => unknown).call(r, scene);
      await (r._renderPromise as Promise<void>);
      const shot = await w.__snapshot();
      return { bytes: written, frame: shot.rawB64 ?? shot.dataUrl ?? '' };
    };

    const settled = await draw();
    const filled = items.filter(item => typeof item.fill === 'string');
    filled[Math.floor(filled.length / 2)].fill = '#ff00ff';
    const one = await draw();
    for (const item of filled) {
      item.fill = '#00a0a0';
    }
    const all = await draw();
    const stroked = items.filter(item => typeof item.stroke === 'string');
    stroked[Math.floor(stroked.length / 2)].stroke = '#ff00ff';
    const outline = await draw();
    return {
      items: items.length,
      settled: settled.bytes,
      one: one.bytes,
      all: all.bytes,
      outline: outline.bytes,
      oneChanged: one.frame !== settled.frame,
      allChanged: all.frame !== one.frame,
      outlineChanged: outline.frame !== all.frame,
    };
  });
  console.log(
    `shape items ${out.items}, bytes written: settled ${out.settled}, one fill ${out.one}, every fill ${out.all}, one stroke ${out.outline}`,
  );
  expect(out.items).toBeGreaterThan(1000);
  expect(out.oneChanged, 'the recoloured fill has to reach the frame').toBe(true);
  expect(out.allChanged, 'and so do all of them').toBe(true);
  expect(out.outlineChanged, 'and the recoloured stroke').toBe(true);
  expect(out.outline, 'a stroke that changes is written again, with every segment').toBeGreaterThan(1_000_000);
  // one row of 64 bytes, beside whatever a settled frame writes
  expect(out.one - out.settled, 'one fill writes one row').toBeLessThanOrEqual(64);
  // 64 bytes a fill, which is a fraction of what the segments take
  expect(out.all - out.settled, 'every fill writes its row and nothing else').toBeLessThanOrEqual(out.items * 64);
});
