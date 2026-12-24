# Changelog

Notable changes to receipts-mcp. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Until 1.0, a minor version may change tool schemas or the ledger format; the changelog will say so.

## [Unreleased]

## [0.1.0] - 2026-12-24

First tagged release. Everything before this was installable only from `main`.

### Added

- Four tools: `predict`, `resolve`, `list_predictions`, `scorecard`. One prompt, `weekly-reckoning`. One resource, `receipts://ledger`.
- Scoring: Brier score, decile calibration table with 95% Wilson intervals, overconfidence by tag, separately for `me` and `model`. No conclusions below 10 resolved predictions.
- SQLite ledger on Node's built-in `node:sqlite`, at `$RECEIPTS_DB` or the XDG data directory. `receipts-mcp path` and `receipts-mcp export`.
- Both protocol eras: 2026-07-28 and the 2025 `initialize` handshake.
- `server.json` for the MCP Registry. Not published there yet.
- CI: an [mcp-pedant](https://github.com/ACHultman/mcp-pedant) audit of the built server, and an install from git on npm 10, 11 and 12.

### Changed since the first commit on `main`

- The limits the handlers enforced are now declared in the input schemas: a claim is 1 to 500 characters, a note at most 1000, at most 8 tags, probability strictly between 0 and 1. The error text for these now arrives with the SDK's "Input validation error" prefix.
- Tool inputs are strict. A parameter the schema does not know is refused. Before, it was silently dropped, so `tag` in place of `tags` logged an untagged prediction.
- More than 8 tags is refused even if some are duplicates. Before, duplicates were removed first.
- A claim is stored on one line. Runs of whitespace, newlines included, become one space.

### Fixed

- Two processes opening a brand new ledger at the same moment: the second exited with "table predictions already exists". Reproduced 6 times in 80 starts before the fix.
- `RECEIPTS_DB=~/ledger.db` from a client config created a directory named `~` in the working directory. A leading `~/` is now expanded.
- An empty or relative `XDG_DATA_HOME` put the ledger in the working directory. It is now ignored, as the XDG spec requires.

[Unreleased]: https://github.com/ACHultman/receipts-mcp/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/ACHultman/receipts-mcp/releases/tag/v0.1.0
