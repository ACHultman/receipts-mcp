# Changelog

Notable changes to receipts-mcp. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Until 1.0, a minor version may change tool schemas or the ledger format; the changelog will say so.

## [Unreleased]

### Changed

- CI and `npm run pedant` audit with mcp-pedant v0.3.0. The server still scores 100. Nothing in the server changed.

## [0.1.1] - 2026-12-24

A hardening release. No tool, parameter or output field changed. Three things behave differently, listed under "Changed"; read them before upgrading if you set `RECEIPTS_DB` or script the command line.

### Changed

- **A relative `RECEIPTS_DB` is refused at startup.** It has to be an absolute path or start with `~/`. Anything else (`ledger.db`, `./ledger.db`, `:memory:`) exits with code 1 and a sentence on stderr, before any file is created. In 0.1.0 a relative value was opened relative to the working directory, which for a server started by an MCP client is wherever the client happened to be. If you relied on that, your ledger is the file of that name in that directory; point `RECEIPTS_DB` at it with its full path.
- **An unexpected error no longer shows its text to the model.** In 0.1.0 anything a handler did not expect (a SQLite error, a permissions failure) reached the model as the raw exception message, file paths included. It is now logged in full to stderr, and the tool result is one fixed sentence saying the fault is inside the server. The resource and the prompt do the same. The errors the ledger means you to read are unchanged, word for word: an unknown id, an already resolved prediction, a bad tag, a bad date, a rejected argument.
- **Extra command-line arguments are refused.** `receipts-mcp export out.json` and `receipts-mcp path --json` exit 2 with usage. In 0.1.0 everything after the first argument was ignored.
- When another process holds the ledger's write lock for longer than five seconds, the tool result now says the ledger is busy and to try again. Before, it was SQLite's "database is locked".
- `--help` and `--version` answer before the environment is read, so a bad `RECEIPTS_DB` cannot stop them. `--help` describes `RECEIPTS_DB`.

### Fixed

- SIGINT and SIGTERM killed the process with the SQLite handle open. They now close the transport and the ledger, say so on stderr and exit 0.
- `npm run pedant` and the CI audit ran against the default ledger in the home directory, not the throwaway one: mcp-pedant does not hand the server variables it is not told about. Both now pass a throwaway `RECEIPTS_DB`.

### Added

- A release workflow. Publishing a GitHub Release checks the tag against `package.json`, runs the full check, builds an MCP Bundle (`.mcpb`) and attaches it with a `server.json` that carries the bundle's SHA-256. `server.json` now has the `mcpb` package entry that points at it. Still not published to npm or to the MCP Registry.
- Tests: every server test runs in both protocol eras (the SDK client defaults to the 2025 handshake, so 2026-07-28 was only covered by the end-to-end script); the built binary is driven over stdio from the test suite, which compiles it first; a packed-tarball smoke test installs the `npm pack` output and runs a session per era.
- CI: `server.json` is validated against the MCP Registry's JSON Schema; the audit moves to mcp-pedant v0.2.0 and `npm run pedant` now passes `--probe-writes` as CI does; a Dependabot config for the pinned actions and for npm.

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

[Unreleased]: https://github.com/ACHultman/receipts-mcp/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/ACHultman/receipts-mcp/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/ACHultman/receipts-mcp/releases/tag/v0.1.0
