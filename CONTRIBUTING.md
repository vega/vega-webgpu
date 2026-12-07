# Contributing

vega-webgpu draws vega's scenegraph with WebGPU, and vega's canvas renderer is the reference for every pixel. Most of the work here is finding where the two differ and making this side match.

This file is how to set up, where things are, the principles and the code style, and what a pull request needs. What the render suite measures is in [test/render/README.md](test/render/README.md), and releasing is in [Release.md](Release.md). Agents start at [AGENTS.md](AGENTS.md), and everything here applies to them too.

Like every Vega project, this one follows the Vega organization's [code of conduct](https://github.com/vega/.github/blob/main/CODE_OF_CONDUCT.md) and [governance](https://github.com/vega/.github/blob/main/project-docs/GOVERNANCE.md).

## Setup

```bash
npm install
npx playwright install chromium --no-shell   # once
npm run build
```

- The Node versions are `engines` in `package.json`. CI runs the ones in `.github/workflows/ci.yml`.
- `npm install` also sets up a pre-commit hook. It runs `eslint --fix` and prettier on the files you staged.
- The render suite needs full Chromium, not Playwright's headless shell, which has no WebGPU. That is what `--no-shell` is for.
- If Playwright's Chromium does not start on your machine, set `PLAYWRIGHT_BROWSER_PATH` or `CHROME_PATH` to any Chromium based browser. Outside CI, `playwright.config.ts` also looks for an installed Chrome, Edge, Brave or Chromium by itself.

Easy to get wrong:

- **The suite tests the build, not `src/`.** The harness pages load `build/vega-webgpu-renderer.js`. After a change to `src/`, run `npm run build` again before `npm test`, or the suite runs the old code. `npm run dev` rebuilds on every save.
- **The build writes two tracked files.** It regenerates `test/specs-valid.json` from `test/specs-valid/` and `site/vega-enums.js` from the installed vega's schema. Commit them when they change.
- **Port 8123.** The suite serves the repo on 8123. Outside CI it reuses whatever already listens there, so a server left running from another checkout or worktree makes the suite test that checkout's build.

To look at a spec in the browser:

```bash
npm run dev     # rollup in watch mode
npm run serve   # the repo at http://localhost:5500
```

Then open `http://localhost:5500/test/?spec=bar&renderer=webgpu&version=dev` for any spec in `test/specs-valid`. `npm run gallery` opens the render gallery, which draws any case with both renderers side by side.

## Where things are

| Path | What is there |
| --- | --- |
| `index.ts` | The entry point. Registers `webgpu` with vega-scenegraph's `renderModule`. |
| `src/WebGPURenderer.ts` | The renderer vega calls: the device, the frame, the draw over the scenegraph, clip masks and render targets. |
| `src/marks/` | One module per vega mark type, listed in `src/marks/index.ts`. |
| `src/shaders/` | The WGSL shaders as TypeScript strings, listed by name in `src/shaders/index.ts`. |
| `src/path/` | svg paths and d3 shapes turned into triangles and polylines. |
| `src/util/` | Shared pieces: joins, dashes, colours, gradients, blending, buffers, the text atlas, the render queue. |
| `src/types/` | Types, and the declarations for the parts of vega-scenegraph we use, since it ships none. |
| `test/render/` | The Playwright suite. `scenes/` holds the fixtures, `scenes-hostile/` the robustness cases, `scenes.ts` and `specs.ts` the budgets, skips and exclusions. |
| `test/specs-valid/` | Real vega specs. The suite draws all of them, and the demo page `test/index.html` offers them. |
| `test/measures.js` | The measures a case is held to, shared by the suite, the demo page and the gallery. |
| `scripts/` | Build helpers, the release script and the PR bot. |
| `site/` | The project page. `site/releases.json` holds the release notes. |

Generated, so do not edit them by hand:

- `test/specs-valid.json` and `site/vega-enums.js`, by `npm run build`.
- The `*-variants.json` fixtures in `test/render/scenes`, by `npm run variants`. Change the matrix in `scripts/variant-scenes.mjs`, run it, then measure the budgets in `scenes.ts` again.
- `site/<version>/` and `site/versions.js`, by `npm run pages` and the release script.

## Principles

What the code is built around. A change that goes against one of these says why in the PR.

- **Canvas is the reference.** Draw what vega's canvas renderer draws, with its defaults. Where canvas itself is wrong, the fix belongs in vega: the case is skipped as `upstream` and the defect is not copied.
- **Use vega's code where it exists.** Paint order, bounds, picking and events, path parsing, curves, symbol shapes and text drawing come from vega-scenegraph. What it exports is imported, not copied, and typed in `src/types/vega-scenegraph.d.ts`.
- **Bad input does not break the frame.** An item a mark cannot draw is skipped with a warning. NaN, Infinity, zero sizes or a broken image do not throw, do not lose the device and do not smear across the frame. `robustness.spec.ts` holds that with the fixtures in `test/render/scenes-hostile`.
- **The frame is the hot path.** Code that runs for every item on every frame does not allocate what it can reuse, like the shared scratch array in `src/marks/util.ts`.

## Code style

eslint and prettier cover formatting and most of the TypeScript rules. This section is what they cannot check.

### Tooling

- TypeScript in strict mode (`tsconfig.json`), linted by `eslint.config.js`, formatted by `.prettierrc.json`. Line endings follow `.editorconfig` and `.gitattributes`. Do not format by hand, the pre-commit hook formats what you stage. For a single file, `npx prettier --write <file>`. In VS Code, the ESLint and Prettier extensions pick up the same config.
- No `any` and no `@ts-ignore`, both are lint errors. Type it properly, or declare what a dependency is missing in `src/types/`.
- `const` unless the variable is reassigned. An unused parameter's name starts with `_`.
- Relative imports end in `.js`, like everywhere else in the code.

### Structure

- **Return early instead of nesting.** Handle the edge cases at the top of a function and keep the main path flat.
- **A number that means something is a named constant** where it is defined, and other code uses the name.
- **One exported class per file.**
- **Loop or array method, whichever reads clearer**, except in the per-frame code above, where a plain loop over reused storage is the norm.

### Naming

- `camelCase` for functions and variables, `PascalCase` for classes, types and interfaces, `UPPER_SNAKE_CASE` for a module constant that holds a fixed value, like `DEFAULT_MITER_LIMIT`.
- A name says what the thing is in vega's or canvas's terms where one exists: `strokeMiterLimit`, `bounds`, `blend`, not a new word for the same thing.

### Warnings and errors

- A message to the console starts with `[vega-webgpu]`.
- A warning that could fire on every frame goes through `warnOnce` in `src/util/warn.ts`, and says what is drawn instead, like "An svg path could not be parsed and is not drawn."

### Comments

A comment is for the next person who reads the code. These rules exist so a review does not have to catch them.

- **Only why, never what.** The code already says what it does. A comment says what the code cannot: why it is done this way, which canvas behaviour it copies, what goes wrong with the obvious alternative. A comment that repeats the code goes. Code that needs a what comment to be understood needs better names or a split instead.
- **Describe the code as it is.** No vega versions, no issue or PR numbers, and no history like "now", "no longer", "used to" or "moved from". That goes in the commit and the PR, where it stays with the change.
- **No values that can change.** Do not write a default, a limit or a budget into a comment. Name the constant that holds it, like `DEFAULT_MITER_LIMIT`, or say whose default it is, like "what vega's canvas renderer sets".
- **Doc comments on functions, types and constants**, internal ones too, since they show up on hover and in search. Keep them short: what the thing is, and what a caller would not guess. Measurements and how you got there go in the PR.
- **Inline comments are a line or two.** If it needs a paragraph, it belongs in the doc comment of the function, or in the PR.
- **One sentence on a tempting alternative is fine.** If a simpler approach looks right and draws the wrong thing, say so in the present tense, so nobody switches back to it. For example: "Not the triangulated mesh, whose bevel on a wedge sticks out of its base."

Two kinds of comment carry numbers and references on purpose:

- A budget above the default in `scenes.ts` or `specs.ts` carries its measured reading and the reason, see [budgets](#budgets).
- A skip in `skippedScenes` names its milestone and its issue.

From the review on #68, a doc comment that broke these rules:

```ts
/**
 * What vega's canvas renderer sets when the item gives no limit. vega 6.3 moved
 * it from canvas's own 10 to svg's 4, so both of its renderers agree.
 */
```

and what it became:

```ts
/** What vega's canvas renderer sets when the item gives no limit, the same as svg. */
```

The value is in the constant, and the version history is in the PR.

## Before you open a pull request

Run what CI runs:

```bash
npm run typecheck
npm run lint
npm run build
npx cross-env CPU_CANVAS=1 npm test
npx cross-env CPU_CANVAS=1 RENDER_DPR=2 npm test
```

- CI runs the render suite at dpr 1 and at dpr 2. They are not the same test: the shaders work in device pixels, so a finer grid puts every edge on other sample positions, and some cases carry a budget for one ratio.
- `CPU_CANVAS=1` rasterizes canvas on the CPU, the way the CI runner does since it has no GPU. Without it canvas is drawn on your GPU, the CI budgets are not used, and a case can pass locally and fail in CI or the other way round.
- `cross-env` is a dev dependency, so the same lines work in bash and in PowerShell.
- For one case, `npx cross-env CPU_CANVAS=1 npm test -- -g bar`. `npm run test:report` opens the last run's report, `npm run test:diffs` prints every measurement, and `npm run gallery:record` followed by `npm run gallery` lets you browse every case.
- If a case fails on main as well, say so in the PR.

### Tests for a change

- **A fidelity fix gets a fixture.** A scenegraph in `test/render/scenes` that differs from canvas without the fix and matches with it. A fixture skips the View, the dataflow and the layout, so a failure there is in the mark code. A spec in `test/specs-valid` is for when the thing under test is the whole stack rather than the renderer. See [a fixture and a spec](test/render/README.md#a-fixture-and-a-spec).
- A fixture is a JSON file `{ "description", "width", "height", "origin", "scene" }`, where `scene` is what `vega.sceneToJSON` produces. Every file in `test/render/scenes` is picked up.
- A spec is a `.vg.json` in `test/specs-valid`. Build after adding one: the build regenerates the list the suite and the demo page read, and a test fails if that list falls behind. A name in an optional `test/specs-ignore.json` keeps a spec off the demo page and out of the suite.
- Behaviour that is not pixels, like draw counts or a cache, gets its own `*.spec.ts` in `test/render`, like `outlineruns.spec.ts` or `lru.spec.ts`.

### Budgets

Every case is held to the defaults in `test/render/scenes.ts` for fixtures and `test/render/specs.ts` for specs.

- A budget only goes above the default with the measured reading at dpr 1 and 2 and the reason in a comment beside it. It says the two renderers legitimately differ there.
- A budget is not for a case we know is wrong. That case is skipped in `skippedScenes` with its milestone, its issue and the reason, and listed in [test/render/README.md](test/render/README.md#skips). A skip is loud, an inflated budget is silent.
- Do not raise a budget to make a change pass. If a case got worse, that is the bug.
- If a change brings a case well inside its budget, lower the budget or remove it, and update the reading.
- The CI rasterizer has tables of its own (the `ci*Overrides`), used only when `CPU_CANVAS` or `CI` is set.

## The pull request

A small fix can go straight to a PR, no issue needed first. For a bigger change, open an issue first, so the approach is talked through before the work is done. A draft PR is fine for early feedback, mark it ready once CI passes.

PRs are squash merged, so the title becomes the commit on main. `main` only takes changes through a PR, with one approval and the CI jobs and the title check passing.

**Title.** A [conventional commit](https://www.conventionalcommits.org/) subject, `type: subject` or `type(scope): subject`. `.github/workflows/check-pr.yml` checks it and lists the types. The subject says what changes, for example:

- `fix: keep the last row of a clip at a fractional edge`
- `perf: draw consecutive outlines in one call`
- `ci: validate the pr title without a third-party action`

**One fix per PR.** The title covers everything the PR does. If a fix needs something else to come along, like a dependency bump, say so at the top of the body. Anything else you noticed on the way gets its own issue or PR.

**Body.** #56 and #57 are good examples. In this order:

1. `Closes #n.`, `Refs #n.` or `Part of #n.`
2. What was wrong and why, in plain words.
3. What changed. A list if it is several things.
4. Tests: the new fixture or spec with its readings before and after at dpr 1 and 2, whether any other webgpu image changed, and the suite result at both ratios. A case that also fails on main is named as such.
5. What is left out, if something related is.

**Pictures.** Once CI is done, `pr-renders.yml` keeps a comment on the PR that lists every case whose webgpu image differs from main. Check that it lists what you meant to change and nothing else. If the change is visible, comment `/picture <case>` or `/picture <case> dpr=2` and the bot replies with canvas, main and the PR side by side, which is the before and after a reviewer wants. How it works and its limits are in [test/render/README.md](test/render/README.md#on-a-pull-request).

## vega versions

Two vega packages matter, and their ranges in `package.json` do different jobs.

**`vega` is a dev dependency.** It is the canvas renderer the suite compares against: the harness pages load `node_modules/vega/build/vega.min.js`. So a vega bump can fail cases without any change here, because the reference moved. #68 started that way: vega changed the default miter limit of its canvas renderer, and three fixtures failed until the renderer followed. Dependabot bumps `vega` and `vega-*` together in one group.

**`vega-scenegraph` is the one runtime dependency from vega.** The ESM build imports it from the user's `node_modules`. The script tag build does not bundle it and uses the `vega` global instead (see `rollup.config.js`), so it always matches the vega on the page.

vega pins its own vega-scenegraph to one minor with `~`. If the range in our `dependencies` does not include the version a user's vega pins, npm installs a second copy of vega-scenegraph under vega-webgpu. `index.ts` then registers `webgpu` with the `renderModule` of that copy while vega's View looks in its own, and `renderer: 'webgpu'` throws `Unrecognized renderer type: webgpu`. In #68 a floor of `^5.3.0` would have done that to everyone on vega 6.3, which pins 5.2.

So:

- Keep the floor of `vega-scenegraph` as low as the code allows. Raise it when the code needs a newer scenegraph, not because a newer one is out.
- When it moves, run `npm pack` and install the tarball in an empty folder next to the oldest vega that should work and next to the newest. `npm ls vega-scenegraph` has to show a single version in both.
- The vega major a release needs is the `vega` field of its entry in `site/releases.json`, and the README says it for users.

## Releasing

A release is a pull request and then a tag, see [Release.md](Release.md). There is no CHANGELOG: the notes for a version live in `site/releases.json`.
