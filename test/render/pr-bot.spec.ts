import { expect, test } from '@playwright/test';
import { PNG } from 'pngjs';
import { cutPlan, makePicture, panelFit, pixelsOff } from '../../scripts/pr-picture.mjs';
import {
  BOT_LOGIN,
  BRANCH_BYTES,
  COMMENT_MARK,
  PICTURE_SIZE,
  cleanCases,
  codeText,
  commentBody,
  compareRuns,
  findCase,
  keptPictures,
  limitMark,
  nothingDiffers,
  parsePicture,
  pictureBudget,
  pictureCommand,
  pictureKept,
  pictureMark,
  picturePath,
  trusted,
} from '../../scripts/pr-renders.mjs';
import type { PictureCommand } from '../../scripts/pr-renders.mjs';

/**
 * The bot on pull requests decides everything from manifests, png hashes and
 * the comments already there, so all of it runs here on made-up data. Only
 * the GitHub calls are left out, since they need a real pull request.
 */

const now = Date.parse('2026-12-05T12:00:00Z');
const hoursAgo = (h: number) => new Date(now - h * 60 * 60 * 1000).toISOString();
const bot = (body: string, h: number) => ({ user: { login: BOT_LOGIN, type: 'Bot' }, body, created_at: hoursAgo(h) });
const me = 4242;
const pictures = (n: number, h = 1, user = me) =>
  Array.from({ length: n }, () => bot(`${pictureMark(user)}\n> /picture bar`, h));

test.describe('the daily picture limit', () => {
  test('nine pictures today leave one more', () => {
    expect(pictureBudget(pictures(9), me, now)).toEqual({ used: 9, left: 1, allowed: true, notify: false });
  });

  test('the tenth reaches it, and the bot says so once', () => {
    expect(pictureBudget(pictures(10), me, now)).toEqual({ used: 10, left: 0, allowed: false, notify: true });
    expect(pictureBudget([...pictures(10), bot(`${limitMark(me)}\nlimit`, 0.5)], me, now)).toEqual({
      used: 10,
      left: 0,
      allowed: false,
      notify: false,
    });
  });

  test('a reply older than a day no longer counts, and neither does a limit said back then', () => {
    const comments = [...pictures(7, 2), ...pictures(3, 25), bot(`${limitMark(me)}\nlimit`, 26)];
    expect(pictureBudget(comments, me, now)).toEqual({ used: 7, left: 3, allowed: true, notify: false });
    expect(pictureBudget([...comments, ...pictures(3, 1)], me, now).notify).toBe(true);
  });

  test('each person has their own ten over all pull requests, and is told on their own', () => {
    const comments = [...pictures(10, 1, 7), bot(`${limitMark(7)}\nlimit`, 0.5), ...pictures(4, 1, 42)];
    expect(pictureBudget(comments, me, now)).toEqual({ used: 0, left: 10, allowed: true, notify: false });
    expect(pictureBudget(comments, 42, now).used).toBe(4);
    expect(pictureBudget([...comments, ...pictures(10)], me, now).notify).toBe(true);
  });

  test('only the bot counts, and only its replies to commands', () => {
    const comments = [
      ...pictures(9),
      {
        user: { login: 'someone', type: 'User' },
        body: `${pictureMark(me)} copied from above`,
        created_at: hoursAgo(1),
      },
      bot(`${COMMENT_MARK}\nthe comment that is edited on every push`, 1),
    ];
    expect(pictureBudget(comments, me, now).allowed).toBe(true);
  });
});

test('who can push here is not limited, and a pull request cannot say it can', () => {
  expect(['OWNER', 'MEMBER', 'COLLABORATOR'].map(a => trusted({ author_association: a }))).toEqual([true, true, true]);
  expect(['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'NONE'].map(a => trusted({ author_association: a }))).toEqual([
    false,
    false,
    false,
  ]);
  expect(trusted(null)).toBe(false);
});

test('a picture is stored under its day, and the ones older than 30 days are dropped', () => {
  const bytes = new Uint8Array([1, 2, 3]);
  expect(picturePath(68, bytes, now)).toMatch(/^68\/2026-12-05-[0-9a-f]{16}\.png$/);
  const day = (d: number) => picturePath(68, bytes, now - d * 24 * 60 * 60 * 1000);
  expect([day(0), day(29), day(30), day(31)].map(p => pictureKept(p, now))).toEqual([true, true, true, false]);
  expect(pictureKept('README.md', now)).toBe(false);
  expect(pictureKept('../68/2026-12-05-0123456789abcdef.png', now)).toBe(false);
});

test('the pictures branch keeps the newest that fit in 500 MB, the oldest go first', () => {
  const mb = 1024 * 1024;
  const file = (pr: number, d: number, size: number) => ({
    path: picturePath(pr, new Uint8Array([pr, d]), now - d * 24 * 60 * 60 * 1000),
    size,
  });
  const files = [file(1, 31, mb), file(2, 20, 200 * mb), file(3, 5, 200 * mb), file(4, 0, 97 * mb)];
  // the one of 31 days ago goes anyway, and with 5 MB more the one of 20 days ago no longer fits
  expect(keptPictures(files, mb, now).map(f => f.path.split('/')[0])).toEqual(['4', '3', '2']);
  expect(keptPictures(files, 5 * mb, now).map(f => f.path.split('/')[0])).toEqual(['4', '3']);
  expect(keptPictures([...files, { path: 'README.md', size: 10 }], mb, now)).toHaveLength(3);
  expect(BRANCH_BYTES).toBe(500 * mb);
});

test('an error quoted in a reply cannot end its code span', () => {
  expect(codeText('Unsupported critical chunk type A`@x')).toBe('Unsupported critical chunk type A @x');
  expect(codeText('Unsupported critical chunk type \n\n@x')).toBe('Unsupported critical chunk type @x');
  expect(codeText('x'.repeat(500))).toHaveLength(200);
});

test('a manifest is not read past a thousand cases', () => {
  const cases = Array.from({ length: 1500 }, (_, i) => row(`case-${i}`, 'fixture', 1));
  expect(cleanCases({ cases }).size).toBe(1000);
});

test('a command is read from the first line that starts with it', () => {
  expect(parsePicture('looks off\n/picture stroke-joins dpr=2\n/picture bar')).toEqual({
    name: 'stroke-joins',
    dpr: 2,
    threshold: 3,
    quad: false,
  });
  expect(parsePicture('/picture scene-symbol-shapes')).toEqual({
    name: 'scene-symbol-shapes',
    dpr: 1,
    threshold: 3,
    quad: false,
  });
  expect(parsePicture('what does /picture do?')).toBeNull();
  expect(parsePicture('> /picture bar')).toBeNull();
  expect(parsePicture('/picture')?.error).toContain('name of a case');
  expect(parsePicture('/picture bar dpr=3')?.error).toContain('dpr 1 and 2');
  expect(parsePicture('/picture bar <img src=x>')?.error).not.toContain('<img');
});

test('a command can set the threshold and compare blocks', () => {
  const cmd = (body: string) => parsePicture(body) as PictureCommand;
  expect(parsePicture('/picture bar threshold=10 quad')).toEqual({ name: 'bar', dpr: 1, threshold: 10, quad: true });
  expect(parsePicture('/picture quad bar threshold=0')).toEqual({ name: 'bar', dpr: 1, threshold: 0, quad: true });
  for (const bad of ['threshold=255', 'threshold=-1', 'threshold=2.5', 'threshold=', 'quad=2', 'quads']) {
    expect(parsePicture(`/picture bar ${bad}`)?.error, bad).toBeTruthy();
  }
  expect(pictureCommand(cmd('/picture bar dpr=2 threshold=3'))).toBe('/picture bar dpr=2');
  expect(pictureCommand(cmd('/picture bar quad threshold=8'))).toBe('/picture bar threshold=8 quad');
});

const budgets = { diff: 0.008, tile: 0.35, mean: 10, bias: 2, flat: 3 };
const row = (name: string, kind: 'spec' | 'fixture', quad: number, mean = 1) => ({
  name,
  kind,
  file: kind === 'fixture' ? `scene-${name}` : name,
  width: 10,
  height: 10,
  diff: 0,
  tile: 0,
  mean,
  bias: 0,
  flat: 0,
  flatSample: 0,
  quad,
  ink: 0.5,
  budgets,
});
type Row = ReturnType<typeof row>;
/** A run whose pngs hash to the name of the case, unless `hashes` says otherwise. */
const run = (rows: Row[], hashes: Record<string, string> = {}) => {
  const cases = cleanCases({ cases: rows });
  const images: Record<string, string> = {};
  for (const c of cases.values()) {
    for (const kind of ['canvas', 'webgpu']) {
      const name = `${c.file}-${kind}.png`;
      images[name] = hashes[name] ?? name;
    }
  }
  return { cases, images };
};
const ciRun = { id: 1, url: 'https://example.com/run', head: '1de325a000', images: { 1: 'https://example.com/1' } };
const pagesMain = { sha: '85a5da8000', from: 'pages' as const, wanted: '85a5da8000', url: null };

test('the comment lists the changed cases with their numbers, and the new and the gone ones', () => {
  const main = run([
    row('bar', 'spec', 10),
    row('stroke-joins', 'fixture', 179, 2.1),
    row('symbol-shapes', 'spec', 20),
    row('symbol-shapes', 'fixture', 20),
    row('gone', 'spec', 5),
  ]);
  const pr = run(
    [
      row('bar', 'spec', 10),
      row('stroke-joins', 'fixture', 12, 0.4),
      row('symbol-shapes', 'spec', 20),
      row('symbol-shapes', 'fixture', 26),
      row('symbol-wedge-stroke', 'fixture', 11.75, 1.1),
    ],
    {
      'scene-stroke-joins-webgpu.png': 'moved',
      'symbol-shapes-canvas.png': 'vega',
      'scene-symbol-shapes-webgpu.png': 'moved',
    },
  );
  const cmp = compareRuns(main, pr);
  expect(cmp.changed.map(r => [r.after.file, r.verdict])).toEqual([
    ['scene-symbol-shapes', 'further'],
    ['scene-stroke-joins', 'closer'],
  ]);
  expect(cmp.canvasOnly.map(r => r.after.file)).toEqual(['symbol-shapes']);
  expect(cmp.added.map(c => c.name)).toEqual(['symbol-wedge-stroke']);
  expect(cmp.removed.map(c => c.name)).toEqual(['gone']);

  const px = new Map([
    ['scene-stroke-joins', { before: 4974, after: 285 }],
    ['scene-symbol-wedge-stroke', { before: null, after: 173 }],
  ]);
  const text = commentBody({ run: ciRun, main: pagesMain, cmp, prCases: pr.cases, px });
  expect(text).toContain('**2 of 4 cases look different in webgpu than on main.** 1 case is new. 1 case is gone.');
  expect(text).toContain('| `stroke-joins` | 4974 → 285 | 179.0 → 12.0 | 2.10 → 0.40 | 0.000% | closer |');
  // a spec and a fixture share the name, so the fixture goes by its file
  expect(text).toContain('| `scene-symbol-shapes` | n/a | 20.0 → 26.0 |');
  expect(text).toContain('canvas changed in 1 case, so the reference moved there');
  expect(text).toContain('New: `symbol-wedge-stroke` (173 px off, worst block 11.8, mean 1.10).');
  expect(text).toContain('Gone: `gone`.');
  expect(text).toContain('/picture scene-symbol-shapes dpr=2');
  expect(text).toContain('[gallery](https://vega.github.io/vega-webgpu/gallery/?run=85a5da8)');
  expect(findCase(pr.cases, 'symbol-shapes')?.kind).toBe('spec');
});

test('a change to most of the corpus is called a browser change, not listed case by case', () => {
  const names = Array.from({ length: 30 }, (_, i) => `case-${i}`);
  const main = run(names.map(n => row(n, 'spec', 10)));
  const hashes = Object.fromEntries(names.slice(0, 25).map(n => [`${n}-webgpu.png`, 'chromium']));
  const pr = run(
    names.map((n, i) => row(n, 'spec', i < 2 ? 30 : 10)),
    hashes,
  );
  const text = commentBody({ run: ciRun, main: pagesMain, cmp: compareRuns(main, pr), prCases: pr.cases });
  expect(text).toContain('**25 of 30 cases look different in webgpu than on main.**');
  expect(text).toContain('as with a Playwright bump');
  expect(text).toContain('2 further away');
  expect(text).toContain('| `case-0` |');
  expect(text).not.toContain('| `case-2` |');
});

test('a gallery that no longer has the commit says what it compared with instead', () => {
  const main = run([row('bar', 'spec', 10)]);
  const text = commentBody({
    run: ciRun,
    main: { sha: '85a5da8000', from: 'newest', wanted: 'abcdef0000', url: null },
    cmp: compareRuns(main, main),
    prCases: main.cases,
  });
  expect(text).toContain('does not keep main at abcdef0, so this compares with the newest run it has, 85a5da8');
  expect(text).toContain('No case looks different in webgpu than on main, out of 1.');
});

test('only a pull request that changes nothing at all goes without a new comment', () => {
  const rows = () => [row('bar', 'spec', 10), row('stroke-joins', 'fixture', 12)];
  const main = run(rows());
  expect(nothingDiffers(compareRuns(main, run(rows())))).toBe(true);
  const differs = [
    run(rows(), { 'bar-webgpu.png': 'moved' }),
    // canvas moving on its own, as a dependency bump can, is still worth a comment
    run(rows(), { 'bar-canvas.png': 'vega' }),
    run([...rows(), row('new', 'spec', 1)]),
    run(rows().slice(0, 1)),
  ];
  expect(differs.map(pr => nothingDiffers(compareRuns(main, pr)))).toEqual([false, false, false, false]);
});

test('a manifest from a pull request cannot put markdown into the comment', () => {
  const cases = cleanCases({
    cases: [row('bar', 'spec', 1), { ...row('x](https://example.com)', 'spec', 1), file: 'evil' }],
  });
  expect([...cases.keys()]).toEqual(['bar']);
});

test('a big case is cut to where it changed, and a small one is enlarged', () => {
  expect(cutPlan({ width: 900, height: 585, focus: { x0: 400, y0: 300, x1: 410, y1: 305 } })).toEqual({
    x: 305,
    y: 232,
    w: 200,
    h: 140,
    scale: 2,
    cut: true,
    most: false,
    part: false,
  });
  expect(cutPlan({ width: 330, height: 320, focus: { x0: 0, y0: 0, x1: 4, y1: 4 } })).toEqual({
    x: 0,
    y: 0,
    w: 330,
    h: 320,
    scale: 1,
    cut: false,
    most: false,
    part: false,
  });
  expect(cutPlan({ width: 80, height: 60 }).scale).toBe(4);
});

test('a change bigger than a panel shows its part pixel for pixel, and an unchanged big case is shrunk', () => {
  const fit = panelFit(3);
  expect(16 + 3 * (fit.w + 16)).toBeLessThanOrEqual(PICTURE_SIZE.w);
  expect(16 + 2 * (50 + fit.h + 16)).toBeLessThanOrEqual(PICTURE_SIZE.h);
  const p = cutPlan({ width: 2600, height: 1800, focus: { x0: 100, y0: 100, x1: 1500, y1: 1700 } });
  expect([p.w, p.h, p.scale, p.part]).toEqual([fit.w, fit.h, 1, true]);
  expect(p.x >= 100 - 24 && p.x + p.w <= 1500 + 24 && p.y >= 100 - 24 && p.y + p.h <= 1700 + 24).toBe(true);
  const whole = cutPlan({ width: 2600, height: 1800 });
  expect(whole.scale).toBe(1 / 5);
  expect(whole.w * whole.scale).toBeLessThanOrEqual(fit.w);
});

test('a big case that changed almost everywhere is cut to where it changed most', () => {
  const [width, height] = [900, 585];
  const weight = new Uint8Array(width * height).fill(1);
  for (let y = 400; y < 420; y++) {
    weight.fill(200, y * width + 700, y * width + 720);
  }
  const p = cutPlan({ width, height, focus: { x0: 0, y0: 0, x1: width, y1: height }, weight });
  expect([p.w, p.h, p.most]).toEqual([320, 220, true]);
  expect(p.x <= 700 && p.x + p.w >= 720 && p.y <= 400 && p.y + p.h >= 420).toBe(true);
});

/** A white png with one blue square. */
function square(x: number) {
  const png = new PNG({ width: 40, height: 30 });
  png.data.fill(255);
  for (let y = 10; y < 20; y++) {
    for (let i = x; i < x + 10; i++) {
      png.data.set([40, 90, 160, 255], (y * 40 + i) * 4);
    }
  }
  return PNG.sync.write(png);
}

test('the picture puts canvas, main and the pull request over where each differs from canvas', async () => {
  const pic = await makePicture({
    canvas: square(10),
    main: square(14),
    mainCanvas: square(10),
    pr: square(10),
    names: { main: 'main', pr: 'pr' },
  });
  expect(pic.refMoved).toBe(false);
  expect(pic.off).toEqual({ main: 80, pr: 0 });
  expect(pixelsOff(square(10), square(14))).toBe(80);
  expect(pic.changed).toBe(80);
  // enlarged four times, and three cells wide of the narrowest cell
  expect(pic.plan.scale).toBe(4);
  const out = PNG.sync.read(Buffer.from(pic.png));
  expect([out.width, out.height]).toEqual([16 + 3 * (240 + 16), 16 + 2 * (50 + 120 + 16)]);
});

test('the threshold decides what counts as off', async () => {
  const pic = await makePicture({
    canvas: square(10),
    main: square(14),
    mainCanvas: square(10),
    pr: square(11),
    threshold: 250,
  });
  // white against the blue is 215 levels on the red channel
  expect(pic.off).toEqual({ main: 0, pr: 0 });
  expect(pic.blocks).toBeNull();
});

test('quad marks blocks of two scene pixels the way the worst block measure compares them', async () => {
  const pic = await makePicture({
    canvas: square(10),
    main: square(14),
    mainCanvas: square(10),
    pr: square(11),
    threshold: 100,
    quad: true,
  });
  expect(pic.off).toEqual({ main: 80, pr: 20 });
  // one pixel over leaves each block on the two edges half blue, so half the 215 levels
  expect(pic.blocks).toEqual({ main: { over: 20, worst: 215 }, pr: { over: 10, worst: 107.5 } });
  expect(RenderMeasures.deltas(PNG.sync.read(square(11)), PNG.sync.read(square(10)), 2).quad).toBe(107.5);
});

test('a png that claims to be huge is refused before it is decoded', () => {
  const huge = Buffer.from(square(10));
  huge.writeUInt32BE(12000, 16);
  huge.writeUInt32BE(12000, 20);
  const start = Date.now();
  expect(() => pixelsOff(huge, huge)).toThrow('12000 x 12000 is bigger than any case');
  expect(Date.now() - start).toBeLessThan(1000);
  expect(() => pixelsOff(Buffer.from('not a png at all, just text'), square(10))).toThrow('not a png');
});

test('an interlaced png is refused, since pngjs does not bound how far it inflates one', () => {
  const interlaced = Buffer.from(square(10));
  interlaced[28] = 1;
  expect(() => pixelsOff(interlaced, square(10))).toThrow('an interlaced png');
});

test('a tall case is cut to fit, not only a wide one', () => {
  const fit = panelFit(3);
  const p = cutPlan({ width: 1000, height: 16000, focus: { x0: 400, y0: 0, x1: 500, y1: 16000 } });
  expect([p.h, p.scale, p.part]).toEqual([fit.h, 1, true]);
  expect(p.y).toBe(8000 - Math.ceil(fit.h / 2));
  const whole = cutPlan({ width: 1000, height: 16000 });
  expect(whole.h * whole.scale).toBeLessThanOrEqual(fit.h);
});

/** A white png with a blue box from x0, y0 to x1, y1. */
function box(width: number, height: number, [x0, y0, x1, y1]: number[]) {
  const png = new PNG({ width, height });
  png.data.fill(255);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      png.data.set([40, 90, 160, 255], (y * width + x) * 4);
    }
  }
  return PNG.sync.write(png);
}

test('a big change at dpr 2 still gives a picture within full HD', async () => {
  const canvas = box(1800, 1200, [100, 100, 1000, 700]);
  const pic = await makePicture({
    canvas,
    main: canvas,
    mainCanvas: canvas,
    pr: box(1800, 1200, [104, 104, 1004, 704]),
    dpr: 2,
  });
  expect([pic.plan.part, pic.plan.scale]).toEqual([true, 1]);
  const out = PNG.sync.read(Buffer.from(pic.png));
  expect(out.width).toBeLessThanOrEqual(PICTURE_SIZE.w);
  expect(out.height).toBeLessThanOrEqual(PICTURE_SIZE.h);
});
