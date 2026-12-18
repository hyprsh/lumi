import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderUnicodeCompact } from "uqr";
import { pairDevice } from "../src/auth.ts";
import { openDatabase } from "../src/db.ts";
import { createUser } from "../src/store.ts";

let dir: string;
let dbPath: string;
const profile = { locale: "de-DE", timeZone: "Europe/Berlin" };

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "lumi-admin-"));
  dbPath = join(dir, "test.sqlite");
  const db = openDatabase(dbPath);
  createUser(db, { name: "Anna", role: "admin", ...profile });
  db.close();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(script: string, args: string[], env: Record<string, string | undefined> = {}) {
  const result = Bun.spawnSync([process.execPath, `src/${script}.ts`, ...args], {
    cwd: join(import.meta.dir, ".."),
    // Empty, not absent: Bun fills an absent variable from a local .env file.
    env: { PATH: process.env.PATH, LUMI_DB: dbPath, LUMI_URL: "https://lumi.example.ts.net", LUMI_LOCALE: "", ...env },
  });
  return { ok: result.exitCode === 0, out: result.stdout.toString(), err: result.stderr.toString() };
}

const codeOf = (out: string) => /^Code: (\S+)$/m.exec(out)?.[1] ?? "";
/** The users and the pending codes: an error path must leave both as they were. */
const state = () => {
  const db = openDatabase(dbPath);
  const rows = {
    users: db.query("SELECT id, name, locale FROM users ORDER BY id").all(),
    codes: db.query("SELECT code_hash, user_id FROM pairing_codes ORDER BY code_hash").all(),
  };
  db.close();
  return JSON.stringify(rows);
};
const userCount = () => (JSON.parse(state()) as { users: unknown[] }).users.length;
const localeOf = (name: string) => {
  const db = openDatabase(dbPath);
  const row = db.query<{ locale: string }, [string]>("SELECT locale FROM users WHERE name = ? ORDER BY id").get(name);
  db.close();
  return row?.locale;
};

describe("admin:create", () => {
  test("prints headline, code, URL and QR", () => {
    const { ok, out } = run("admin-create", ["Cara"]);
    expect(ok).toBe(true);
    const headline = out.split("\n")[0] as string;
    expect(headline).toMatch(/^Admin Cara created\. Pair a device within 15 minutes \(until \d{4}-.*Z\)\.$/);
    const code = codeOf(out);
    const url = `lumi://pair?server=${encodeURIComponent("https://lumi.example.ts.net")}&code=${code}`;
    expect(out).toBe(
      `${headline}\nLocale: de-DE\nDatabase: ${dbPath}\nCode: ${code}\nURL:  ${url}\n\n${renderUnicodeCompact(url)}\n`,
    );
    expect(localeOf("Cara")).toBe("de-DE");
  });

  test("a new admin gets LUMI_LOCALE", () => {
    const { ok, out } = run("admin-create", ["Dora"], { LUMI_LOCALE: "de-CH" });
    expect(ok).toBe(true);
    expect(out).toContain("\nLocale: de-CH\n");
    expect(localeOf("Dora")).toBe("de-CH");
  });

  test("a locale given as the second argument wins over LUMI_LOCALE", () => {
    const { ok, out } = run("admin-create", ["Emil", "de-CH"], { LUMI_LOCALE: "en-GB" });
    expect(ok).toBe(true);
    expect(out).toContain("\nLocale: de-CH\n");
    expect(localeOf("Emil")).toBe("de-CH");
  });

  test("an invalid locale is an error and creates nothing", () => {
    const before = state();
    const argument = run("admin-create", ["Fritz", "not a locale"]);
    expect(argument.ok).toBe(false);
    expect(argument.err).toContain("Invalid locale: not a locale");
    const setting = run("admin-create", ["Fritz"], { LUMI_LOCALE: "not a locale" });
    expect(setting.ok).toBe(false);
    expect(setting.err).toContain("LUMI_LOCALE is not a valid locale: not a locale");
    expect(state()).toBe(before);
  });
});

describe("admin:locale", () => {
  test("switches an existing user's locale and nothing else", () => {
    const db = openDatabase(dbPath);
    const gina = createUser(db, { name: "Gina", role: "member", ...profile });
    db.close();
    const { ok, out } = run("admin-locale", ["Gina", "de-CH"]);
    expect(ok).toBe(true);
    expect(out).toBe(`Gina (id ${gina.id}) now has the locale de-CH, before de-DE.\nDatabase: ${dbPath}\n`);
    expect(localeOf("Gina")).toBe("de-CH");
  });

  test("an unknown name, an invalid locale and a missing argument are errors that change nothing", () => {
    const before = state();
    const unknown = run("admin-locale", ["Zoe", "de-CH"]);
    expect(unknown.ok).toBe(false);
    expect(unknown.err).toContain("No user named Zoe");
    const invalid = run("admin-locale", ["Anna", "not a locale"]);
    expect(invalid.ok).toBe(false);
    expect(invalid.err).toContain("Invalid locale: not a locale");
    const missing = run("admin-locale", ["Anna"]);
    expect(missing.ok).toBe(false);
    expect(missing.err).toContain("Usage: bun run admin:locale <name> <locale> [id]");
    expect(state()).toBe(before);
  });

  test("a missing database is an error that names the file and creates nothing", () => {
    const missing = join(dir, "nowhere.sqlite");
    const { ok, err } = run("admin-locale", ["Anna", "de-CH"], { LUMI_DB: missing });
    expect(ok).toBe(false);
    expect(err).toContain(`No database at ${missing}`);
    expect(existsSync(missing)).toBe(false);
  });

  test("several users with one name need an id", () => {
    const db = openDatabase(dbPath);
    const first = createUser(db, { name: "Hans", role: "member", ...profile });
    const second = createUser(db, { name: "Hans", role: "member", ...profile });
    db.close();
    const before = state();
    const ambiguous = run("admin-locale", ["Hans", "de-CH"]);
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.err).toContain(`ids ${first.id}, ${second.id}`);
    expect(ambiguous.err).toContain(`bun run admin:locale "Hans" <locale> <id>`);
    expect(state()).toBe(before);
    expect(run("admin-locale", ["Hans", "de-CH", String(second.id)]).ok).toBe(true);
    const db2 = openDatabase(dbPath);
    const locales = db2.query("SELECT locale FROM users WHERE name = 'Hans' ORDER BY id").all();
    db2.close();
    expect(locales).toEqual([{ locale: "de-DE" }, { locale: "de-CH" }]);
  });
});

describe("admin:pair", () => {
  test("a new code pairs a device for the existing user", () => {
    const before = userCount();
    const { ok, out } = run("admin-pair", ["Anna"]);
    expect(ok).toBe(true);
    expect(out).toContain("An earlier unused code for this user no longer works.");
    expect(out).toContain(`\nLocale: de-DE\nDatabase: ${dbPath}\n`);
    expect(out).toContain(`URL:  lumi://pair?server=${encodeURIComponent("https://lumi.example.ts.net")}&code=`);
    const db = openDatabase(dbPath);
    const anna = db.query<{ id: number }, []>("SELECT id FROM users WHERE name = 'Anna'").get();
    const paired = pairDevice(db, codeOf(out), "Phone", "ios", Date.now());
    db.close();
    expect(paired?.user.id).toBe(anna?.id);
    expect(userCount()).toBe(before);
  });

  test("a second call makes the first code invalid", () => {
    const first = codeOf(run("admin-pair", ["Anna"]).out);
    const second = codeOf(run("admin-pair", ["Anna"]).out);
    const db = openDatabase(dbPath);
    expect(pairDevice(db, first, "Phone", "ios", Date.now())).toBeUndefined();
    expect(pairDevice(db, second, "Phone", "ios", Date.now())?.user.name).toBe("Anna");
    db.close();
  });

  test("an unknown name is an error and creates nothing", () => {
    run("admin-pair", ["Anna"]); // a pending code that an error must not cancel
    const before = state();
    const { ok, err, out } = run("admin-pair", ["Zoe"]);
    expect(ok).toBe(false);
    expect(err).toContain("No user named Zoe");
    expect(out).toBe("");
    expect(state()).toBe(before);
  });

  test("a missing database is an error that names the file and creates nothing", () => {
    const missing = join(dir, "nowhere.sqlite");
    const { ok, err } = run("admin-pair", ["Anna"], { LUMI_DB: missing });
    expect(ok).toBe(false);
    expect(err).toContain(`No database at ${missing}`);
    expect(existsSync(missing)).toBe(false);
  });

  test("several users with one name need an id", () => {
    const db = openDatabase(dbPath);
    const second = createUser(db, { name: "Ben", role: "member", ...profile });
    const third = createUser(db, { name: "Ben", role: "member", ...profile });
    db.close();
    run("admin-pair", ["Ben", String(second.id)]); // a pending code that an error must not cancel
    const before = state();
    const ambiguous = run("admin-pair", ["Ben"]);
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.err).toContain(`ids ${second.id}, ${third.id}`);
    expect(ambiguous.err).toContain(`bun run admin:pair "Ben" <id>`);
    expect(run("admin-pair", ["Ben", "1"]).ok).toBe(false); // Anna's id
    expect(state()).toBe(before);
    const chosen = run("admin-pair", ["Ben", String(third.id)]);
    expect(chosen.ok).toBe(true);
    const db2 = openDatabase(dbPath);
    expect(pairDevice(db2, codeOf(chosen.out), "Phone", "ios", Date.now())?.user.id).toBe(third.id);
    db2.close();
  });

  test("missing LUMI_URL is an error", () => {
    // Empty, not absent: Bun fills an absent variable from a local .env file.
    const { ok, err } = run("admin-pair", ["Anna"], { LUMI_URL: "" });
    expect(ok).toBe(false);
    expect(err).toContain("LUMI_URL is not set");
  });
});
