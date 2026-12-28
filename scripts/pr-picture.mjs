/**
 * The picture a `/picture` comment gets: canvas, main and the pull request side
 * by side, and under them where each differs from canvas. It keeps the layout
 * of the pictures that were made by hand for reviews before, so a reviewer
 * reads them the same way.
 *
 * A big case is cut to where it changed, since the whole chart shrinks the
 * difference to nothing in a comment. A small one is enlarged, so a single
 * pixel can be seen. The whole picture stays within full HD. The pixels are
 * worked out here with pngjs, and only the labels go through a browser,
 * because nothing else here draws text. The comment on a pull request counts
 * pixels with the same code.
 */
import { Buffer } from 'node:buffer';
import { PNG } from 'pngjs';
import { PICTURE_SIZE, THRESHOLD } from './pr-renders.mjs';

export { THRESHOLD };

/** The side of a block the worst block measure averages, in scene pixels. */
const { BLOCK_SCENE_PX } = globalThis.RenderMeasures;

const PAD = 16;
const LABEL = 50;
/** Past this size in css pixels a case is cut. */
const BIG = { w: 560, h: 400 };
/** Kept around the change, and the smallest cut, in css pixels. */
const MARGIN = 24;
const MIN_CUT = { w: 200, h: 140 };
/** The cut of a case that changed nearly everywhere, in css pixels. */
const WINDOW = { w: 320, h: 220 };
/** A panel is enlarged up to TARGET in device pixels, see panelFit for how big it gets. */
const TARGET = 420;
const MAX_SCALE = 4;
/** The narrowest cell, so a label still fits over a small panel. */
const MIN_CELL = 240;
/** The pngs come from the pull request's code, so one far bigger than any case is refused. */
const MAX_PIXELS = 4096 * 4096;
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * A png as RGBA flattened over white, which is how the suite measures it too.
 * The size is read from the IHDR chunk first, which a png has to start with,
 * since decoding a small file that claims to be huge already takes gigabytes.
 */
export function readPng(bytes) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length < 29 || !b.subarray(0, 8).equals(SIGNATURE) || b.toString('latin1', 12, 16) !== 'IHDR') {
    throw new Error('not a png');
  }
  const [width, height] = [b.readUInt32BE(16), b.readUInt32BE(20)];
  if (width * height > MAX_PIXELS) {
    throw new Error(`a png of ${width} x ${height} is bigger than any case`);
  }
  // pngjs bounds the inflate by the image size only when the png is not interlaced
  if (b[28] !== 0) {
    throw new Error('an interlaced png, which the render tests do not write');
  }
  const png = PNG.sync.read(b);
  const { data } = png;
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    if (a < 255) {
      for (let c = 0; c < 3; c++) {
        data[i + c] = Math.round((data[i + c] * a + 255 * (255 - a)) / 255);
      }
      data[i + 3] = 255;
    }
  }
  return { width: png.width, height: png.height, data };
}

/** A channel of a pixel, white outside the image, so two sizes of one case still line up. */
const channel = (img, x, y, c) => (x < img.width && y < img.height ? img.data[(y * img.width + x) * 4 + c] : 255);

/** The largest channel difference at each pixel, over a `w` x `h` frame. */
export function errorMap(a, b, w, h) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let worst = 0;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(channel(a, x, y, c) - channel(b, x, y, c));
        if (d > worst) {
          worst = d;
        }
      }
      out[y * w + x] = worst;
    }
  }
  return out;
}

/** The box around every pixel over `threshold`, with the right and bottom edge exclusive, or null. */
export function bounds(err, w, h, threshold) {
  let x0 = w;
  let y0 = h;
  let x1 = 0;
  let y1 = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (err[y * w + x] > threshold) {
        x0 = Math.min(x0, x);
        y0 = Math.min(y0, y);
        x1 = Math.max(x1, x + 1);
        y1 = Math.max(y1, y + 1);
      }
    }
  }
  return x1 > x0 ? { x0, y0, x1, y1 } : null;
}

const union = (a, b) =>
  a && b
    ? { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) }
    : (a ?? b ?? null);

const count = (err, threshold) => err.reduce((n, v) => (v > threshold ? n + 1 : n), 0);

/**
 * The difference of each block of `side` pixels a side, from the average of
 * each channel over the block, which is how the worst block measure compares.
 * One antialiased edge pixel on the other side of a rounding boundary averages
 * out, and a mark in the wrong place or colour does not. Each pixel gets its
 * block's value in `map`. A block cut off at the right or bottom edge gets
 * none, since the measure leaves it out too.
 */
export function blockMap(a, b, w, h, side) {
  const map = new Float64Array(w * h);
  const blocks = [];
  for (let y = 0; y + side <= h; y += side) {
    for (let x = 0; x + side <= w; x += side) {
      let worst = 0;
      for (let c = 0; c < 3; c++) {
        let sa = 0;
        let sb = 0;
        for (let dy = 0; dy < side; dy++) {
          for (let dx = 0; dx < side; dx++) {
            sa += channel(a, x + dx, y + dy, c);
            sb += channel(b, x + dx, y + dy, c);
          }
        }
        worst = Math.max(worst, Math.abs(sa - sb) / (side * side));
      }
      blocks.push(worst);
      for (let dy = 0; dy < side; dy++) {
        map.fill(worst, (y + dy) * w + x, (y + dy) * w + x + side);
      }
    }
  }
  return { map, blocks: Float64Array.from(blocks) };
}

/** How many pixels of a webgpu png are off from its canvas png by more than THRESHOLD, the count the pictures show. */
export function pixelsOff(canvas, webgpu) {
  const a = readPng(canvas);
  const b = readPng(webgpu);
  const w = Math.max(a.width, b.width);
  const h = Math.max(a.height, b.height);
  return count(errorMap(a, b, w, h), THRESHOLD);
}

/**
 * The largest panel for `columns` columns of two panels each, so the whole
 * picture fits in PICTURE_SIZE. Both sides are capped, since the case comes
 * from the pull request and a tall made up one would give a picture of many
 * megabytes otherwise.
 */
export function panelFit(columns) {
  return {
    w: Math.floor((PICTURE_SIZE.w - PAD) / columns - PAD),
    h: Math.floor((PICTURE_SIZE.h - PAD) / 2 - LABEL - PAD),
  };
}

/** Where a `len` long window around the middle of `lo..hi` starts, kept inside `start..start + size`. */
function around(lo, hi, len, start, size) {
  return Math.max(start, Math.min(start + size - len, Math.floor((lo + hi) / 2 - len / 2)));
}

/** One side of the cut: the change plus its margin, at least `min` long, kept inside `0..size`. */
function span(lo, hi, min, size) {
  const len = Math.min(size, Math.ceil(Math.max(hi - lo, min)));
  const start = Math.max(0, Math.min(size - len, Math.floor((lo + hi) / 2 - len / 2)));
  return [start, start + len];
}

/**
 * The `w` x `h` window with the most weight in it, inside `area`, from a
 * summed-area table. It steps a few pixels at a time, which finds the same
 * place for a window hundreds of pixels wide.
 */
export function densest(weight, width, height, w, h, area = { x: 0, y: 0, w: width, h: height }) {
  const stride = width + 1;
  const sat = new Float64Array(stride * (height + 1));
  for (let y = 0; y < height; y++) {
    let row = 0;
    for (let x = 0; x < width; x++) {
      row += weight[y * width + x];
      sat[(y + 1) * stride + x + 1] = sat[y * stride + x + 1] + row;
    }
  }
  const sum = (x, y) =>
    sat[(y + h) * stride + x + w] - sat[y * stride + x + w] - sat[(y + h) * stride + x] + sat[y * stride + x];
  const step = 4;
  let best = { x0: area.x, y0: area.y, s: -1 };
  for (let y = area.y; y + h <= area.y + area.h; y += step) {
    for (let x = area.x; x + w <= area.x + area.w; x += step) {
      const s = sum(x, y);
      if (s > best.s) {
        best = { x0: x, y0: y, s };
      }
    }
  }
  return { x0: best.x0, y0: best.y0, x1: best.x0 + w, y1: best.y0 + h };
}

/**
 * Which part of a `width` x `height` case the panels show, and at what scale.
 * `focus` is the box of what changed, null when nothing did. A change over most
 * of a big case, which a dependency bump makes, cuts nothing that way, so then
 * the cut is the window where `weight` is largest, which is where main and the
 * pull request differ most. `most` says it was cut that way. A change bigger
 * than a panel shows the part of it where `weight` is largest, pixel for
 * pixel, rather than all of it shrunk. `part` says it was cut that way.
 * `columns` is how many panels go side by side.
 */
export function cutPlan({ width, height, dpr = 1, focus = null, weight = null, columns = 3 }) {
  const fit = panelFit(columns);
  let x = 0;
  let y = 0;
  let w = width;
  let h = height;
  let most = false;
  let part = false;
  const big = width > BIG.w * dpr || height > BIG.h * dpr;
  const spread = focus && focus.x1 - focus.x0 > width * 0.6 && focus.y1 - focus.y0 > height * 0.6;
  if (big && spread && weight) {
    const ww = Math.min(width, WINDOW.w * dpr, fit.w);
    const wh = Math.min(height, WINDOW.h * dpr, fit.h);
    const box = densest(weight, width, height, ww, wh);
    [x, y, w, h, most] = [box.x0, box.y0, ww, wh, true];
  } else if (focus && (big || width > fit.w || height > fit.h)) {
    const m = MARGIN * dpr;
    const [x0, x1] = span(focus.x0 - m, focus.x1 + m, MIN_CUT.w * dpr, width);
    const [y0, y1] = span(focus.y0 - m, focus.y1 + m, MIN_CUT.h * dpr, height);
    [x, y, w, h] = [x0, y0, x1 - x0, y1 - y0];
  }
  if (focus && (w > fit.w || h > fit.h)) {
    const pw = Math.min(w, fit.w);
    const ph = Math.min(h, fit.h);
    const box = weight
      ? densest(weight, width, height, pw, ph, { x, y, w, h })
      : { x0: around(focus.x0, focus.x1, pw, x, w), y0: around(focus.y0, focus.y1, ph, y, h) };
    [x, y, w, h, part] = [box.x0, box.y0, pw, ph, true];
  }
  const over = Math.max(w / fit.w, h / fit.h);
  const up = Math.floor(Math.min(TARGET / w, TARGET / h, fit.w / w, fit.h / h));
  const scale = over > 1 ? 1 / Math.ceil(over) : Math.max(1, Math.min(MAX_SCALE, up));
  return { x, y, w, h, scale, cut: w < width || h < height, most, part };
}

/** The planned part of an image, enlarged pixel for pixel or shrunk by averaging. */
export function cut(img, p) {
  const k = p.scale >= 1 ? 0 : Math.round(1 / p.scale);
  const width = k ? Math.ceil(p.w / k) : p.w * p.scale;
  const height = k ? Math.ceil(p.h / k) : p.h * p.scale;
  const data = Buffer.alloc(width * height * 4, 255);
  for (let oy = 0; oy < height; oy++) {
    for (let ox = 0; ox < width; ox++) {
      const o = (oy * width + ox) * 4;
      if (!k) {
        const sx = p.x + Math.floor(ox / p.scale);
        const sy = p.y + Math.floor(oy / p.scale);
        for (let c = 0; c < 3; c++) {
          data[o + c] = channel(img, sx, sy, c);
        }
        continue;
      }
      const sums = [0, 0, 0];
      let n = 0;
      for (let dy = 0; dy < k && oy * k + dy < p.h; dy++) {
        for (let dx = 0; dx < k && ox * k + dx < p.w; dx++) {
          n++;
          for (let c = 0; c < 3; c++) {
            sums[c] += channel(img, p.x + ox * k + dx, p.y + oy * k + dy, c);
          }
        }
      }
      for (let c = 0; c < 3; c++) {
        data[o + c] = Math.round(sums[c] / n);
      }
    }
  }
  return { width, height, data };
}

/**
 * Where two pngs differ by more than `threshold`, in red that deepens with the
 * difference, over a faint copy of `ghost` so it can be told what the red is
 * on. `err` is a pixel's own difference or its block's, see `blockMap`.
 */
export function heat(err, ghost, w, h, threshold) {
  const data = Buffer.alloc(w * h * 4, 255);
  for (let p = 0; p < w * h; p++) {
    const x = p % w;
    const y = (p - x) / w;
    const v = err[p];
    if (v > threshold) {
      const level = Math.min(255, Math.round(110 + v * 4));
      data[p * 4 + 1] = 255 - level;
      data[p * 4 + 2] = 255 - level;
      continue;
    }
    const lum = 0.299 * channel(ghost, x, y, 0) + 0.587 * channel(ghost, x, y, 1) + 0.114 * channel(ghost, x, y, 2);
    const g = Math.round(255 - (255 - lum) * 0.2);
    data[p * 4] = g;
    data[p * 4 + 1] = g;
    data[p * 4 + 2] = g;
  }
  return { width: w, height: h, data };
}

/** Where each cell goes, for columns of a top and an optional bottom panel. */
export function layout(columns, pw, ph) {
  const cell = Math.max(pw, MIN_CELL);
  const rows = columns.some(c => c.bottom) ? 2 : 1;
  const cells = [];
  columns.forEach((col, k) => {
    const x = PAD + k * (cell + PAD);
    [col.top, col.bottom].forEach((panel, r) => {
      if (panel) {
        cells.push({ ...panel, x, y: PAD + r * (LABEL + ph + PAD) });
      }
    });
  });
  return { width: PAD + columns.length * (cell + PAD), height: PAD + rows * (LABEL + ph + PAD), cells };
}

/** The browser the suite uses, or the one CHROME_PATH names where the bundled build does not start. */
function launchOptions() {
  const executablePath = process.env.PLAYWRIGHT_BROWSER_PATH || process.env.CHROME_PATH;
  return executablePath ? { executablePath } : { channel: 'chromium' };
}

/** Draws the cells with their labels, in the fonts and greys of the pictures made by hand. */
async function draw({ width, height, cells }, pw, ph) {
  // only the picture needs a browser, so the comment runs without one installed
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch(launchOptions());
  try {
    const page = await browser.newPage();
    const url = await page.evaluate(
      async ({ width, height, cells, pw, ph, LABEL }) => {
        /* global OffscreenCanvas, createImageBitmap, FileReader */
        const out = new OffscreenCanvas(width, height);
        const o = out.getContext('2d');
        o.fillStyle = '#fff';
        o.fillRect(0, 0, width, height);
        for (const c of cells) {
          o.fillStyle = '#222';
          o.font = '600 18px system-ui, sans-serif';
          o.fillText(c.title, c.x, c.y + 18);
          o.fillStyle = '#555';
          o.font = '15px system-ui, sans-serif';
          o.fillText(c.sub, c.x, c.y + 40);
          const blob = await (await fetch(`data:image/png;base64,${c.png}`)).blob();
          o.drawImage(await createImageBitmap(blob), c.x, c.y + LABEL);
          o.strokeStyle = '#bbb';
          o.strokeRect(c.x + 0.5, c.y + LABEL + 0.5, pw - 1, ph - 1);
        }
        const blob = await out.convertToBlob({ type: 'image/png' });
        return await new Promise(resolve => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.readAsDataURL(blob);
        });
      },
      { width, height, cells, pw, ph, LABEL },
    );
    return Buffer.from(String(url).split(',')[1], 'base64');
  } finally {
    await browser.close();
  }
}

/**
 * The picture of one case. `canvas` and `pr` are the pull request's pngs,
 * `main` and `mainCanvas` main's, both null for a case main does not have.
 * `names` labels main and the pull request, with a commit for instance.
 *
 * When canvas moved, main is measured against its own canvas, as the comment's
 * numbers are, and that canvas takes the place of the change map.
 *
 * `threshold` is how far off a pixel has to be to count and be marked. With
 * `quad` the maps compare blocks of two scene pixels a side instead, as the
 * worst block measure does, see `blockMap`.
 */
export async function makePicture({
  canvas,
  pr,
  main = null,
  mainCanvas = null,
  dpr = 1,
  names = {},
  threshold = THRESHOLD,
  quad = false,
}) {
  const C = readPng(canvas);
  const P = readPng(pr);
  const M = main ? readPng(main) : null;
  const MC = main && mainCanvas ? readPng(mainCanvas) : null;
  const all = [C, P, M, MC].filter(Boolean);
  const w = Math.max(...all.map(i => i.width));
  const h = Math.max(...all.map(i => i.height));

  const moved = MC ? errorMap(MC, C, w, h) : null;
  const refMoved = !!moved && count(moved, 0) > 0;
  const mainRef = refMoved ? MC : C;
  const prErr = errorMap(P, C, w, h);
  const mainErr = M ? errorMap(M, mainRef, w, h) : null;
  const change = M ? errorMap(P, M, w, h) : null;

  const focus =
    union(change && bounds(change, w, h, 0), refMoved ? bounds(moved, w, h, 0) : null) ??
    union(bounds(prErr, w, h, threshold), mainErr && bounds(mainErr, w, h, threshold));
  const plan = cutPlan({ width: w, height: h, dpr, focus, weight: change ?? prErr, columns: M ? 3 : 2 });
  const panel = img => cut(img, plan);
  const map = (err, ghost, t) => cut(heat(err, ghost, w, h, t), plan);

  const side = BLOCK_SCENE_PX * dpr;
  const prBlocks = quad ? blockMap(P, C, w, h, side) : null;
  const mainBlocks = quad && M ? blockMap(M, mainRef, w, h, side) : null;
  const summary = b => b && { over: count(b.blocks, threshold), worst: b.blocks.reduce((m, v) => Math.max(m, v), 0) };
  const off = (err, b) => {
    const s = summary(b);
    return s
      ? `${s.over} blocks over ${threshold}, worst ${s.worst.toFixed(1)}`
      : `${count(err, threshold)} px off by more than ${threshold}`;
  };

  const columns = [
    {
      top: { title: 'canvas', sub: refMoved ? 'moved in this PR' : 'the reference', image: panel(C) },
      bottom: !M
        ? null
        : refMoved
          ? { title: 'canvas on main', sub: 'the reference before this PR', image: panel(MC) }
          : { title: 'this PR vs main', sub: `${count(change, 0)} px changed`, image: map(change, C, 0) },
    },
  ];
  if (M) {
    columns.push({
      top: { title: 'main', sub: names.main ?? '', image: panel(M) },
      bottom: {
        title: refMoved ? 'main vs canvas on main' : 'main vs canvas',
        sub: off(mainErr, mainBlocks),
        image: map(mainBlocks?.map ?? mainErr, mainRef, threshold),
      },
    });
  }
  columns.push({
    top: { title: 'this PR', sub: names.pr ?? '', image: panel(P) },
    bottom: {
      title: 'this PR vs canvas',
      sub: off(prErr, prBlocks),
      image: map(prBlocks?.map ?? prErr, C, threshold),
    },
  });

  const first = columns[0].top.image;
  const placed = layout(columns, first.width, first.height);
  placed.cells = placed.cells.map(({ image, ...c }) => ({
    ...c,
    png: PNG.sync
      .write(Object.assign(new PNG({ width: image.width, height: image.height }), { data: image.data }))
      .toString('base64'),
  }));
  const png = await draw(placed, first.width, first.height);
  return {
    png,
    plan,
    size: { width: w, height: h },
    refMoved,
    off: { main: mainErr ? count(mainErr, threshold) : null, pr: count(prErr, threshold) },
    blocks: quad ? { main: summary(mainBlocks), pr: summary(prBlocks) } : null,
    changed: change ? count(change, 0) : null,
  };
}
