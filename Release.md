# Releasing

A release is a pull request like any other change. From an up to date `main`:

```bash
npm run release -- 2.1.0
```

That puts the release up as a pull request titled `chore: release v2.1.0`. Leave the version out to release the one already in `package.json`, or name an rc:

```bash
npm run release
npm run release -- 2.1.0-rc1
```

Once the pull request is reviewed and merged, `release.yml` does the rest. It builds the merged commit on `main`, a reviewer of the `release` environment approves, then it tags that commit, and the tag builds the bundles, creates the GitHub release and publishes to npm. Nothing here needs a build. The site gets the version's page and its row in the version table from the release commit, and the merge deploys them. The bundles themselves are not committed anywhere: jsDelivr serves them from npm.

npm publishing uses [trusted publishing](https://docs.npmjs.com/trusted-publishers): the package's settings on npmjs.com name `vega/vega-webgpu` and `release.yml` as its publisher, so the workflow needs no npm token. If the workflow file is renamed, update that setting too, or the publish fails.

The tag is pushed with a deploy key rather than the workflow's own token, since a tag pushed with `GITHUB_TOKEN` starts no workflow. The private half of that key is the `RELEASE_DEPLOY_KEY` secret of the `release` environment, which only `main` and `v*` tags can use and whose reviewers approve every release. The job that uses it installs and builds nothing, so no dependency's code runs next to the key. The ruleset on `v*` tags lets deploy keys create one. To replace the key, add a new deploy key with write access, put its private half in that secret and remove the old one.

## Options

| Option | What it does |
| --- | --- |
| `--help` | The same summary, from the command itself. |
| `--check` | Runs every check and stops before writing the site or committing anything. Works from any branch. |
| `--skip-tests` | Does not run the suite. |
| `--yes` | Answers the "the suite is red, continue?" prompt with yes. |
| `--tag` | What `npm run release:tag` runs: tags the merged release commit by hand, which `release.yml` otherwise does. Takes a version too, for when `main` has moved on to another one. |

## What it does, in order

`npm run release`:

1. **Refuses to start on unrelated uncommitted work, or anywhere but `origin/main`.** It owns `package.json`, `package-lock.json` and `site/releases.json` and will commit those. Anything else dirty has to be committed or stashed first, and the release pull request carries nothing but the release commit.
2. **Bumps `package.json`** when you named a version that differs. It says so, and commits it later itself. The release workflow refuses a tag that disagrees with `package.json`, so this is the check that used to fail last.
3. **Checks `site/releases.json` describes the version.** If there is no entry it prints the shape to paste and stops. A blank summary fails. A final release listing no features, performance notes or fixes fails; a prerelease only warns, since an rc may go out thin.
4. **Runs the suite.** If it is red you get the output and a yes or no question rather than a silent pass.
5. **Writes the version into the site:** its page at `site/<x_y_z>/index.html`, its row in the version table on the front page, and its slot in `site/versions.js`, which both version pickers read.
6. **Commits it to `release-v<version>` and pushes that branch** as `chore: release v<version>`, switches back to where you were and prints the link that opens the pull request.

Once the pull request is merged, `release.yml`:

1. **Runs for the `chore: release v<version>` commit on `main`**, with or without the pull request number a squash merge adds after the title. Every other push to `main` skips it. It fails when `package.json` there is on another version.
2. **Builds it.** A release that does not build is never tagged.
3. **Waits until a reviewer of the `release` environment approves it, then tags that commit**, with the version's summary as the tag message. That job runs only git, since it holds the deploy key. A re-run finds the tag of the run before and goes on.
4. **The tag starts a second run**, which builds again, **creates the GitHub release** with the bundles and **publishes to npm**.

The pages run the merge starts keeps its gallery as the release's when it finds the tag, and `release.yml` starts another one as a fallback. That one records `main`, so if something else was merged in between, the release's gallery is only kept while it is one of the last ten runs.

`npm run release:tag` does step 3 by hand. It finds the merged release commit on `origin/main`, checks `package.json` there is on that version, tags it and pushes the tag, which starts the second run. That is only for when the run on `main` could not tag it, and pushing a `v*` tag needs a maintainer.

## Writing the notes

`site/releases.json` is the only place a version is described. The version table on the front page, the note under it, the per-release page and the GitHub release all read from it.

```json
"2.1.0": {
  "vega": 6,
  "summary": "One sentence. This is the whole Changes column on the front page.",
  "features": ["..."],
  "performance": ["..."],
  "fixes": ["..."]
}
```

A version can be written up long before it ships. It only appears on the site once it is released, so notes can land with the work rather than at release time. Its page under `site/` is the record that it was.

## Prereleases

An rc needs no notes of its own. `2.1.0-rc1` is a candidate for `2.1.0` and reads whatever `2.1.0` says, because a candidate exists to put the pipeline through its paces rather than to be described twice. Write `2.1.0` once, cut as many candidates as you like, then cut the real thing.

A version with a suffix is treated as a candidate throughout:

- testable, with its own page and a slot in both version pickers
- labelled `(prerelease)` on the version table
- published to npm under `next`, so `npm install` keeps giving people the stable build and `npm install vega-webgpu@next` opts in
- flagged on the GitHub release, so it does not read as the latest
- never what the copy and paste snippet on the front page and in the README loads. That loads `vega-webgpu@2` from jsDelivr, and a version range leaves prereleases out
- listed only while it is the newest candidate for its version, and dropped from the table entirely once that version ships

The snippet names a major on purpose, so a release does not have to touch it. A new major has to move it by hand, to `vega-webgpu@3` and whichever Vega that major targets. The demo page and the playground load Vega 6.2.0 for every build they offer, so they need the same change, and a way to pick the Vega per build once both majors are offered.

## Looking at what the renderer drew

```bash
npm run gallery
```

Serves the repo and opens the render gallery, which shows a spec drawn by both renderers side by side, wiped, blinked, or as a diff with thresholds of its own. This runs no tests: it renders live, so it needs only a `npm run build` first.

To browse what a run measured rather than what the page draws now:

```bash
npm run gallery:record
```

That renders every spec and fixture through the comparison suite and writes a canvas, webgpu and diff png for each to `test/render/output/`, with an `index.json` of every measurement and the settings that produced it. The gallery then lists every case ranked by any of the numbers, and says which budgets each case was held to. A case over one of them is red and comes first. `npm run gallery:record -- --grep bar` does only the matching ones. Everything it writes is gitignored.

`npm run gallery:snapshot -- 2.1.0` assembles a self-contained copy under `site/2_1_0/gallery/`, for keeping a version around to look at. That copy is gitignored: a gallery is about 20MB of pngs against a 19MB repository, so none of them are committed.

The hosted gallery keeps the last ten runs on main instead, recorded by the pages workflow on every push and picked with `?run=<sha>`. A run with a case over budget is red in the picker and opens on that case. Each png is stored once, under its hash, so ten runs of an unchanged renderer weigh what one does. That is why the repository's Pages source is GitHub Actions rather than a branch.

A run at a release's tagged commit is kept past the ten: every full release for good, and the newest rc until the next one. `?run=2.1.0` opens it, and the release's own page and its GitHub release link it. Pages runs queue rather than cancel each other, so that run deploys even when another push follows the release straight away.

## Regenerating the site without releasing

```bash
npm run pages
```

Rebuilds the version table, `site/versions.js` and every per-release page from `site/releases.json`, and formats what it writes. Safe to run any time.

## If something goes wrong

A tag that was pushed by mistake:

```bash
git push origin :refs/tags/v2.1.0
git tag -d v2.1.0
```

Deleting the tag does not delete the GitHub release or an npm publish. Remove the release from the GitHub UI. An npm version can never be reused, so the fix there is to publish the next patch.

A release pull request that should not go out: close it and delete its branch. Nothing is tagged or published before it is merged.

A release run that failed: re-run it from the Actions tab once the cause is fixed. The run on `main` stops before the tag when anything fails, and a re-run of it finds a tag already on the same commit and goes on. If the run for the tag failed, re-run that one.

A tag pushed by hand rather than through the script still builds, creates the GitHub release and publishes, but the site does not list the version. `node scripts/prepare-release.mjs <version>` writes what the script would have, as long as `package.json` is on that version. It can rewrite more than the new version's page, so put `index.html` and all of `site/` up as a pull request.
