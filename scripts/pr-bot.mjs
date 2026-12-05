/**
 * The bot that shows on a pull request what it changed in the renders. It is
 * run by pr-renders.yml once CI is done and by pr-pictures.yml on a comment:
 *
 *   node scripts/pr-bot.mjs comment [--out <dir>] [--pr 68] [--run <id>] [--images <dir>]
 *   node scripts/pr-bot.mjs picture [--out <dir>] [--pr 68 --body "/picture stroke-joins"] [--images <dir>] [--main-images <dir>]
 *   node scripts/pr-bot.mjs post --from <dir> [--pr 68] [--dry-run]
 *
 * `comment` and `picture` only read: the pull request's CI images, main's runs
 * in the gallery and the comments on the pull request. They leave what to post
 * in --out, as reply.json and picture.png. `post` is the only part that writes
 * to GitHub, and it runs in a job of its own that never opens the images, since
 * those come out of the pull request's code. It takes the pull request from the
 * event rather than from reply.json for the same reason.
 *
 * In a workflow the pull request and the comment come from the event. By hand,
 * --pr and --body stand in for them, --images and --main-images read unzipped
 * render-images artifacts instead of downloading them, and --dry-run prints
 * what `post` would do. The token is GH_TOKEN or GITHUB_TOKEN, and artifacts
 * download with gh, which reads GH_TOKEN as well.
 */
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BOT_LOGIN,
  COMMENT_MARK,
  GALLERY,
  LIMIT_MARK,
  PICTURE_MARK,
  PICTURES_PER_DAY,
  RUNS,
  caseLabel,
  cleanCases,
  commentBody,
  compareRuns,
  findCase,
  hashOf,
  isName,
  limitBody,
  mainNote,
  nearCases,
  parsePicture,
  pictureBudget,
  pictureCommand,
  readRunDir,
} from './pr-renders.mjs';

const args = process.argv.slice(2);
const command = args[0];
const arg = name => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? null : args[i + 1];
};
const dryRun = args.includes('--dry-run');

const REPO = process.env.GITHUB_REPOSITORY ?? 'vega/vega-webgpu';
const API = process.env.GITHUB_API_URL ?? 'https://api.github.com';
const SERVER = process.env.GITHUB_SERVER_URL ?? 'https://github.com';
const TOKEN = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
/** The workflow whose images are compared. */
const CI = 'ci.yml';
/**
 * Where the pictures live. A comment needs a url for an image, and a branch
 * that only the bot writes keeps them out of main and out of the pages deploy,
 * which replaces the whole site each time.
 */
const BRANCH = 'pr-pictures';

const event =
  process.env.GITHUB_EVENT_PATH && existsSync(process.env.GITHUB_EVENT_PATH)
    ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
    : {};
const eventName = process.env.GITHUB_EVENT_NAME ?? null;

const short = sha => (sha ? sha.slice(0, 7) : '?');
const log = (...parts) => console.error(...parts);

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path.startsWith('https://') ? path : `${API}/repos/${REPO}${path}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const err = new Error(`${method} ${path}: ${res.status} ${(await res.text()).slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

/** Every page of a list, for the endpoints that return a bare array. */
async function all(path) {
  const items = [];
  for (let page = 1; page < 50; page++) {
    const got = await api(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    items.push(...got);
    if (got.length < 100) {
      break;
    }
  }
  return items;
}

/** The pages deploy caches for ten minutes, so the index is asked for fresh. */
async function getJson(url) {
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${url}?t=${Date.now()}`);
      if (res.ok) {
        return await res.json();
      }
      last = new Error(`${res.status} for ${url}`);
    } catch (err) {
      last = err;
    }
    await delay(1500 * (attempt + 1));
  }
  throw last;
}

const workDir = () => {
  const base = process.env.RUNNER_TEMP ?? tmpdir();
  return mkdtempSync(join(base, 'pr-bot-'));
};

/* ------------------------------------------------------------- the runs */

/** The newest CI run of a pull request's head commit. */
async function prCiRun(head) {
  const got = await api(`/actions/workflows/${CI}/runs?head_sha=${head}&event=pull_request&per_page=5`);
  return got.workflow_runs[0] ?? null;
}

/** The images artifact of a run, while it is kept. */
async function artifact(runId, dpr) {
  const name = `render-images-dpr${dpr}`;
  const got = await api(`/actions/runs/${runId}/artifacts?name=${name}`);
  const a = got.artifacts.find(x => !x.expired);
  return a ? { id: a.id, name, runId, url: `${SERVER}/${REPO}/actions/runs/${runId}/artifacts/${a.id}` } : null;
}

/** Unzips an artifact into a fresh folder and reads the run in it. */
function download(a) {
  const dir = join(workDir(), a.name);
  mkdirSync(dir, { recursive: true });
  execFileSync('gh', ['run', 'download', String(a.runId), '--repo', REPO, '--name', a.name, '--dir', dir], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  return readRunDir(dir);
}

/**
 * The main commit the pull request was tested on. CI runs a pull request
 * merged into main as it was then, and records that merge commit, so its first
 * parent is the main to compare with, which is newer than the merge base once
 * main moved on. The manifest comes from the pull request's code, so the merge
 * commit only counts when GitHub says its second parent is the head.
 */
async function baseOf(recorded, head) {
  if (recorded) {
    try {
      const commit = await api(`/commits/${recorded}`);
      if (commit.parents.length === 2 && commit.parents[1].sha === head) {
        return commit.parents[0].sha;
      }
    } catch (err) {
      log(`  Could not read ${short(recorded)}: ${err.message}`);
    }
  }
  const repo = await api('');
  const cmp = await api(`/compare/${repo.default_branch}...${head}`);
  return cmp.merge_base_commit.sha;
}

/** A run the pages deploy keeps, with its pngs fetched by hash as they are needed. */
async function pagesRun(entry) {
  const manifest = await getJson(`${RUNS}${entry.id}.json`);
  const images = {};
  for (const [name, hash] of Object.entries(manifest.images ?? {})) {
    if (isName(name) && /^[0-9a-f]{16}$/.test(hash)) {
      images[name] = hash;
    }
  }
  return {
    sha: entry.sha,
    cases: cleanCases(manifest),
    images,
    url: `${GALLERY}?run=${entry.id}`,
    pngUrl: name => (images[name] ? `${RUNS}png/${images[name]}.png` : null),
    // a png fetch fails now and then on its own, so each gets a second try
    png: async name => {
      let last;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await fetch(`${RUNS}png/${images[name]}.png`);
          if (res.ok) {
            return Buffer.from(await res.arrayBuffer());
          }
          last = new Error(`${res.status} for ${name} of ${entry.id}`);
        } catch (err) {
          last = err;
        }
        await delay(1000 * (attempt + 1));
      }
      throw last;
    },
  };
}

/**
 * Main's run at `base`: the gallery's, then the images of main's own CI run
 * there, which are kept for 14 days and are the only main run at dpr 2. At dpr
 * 1 the newest run in the gallery stands in when neither has it. `from` says
 * which one it was.
 */
async function mainRun(base, dpr) {
  if (arg('main-images')) {
    const run = readRunDir(resolve(arg('main-images')));
    return run && { ...run, sha: run.sha ?? base, from: 'pages', wanted: base, url: null };
  }
  const index = dpr === 1 ? await getJson(`${RUNS}index.json`) : null;
  const hit = index?.runs.find(r => r.sha === base);
  if (hit) {
    return { ...(await pagesRun(hit)), from: 'pages', wanted: base };
  }
  const got = await api(`/actions/workflows/${CI}/runs?head_sha=${base}&event=push&branch=main&per_page=5`);
  const ci = got.workflow_runs.find(r => r.status === 'completed');
  const a = ci && (await artifact(ci.id, dpr));
  const run = a && download(a);
  if (run) {
    return { ...run, sha: base, from: 'ci', wanted: base, url: ci.html_url, artifact: a };
  }
  if (index?.runs[0]) {
    return { ...(await pagesRun(index.runs[0])), from: 'newest', wanted: base };
  }
  return null;
}

/* ---------------------------------------------------------- the targets */

/** An open pull request by its head commit, for a fork's, which workflow_run does not name. */
async function prByHead(head) {
  const open = await all('/pulls?state=open');
  return open.find(p => p.head.sha === head)?.number ?? null;
}

/**
 * The pull request this is about, the head commit the run was for and the
 * command comment, from the event when there is one.
 */
async function target() {
  if (eventName === 'workflow_run') {
    const run = event.workflow_run;
    return {
      pr: run.pull_requests?.[0]?.number ?? (await prByHead(run.head_sha)),
      head: run.head_sha,
      runId: run.id,
    };
  }
  if (eventName === 'issue_comment') {
    return { pr: event.issue.number, comment: event.comment };
  }
  const pr = Number(arg('pr'));
  if (!pr) {
    throw new Error('Without an event, --pr names the pull request.');
  }
  return {
    pr,
    runId: arg('run') ? Number(arg('run')) : null,
    comment: { body: arg('body') ?? '', user: { login: 'local', type: 'User' } },
  };
}

/** The bot's comments of the last day, which is all the daily limit reads. */
async function recentComments(pr) {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  return all(`/issues/${pr}/comments?since=${since}`);
}

/* ------------------------------------------------------------- the build */

/** Leaves the reply for `post`, and tells the workflow there is one. */
function leave(reply, picture = null) {
  const out = resolve(arg('out') ?? 'reply');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'reply.json'), `${JSON.stringify({ ...reply, picture: !!picture }, null, 2)}\n`);
  if (picture) {
    writeFileSync(join(out, 'picture.png'), picture);
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, 'reply=true\n');
  }
  log(`\n  ${reply.kind} for #${reply.pr} left in ${out}\n`);
  console.log(reply.body);
}

async function comment() {
  const t = await target();
  if (!t.pr) {
    log(`  No open pull request has ${short(t.head)} as its head, so there is nothing to comment on.`);
    return;
  }
  let head = t.head;
  let runId = t.runId;
  if (!runId) {
    head = (await api(`/pulls/${t.pr}`)).head.sha;
    runId = (await prCiRun(head))?.id;
    if (!runId) {
      log(`  No CI run for ${short(head)} yet.`);
      return;
    }
  }
  const run = await api(`/actions/runs/${runId}`);
  head ??= run.head_sha;
  const [a1, a2] = await Promise.all([artifact(runId, 1), artifact(runId, 2)]);
  const info = { id: runId, url: run.html_url, head, images: { 1: a1?.url, 2: a2?.url } };
  const prRun = arg('images') ? readRunDir(resolve(arg('images'))) : a1 && download(a1);

  if (!prRun) {
    leave({ kind: 'comment', pr: t.pr, body: commentBody({ run: info, cmp: null }) });
    return;
  }
  const base = await baseOf(prRun.sha, head);
  const main = await mainRun(base, 1);
  if (!main) {
    log(`  The gallery has no runs to compare with.`);
    return;
  }
  const cmp = compareRuns(main, prRun);
  const px = await pixelsOffEach(cmp, main, prRun);
  leave({ kind: 'comment', pr: t.pr, body: commentBody({ run: info, main, cmp, prCases: prRun.cases, px }) });
}

/** Runs `fn` over `items`, `limit` at a time, since main's pngs come over the network one by one. */
async function eachLimited(items, limit, fn) {
  const queue = [...items];
  const worker = async () => {
    while (queue.length) {
      await fn(queue.shift());
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker));
}

/**
 * The pixels off canvas of each case the comment lists, on main and on the pull
 * request, by case file. A png that cannot be read leaves its count out.
 */
async function pixelsOffEach(cmp, main, prRun) {
  const { pixelsOff } = await import('./pr-picture.mjs');
  const off = async (run, file) => {
    try {
      return pixelsOff(await run.png(`${file}-canvas.png`), await run.png(`${file}-webgpu.png`));
    } catch (err) {
      log(`  No pixel count for ${file}: ${err.message}`);
      return null;
    }
  };
  const px = new Map();
  const rows = [...cmp.changed, ...cmp.canvasOnly];
  await eachLimited(rows, 8, async r => {
    px.set(r.after.file, { before: await off(main, r.after.file), after: await off(prRun, r.after.file) });
  });
  for (const c of cmp.added) {
    px.set(c.file, { before: null, after: await off(prRun, c.file) });
  }
  return px;
}

const USAGE =
  'A command looks like `/picture stroke-joins`, or `/picture stroke-joins dpr=2` for the finer grid. ' +
  '`threshold=10` marks only pixels more than 10 levels off, and `quad` compares blocks of 2 x 2 scene pixels, ' +
  'as the worst block measure does.';

async function picture() {
  const t = await target();
  const cmd = parsePicture(t.comment?.body);
  if (!cmd || t.comment.user?.type === 'Bot') {
    log('  No command in the comment.');
    return;
  }
  const budget = pictureBudget(await recentComments(t.pr), Date.now());
  if (!budget.allowed) {
    if (budget.notify) {
      leave({ kind: 'limit', pr: t.pr, body: limitBody() });
    } else {
      log('  Over the limit, and that was said already.');
    }
    return;
  }
  const reply = body => leave({ kind: 'reply', pr: t.pr, body });
  if (cmd.error) {
    reply(`${cmd.error} ${USAGE}`);
    return;
  }

  const asked = `> ${pictureCommand(cmd)}`;
  const head = (await api(`/pulls/${t.pr}`)).head.sha;
  const run = await prCiRun(head);
  if (!run || run.status !== 'completed') {
    reply(`${asked}\n\nCI has not finished for ${short(head)} yet. Ask again once it has.`);
    return;
  }
  const a = await artifact(run.id, cmd.dpr);
  const prRun = arg('images') ? readRunDir(resolve(arg('images'))) : a && download(a);
  if (!prRun) {
    reply(
      `${asked}\n\n[CI run ${run.id}](${run.html_url}) has no images at dpr ${cmd.dpr}. ` +
        'CI keeps them for 14 days, and a run that stopped before the render tests has none.',
    );
    return;
  }
  const c = findCase(prRun.cases, cmd.name);
  if (!c) {
    const near = nearCases(prRun.cases, cmd.name);
    reply(
      `${asked}\n\nThere is no case \`${cmd.name}\` in this run.` +
        (near.length ? ` Maybe ${near.map(n => `\`${n}\``).join(', ')}?` : ` ${USAGE}`),
    );
    return;
  }

  const base = await baseOf(prRun.sha, head);
  const main = await mainRun(base, cmd.dpr);
  const before = main?.cases.get(c.file) ?? null;
  const has = name => !!main?.images[name];
  const onMain = before && has(`${c.file}-webgpu.png`) && has(`${c.file}-canvas.png`);
  const { makePicture } = await import('./pr-picture.mjs');
  const pic = await makePicture({
    canvas: prRun.png(`${c.file}-canvas.png`),
    pr: prRun.png(`${c.file}-webgpu.png`),
    main: onMain ? await main.png(`${c.file}-webgpu.png`) : null,
    mainCanvas: onMain ? await main.png(`${c.file}-canvas.png`) : null,
    dpr: cmd.dpr,
    names: { main: main ? short(main.sha) : '', pr: short(head) },
    threshold: cmd.threshold,
    quad: cmd.quad,
  });

  const label = caseLabel(c, prRun.cases);
  const fixed = (v, d) => (v === null || v === undefined ? 'n/a' : v.toFixed(d));
  const move = (x, y, d) => (before ? `${fixed(x, d)} → ${fixed(y, d)}` : fixed(y, d));
  const lines = [
    `\`${label}\`, a ${c.kind}, at dpr ${cmd.dpr}: this PR at ${short(head)}` +
      (main ? ` against main at ${short(main.sha)}.` : '.'),
  ];
  if (main && main.from !== 'pages') {
    lines.push(mainNote(main, cmd.dpr));
  }
  if (!main) {
    lines.push(
      `There is no main run at dpr ${cmd.dpr} to compare with. The gallery records dpr 1 only, and the images of ` +
        `main's CI run at ${short(base)} are gone or were never there, so this is canvas and this PR only.`,
    );
  } else if (!onMain) {
    lines.push(`It is new in this PR, so main has no picture of it.`);
  }
  if (pic.refMoved) {
    lines.push('canvas moved in this PR, so main is measured against the canvas it had.');
  }
  const both = ({ main: m, pr }) => (m === null ? `${pr}` : `${m} → ${pr}`);
  const over = cmd.threshold;
  lines.push(
    `Against canvas${pic.off.main === null ? '' : ', main and then this PR'}: ${both(pic.off)} px off by more than ${over}, ` +
      (pic.blocks
        ? `${both({ main: pic.blocks.main?.over ?? null, pr: pic.blocks.pr.over })} blocks over ${over}, `
        : '') +
      `worst block ${move(before?.quad, c.quad, 1)}, mean ${move(before?.mean, c.mean, 2)}. ` +
      (pic.blocks
        ? `Red marks a block of 2 x 2 scene pixels whose average is more than ${over} levels off on a channel, ` +
          'the way the worst block measure compares, so a single antialiased edge pixel does not show.'
        : `Red marks a pixel off by more than ${over} levels on a channel.`),
  );
  const p = pic.plan;
  const sizeNote = [];
  if (p.cut) {
    sizeNote.push(
      `Cut to x ${p.x} to ${p.x + p.w} and y ${p.y} to ${p.y + p.h} of ${pic.size.width} x ${pic.size.height}, ` +
        (p.most ? 'where main and this PR differ most, since they differ almost everywhere.' : 'around what changed.'),
    );
  }
  if (p.scale > 1) {
    sizeNote.push(`Enlarged ${p.scale} times.`);
  } else if (p.scale < 1) {
    sizeNote.push(`Shown at 1/${Math.round(1 / p.scale)} size.`);
  }
  if (sizeNote.length) {
    lines.push(sizeNote.join(' '));
  }
  const links = ['[the picture at full size]({{picture}})'];
  const mainPng = name => (onMain ? (main.pngUrl?.(`${c.file}-${name}.png`) ?? null) : null);
  if (mainPng('webgpu') && mainPng('canvas')) {
    links.push(`main's [webgpu](${mainPng('webgpu')}) and [canvas](${mainPng('canvas')}) png in the gallery`);
  } else if (onMain && main.artifact) {
    links.push(
      `main's pngs in the [${main.artifact.name} artifact](${main.artifact.url}) of [its CI run](${main.url})`,
    );
  }
  links.push(
    `this PR's in the ${a ? `[${a.name} artifact](${a.url})` : 'images'} of [CI run ${run.id}](${run.html_url})`,
  );
  lines.push(`Links: ${links.join(', ')}.`);
  lines.push(`Picture ${budget.used + 1} of ${PICTURES_PER_DAY} on this PR in the last 24 hours.`);
  leave(
    {
      kind: 'reply',
      pr: t.pr,
      body: `${asked}\n\n![${label} at dpr ${cmd.dpr}: canvas, main and this PR]({{picture}})\n\n${lines.join('\n')}`,
    },
    pic.png,
  );
}

/* -------------------------------------------------------------- the post */

/** Creates the pictures branch with nothing but a note on it, the first time a picture is posted. */
async function ensureBranch() {
  try {
    await api(`/git/ref/heads/${BRANCH}`);
    return;
  } catch (err) {
    if (err.status !== 404) {
      throw err;
    }
  }
  const note =
    '# Pictures for pull requests\n\nThe pictures the render bot posts on pull requests, from `scripts/pr-bot.mjs`. ' +
    'Nothing here is built or merged. Old ones can go by resetting the branch, which breaks the images in the ' +
    'comments that showed them.\n';
  const blob = await api('/git/blobs', { method: 'POST', body: { content: note, encoding: 'utf-8' } });
  const tree = await api('/git/trees', {
    method: 'POST',
    body: { tree: [{ path: 'README.md', mode: '100644', type: 'blob', sha: blob.sha }] },
  });
  const commit = await api('/git/commits', {
    method: 'POST',
    body: { message: 'chore: start the branch for pull request pictures', tree: tree.sha, parents: [] },
  });
  try {
    await api('/git/refs', { method: 'POST', body: { ref: `refs/heads/${BRANCH}`, sha: commit.sha } });
  } catch (err) {
    // another picture created it in the meantime
    if (err.status !== 422) {
      throw err;
    }
  }
}

/** Puts a picture on the branch under the hash of its bytes, and returns its url. */
async function upload(pr, bytes) {
  const path = `${pr}/${hashOf(bytes)}.png`;
  const url = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/${path}`;
  if (dryRun) {
    log(`  Would put ${bytes.length} bytes at ${BRANCH}:${path}`);
    return url;
  }
  await ensureBranch();
  for (let attempt = 0; ; attempt++) {
    try {
      await api(`/contents/${path}`, {
        method: 'PUT',
        body: { message: `chore: picture for pull request ${pr}`, content: bytes.toString('base64'), branch: BRANCH },
      });
      return url;
    } catch (err) {
      // the same picture asked for twice, which is already there under its hash
      if (err.status === 422 && err.message.includes('sha')) {
        return url;
      }
      // two pictures at once move the branch under each other
      if (err.status !== 409 || attempt === 2) {
        throw err;
      }
      await delay(1000 * (attempt + 1));
    }
  }
}

async function send(pr, body, existing = null) {
  if (dryRun) {
    log(`\n  Would ${existing ? `edit comment ${existing}` : 'comment'} on #${pr}:\n`);
    console.log(body);
    return;
  }
  if (existing) {
    await api(`/issues/comments/${existing}`, { method: 'PATCH', body: { body } });
  } else {
    await api(`/issues/${pr}/comments`, { method: 'POST', body: { body } });
  }
  log(`  ${existing ? 'Edited the comment' : 'Commented'} on #${pr}.`);
}

/** A reply's own text, without the marks only `post` sets, and short enough for a comment. */
const plain = text =>
  String(text ?? '')
    .replaceAll(COMMENT_MARK, '')
    .replaceAll(PICTURE_MARK, '')
    .replaceAll(LIMIT_MARK, '')
    .slice(0, 60000);

async function post() {
  const dir = resolve(arg('from') ?? 'reply');
  const file = join(dir, 'reply.json');
  if (!existsSync(file)) {
    log('  Nothing to post.');
    return;
  }
  const reply = JSON.parse(readFileSync(file, 'utf8'));
  const t = await target();
  if (!t.pr) {
    log('  No pull request to post on.');
    return;
  }

  if (reply.kind === 'comment') {
    if (t.head && (await api(`/pulls/${t.pr}`)).head.sha !== t.head) {
      log(`  #${t.pr} has moved on from ${short(t.head)}, and the run for its new head comments instead.`);
      return;
    }
    const mine = (await all(`/issues/${t.pr}/comments`)).find(
      c => c.user?.login === BOT_LOGIN && c.body?.includes(COMMENT_MARK),
    );
    await send(t.pr, `${COMMENT_MARK}\n${plain(reply.body)}`, mine?.id ?? null);
    return;
  }

  if (reply.kind !== 'reply' && reply.kind !== 'limit') {
    throw new Error(`Do not know how to post a ${reply.kind}.`);
  }
  // counted again here, in case other commands were answered while this one was made
  const budget = pictureBudget(await recentComments(t.pr), Date.now());
  if (reply.kind === 'limit' || !budget.allowed) {
    if (budget.notify) {
      await send(t.pr, `${LIMIT_MARK}\n${limitBody()}`);
    }
    return;
  }
  let body = plain(reply.body);
  if (reply.picture) {
    const bytes = readFileSync(join(dir, 'picture.png'));
    if (!bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
      throw new Error('picture.png is not a png.');
    }
    body = body.replaceAll('{{picture}}', await upload(t.pr, bytes));
  }
  await send(t.pr, `${PICTURE_MARK}\n${body}`);
}

const commands = { comment, picture, post };
if (!commands[command]) {
  console.error(
    '\n  Usage: node scripts/pr-bot.mjs comment|picture|post [--out <dir>] [--from <dir>] [--pr <n>] [--dry-run]\n',
  );
  process.exit(1);
}
await commands[command]();
