import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LedgerError, Store, defaultDbPath, type NewPrediction } from "../src/store.js";

const at = (iso: string) => new Date(iso);
const NOW = at("2026-03-10T17:00:00Z");

const draft = (overrides: Partial<NewPrediction> = {}): NewPrediction => ({
  claim: "The migration is done by Friday",
  probability: 0.9,
  who: "me",
  resolveBy: "2026-03-13",
  tags: [],
  ...overrides,
});

describe("defaultDbPath", () => {
  it("prefers RECEIPTS_DB over everything", () => {
    expect(defaultDbPath({ RECEIPTS_DB: "/tmp/x.db", XDG_DATA_HOME: "/data" }, "linux", "/home/a")).toBe(
      "/tmp/x.db",
    );
  });

  it("uses XDG_DATA_HOME when set", () => {
    expect(defaultDbPath({ XDG_DATA_HOME: "/data" }, "linux", "/home/a")).toBe(
      join("/data", "receipts", "ledger.db"),
    );
  });

  it("expands a leading ~ in RECEIPTS_DB, since client configs do not go through a shell", () => {
    expect(defaultDbPath({ RECEIPTS_DB: "~/notes/ledger.db" }, "linux", "/home/a")).toBe(
      join("/home/a", "notes", "ledger.db"),
    );
    expect(defaultDbPath({ RECEIPTS_DB: "~\\ledger.db" }, "win32", "C:\\Users\\a")).toBe(
      join("C:\\Users\\a", "ledger.db"),
    );
  });

  it("refuses a relative RECEIPTS_DB instead of opening a ledger wherever the client started it", () => {
    for (const value of ["ledger.db", "./ledger.db", "../ledger.db", "data/ledger.db", "~other/ledger.db", ":memory:"]) {
      expect(() => defaultDbPath({ RECEIPTS_DB: value }, "linux", "/home/a"), value).toThrow(
        `RECEIPTS_DB is "${value}". It has to be an absolute path, or start with ~/.`,
      );
    }
    // A drive-relative path is relative too, and a Windows path is not absolute anywhere else.
    expect(() => defaultDbPath({ RECEIPTS_DB: "ledger.db" }, "win32", "C:\\Users\\a")).toThrow(/absolute path/);
    expect(() => defaultDbPath({ RECEIPTS_DB: "C:ledger.db" }, "win32", "C:\\Users\\a")).toThrow(/absolute path/);
    expect(() => defaultDbPath({ RECEIPTS_DB: "C:\\ledger.db" }, "linux", "/home/a")).toThrow(/absolute path/);
    expect(defaultDbPath({ RECEIPTS_DB: "C:\\data\\ledger.db" }, "win32", "C:\\Users\\a")).toBe("C:\\data\\ledger.db");
    // "~" alone is the home directory, which cannot be a ledger file.
    expect(() => defaultDbPath({ RECEIPTS_DB: "~" }, "linux", "/home/a")).toThrow(/path of the ledger file/);
  });

  it("ignores an empty or relative XDG_DATA_HOME, as the XDG spec says to", () => {
    const fallback = join("/home/a", ".local", "share", "receipts", "ledger.db");
    expect(defaultDbPath({ XDG_DATA_HOME: "" }, "linux", "/home/a")).toBe(fallback);
    expect(defaultDbPath({ XDG_DATA_HOME: "data" }, "linux", "/home/a")).toBe(fallback);
    expect(defaultDbPath({ RECEIPTS_DB: "", XDG_DATA_HOME: "" }, "linux", "/home/a")).toBe(fallback);
  });

  it("falls back to ~/.local/share", () => {
    expect(defaultDbPath({}, "darwin", "/Users/a")).toBe(
      join("/Users/a", ".local", "share", "receipts", "ledger.db"),
    );
  });

  it("uses LOCALAPPDATA on Windows", () => {
    expect(defaultDbPath({ LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" }, "win32", "C:\\Users\\a")).toBe(
      join("C:\\Users\\a\\AppData\\Local", "receipts", "ledger.db"),
    );
  });
});

describe("Store", () => {
  let store: Store;
  beforeEach(() => {
    store = new Store(":memory:");
  });
  afterEach(() => {
    store.close();
  });

  it("starts empty", () => {
    expect(store.all()).toEqual([]);
    expect(store.list({ status: "all", today: "2026-03-10" })).toEqual({ predictions: [], total: 0 });
    expect(store.get(1)).toBeNull();
  });

  it("stores a prediction and hands it back intact", () => {
    const saved = store.add(draft({ tags: ["estimates", "billing"] }), NOW);
    expect(saved).toEqual({
      id: 1,
      claim: "The migration is done by Friday",
      probability: 0.9,
      who: "me",
      resolveBy: "2026-03-13",
      createdAt: "2026-03-10T17:00:00.000Z",
      tags: ["billing", "estimates"],
      outcome: null,
      resolvedAt: null,
      note: null,
    });
    expect(store.get(1)).toEqual(saved);
  });

  it("numbers predictions in order and ignores duplicate tags", () => {
    store.add(draft(), NOW);
    const second = store.add(draft({ tags: ["a", "a", "b"] }), NOW);
    expect(second.id).toBe(2);
    expect(second.tags).toEqual(["a", "b"]);
  });

  it("refuses certainty at the database level too", () => {
    expect(() => store.add(draft({ probability: 1 }), NOW)).toThrow();
    expect(() => store.add(draft({ probability: 0 }), NOW)).toThrow();
    // The failed insert must not leave a half-written row behind.
    expect(store.all()).toEqual([]);
  });

  it("resolves a prediction", () => {
    store.add(draft(), NOW);
    const resolved = store.resolve(1, "false", { note: "Took nine days.", now: at("2026-03-19T09:00:00Z") });
    expect(resolved).toMatchObject({
      outcome: "false",
      resolvedAt: "2026-03-19T09:00:00.000Z",
      note: "Took nine days.",
    });
  });

  it("says so when the id does not exist", () => {
    expect(() => store.resolve(42, "true", { now: NOW })).toThrow(new LedgerError("No prediction with id 42."));
  });

  it("will not quietly overwrite an outcome", () => {
    store.add(draft(), NOW);
    store.resolve(1, "true", { now: NOW });
    expect(() => store.resolve(1, "false", { now: NOW })).toThrow(/already resolved true on 2026-03-10.*amend/);
    expect(store.get(1)?.outcome).toBe("true");
  });

  it("amends on request and keeps the earlier outcome on the record", () => {
    store.add(draft(), NOW);
    store.resolve(1, "true", { note: "Shipped.", now: NOW });
    const amended = store.resolve(1, "false", { note: "Rolled back.", amend: true, now: NOW });
    expect(amended.outcome).toBe("false");
    expect(amended.note).toBe('Rolled back. (amended: was true, "Shipped.")');

    const again = store.resolve(1, "void", { amend: true, now: NOW });
    expect(again.note).toBe('(amended: was false, "Rolled back. (amended: was true, "Shipped.")")');
  });

  describe("list", () => {
    beforeEach(() => {
      store.add(draft({ claim: "overdue mine", resolveBy: "2026-03-01", tags: ["estimates"] }), NOW); // 1
      store.add(draft({ claim: "due today", resolveBy: "2026-03-10" }), NOW); // 2
      store.add(draft({ claim: "future model", resolveBy: "2026-04-01", who: "model", tags: ["debugging"] }), NOW); // 3
      store.add(draft({ claim: "resolved early", resolveBy: "2026-02-01", tags: ["estimates"] }), NOW); // 4
      store.add(draft({ claim: "voided", resolveBy: "2026-02-02", who: "model" }), NOW); // 5
      store.resolve(4, "true", { now: at("2026-03-05T00:00:00Z") });
      store.resolve(5, "void", { now: at("2026-03-06T00:00:00Z") });
    });

    const ids = (filter: Parameters<Store["list"]>[0]) => store.list(filter).predictions.map((p) => p.id);
    const today = "2026-03-10";

    it("lists open predictions soonest first, overdue ones included", () => {
      expect(ids({ status: "open", today })).toEqual([1, 2, 3]);
    });

    it("counts a prediction as overdue only after its date has passed", () => {
      expect(ids({ status: "overdue", today })).toEqual([1]);
      expect(ids({ status: "overdue", today: "2026-03-11" })).toEqual([1, 2]);
    });

    it("lists resolved predictions most recent first, void included", () => {
      expect(ids({ status: "resolved", today })).toEqual([5, 4]);
    });

    it("lists everything newest first", () => {
      expect(ids({ status: "all", today })).toEqual([5, 4, 3, 2, 1]);
    });

    it("filters by who and by tag, together or apart", () => {
      expect(ids({ status: "all", today, who: "model" })).toEqual([5, 3]);
      expect(ids({ status: "all", today, tag: "estimates" })).toEqual([4, 1]);
      expect(ids({ status: "open", today, who: "me", tag: "estimates" })).toEqual([1]);
      expect(ids({ status: "all", today, tag: "nope" })).toEqual([]);
    });

    it("reports the full count when the limit cuts the list short", () => {
      const { predictions, total } = store.list({ status: "all", today, limit: 2 });
      expect(predictions.map((p) => p.id)).toEqual([5, 4]);
      expect(total).toBe(5);
    });

    it("is not fooled by SQL in a tag", () => {
      expect(ids({ status: "all", today, tag: "x' OR '1'='1" })).toEqual([]);
    });
  });
});

describe("Store on disk", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "receipts-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates missing directories and survives being reopened", () => {
    const path = join(dir, "nested", "deeper", "ledger.db");
    const first = new Store(path);
    first.add(draft({ tags: ["estimates"] }), NOW);
    first.resolve(1, "false", { now: NOW });
    first.close();

    const second = new Store(path);
    expect(second.all()).toHaveLength(1);
    expect(second.get(1)).toMatchObject({ outcome: "false", tags: ["estimates"] });
    expect(second.add(draft(), NOW).id).toBe(2);
    second.close();
  });

  it("lets two connections share one ledger", () => {
    const path = join(dir, "ledger.db");
    const a = new Store(path);
    const b = new Store(path);
    a.add(draft({ claim: "from a" }), NOW);
    b.add(draft({ claim: "from b" }), NOW);
    expect(a.all().map((p) => p.claim)).toEqual(["from a", "from b"]);
    a.close();
    b.close();
  });

  it("refuses a ledger written by a newer version, and lets go of the file", () => {
    const path = join(dir, "ledger.db");
    new Store(path).close();
    const future = new DatabaseSync(path);
    future.exec("PRAGMA user_version = 99");
    future.close();

    expect(() => new Store(path)).toThrow(/schema version 99/);
    // On Windows an open handle would make this throw.
    rmSync(path);
  });
});

describe("closing", () => {
  it("can be asked twice, because shutdown paths overlap", () => {
    const store = new Store(":memory:");
    store.close();
    expect(() => {
      store.close();
    }).not.toThrow();
  });
});
