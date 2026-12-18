import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import {
  adminListDevices,
  adminRevokeDevice,
  authenticate,
  createPairingCode,
  createUser,
  deleteUser,
  listDevices,
  listUsers,
  onRevoke,
  pairDevice,
  revokeDevice,
} from "../src/auth.ts";
import { openDatabase } from "../src/db.ts";
import { ForbiddenError, createMemory, createUser as insertUser } from "../src/store.ts";

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;
const profile = { locale: "de-DE", timeZone: "Europe/Berlin" };

let db: Database;
let anna: number; // admin
let ben: number; // member

beforeEach(() => {
  db = openDatabase(":memory:");
  anna = insertUser(db, { name: "Anna", role: "admin", ...profile }).id;
  ben = insertUser(db, { name: "Ben", role: "member", ...profile }).id;
});

function pair(userId: number, now = T0, name = "Phone") {
  const { code } = createPairingCode(db, userId, now);
  const paired = pairDevice(db, code, name, "ios", now);
  if (!paired) throw new Error("pairing failed");
  return paired;
}

describe("pairing codes", () => {
  test("a code has 10 characters from the safe alphabet and lasts 15 minutes", () => {
    const { code, expiresAt } = createPairingCode(db, ben, T0);
    expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTVWXYZ23456789]{10}$/);
    expect(expiresAt).toBe(T0 + 15 * MINUTE);
  });

  test("a code works once, then fails like a wrong code", () => {
    const { code } = createPairingCode(db, ben, T0);
    expect(pairDevice(db, code, "Phone", "ios", T0)?.user.id).toBe(ben);
    expect(pairDevice(db, code, "Phone", "ios", T0)).toBeUndefined();
    expect(pairDevice(db, "AAAAAAAAAA", "Phone", "ios", T0)).toBeUndefined();
  });

  test("an expired code fails and is deleted", () => {
    const { code } = createPairingCode(db, ben, T0);
    expect(pairDevice(db, code, "Phone", "ios", T0 + 15 * MINUTE)).toBeUndefined();
    expect(db.query("SELECT count(*) AS n FROM pairing_codes").get()).toEqual({ n: 0 });
    expect(listDevices(db, ben)).toEqual([]);
  });

  test("input is trimmed, upper-cased and stripped of spaces and dashes", () => {
    const { code } = createPairingCode(db, ben, T0);
    const typed = ` ${code.slice(0, 5).toLowerCase()}-${code.slice(5, 7)} ${code.slice(7)} `;
    expect(pairDevice(db, typed, "Phone", "ios", T0)).toBeDefined();
  });

  test("a new code replaces the user's older unused codes", () => {
    const first = createPairingCode(db, ben, T0);
    const other = createPairingCode(db, anna, T0);
    const second = createPairingCode(db, ben, T0);
    expect(pairDevice(db, first.code, "Phone", "ios", T0)).toBeUndefined();
    expect(pairDevice(db, second.code, "Phone", "ios", T0)).toBeDefined();
    expect(pairDevice(db, other.code, "Phone", "ios", T0)).toBeDefined();
  });

  test("neither codes nor tokens are stored in plain text", () => {
    const { code } = createPairingCode(db, ben, T0);
    const hashes = db.query<{ code_hash: string }, []>("SELECT code_hash FROM pairing_codes").all();
    expect(hashes.map((row) => row.code_hash)).not.toContain(code);
    expect(hashes[0]?.code_hash).toMatch(/^[0-9a-f]{64}$/);
    const paired = pairDevice(db, code, "Phone", "ios", T0);
    const tokens = db.query<{ token_hash: string }, []>("SELECT token_hash FROM devices").all();
    expect(tokens.map((row) => row.token_hash)).not.toContain(paired?.token);
    expect(tokens[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("tokens", () => {
  test("a token authenticates; a revoked or unknown token does not", () => {
    const { token, device } = pair(ben);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(authenticate(db, token, T0)?.user.id).toBe(ben);
    expect(revokeDevice(db, ben, device.id)).toBe(true);
    expect(authenticate(db, token, T0)).toBeUndefined();
    expect(authenticate(db, "nope", T0)).toBeUndefined();
  });

  test("last_seen_at is updated at most once a minute", () => {
    const { token, device } = pair(ben);
    const seen = () => listDevices(db, ben).find((d) => d.id === device.id)?.lastSeenAt;
    expect(seen()).toBe(T0);
    authenticate(db, token, T0 + 30_000);
    expect(seen()).toBe(T0);
    authenticate(db, token, T0 + MINUTE);
    expect(seen()).toBe(T0 + MINUTE);
  });
});

describe("devices", () => {
  test("a user revokes only their own devices", () => {
    const annas = pair(anna);
    const bens = pair(ben);
    expect(revokeDevice(db, ben, annas.device.id)).toBe(false);
    expect(authenticate(db, annas.token, T0)).toBeDefined();
    expect(listDevices(db, ben).map((d) => d.id)).toEqual([bens.device.id]);
  });

  test("an admin lists and revokes another user's device; a member cannot", () => {
    const bens = pair(ben);
    expect(adminListDevices(db, anna, ben).map((d) => d.id)).toEqual([bens.device.id]);
    expect(() => adminListDevices(db, ben, ben)).toThrow(ForbiddenError);
    expect(() => adminRevokeDevice(db, ben, ben, bens.device.id)).toThrow(ForbiddenError);
    expect(adminRevokeDevice(db, anna, anna, bens.device.id)).toBe(false);
    expect(adminRevokeDevice(db, anna, ben, bens.device.id)).toBe(true);
    expect(authenticate(db, bens.token, T0)).toBeUndefined();
  });
});

describe("users", () => {
  test("only admins list, create and delete users", () => {
    expect(listUsers(db, anna).map((u) => u.name)).toEqual(["Anna", "Ben"]);
    expect(() => listUsers(db, ben)).toThrow(ForbiddenError);
    expect(() => createUser(db, ben, { name: "Cleo", role: "member", ...profile })).toThrow(ForbiddenError);
    expect(() => deleteUser(db, ben, anna)).toThrow(ForbiddenError);
    expect(createUser(db, anna, { name: "Cleo", role: "member", ...profile }).name).toBe("Cleo");
  });

  test("the last admin and yourself cannot be deleted", () => {
    expect(() => deleteUser(db, anna, anna)).toThrow("yourself");
    const cleo = createUser(db, anna, { name: "Cleo", role: "admin", ...profile });
    expect(() => deleteUser(db, cleo.id, cleo.id)).toThrow("yourself");
    deleteUser(db, anna, cleo.id);
    expect(listUsers(db, anna)).toHaveLength(2);
  });

  test("a user with memories is deleted with their private memories; their family memory stays", () => {
    createMemory(db, ben, { scope: "user", content: "Mag Tee", createdBy: "user" });
    const family = createMemory(db, ben, { scope: "family", content: "Tee ist im Schrank", createdBy: "user" });
    const { token } = pair(ben);
    expect(deleteUser(db, anna, ben)).toBe(true);
    expect(authenticate(db, token, T0)).toBeUndefined();
    expect(db.query("SELECT id, owner_user_id AS owner FROM memories").all()).toEqual([{ id: family.id, owner: null }]);
  });

  test("deleting a user removes their devices and codes", () => {
    const { token } = pair(ben);
    createPairingCode(db, ben, T0);
    deleteUser(db, anna, ben);
    expect(authenticate(db, token, T0)).toBeUndefined();
    expect(db.query("SELECT count(*) AS n FROM pairing_codes").get()).toEqual({ n: 0 });
  });
});

describe("open sockets", () => {
  test("a throwing close callback does not leave the other sockets open", () => {
    const { device } = pair(ben);
    const closed: string[] = [];
    const unregister: (() => void)[] = [];
    const log = console.error;
    console.error = () => {};
    try {
      unregister.push(
        onRevoke(device.id, () => {
          throw new Error("boom");
        }),
        onRevoke(device.id, () => closed.push("second")),
      );
      revokeDevice(db, ben, device.id);
    } finally {
      for (const off of unregister) off();
      console.error = log;
    }
    expect(closed).toEqual(["second"]);
  });

  // A stand-in for the voice socket: authenticates with a bearer token and registers itself.
  function startSocketServer() {
    return Bun.serve<{ deviceId: number; unregister?: () => void }>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, server) {
        const token = req.headers.get("authorization")?.replace("Bearer ", "") ?? "";
        const auth = authenticate(db, token, T0);
        if (!auth) return new Response("no", { status: 401 });
        server.upgrade(req, { data: { deviceId: auth.device.id } });
      },
      websocket: {
        open(ws) {
          ws.data.unregister = onRevoke(ws.data.deviceId, () => ws.close(4401, "revoked"));
        },
        close(ws) {
          ws.data.unregister?.();
        },
        message() {},
      },
    });
  }

  function connect(server: ReturnType<typeof startSocketServer>, token: string) {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}`, { headers: { Authorization: `Bearer ${token}` } });
    const closed = new Promise<number>((resolve) => socket.addEventListener("close", (e) => resolve(e.code)));
    const opened = new Promise<void>((resolve) => socket.addEventListener("open", () => resolve()));
    return { socket, closed, opened };
  }

  test("revoking a device closes its socket, not the others", async () => {
    const server = startSocketServer();
    try {
      const target = pair(ben);
      const bystander = pair(anna);
      const a = connect(server, target.token);
      const b = connect(server, bystander.token);
      await Promise.all([a.opened, b.opened]);
      revokeDevice(db, ben, target.device.id);
      expect(await a.closed).toBe(4401);
      expect(b.socket.readyState).toBe(WebSocket.OPEN);
      b.socket.close();
    } finally {
      await server.stop(true);
    }
  });

  test("deleting a user closes their sockets", async () => {
    const server = startSocketServer();
    try {
      const { token } = pair(ben);
      const a = connect(server, token);
      await a.opened;
      deleteUser(db, anna, ben);
      expect(await a.closed).toBe(4401);
    } finally {
      await server.stop(true);
    }
  });
});
