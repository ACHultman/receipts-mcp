# receipts

[![CI](https://github.com/ACHultman/receipts-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/ACHultman/receipts-mcp/actions/workflows/ci.yml)

A prediction ledger for you and your AI, as an MCP server.

<picture>
  <source media="(prefers-color-scheme: dark) and (max-width: 640px)" srcset=".github/readme/hero-dark-narrow.svg">
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/hero-dark.svg">
  <source media="(max-width: 640px)" srcset=".github/readme/hero-light-narrow.svg">
  <img src=".github/readme/hero-light.svg" width="836" alt="A session with the receipts MCP server. A prediction is logged at 90 percent. Then the scorecard: 15 resolved predictions, a Brier score of 0.315 against 0.250 for always saying 50 percent, and a calibration table of what was said against what happened. Four rows say too few to say. The 90 to 100 percent row came true 6 times out of 10 and is marked overconfident. The model's predictions are scored separately below, with a Brier score of 0.164.">
</picture>

Engineers make confident forecasts all day. "This migration will take two days." "That flaky test is a race condition, 90%." "Nobody will notice if we ship Friday." Then nobody checks. With `receipts` connected, those claims get written down with a probability and a date. Later you mark them true or false, and the server keeps score: a Brier score, a calibration table, and a list of what is overdue. The model's own predictions go in the same ledger and are scored separately from yours, which is half the fun.

I built it because I have been wrong at 90% confidence often enough to want the exact figure.

```sh
claude mcp add receipts -- npx -y github:ACHultman/receipts-mcp#v0.1.1
```

Node 22.13 or later. One local SQLite file, no account, no network. Other clients, npm 12 and pinning are under [Install](#install). The repository and package are `receipts-mcp`; the server calls itself `receipts`.

## What it looks like

This is a real session. `scripts/e2e.mjs` starts the built server, connects the MCP SDK client over stdio, and prints what comes back. The ledger was seeded with backdated demo predictions first, since the server refuses to log anything already past its date. The claims are invented. The output is verbatim.

Certainty is not accepted. The first half of the message is the SDK reporting a schema failure; the second half is mine:

```
> predict {"claim":"This deploy cannot possibly break anything","probability":1,"resolve_by":"2026-12-25","who":"me"}
[isError] Input validation error: Invalid arguments for tool predict: probability: Probability must be strictly between 0 and 1. Certainty isn't a forecast; 0.99 at least admits you could be wrong.
```

Logging one for me and one for the model:

```
> predict {"claim":"The queue consumer rewrite is merged by the resolve-by date","probability":0.9,"resolve_by":"2026-12-26","who":"me","tags":["estimates"]}
Logged #28 for you: 90% that "The queue consumer rewrite is merged by the resolve-by date". Due 2026-12-26.

> predict {"claim":"The failing integration test is caused by the stale fixture, not the new code","probability":0.75,"resolve_by":"2026-12-25","who":"model","tags":["debugging"]}
Logged #29 for the model: 75% that "The failing integration test is caused by the stale fixture, not the new code". Due 2026-12-25.
```

Two of the seeded predictions are past their date:

```
> list_predictions {"status":"overdue"}
2 overdue predictions.

#15 me 80% "The mobile release is approved by the store within three days" (overdue 27d, was due 2026-11-27) [estimates]
#27 model 70% "The intermittent 401 is clock skew on one node" (overdue 3d, was due 2026-12-21) [debugging]
```

Resolving one:

```
> resolve {"id":15,"outcome":"false","note":"Approved on day six. Metadata rejection."}
#15 resolved false. You said 80%, so this one scores 0.64 (0 is perfect, 1 is as wrong as it gets).
```

And the scorecard:

```
> scorecard {}
Scorecard as of 2026-12-24

You: 15 resolved, 0 void, 1 open
Brier score 0.315. Always saying 50% scores 0.250. Lower is better.
Average confidence 84%, right 60% of the time: overconfident by 24 points.

  said     average  happened  95% range
  20-30%   20%      0 of 1    0%-79%     too few to say
  60-70%   60%      1 of 1    21%-100%   too few to say
  70-80%   70%      1 of 2    9%-91%     too few to say
  80-90%   80%      0 of 1    0%-79%     too few to say
  90-100%  90%      6 of 10   31%-83%    overconfident

By tag
  estimates  n=11  Brier 0.358, overconfident by 35 points
  debugging  n=3   too few to say
  shipping   n=1   too few to say

You said 90%. Reality said 6 out of 10.

The model: 13 resolved, 0 void, 0 open
Brier score 0.164. Always saying 50% scores 0.250. Lower is better.
Average confidence 72%, right 77% of the time: the 5-point gap is within noise at n=13.

  said    average  happened  95% range
  60-70%  61%      3 of 5    23%-88%    consistent
  70-80%  73%      2 of 2    34%-100%   too few to say
  80-90%  81%      5 of 6    44%-97%    consistent

By tag
  debugging  n=8  too few to say
  refactors  n=5  too few to say

None of the model's buckets falls outside its plausible range. That means calibrated, or not enough data to show otherwise.
```

Note what it does not say. The model is 5 points underconfident on 13 predictions and the scorecard calls that noise, because it is. Four of my five buckets say "too few to say". With fewer than 10 resolved predictions you get this instead:

```
> scorecard {"who":"me","tag":"debugging"}
Scorecard as of 2026-12-24, tag debugging

You: 3 resolved, 0 void, 0 open
Brier score 0.247, which at n=3 is a number and nothing more.

You have 3 resolved predictions. That is an anecdote, not a track record. Conclusions start at 10.
```

## Install

Node 22.13 or later. CI runs 22, 24 and 26 on Linux, and 24 on macOS and Windows. There is nothing to configure and no account to create.

Claude Code:

```sh
claude mcp add receipts -- npx -y github:ACHultman/receipts-mcp#v0.1.1
```

Add `--scope user` to have it in every project, which is where a ledger like this belongs.

Claude Desktop, in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "receipts": {
      "command": "npx",
      "args": ["-y", "github:ACHultman/receipts-mcp#v0.1.1"]
    }
  }
}
```

Any other MCP client: it is a stdio server, so point the client at the command `npx -y github:ACHultman/receipts-mcp#v0.1.1`. Or clone it and run the file directly:

```sh
git clone https://github.com/ACHultman/receipts-mcp
cd receipts-mcp && npm install    # builds dist/ as part of install
node dist/index.js                # speaks MCP on stdin/stdout
```

It is not on npm. It installs from GitHub, and three things follow from that:

- **Pin a tag.** `#v0.1.1` is a [release](https://github.com/ACHultman/receipts-mcp/releases). Leave it off and you get whatever `main` is that day. A short commit SHA works too, 7 to 12 characters. A full 40-character SHA does not on npm 10, which fails with "GitFetcher requires an Arborist constructor to pack a tarball".
- **npm 12 refuses git installs by default.** Add `--allow-git=root` after `-y`: `npx -y --allow-git=root github:ACHultman/receipts-mcp#v0.1.1`. npm 10 and 11 need nothing, and ignore the flag if you pass it.
- **The first run builds.** `npx` clones the repository and compiles the TypeScript, which took about eight seconds on my machine. After that npm serves it from its cache and it starts in about two seconds.

CI installs it this way on npm 10, 11 and 12 with an empty cache on every push.

Then just talk. "I'm 80% sure this is a caching bug, log that." "What's overdue?" "How's my calibration?" There is also a `weekly-reckoning` prompt that walks through everything overdue and then reads you the result. Claude Code lists it as `/receipts:weekly-reckoning`, and `/mcp__receipts__weekly-reckoning` runs it too.

## What the server exposes

| | Name | What it does |
|---|---|---|
| Tool | `predict` | Logs a claim with a probability, a resolve-by date, who made it (`me` or `model`), and optional tags. Rejects 0 and 1, and dates in the past. A claim is one line of at most 500 characters, with at most 8 tags. |
| Tool | `resolve` | Marks a prediction `true`, `false`, or `void`, with an optional note of at most 1000 characters. Won't overwrite an outcome unless you pass `amend`, and then it keeps the old one in the note. |
| Tool | `list_predictions` | Lists by status (`open`, `overdue`, `resolved`, `all`), who, and tag. |
| Tool | `scorecard` | Brier score, calibration table, and a per-tag breakdown, separately for you and the model. |
| Prompt | `weekly-reckoning` | Lists what is overdue and tells the model to settle each one with you, as written, then run the scorecard. |
| Resource | `receipts://ledger` | The whole ledger as JSON. |

Every tool returns readable text and the same data as structured output against a declared schema. The limits above are declared in the input schemas, and a parameter the schema does not know is refused, not dropped. The tool descriptions tell the model to log sparingly, to say so in one line when it does, and to ask for a probability instead of inventing yours. Whether it listens is between you and your model.

Predictions can't be edited or deleted through the tools. If you could quietly reword a claim after the fact, the ledger would be measuring your editing.

## How the scoring works

**Brier score.** For each resolved prediction, take the gap between what you said and what happened (1 if it happened, 0 if not) and square it. Say 90% and be right: 0.01. Say 90% and be wrong: 0.81. The score is the average. Zero is perfect. Always saying 50% earns exactly 0.25, so a score above that means you would have done better by shrugging. It punishes confident misses much harder than timid ones, which is the point.

**Calibration.** Of the things you call 90%, about 90% should happen. The scorecard groups predictions into ten-point buckets by stated probability and shows how many in each actually came true. You can have a decent Brier score and still be miscalibrated in one bucket, and that one bucket is usually the interesting part.

**Overconfidence.** Every prediction is folded onto its favoured side, so 20% on X counts as 80% on not-X. Average confidence minus the fraction you got right is the gap. Positive means overconfident.

**Sample-size honesty.** Small numbers lie, so the scorecard is built to shut up:

- Below 10 resolved predictions it gives the count and no conclusions.
- A bucket with fewer than 5 predictions says "too few to say".
- A bucket, or a whole record, is only called overconfident or underconfident when the stated probability falls outside the 95% Wilson interval around what was observed. Six out of ten at 90% clears that bar. Eight out of ten does not, and it says "consistent", which means "can't tell", not "well done".

Void predictions are excluded from everything.

The math lives in [`src/scoring.ts`](src/scoring.ts), about 200 lines with no I/O, and is covered by property tests: the score doesn't change if you rephrase every claim as its negation, honesty minimises expected Brier, every prediction lands in exactly one bucket, and so on.

## Your data

One SQLite file, on your machine. The server makes no network calls and has no telemetry. Its only direct dependencies are the MCP SDK and zod.

The file lives at `$RECEIPTS_DB` if you set it, otherwise `$XDG_DATA_HOME/receipts/ledger.db`, which defaults to `~/.local/share/receipts/ledger.db` (`%LOCALAPPDATA%\receipts\ledger.db` on Windows). `RECEIPTS_DB` has to be an absolute path, or start with `~/`, which is expanded because client config files do not go through a shell. Anything else is refused at startup with a message on stderr and exit code 1: a relative path would mean "relative to whatever directory the client started the server in", which is a different ledger per client. `XDG_DATA_HOME` is ignored unless it is an absolute path, as the XDG specification requires.

```sh
alias receipts='npx -y github:ACHultman/receipts-mcp#v0.1.1'
receipts path                                        # where is it
receipts export > l.json                             # all of it, as JSON
sqlite3 "$(receipts path)" 'select * from predictions'
rm "$(receipts path)"                                # delete everything
```

It is an ordinary database with two tables, `predictions` and `tags`, so you can back it up by copying it and fix a typo with `sqlite3` if your conscience allows.

The contents do go wherever your MCP client sends tool results, which normally means to the model you are talking to. That part is your client's privacy story, not mine.

## Limits and non-goals

It only knows what you tell it. If you log only the predictions you feel good about, or resolve the ambiguous ones in your own favour, you will get a flattering scorecard and learn nothing. No software fixes that.

Outcomes are yes or no. "It will take three days" has to be phrased as "it will be done by Thursday". There are no numeric estimates, ranges, or multiple-choice questions.

Most personal ledgers will sit in "too few to say" for weeks. That is the correct output for the amount of data, not a bug.

"Model" is a single forecaster. The ledger doesn't record which model, version, or session made a prediction, so if you switch models the record blurs. The model's score also only covers what it chose to log.

Dates are calendar days in your machine's time zone. No times, no zones.

No sync, no accounts, no web UI, no sharing. One user, one file. Two clients can use the same file at once, including starting at the same moment against a file that does not exist yet, but there is no merging between machines.

Storage uses Node's built-in `node:sqlite`, so there is no native module to compile. It is a release candidate in Node 24.15+ and 26, and still marked experimental in Node 22, where it prints a one-line warning to stderr on startup. That is the reason for the Node 22.13 floor.

The server is built on v2 of the official TypeScript SDK (`@modelcontextprotocol/server`). It answers clients on the 2026-07-28 protocol revision and clients that open with the older `initialize` handshake. The end-to-end script checks both.

It is not a prediction market, and it will not tell you what to believe. It tells you how often you were right when you said you were sure.

## Development

```sh
npm install
npm run check    # lint, typecheck, server.json, tests, build, end-to-end, packed-tarball smoke test
npm run pedant   # audit the built server with mcp-pedant, against a throwaway ledger
```

`npm run e2e` on its own prints the session shown above. It also checks every result against the output schema the server declared for that tool.

CI runs the first on Linux, macOS and Windows and the second on Linux, plus the install from git on npm 10, 11 and 12. The tests drive the server in both protocol eras, in memory and as a child process. The audit is [mcp-pedant](https://github.com/ACHultman/mcp-pedant), my own MCP server reviewer, pinned to a release and failing the build on anything at low severity or above. It currently has nothing to say.

Changes are in [CHANGELOG.md](CHANGELOG.md). How to contribute is in [CONTRIBUTING.md](CONTRIBUTING.md). How to report a vulnerability, and what the server does and does not defend against, is in [SECURITY.md](SECURITY.md).

## Related

- [mcp-pedant](https://github.com/ACHultman/mcp-pedant): the reviewer. It audits an MCP server and cites the spec for each finding.
- [mcp-stickler](https://github.com/ACHultman/mcp-stickler): the proxy. It sits between a client and a stdio server and enforces a policy.
- [careful-mcp-server](https://github.com/ACHultman/careful-mcp-server): the starter. It writes a TypeScript MCP server that passes the review.
- [claude-plugins](https://github.com/ACHultman/claude-plugins): the marketplace. It installs my MCP servers as Claude Code plugins.

## Licence

MIT. See [LICENSE](LICENSE).
