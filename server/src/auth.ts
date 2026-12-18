import type { Database } from "bun:sqlite";
import { ForbiddenError, NotFoundError, createUser as insertUser, removeAuthor, type User } from "./store.ts";

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
const CODE_LENGTH = 10;
const CODE_LIFETIME_MS = 15 * 60_000;
const LAST_SEEN_INTERVAL_MS = 60_000;

export type Device = { id: number; name: string; platform: string; lastSeenAt: number | null };

/** True for a locale Intl knows. Intl accepts unknown locales silently, so this checks by hand. */
export function validLocale(locale: string): boolean {
  try {
    return Intl.DateTimeFormat.supportedLocalesOf(locale).length > 0;
  } catch {
    return false;
  }
}

/** The locale of new users without one: `LUMI_LOCALE`, default de-DE. Throws on an invalid locale. */
export function defaultLocale(value = process.env.LUMI_LOCALE): string {
  if (!value) return "de-DE";
  if (!validLocale(value)) throw new Error(`LUMI_LOCALE is not a valid locale: ${value}`);
  return value;
}

/** A refused action with a code the API passes on to the app. */
export class RuleError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// Codes and tokens are high-entropy random secrets, so a fast hash is right (no salt or stretching needed).
// Neither the plain secret nor its hash may ever be logged.
function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function randomCode(): string {
  // Reject bytes from the biased tail so every character is equally likely.
  const limit = 256 - (256 % CODE_ALPHABET.length);
  let code = "";
  while (code.length < CODE_LENGTH) {
    for (const byte of crypto.getRandomValues(new Uint8Array(CODE_LENGTH))) {
      if (byte < limit && code.length < CODE_LENGTH) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
    }
  }
  return code;
}

function normalizeCode(input: string): string {
  return input.trim().toUpperCase().replace(/[\s-]/g, "");
}

export function pairingUrl(serverUrl: string, code: string): string {
  return `lumi://pair?server=${encodeURIComponent(serverUrl)}&code=${code}`;
}

// Revocation must reach open sockets: a connection registers a close callback for its device.
const revokeListeners = new Map<number, Set<() => void>>();

/** Calls `close` when the device is revoked or its user is deleted. Returns the function that unregisters it. */
export function onRevoke(deviceId: number, close: () => void): () => void {
  const listeners = revokeListeners.get(deviceId) ?? new Set();
  listeners.add(close);
  revokeListeners.set(deviceId, listeners);
  return () => {
    listeners.delete(close);
    if (listeners.size === 0 && revokeListeners.get(deviceId) === listeners) revokeListeners.delete(deviceId);
  };
}

function closeSockets(deviceIds: number[]) {
  for (const id of deviceIds) {
    for (const close of [...(revokeListeners.get(id) ?? [])]) {
      try {
        close();
      } catch (error) {
        console.error(error);
      }
    }
  }
}

function requireAdmin(db: Database, adminId: number) {
  if (!db.query("SELECT 1 FROM users WHERE id = ? AND role = 'admin'").get(adminId)) {
    throw new ForbiddenError("Admin only");
  }
}

const USER_COLUMNS = "id, name, role, locale, time_zone AS timeZone, voice";
const DEVICE_COLUMNS = "id, name, platform, last_seen_at AS lastSeenAt";

/** A new code replaces the user's older unused ones. */
export function createPairingCode(db: Database, userId: number, now: number): { code: string; expiresAt: number } {
  const code = randomCode();
  const expiresAt = now + CODE_LIFETIME_MS;
  db.transaction(() => {
    db.query("DELETE FROM pairing_codes WHERE user_id = ?").run(userId);
    db.query("INSERT INTO pairing_codes (code_hash, user_id, expires_at) VALUES (?, ?, ?)").run(
      sha256(code),
      userId,
      expiresAt,
    );
  })();
  return { code, expiresAt };
}

/** Wrong, expired and used codes all give undefined. A code is deleted when used or when seen expired. */
export function pairDevice(
  db: Database,
  code: string,
  deviceName: string,
  platform: string,
  now: number,
): { token: string; user: User; device: Device } | undefined {
  return db.transaction(() => {
    const hash = sha256(normalizeCode(code));
    const row = db
      .query<{ userId: number; expiresAt: number }, [string]>(
        "SELECT user_id AS userId, expires_at AS expiresAt FROM pairing_codes WHERE code_hash = ?",
      )
      .get(hash);
    if (!row) return undefined;
    db.query("DELETE FROM pairing_codes WHERE code_hash = ?").run(hash);
    if (row.expiresAt <= now) return undefined;
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const device = db
      .query<Device, [number, string, string, string, number]>(
        `INSERT INTO devices (user_id, name, platform, token_hash, last_seen_at) VALUES (?, ?, ?, ?, ?)
         RETURNING ${DEVICE_COLUMNS}`,
      )
      .get(row.userId, deviceName, platform, sha256(token), now);
    const user = db.query<User, [number]>(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).get(row.userId);
    if (!device || !user) throw new Error("Pairing wrote no row");
    return { token, user, device };
  })();
}

/** The user and device of a token, or undefined. Touches last_seen_at at most once a minute. */
export function authenticate(db: Database, token: string, now: number): { user: User; device: Device } | undefined {
  const row = db
    .query<{ userId: number; deviceId: number }, [string]>(
      "SELECT user_id AS userId, id AS deviceId FROM devices WHERE token_hash = ?",
    )
    .get(sha256(token));
  if (!row) return undefined;
  db.query("UPDATE devices SET last_seen_at = ? WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at <= ?)").run(
    now,
    row.deviceId,
    now - LAST_SEEN_INTERVAL_MS,
  );
  const user = db.query<User, [number]>(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).get(row.userId);
  const device = db.query<Device, [number]>(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE id = ?`).get(row.deviceId);
  if (!user || !device) throw new Error("Authenticated device is missing");
  return { user, device };
}

export function updateProfile(
  db: Database,
  userId: number,
  changes: { name?: string; locale?: string; timeZone?: string; voice?: string },
): User {
  const user = db
    .query<User, [string | null, string | null, string | null, string | null, number]>(
      `UPDATE users SET name = coalesce(?, name), locale = coalesce(?, locale), time_zone = coalesce(?, time_zone),
         voice = coalesce(?, voice) WHERE id = ? RETURNING ${USER_COLUMNS}`,
    )
    .get(changes.name ?? null, changes.locale ?? null, changes.timeZone ?? null, changes.voice ?? null, userId);
  if (!user) throw new Error("Profile of an authenticated user is missing");
  return user;
}

export function listDevices(db: Database, userId: number): Device[] {
  return db.query<Device, [number]>(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE user_id = ? ORDER BY id`).all(userId);
}

/** Returns false if the device is not the user's. Open sockets of the device are closed. */
export function revokeDevice(db: Database, userId: number, deviceId: number): boolean {
  const result = db.query("DELETE FROM devices WHERE id = ? AND user_id = ?").run(deviceId, userId);
  if (result.changes === 0) return false;
  closeSockets([deviceId]);
  return true;
}

export function adminListDevices(db: Database, adminId: number, userId: number): Device[] {
  requireAdmin(db, adminId);
  return listDevices(db, userId);
}

export function adminRevokeDevice(db: Database, adminId: number, userId: number, deviceId: number): boolean {
  requireAdmin(db, adminId);
  return revokeDevice(db, userId, deviceId);
}

export function listUsers(db: Database, adminId: number): User[] {
  requireAdmin(db, adminId);
  return db.query<User, []>(`SELECT ${USER_COLUMNS} FROM users ORDER BY id`).all();
}

export function createUser(db: Database, adminId: number, user: Omit<User, "id" | "voice">): User {
  requireAdmin(db, adminId);
  return insertUser(db, user);
}

/** What deleting the user removes (private memories, conversations, devices) and keeps (family memories they wrote). */
export function deletionPreview(
  db: Database,
  adminId: number,
  userId: number,
): { privateMemories: number; familyMemories: number; conversations: number; devices: number } {
  requireAdmin(db, adminId);
  const counts = db
    .query<{ privateMemories: number; familyMemories: number; conversations: number; devices: number }, number[]>(
      `SELECT (SELECT count(*) FROM memories WHERE owner_user_id = u.id AND scope = 'user') AS privateMemories,
         (SELECT count(*) FROM memories WHERE owner_user_id = u.id AND scope = 'family') AS familyMemories,
         (SELECT count(*) FROM conversations WHERE user_id = u.id) AS conversations,
         (SELECT count(*) FROM devices WHERE user_id = u.id) AS devices
       FROM users u WHERE u.id = ?`,
    )
    .get(userId);
  if (!counts) throw new NotFoundError();
  return counts;
}

/**
 * Deletes a user with their private memories, devices, codes and conversations, and closes their open sockets. Family
 * memories they wrote stay without an author. Refused for yourself, which also protects the last admin.
 */
export function deleteUser(db: Database, adminId: number, userId: number): boolean {
  const deviceIds = db.transaction(() => {
    requireAdmin(db, adminId);
    if (adminId === userId) throw new RuleError("bad_request", "You cannot delete yourself");
    const ids = db.query<{ id: number }, [number]>("SELECT id FROM devices WHERE user_id = ?").all(userId);
    removeAuthor(db, userId);
    const result = db.query("DELETE FROM users WHERE id = ?").run(userId);
    return result.changes > 0 ? ids.map((row) => row.id) : undefined;
  })();
  if (!deviceIds) return false;
  closeSockets(deviceIds);
  return true;
}
