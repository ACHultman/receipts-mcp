import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { localDate } from "./dates.js";

export type Who = "me" | "model";
export type Outcome = "true" | "false" | "void";
export type StatusFilter = "open" | "overdue" | "resolved" | "all";

export interface Prediction {
  id: number;
  claim: string;
  probability: number;
  who: Who;
  /** Local calendar date, YYYY-MM-DD. */
  resolveBy: string;
  /** ISO 8601 UTC timestamp. */
  createdAt: string;
  tags: string[];
  outcome: Outcome | null;
  resolvedAt: string | null;
  note: string | null;
}

export interface NewPrediction {
  claim: string;
  probability: number;
  who: Who;
  resolveBy: string;
  tags: readonly string[];
}

export interface ListFilter {
  status: StatusFilter;
  /** Local calendar date used to decide what counts as overdue. */
  today: string;
  who?: Who | undefined;
  tag?: string | undefined;
  limit?: number | undefined;
}

/** An error whose message is safe and useful to show to the caller as is. */
export class LedgerError extends Error {
  override name = "LedgerError";
}

/**
 * SQLite gave up waiting for another process's write lock (SQLITE_BUSY, or
 * SQLITE_LOCKED). Expected when two clients share one ledger, and fixed by
 * trying again, so callers report it in words instead of as a fault.
 */
export function isBusy(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code, errcode } = error as Error & { code?: unknown; errcode?: unknown };
  // The low byte is the primary result code; extended codes such as SQLITE_BUSY_SNAPSHOT share it.
  return code === "ERR_SQLITE_ERROR" && typeof errcode === "number" && [5, 6].includes(errcode & 0xff);
}

export interface StoreOptions {
  /** How long SQLite waits for another process's lock before giving up. */
  busyTimeoutMs?: number;
}

const SCHEMA_VERSION = 1;

const SCHEMA = `
  CREATE TABLE predictions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    claim       TEXT NOT NULL,
    probability REAL NOT NULL CHECK (probability > 0 AND probability < 1),
    who         TEXT NOT NULL CHECK (who IN ('me', 'model')),
    resolve_by  TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    outcome     TEXT CHECK (outcome IN ('true', 'false', 'void')),
    resolved_at TEXT,
    note        TEXT
  );
  CREATE TABLE tags (
    prediction_id INTEGER NOT NULL REFERENCES predictions(id) ON DELETE CASCADE,
    tag           TEXT NOT NULL,
    PRIMARY KEY (prediction_id, tag)
  ) WITHOUT ROWID;
  CREATE INDEX tags_by_tag ON tags(tag);
`;

const SELECT = `
  SELECT p.id, p.claim, p.probability, p.who, p.resolve_by, p.created_at,
         p.outcome, p.resolved_at, p.note,
         (SELECT group_concat(tag, ',') FROM (SELECT tag FROM tags WHERE prediction_id = p.id ORDER BY tag)) AS tags
  FROM predictions p
`;

/**
 * Where the ledger lives: $RECEIPTS_DB if set, otherwise the XDG data
 * directory (%LOCALAPPDATA% on Windows), under receipts/ledger.db.
 *
 * RECEIPTS_DB has to be an absolute path, or start with "~/", which is
 * expanded because MCP client configs pass env values through without a
 * shell. Anything else throws: a relative path would mean "relative to
 * whatever directory the client happened to start the server in", which is a
 * different ledger per client and one nobody can find. XDG_DATA_HOME is
 * ignored unless it is an absolute path, as the XDG spec requires.
 */
export function defaultDbPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  // The rules of the platform asked about, not the one running, so the
  // Windows branches are tested on Linux and the other way round.
  const absolute = (path: string) => (platform === "win32" ? win32 : posix).isAbsolute(path);
  const explicit = env.RECEIPTS_DB;
  if (explicit) {
    if (explicit === "~") {
      throw new LedgerError(`RECEIPTS_DB is "~", which is a directory. It has to be the path of the ledger file.`);
    }
    if (explicit.startsWith("~/") || (platform === "win32" && explicit.startsWith("~\\"))) {
      return join(home, explicit.slice(2));
    }
    if (!absolute(explicit)) {
      throw new LedgerError(
        `RECEIPTS_DB is "${explicit}". It has to be an absolute path, or start with ~/. A relative path would depend on the directory the client started the server in.`,
      );
    }
    return explicit;
  }
  const xdg = env.XDG_DATA_HOME;
  const base =
    xdg && absolute(xdg)
      ? xdg
      : platform === "win32" && env.LOCALAPPDATA
        ? env.LOCALAPPDATA
        : join(home, ".local", "share");
  return join(base, "receipts", "ledger.db");
}

export class Store {
  readonly #db: DatabaseSync;

  /** Pass ":memory:" for a throwaway ledger. */
  constructor(
    readonly path: string,
    { busyTimeoutMs = 5000 }: StoreOptions = {},
  ) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(path);
    try {
      // Several clients can run this server against the same file at once.
      this.#db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))}; PRAGMA foreign_keys = ON;`);
      this.#migrate();
    } catch (error) {
      // Don't sit on a file we have just refused to use. Windows notices.
      this.#db.close();
      throw error;
    }
  }

  #migrate(): void {
    if (this.#schemaVersion() === SCHEMA_VERSION) return;
    // Look again once the write lock is held. Two clients starting against a
    // new file both see version 0 here, and the second must not create the
    // tables a second time.
    this.#transaction(() => {
      const version = this.#schemaVersion();
      if (version === SCHEMA_VERSION) return;
      if (version !== 0) {
        throw new LedgerError(
          `Ledger at ${this.path} has schema version ${version}; this build understands ${SCHEMA_VERSION}. Upgrade receipts-mcp.`,
        );
      }
      this.#db.exec(SCHEMA);
      this.#db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  }

  #schemaVersion(): number {
    return Number(this.#db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
  }

  #transaction<T>(work: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  add(input: NewPrediction, now: Date): Prediction {
    const id = this.#transaction(() => {
      const { lastInsertRowid } = this.#db
        .prepare(
          "INSERT INTO predictions (claim, probability, who, resolve_by, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(input.claim, input.probability, input.who, input.resolveBy, now.toISOString());
      const insertTag = this.#db.prepare("INSERT OR IGNORE INTO tags (prediction_id, tag) VALUES (?, ?)");
      for (const tag of input.tags) insertTag.run(lastInsertRowid, tag);
      return Number(lastInsertRowid);
    });
    return this.#require(id);
  }

  get(id: number): Prediction | null {
    const row = this.#db.prepare(`${SELECT} WHERE p.id = ?`).get(id);
    return row ? toPrediction(row) : null;
  }

  #require(id: number): Prediction {
    const prediction = this.get(id);
    if (!prediction) throw new LedgerError(`No prediction with id ${id}.`);
    return prediction;
  }

  /**
   * Record an outcome. A prediction that already has one is left alone unless
   * `amend` is set, in which case the previous outcome is kept in the note so
   * the correction is itself on the record.
   */
  resolve(
    id: number,
    outcome: Outcome,
    options: { note?: string | undefined; amend?: boolean | undefined; now: Date },
  ): Prediction {
    return this.#transaction(() => {
      const existing = this.#require(id);
      let note = options.note ?? null;
      if (existing.outcome !== null) {
        if (!options.amend) {
          throw new LedgerError(
            `#${id} was already resolved ${existing.outcome} on ${existing.resolvedAt ? localDate(new Date(existing.resolvedAt)) : "an unknown date"}. Pass amend: true if that was a mistake.`,
          );
        }
        const trail = `(amended: was ${existing.outcome}${existing.note ? `, "${existing.note}"` : ""})`;
        note = note ? `${note} ${trail}` : trail;
      }
      this.#db
        .prepare("UPDATE predictions SET outcome = ?, resolved_at = ?, note = ? WHERE id = ?")
        .run(outcome, options.now.toISOString(), note, id);
      return this.#require(id);
    });
  }

  /** Matching predictions, plus how many matched before the limit was applied. */
  list(filter: ListFilter): { predictions: Prediction[]; total: number } {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.status === "open") where.push("p.outcome IS NULL");
    if (filter.status === "resolved") where.push("p.outcome IS NOT NULL");
    if (filter.status === "overdue") {
      where.push("p.outcome IS NULL AND p.resolve_by < ?");
      params.push(filter.today);
    }
    if (filter.who) {
      where.push("p.who = ?");
      params.push(filter.who);
    }
    if (filter.tag) {
      where.push("EXISTS (SELECT 1 FROM tags t WHERE t.prediction_id = p.id AND t.tag = ?)");
      params.push(filter.tag);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const order =
      filter.status === "resolved"
        ? "p.resolved_at DESC, p.id DESC"
        : filter.status === "all"
          ? "p.id DESC"
          : "p.resolve_by ASC, p.id ASC";

    const count = this.#db.prepare(`SELECT count(*) AS n FROM predictions p ${clause}`).get(...params);
    const limit = filter.limit === undefined ? "" : ` LIMIT ${Math.max(1, Math.trunc(filter.limit))}`;
    const rows = this.#db.prepare(`${SELECT} ${clause} ORDER BY ${order}${limit}`).all(...params);
    return { predictions: rows.map(toPrediction), total: Number(count?.n ?? 0) };
  }

  /** Every prediction, oldest first. */
  all(): Prediction[] {
    return this.#db.prepare(`${SELECT} ORDER BY p.id ASC`).all().map(toPrediction);
  }

  /** Safe to call more than once: shutdown paths overlap. */
  close(): void {
    if (this.#db.isOpen) this.#db.close();
  }
}

function toPrediction(row: Record<string, unknown>): Prediction {
  const tags = typeof row.tags === "string" && row.tags.length > 0 ? row.tags.split(",") : [];
  return {
    id: Number(row.id),
    claim: String(row.claim),
    probability: Number(row.probability),
    who: row.who as Who,
    resolveBy: String(row.resolve_by),
    createdAt: String(row.created_at),
    tags,
    outcome: (row.outcome ?? null) as Outcome | null,
    resolvedAt: typeof row.resolved_at === "string" ? row.resolved_at : null,
    note: typeof row.note === "string" ? row.note : null,
  };
}
