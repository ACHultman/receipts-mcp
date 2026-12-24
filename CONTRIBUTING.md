# Contributing

## Running it

Node 22.13 or later.

```sh
npm install      # also builds dist/
npm run check    # lint, typecheck, unit tests, build, end-to-end over stdio
npm run pedant   # audit the built server with mcp-pedant
```

CI runs `check` on Linux (Node 22, 24, 26), macOS and Windows, the mcp-pedant audit at `--fail-on low`, and an install from git on npm 10, 11 and 12. A pull request needs all of it green.

Nothing in the tests touches the network or your real ledger. Unit tests use `:memory:` and a fixed clock; the end-to-end script uses a temp directory.

## What I will merge

- Bug fixes, with a test that fails without the fix.
- Anything that makes the scorecard more honest about small samples.
- Fixes for a client or platform where it misbehaves. Say which client and version.

## What I probably will not

- Editing or deleting predictions through the tools. That is deliberate; see the README.
- Sync, accounts, a web UI, or anything that makes a network call.
- Numeric or multiple-choice forecasts. Maybe one day, but not as a drive-by.
- New runtime dependencies. There are two.

Open an issue before writing anything large.

## Changing the scoring

`src/scoring.ts` is pure and covered by property tests. If you change the math, add or update a property, and say in the pull request what published value or hand calculation it was checked against.

## Changing a tool schema

Tool names, parameters and output fields are the public interface. A change to any of them goes in `CHANGELOG.md` under "Changed". Limits belong in the schema, not only in the handler. The end-to-end script validates every result against its declared output schema, so a new field has to be declared before it is returned.

## A useful bug report

The version (`receipts-mcp --version`), Node version, operating system, the MCP client, the tool call that went wrong with its arguments, and what came back. For a wrong number in a scorecard, the output of `receipts-mcp export` with the claims blanked is the fastest route to a fix.

## Releasing

Bump `version` in `package.json` and `server.json`, move the "Unreleased" notes in `CHANGELOG.md` under the new version, and update the pinned tag in the README. `test/release.test.ts` fails if those disagree. Then tag `vX.Y.Z` on `main` and publish a GitHub Release from the changelog entry.

## The README picture

The terminal picture at the top of the README is drawn from real output by `scripts/render-hero.mjs`. If you change what the tool prints, run `npm run build && npm run hero`, look at the four files in `.github/readme/`, and commit them. The session it draws is seeded relative to today, so the dates change daily and it is not checked in CI. The header of the script says what is cut and what styling is added.
