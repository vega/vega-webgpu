/**
 * What a pull request changed in the renders, worked out from pngs that CI and
 * the pages deploy already wrote. The renderer draws the same bytes for the
 * same input, so a webgpu png whose hash differs from main's is a case the pull
 * request changed, and nothing has to be built twice to know it.
 *
 * Everything here is plain data in, plain data out, so the tests run it on
 * made-up runs. scripts/pr-bot.mjs does the fetching and the posting.
 *
 * A run is `{ cases: Map<file, case>, images: { [png name]: hash } }`, with
 * `images` holding the canvas and webgpu png of each case.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import '../test/measures.js';

const { failures } = globalThis.RenderMeasures;

/** The deployed gallery and the runs it keeps. */
export const GALLERY = 'https://vega.github.io/vega-webgpu/gallery/';
export const RUNS = 'https://vega.github.io/vega-webgpu/test/render/runs/';

/** Marks the bot's comment on a pull request, which it edits on every push. */
export const COMMENT_MARK = '<!-- render-changes -->';
/**
 * Marks each reply to a `/picture` command with the id of who asked, which is
 * what the daily limit counts. The id, since a login can be renamed.
 */
export const pictureMark = user => `<!-- render-picture user=${Number(user) || 0} -->`;
/** Marks the reply that says the limit is reached, so each person is told once. */
export const limitMark = user => `<!-- render-picture-limit user=${Number(user) || 0} -->`;
export const PICTURES_PER_DAY = 10;
/** The largest picture, which is full HD, so it shows whole on a usual screen. */
export const PICTURE_SIZE = { w: 1920, h: 1080 };
/** A pixel off by more than this on some channel counts as off, as on the pictures made by hand. */
export const THRESHOLD = 3;
/** Who posts with the workflow token. */
export const BOT_LOGIN = 'github-actions[bot]';

/**
 * The share of cases past which a change is not the renderer. A Playwright bump
 * brings a new Chromium, which redraws canvas and moves SwiftShader under webgpu,
 * and listing two hundred cases says nothing.
 */
const MOST = 0.5;
const MOST_MIN = 20;
/** Rows the comment lists before it folds the rest away. */
export const ROWS = 30;
/** The corpus has a few hundred cases, and a manifest from a pull request is not read past this. */
const MAX_CASES = 1000;
/** Pictures older than this go from the pictures branch on the next upload. */
export const KEEP_DAYS = 30;
/** All pictures on the pictures branch together stay within this, the oldest go first. */
export const BRANCH_BYTES = 500 * 1024 * 1024;
/** Who can push here asks without the daily limit. */
const TRUSTED = ['OWNER', 'MEMBER', 'COLLABORATOR'];

/** The same hash the pages deploy stores pngs under. */
export const hashOf = bytes => createHash('sha1').update(bytes).digest('hex').slice(0, 16);

/**
 * A case or png name as it may appear in a comment. The manifest of a pull
 * request run comes from that pull request's code, so anything else in it is
 * dropped rather than written into markdown or used as a path.
 */
const NAME = /^[\w.-]{1,100}$/;
export const isName = s => typeof s === 'string' && NAME.test(s);

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The cases of a manifest that are safe to show, with only the fields the gate and the comment read. */
export function cleanCases(manifest) {
  const cases = new Map();
  for (const c of Array.isArray(manifest?.cases) ? manifest.cases.slice(0, MAX_CASES) : []) {
    if (!c || !isName(c.name) || !isName(c.file) || (c.kind !== 'spec' && c.kind !== 'fixture')) {
      continue;
    }
    const budgets = {};
    for (const k of ['diff', 'tile', 'mean', 'bias', 'flat', 'quad']) {
      if (c.budgets && k in c.budgets) {
        budgets[k] = num(c.budgets[k]);
      }
    }
    cases.set(c.file, {
      name: c.name,
      kind: c.kind,
      file: c.file,
      width: num(c.width),
      height: num(c.height),
      diff: num(c.diff),
      tile: num(c.tile),
      mean: num(c.mean),
      bias: num(c.bias),
      flat: num(c.flat),
      flatSample: num(c.flatSample) ?? 0,
      quad: num(c.quad),
      ink: num(c.ink),
      skip: c.skip ? true : undefined,
      budgets,
    });
  }
  return cases;
}

/** A run that CI left on disk, as a pull request's render-images artifact unzips. */
export function readRunDir(dir) {
  const file = join(dir, 'index.json');
  if (!existsSync(file)) {
    return null;
  }
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  const cases = cleanCases(manifest);
  const images = {};
  for (const c of cases.values()) {
    for (const kind of ['canvas', 'webgpu']) {
      const name = `${c.file}-${kind}.png`;
      const path = join(dir, name);
      if (existsSync(path)) {
        images[name] = hashOf(readFileSync(path));
      }
    }
  }
  const sha =
    typeof manifest.run?.sha === 'string' && /^[0-9a-f]{40}$/.test(manifest.run.sha) ? manifest.run.sha : null;
  const dpr = num(manifest.settings?.dpr) ?? 1;
  return { sha, dpr, cases, images, png: name => readFileSync(join(dir, name)) };
}

/**
 * How far the worst block and the mean have to move before a case counts as
 * closer to canvas or further from it. A few edge pixels move them by less, and
 * a vega bump moves dozens of cases by that much, all of them noise.
 */
const MOVE = { quad: 1, mean: 0.05 };

/**
 * How a case moved against canvas between main and the pull request, on the
 * two measures every case is gated on.
 */
export function verdict(before, after) {
  const dq = (after.quad ?? NaN) - (before.quad ?? NaN);
  const dm = (after.mean ?? NaN) - (before.mean ?? NaN);
  const better = dq <= -MOVE.quad || dm <= -MOVE.mean;
  const worse = dq >= MOVE.quad || dm >= MOVE.mean;
  if (better && !worse) {
    return 'closer';
  }
  if (worse && !better) {
    return 'further';
  }
  return better ? 'mixed' : 'same';
}

/** Which cases changed between main's run and the pull request's run. */
export function compareRuns(main, pr) {
  const changed = [];
  const canvasOnly = [];
  const added = [];
  let common = 0;
  let canvasMoved = 0;
  for (const c of pr.cases.values()) {
    const m = main.cases.get(c.file);
    if (!m) {
      added.push(c);
      continue;
    }
    common++;
    const webgpu = pr.images[`${c.file}-webgpu.png`] !== main.images[`${c.file}-webgpu.png`];
    const canvas = pr.images[`${c.file}-canvas.png`] !== main.images[`${c.file}-canvas.png`];
    if (canvas) {
      canvasMoved++;
    }
    const row = { before: m, after: c, canvasMoved: canvas, verdict: verdict(m, c), failed: failures(c).length > 0 };
    if (webgpu) {
      changed.push(row);
    } else if (canvas) {
      canvasOnly.push(row);
    }
  }
  const removed = [...main.cases.values()].filter(c => !pr.cases.has(c.file));
  const order = { further: 0, mixed: 1, same: 2, closer: 3 };
  changed.sort(
    (a, b) =>
      Number(b.failed) - Number(a.failed) ||
      order[a.verdict] - order[b.verdict] ||
      a.after.name.localeCompare(b.after.name),
  );
  return {
    changed,
    canvasOnly,
    added,
    removed,
    common,
    canvasMoved,
    most: common >= MOST_MIN && changed.length > common * MOST,
  };
}

/**
 * Whether a comparison found nothing to show: no case drew differently in
 * webgpu or in canvas, and none is new or gone. Such a comment only updates
 * one an earlier push left, so it never shows old numbers, and is not posted
 * on its own. The title of a pull request does not say this, a dependency
 * bump can move canvas.
 */
export function nothingDiffers(cmp) {
  return !cmp.changed.length && !cmp.canvasOnly.length && !cmp.added.length && !cmp.removed.length;
}

/** The name a command takes for a case: its name, or its file where a spec and a fixture share the name. */
export function caseLabel(c, cases) {
  let shared = 0;
  for (const o of cases.values()) {
    if (o.name === c.name) {
      shared++;
    }
  }
  return shared > 1 ? c.file : c.name;
}

/** The case a command names, by file first and then by name, preferring the spec when both share it. */
export function findCase(cases, name) {
  if (cases.has(name)) {
    return cases.get(name);
  }
  const named = [...cases.values()].filter(c => c.name === name);
  return named.find(c => c.kind === 'spec') ?? named[0] ?? null;
}

/** Up to five cases whose name contains what was asked for, for a reply to a name that is not there. */
export function nearCases(cases, name) {
  const q = name.toLowerCase();
  const parts = q.split(/[-_.]/).filter(p => p.length > 2);
  const score = c => (c.file.includes(q) ? 10 : 0) + parts.filter(p => c.file.includes(p)).length;
  return [...cases.values()]
    .map(c => ({ c, s: score(c) }))
    .filter(x => x.s > 0)
    .sort((a, b) => b.s - a.s || a.c.file.localeCompare(b.c.file))
    .slice(0, 5)
    .map(x => caseLabel(x.c, cases));
}

const fixed = (v, d) => (v === null || v === undefined ? 'n/a' : v.toFixed(d));
const pct = v => (v === null || v === undefined ? 'n/a' : `${(v * 100).toFixed(3)}%`);
const move = (a, b, f) => (f(a) === f(b) ? f(b) : `${f(a)} → ${f(b)}`);
const short = sha => (sha ? sha.slice(0, 7) : '?');

const count = v => (v === null || v === undefined ? 'n/a' : String(v));

/** A table row, with `p` the pixels off canvas on main and on the pull request. */
function row(r, cases, p) {
  const { before: m, after: c } = r;
  const notes = [r.verdict === 'same' ? 'about the same' : r.verdict];
  if (r.canvasMoved) {
    notes.push('canvas moved');
  }
  if (r.failed) {
    notes.push('**over budget**');
  }
  return (
    `| \`${caseLabel(c, cases)}\` | ${move(p?.before, p?.after, count)} | ${move(m.quad, c.quad, v => fixed(v, 1))} | ` +
    `${move(m.mean, c.mean, v => fixed(v, 2))} | ${move(m.diff, c.diff, pct)} | ${notes.join(', ')} |`
  );
}

const TABLE = ['| case | px off | worst block | mean | differing | |', '| --- | ---: | ---: | ---: | ---: | --- |'];

/** Rows behind a summary line, which keeps the long lists of a dependency bump out of the way. */
function folded(summary, rows, line) {
  if (!rows.length) {
    return [];
  }
  return [`<details><summary>${summary}</summary>`, '', ...TABLE, ...rows.map(line), '', '</details>', ''];
}

/**
 * Where main's run came from, in a sentence, when it is not simply the gallery's
 * run of the commit the pull request was tested on.
 */
export function mainNote(main, dpr = 1) {
  if (main.from === 'ci') {
    return (
      (dpr === 1
        ? `The gallery does not keep main at ${short(main.wanted)} any more, so main comes from [its CI run](${main.url}), `
        : `The gallery records dpr 1 only, so main comes from [its CI run](${main.url}) at ${short(main.wanted)}, `) +
      'which keeps its images for 14 days.'
    );
  }
  if (main.from === 'newest') {
    return (
      `The gallery does not keep main at ${short(main.wanted)}, so this compares with the newest run it has, ${short(main.sha)}. ` +
      'A case that main changed in between shows up here as well.'
    );
  }
  return '';
}

/**
 * The comment the bot keeps on a pull request, without its mark.
 *
 * `run` is the pull request's CI run: `{ id, url, head, images: { 1: url, 2: url } }`.
 * `main` is `{ sha, from: 'pages' | 'ci' | 'newest', wanted, url }`, and
 * `cmp` comes from compareRuns, or is null when the run left no images.
 * `px` maps a case file to `{ before, after }`, the pixels off canvas on main
 * and on the pull request, counted as the pictures count them.
 */
export function commentBody({ run, main, cmp, prCases, px = new Map() }) {
  const line = r => row(r, prCases, px.get(r.after.file));
  const links = [run.images?.[1] && `[dpr 1](${run.images[1]})`, run.images?.[2] && `[dpr 2](${run.images[2]})`].filter(
    Boolean,
  );
  const out = ['### Renders compared with main', ''];

  if (!cmp) {
    out.push(
      `[CI run ${run.id}](${run.url}) for ${short(run.head)} left no render images, so there is nothing to compare yet. ` +
        'This comment is updated when the next run is done.',
    );
    return out.join('\n');
  }

  out.push(
    [
      `This PR at ${short(run.head)} against main at ${short(main.sha)}, at dpr 1, which is the one the gallery records.`,
      mainNote(main),
    ]
      .filter(Boolean)
      .join(' '),
    '',
  );

  const { changed, canvasOnly, added, removed } = cmp;
  const counts = [];
  counts.push(
    changed.length
      ? `**${changed.length} of ${cmp.common} cases look different in webgpu than on main.**`
      : `No case looks different in webgpu than on main, out of ${cmp.common}.`,
  );
  if (added.length) {
    counts.push(`${added.length} ${added.length === 1 ? 'case is' : 'cases are'} new.`);
  }
  if (removed.length) {
    counts.push(`${removed.length} ${removed.length === 1 ? 'case is' : 'cases are'} gone.`);
  }
  out.push(counts.join(' '), '');

  if (cmp.canvasMoved) {
    out.push(
      `canvas changed in ${cmp.canvasMoved} ${cmp.canvasMoved === 1 ? 'case' : 'cases'}, so the reference moved there, ` +
        'as with a vega bump. Their numbers before and after compare against different canvas pictures.',
      '',
    );
  }

  if (changed.length || canvasOnly.length) {
    out.push(
      'px off counts the pixels more than 3 levels away from canvas on some channel, as the pictures do. ' +
        'The other numbers are the measures the tests gate on.',
      '',
    );
  }

  const moved = changed.filter(r => r.verdict !== 'same' || r.failed);
  const same = changed.filter(r => r.verdict === 'same' && !r.failed);
  if (cmp.most) {
    const by = v => changed.filter(r => r.verdict === v).length;
    out.push(
      'That is most of the corpus, which usually means the browser changed under both renderers, as with a Playwright ' +
        `bump, rather than the renderer. So the cases are not all listed: ${by('closer')} got closer to canvas, ` +
        `${by('further')} further away, ${by('mixed')} mixed and ${by('same')} stayed about the same. The ones that got further:`,
      '',
    );
    const worst = changed.filter(r => r.verdict === 'further' || r.failed).slice(0, 10);
    out.push(...(worst.length ? [...TABLE, ...worst.map(line)] : ['None.']), '');
  } else {
    if (moved.length) {
      out.push(...TABLE, ...moved.slice(0, ROWS).map(line), '');
    }
    out.push(...folded(`${moved.length - ROWS} more`, moved.slice(ROWS), line));
    out.push(
      ...folded(
        `${moved.length ? `${same.length} more` : same.length} with about the same numbers against canvas`,
        same,
        line,
      ),
    );
  }

  if (added.length) {
    const list = added
      .slice(0, ROWS)
      .map(
        c =>
          `\`${caseLabel(c, prCases)}\` (${count(px.get(c.file)?.after)} px off, worst block ${fixed(c.quad, 1)}, ` +
          `mean ${fixed(c.mean, 2)})`,
      );
    out.push(`New: ${list.join(', ')}${added.length > ROWS ? ` and ${added.length - ROWS} more` : ''}.`, '');
  }
  if (removed.length) {
    const list = removed.slice(0, ROWS).map(c => `\`${c.name}\``);
    out.push(`Gone: ${list.join(', ')}${removed.length > ROWS ? ` and ${removed.length - ROWS} more` : ''}.`, '');
  }
  if (!cmp.most) {
    out.push(...folded(`canvas changed and webgpu did not, ${canvasOnly.length}`, canvasOnly, line));
  }

  const example = (moved[0] ?? changed[0])?.after ?? added[0];
  const name = example ? caseLabel(example, prCases) : '<case>';
  out.push(
    'To see a case next to canvas and main, with where each differs from canvas, comment a line like one of these:',
    '',
    '```text',
    `/picture ${name}`,
    '```',
    '',
    '```text',
    `/picture ${name} dpr=2`,
    '```',
    '',
    `Red marks a pixel more than ${THRESHOLD} levels off canvas. \`threshold=10\` marks only the ones more than 10 ` +
      'off, and `quad` compares blocks of 2 x 2 scene pixels, as the worst block measure does, so single edge ' +
      'pixels drop out. ' +
      `Anyone can ask, up to ${PICTURES_PER_DAY} pictures a day, over all PRs.`,
    '',
    [
      `The images of [CI run ${run.id}](${run.url})${links.length ? `: ${links.join(', ')}` : ''}.`,
      main.from === 'ci' ? '' : `Main is in the [gallery](${GALLERY}?run=${short(main.sha)}).`,
      'This comment is updated on every push.',
    ]
      .filter(Boolean)
      .join(' '),
  );
  return out.join('\n');
}

/**
 * The command in a comment, from the first line that starts with `/picture`.
 * `null` when there is none, `{ error }` when it does not read, and
 * `{ name, dpr, threshold, quad }` otherwise.
 */
export function parsePicture(body) {
  const line = String(body ?? '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .find(l => /^\/picture(\s|$)/.test(l));
  if (line === undefined) {
    return null;
  }
  let name = null;
  let dpr = 1;
  let threshold = THRESHOLD;
  let quad = false;
  for (const word of line.split(/\s+/).slice(1)) {
    const d = /^dpr=(\d+)$/.exec(word);
    const t = /^threshold=(.*)$/.exec(word);
    if (d) {
      dpr = Number(d[1]);
      if (dpr !== 1 && dpr !== 2) {
        return { error: 'CI renders at dpr 1 and 2 only.' };
      }
    } else if (t) {
      threshold = /^\d{1,3}$/.test(t[1]) ? Number(t[1]) : NaN;
      if (!(threshold <= 254)) {
        return { error: 'A threshold is a whole number of levels from 0 to 254.' };
      }
    } else if (word === 'quad') {
      quad = true;
    } else if (!name && isName(word)) {
      name = word;
    } else {
      return { error: `I do not know what \`${isName(word) ? word : '…'}\` means here.` };
    }
  }
  return name ? { name, dpr, threshold, quad } : { error: 'It needs the name of a case.' };
}

/** The command as it would be typed, with only the options that differ from the defaults. */
export function pictureCommand(cmd) {
  return [
    `/picture ${cmd.name}`,
    cmd.dpr === 2 ? 'dpr=2' : '',
    cmd.threshold !== THRESHOLD ? `threshold=${cmd.threshold}` : '',
    cmd.quad ? 'quad' : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * Whether a comment comes from someone who can push here. They ask without the
 * limit, and their replies go without the mark it counts.
 */
export function trusted(comment) {
  return TRUSTED.includes(comment?.author_association);
}

/** Where a picture goes on the pictures branch. The day is in it, so old ones can be dropped by name. */
export function picturePath(pr, bytes, now = Date.now()) {
  return `${pr}/${new Date(now).toISOString().slice(0, 10)}-${hashOf(bytes)}.png`;
}

/** Whether a file on the pictures branch stays there, which is a picture of the last KEEP_DAYS days. */
export function pictureKept(path, now = Date.now()) {
  const m = /^\d+\/(\d{4}-\d{2}-\d{2})-[0-9a-f]{16}\.png$/.exec(path);
  return !!m && m[1] >= new Date(now - KEEP_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * The pictures that stay on the pictures branch next to a new one of `size`
 * bytes: those of the last KEEP_DAYS days, newest first, as long as all of
 * them together stay within BRANCH_BYTES. `files` are tree entries with path
 * and size, as the recursive tree listing gives them.
 */
export function keptPictures(files, size, now = Date.now()) {
  const day = f => f.path.slice(f.path.indexOf('/') + 1, f.path.indexOf('/') + 11);
  const newest = files
    .filter(f => pictureKept(f.path, now))
    .sort((a, b) => day(b).localeCompare(day(a)) || a.path.localeCompare(b.path));
  const kept = [];
  let total = size;
  for (const f of newest) {
    total += f.size ?? 0;
    if (total > BRANCH_BYTES) {
      break;
    }
    kept.push(f);
  }
  return kept;
}

/**
 * Text for a code span in a comment, as one line of printable ascii without
 * backticks. An error can quote the pull request's png, and a backtick or an
 * empty line in it would end the span and let the rest mention someone.
 */
export function codeText(text) {
  return String(text ?? '')
    .replace(/[^!-_a-~]+/g, ' ')
    .trim()
    .slice(0, 200);
}

/**
 * How many pictures `user` has left today, from the bot's own replies over the
 * last 24 hours, so nothing has to be stored anywhere. It counts over all pull
 * requests, or a second pull request would be ten more. Every reply to a
 * command counts, the ones that could not be made too, so a run of bad
 * commands is limited as well. `notify` is whether the reply that says so is
 * still due.
 *
 * `comments` are the issue comments of the repository as the API lists them.
 */
export function pictureBudget(comments, user, now = Date.now()) {
  const day = 24 * 60 * 60 * 1000;
  const recent = comments.filter(
    c => c?.user?.login === BOT_LOGIN && typeof c.body === 'string' && now - Date.parse(c.created_at) < day,
  );
  const used = recent.filter(c => c.body.includes(pictureMark(user))).length;
  const told = recent.some(c => c.body.includes(limitMark(user)));
  return {
    used,
    left: Math.max(0, PICTURES_PER_DAY - used),
    allowed: used < PICTURES_PER_DAY,
    notify: used >= PICTURES_PER_DAY && !told,
  };
}

/** The reply once the limit is reached, without its mark. */
export function limitBody() {
  return (
    `That is ${PICTURES_PER_DAY} pictures for you in the last 24 hours, over all PRs, which is the limit, ` +
    'so I stop here for now. Replies to commands that did not work count too. ' +
    'Ask again tomorrow, or take the images from the CI run. ' +
    'Who can push here is not limited.'
  );
}
