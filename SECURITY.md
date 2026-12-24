# Security

## Reporting a vulnerability

Use GitHub's private vulnerability reporting: [Report a vulnerability](https://github.com/ACHultman/receipts-mcp/security/advisories/new). It goes to me and nobody else. Please do not open a public issue for something exploitable.

This is a one-person project. I will answer when I can, and I would rather hear about a maybe than not hear about a real one. Fixes land on `main` and in a new tagged release. Only the latest release is supported.

## What this server is

A local process that speaks MCP on stdin and stdout and reads and writes one SQLite file. It opens no sockets, makes no network calls, runs no subprocesses, and has no telemetry. Its runtime dependencies are the MCP SDK and zod.

## What it defends against

- **SQL injection.** Every value reaches SQLite as a bound parameter. There is a test with SQL in a tag.
- **Malformed input.** Tool arguments are validated against strict schemas with declared bounds before a handler runs. Unknown parameters are refused.
- **Concurrent writers.** Several clients can share one ledger. Writes are transactions taken with an immediate lock and a five second busy timeout.
- **A ledger from a newer version.** Refused at startup, without modifying it.

## What it does not defend against

- **Other users and programs on your machine.** The ledger is not encrypted. The server creates its own directory with mode 0700, but the file itself gets your default permissions, and anything running as you can read or edit it. `sqlite3` can rewrite history and the server will not notice.
- **The model.** Claims and notes are free text that the server hands back to whatever model is connected, in tool results and in the `weekly-reckoning` prompt. Text logged in one session is read by a model in a later one. If something untrusted can get a prediction logged, it can put words in front of your model. Treat the ledger as you would any other file your assistant reads.
- **The client.** Everything the tools return goes wherever your MCP client sends tool results.
- **`RECEIPTS_DB`.** The server opens whatever path it is given. That value comes from your own client config.
- **The install path.** `npx github:ACHultman/receipts-mcp` clones this repository, installs its dependencies and runs the TypeScript compiler on your machine. Pin a release tag so you get what you reviewed. A tag can be moved by whoever controls the repository; a commit SHA cannot.

## Not vulnerabilities

- Resolving your own predictions dishonestly.
