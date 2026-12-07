# AGENTS.md

The rules for this repository are in [CONTRIBUTING.md](CONTRIBUTING.md). Read it before your first change. All of it applies to you. This file only adds what an agent tends to get wrong here.

## Comments

Reviews here have flagged comments that named a vega version, told the history of a default, repeated a value that lives in a constant or retold the whole investigation in a doc comment. The rules are under [comments](CONTRIBUTING.md#comments), next to the rest of the [code style](CONTRIBUTING.md#code-style).

Some older code does not follow them yet, comments with history in them in particular. Follow the rules, not the code around you.

Before you finish, read every comment line you added. This lists the added comment lines that name a vega version, a `#` number or a change over time:

```bash
git diff origin/main -U0 -- '*.ts' '*.js' '*.mjs' | grep -E '^\+\s*(//|/?\*|.*\s//\s).*(vega[a-z-]* [0-9]|#[1-9][0-9]*\b|\b(now|no longer|used to|anymore)\b)'
```

Not every hit is wrong, "now and then" is fine. Every hit that describes a change rather than the code goes.

## Running things

- Build before you test. The suite loads `build/`, so a run after an edit to `src/` without `npm run build` tests the old code.
- The full suite takes minutes per pixel ratio. Run it in the background and iterate on one case with `-g <case>`.
- Before you say something passes, run it the way CI does: `CPU_CANVAS=1`, at dpr 1 and at dpr 2. When you report a number, say which ratio it is from and whether `CPU_CANVAS` was set.
- Outside CI the suite reuses whatever serves port 8123. With several worktrees, check that no other one has a server there, or the result is for its build.

## Not unless you are asked

- Raise a budget, add a skip or exclude a spec to make a test pass. Report the reading instead.
- Edit a generated file by hand. CONTRIBUTING.md lists them.
- Move the floor of `vega-scenegraph`. See [vega versions](CONTRIBUTING.md#vega-versions).
- Run `npm run release` or `npm run release:tag`. The first pushes a branch, the second pushes a tag, which publishes to npm.
- Commit past the pre-commit hook.

## The pull request

The title is a conventional commit subject, checked by `.github/workflows/check-pr.yml`. The body follows [the pull request](CONTRIBUTING.md#the-pull-request). Every number in it is one you measured on this change.
