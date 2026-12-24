import { createHash, randomBytes, randomInt } from "node:crypto";
import type { NewInvitation } from "@browsernet/contracts";
import { createArea, type Database, dropArea, enterArea, inArea, type Sql } from "@browsernet/core";
import type { PhoneSeat } from "@browsernet/texting";
import { z } from "zod";
import { type KnownPhone, KnownPhoneSchema } from "./phone.ts";
import type { SecretFile } from "@browsernet/contracts/secret-file";
import { createKept, getKept, keptIn, putKept, SealError, type Vault } from "./vault.ts";

/** What belongs to nobody in particular. Everybody else has an area of their own. */
const SHARED_AREA = "browsernet_people";
const DAY_MS = 24 * 60 * 60_000;
const INVITATION_TTL_MS = 30 * DAY_MS;
/** Without being used. */
const SESSION_IDLE_MS = 30 * DAY_MS;
const SESSION_MAX_MS = 180 * DAY_MS;
const SESSION_USED_STEP_MS = 5 * 60_000;
const MAX_SESSIONS = 20;

/** 100 bits. It names the person's part of the database and is part of their agents' tokens. */
const ID_LENGTH = 20;
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
export const PERSON_ID = /^[a-z2-7]{20}$/;
/** Without i, l, o and u, which are easily misread. */
const CODE_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const CODE_LENGTH = 16;

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS people (id text PRIMARY KEY, phone text NOT NULL UNIQUE, created_at timestamptz NOT NULL)",
  "CREATE TABLE IF NOT EXISTS sessions (hash text PRIMARY KEY, person_id text NOT NULL REFERENCES people (id) ON DELETE CASCADE, browser text, created_at timestamptz NOT NULL, used_at timestamptz NOT NULL)",
  "CREATE INDEX IF NOT EXISTS sessions_person ON sessions (person_id)",
  "CREATE TABLE IF NOT EXISTS invitations (hash text PRIMARY KEY, created_at timestamptz NOT NULL, expires_at timestamptz NOT NULL, used_at timestamptz)",
  "CREATE TABLE IF NOT EXISTS seats (id text PRIMARY KEY, held_until timestamptz NOT NULL)",
];

const HOLD_SEAT = "INSERT INTO seats (id, held_until) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET held_until = excluded.held_until";

const InstantSchema = z.union([z.date(), z.string()]).transform((value) => new Date(value).toISOString());
const PersonRowSchema = z.object({ id: z.string().regex(PERSON_ID), phone: z.string(), created_at: InstantSchema });
const SessionRowSchema = z.object({ hash: z.string(), person_id: z.string(), browser: z.string().nullable(), created_at: InstantSchema, used_at: InstantSchema });
type SessionRow = z.infer<typeof SessionRowSchema>;
const IdRowSchema = z.object({ id: z.string() });

export interface Person {
  id: string;
  createdAt: string;
}

/** Their own part of the database. */
export interface PersonArea {
  /** Only finds this person's tables. */
  database: Database;
  file(name: "agents" | "texts" | "helper" | "shop-account" | "phone" | "phone-state"): SecretFile;
}

export interface Session {
  /** Tells the sessions of one person apart. It is of no use without the token. */
  id: string;
  personId: string;
}

export interface NewPerson {
  owner: string;
  invitation: string;
  seat: PhoneSeat;
  /** Where the line to their phone starts. */
  lineState: unknown;
}

/**
 * Everybody who has an account, and how they get in. Phone numbers are only in each person's own encrypted part.
 *
 * A place at the phone service is either somebody's, or on a list of those that will have to be given back. It
 * changes sides in the same transaction as the account, so that nobody's place is given back and none is forgotten.
 */
export interface People {
  /** Looks again who there is when that is not certain, because the answer to a change got lost. */
  refresh(): Promise<void>;
  everybody(): Person[];
  /** Takes the phone as `readOwner` returns it. */
  find(owner: string): Person | null;
  get(id: string): Person | null;
  area(id: string): PersonArea;
  /** What belongs to nobody in particular. */
  sharedFile(name: "phone-hub" | "mode"): SecretFile;

  createInvitation(): Promise<NewInvitation>;
  /** The one way to write an unused invitation, however somebody typed it. Null for anything else. */
  findInvitation(typed: string): Promise<string | null>;
  /** Uses up the invitation. Null when that is no good any more, or when the phone has got an account in the meantime. */
  add(person: NewPerson): Promise<Person | null>;
  /** Deletes everything that belongs to them, and puts their place on the list. Gives the phone that they had, or null when that cannot be read any more. */
  remove(id: string): Promise<KnownPhone | null>;
  /** Saves another place for somebody's phone. False when they have no account any more, and then the place is on the list. */
  keepSeat(id: string, phone: KnownPhone): Promise<boolean>;

  /** The token is only ever given out here. Null when they have no account any more. */
  startSession(personId: string, browser: string | null): Promise<string | null>;
  session(token: string): Promise<Session | null>;
  /** Newest use first. */
  sessions(personId: string): Promise<{ id: string; browser: string | null; createdAt: string; usedAt: string }[]>;
  endSession(session: Session): Promise<void>;
  /** Everywhere but here. */
  endOtherSessions(session: Session): Promise<void>;

  /** Puts a place on the list, or keeps it there for longer. */
  holdSeat(id: string, until: number): Promise<void>;
  /** Whether a place may be given back now: it is on the list and, unless this is `early`, its time is over. */
  claimSeat(id: string, early: boolean): Promise<boolean>;
  /** Takes a place off the list, because it was given back. */
  letGoOfSeat(id: string): Promise<void>;
  overdueSeats(): Promise<string[]>;
}

const hashOf = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");
const pick = (alphabet: string, length: number): string => Array.from({ length }, () => alphabet.charAt(randomInt(alphabet.length))).join("");
/** As typed by a person: capitals, spaces, missing dashes and the letters that look like digits are all fine. */
const readable = (typed: string): string => typed.toLowerCase().replace(/[^0-9a-z]/g, "").replaceAll("o", "0").replace(/[il]/g, "1");
const areaOf = (id: string): string => {
  if (!PERSON_ID.test(id)) throw new Error("That is no person's ID");
  return `person_${id}`;
};

export async function openPeople({ database, vault, clock = Date.now }: { database: Database; vault: Vault; clock?: () => number }): Promise<People> {
  const iso = (ms = clock()): string => new Date(ms).toISOString();
  await createArea(database, SHARED_AREA);
  const shared = inArea(database, SHARED_AREA);
  await shared.transaction(async (sql) => {
    for (const statement of SCHEMA) await sql.query(statement);
    await createKept(sql);
  });

  const file = keptIn(shared, vault, SHARED_AREA);
  // Fails at once with another key. Otherwise nobody's phone would be found, and everybody would look new.
  const check = file("key-check");
  if ((await check.load()) === null) await check.save("BrowserNet");

  const phoneOf = (owner: string): string => vault.fingerprint("phone", owner);
  const byId = new Map<string, Person>();
  const byPhone = new Map<string, Person>();
  /** False after a change that failed. The database may have made it all the same, when only its answer was lost. */
  let isSure = false;
  /** Goes up with every change, so that what was read before one is not taken for the state after it. */
  let changes = 0;
  async function makeSure(): Promise<void> {
    while (!isSure) {
      const before = changes;
      const rows = (await shared.query("SELECT id, phone, created_at FROM people ORDER BY created_at")).map((row) => PersonRowSchema.parse(row));
      if (before !== changes) continue;
      byId.clear();
      byPhone.clear();
      for (const { id, phone, created_at: createdAt } of rows) {
        const person = { id, createdAt };
        byId.set(id, person);
        byPhone.set(phone, person);
      }
      isSure = true;
    }
  }
  await makeSure();

  /** Changes who there is. After a failure, `isDone` tells from what is there now whether it happened all the same. */
  async function change<T>(work: (sql: Sql) => Promise<T>, isDone: () => T | null): Promise<T> {
    try {
      const result = await shared.transaction(work);
      changes += 1;
      return result;
    } catch (error) {
      changes += 1;
      isSure = false;
      await makeSure().catch(() => undefined);
      const done = isSure ? isDone() : null;
      if (done === null) throw error;
      return done;
    }
  }

  async function phoneFrom(sql: Sql, area: string): Promise<KnownPhone | null> {
    const body = await getKept(sql, vault, area, "phone").catch((error: unknown) => {
      // Of no use any more when it cannot be opened. Everything else means that the database has a problem.
      if (error instanceof SealError) return null;
      throw error;
    });
    return KnownPhoneSchema.safeParse(body).data ?? null;
  }

  const isOver = ({ created_at: createdAt, used_at: usedAt }: SessionRow): boolean => clock() - Date.parse(usedAt) > SESSION_IDLE_MS || clock() - Date.parse(createdAt) > SESSION_MAX_MS;
  const dropOldSessions = (sql: Sql): Promise<unknown> =>
    sql.query("DELETE FROM sessions WHERE used_at < $1::timestamptz OR created_at < $2::timestamptz", [iso(clock() - SESSION_IDLE_MS), iso(clock() - SESSION_MAX_MS)]);

  return {
    refresh: makeSure,
    everybody: () => [...byId.values()],
    find: (owner) => byPhone.get(phoneOf(owner)) ?? null,
    get: (id) => byId.get(id) ?? null,
    area(id) {
      const name = areaOf(id);
      const own = inArea(database, name);
      return { database: own, file: keptIn(own, vault, name) };
    },
    sharedFile: file,

    async createInvitation() {
      const code = pick(CODE_ALPHABET, CODE_LENGTH);
      const expiresAt = iso(clock() + INVITATION_TTL_MS);
      await shared.query("INSERT INTO invitations (hash, created_at, expires_at) VALUES ($1, $2, $3)", [vault.fingerprint("invitation", code), iso(), expiresAt]);
      return { code: code.replace(/.{4}(?=.)/g, "$&-"), expiresAt };
    },

    async findInvitation(typed) {
      await makeSure();
      const code = readable(typed);
      const found = await shared.query("SELECT hash FROM invitations WHERE hash = $1 AND used_at IS NULL AND expires_at > $2::timestamptz", [vault.fingerprint("invitation", code), iso()]);
      return found.length > 0 ? code : null;
    },

    async add({ owner, invitation, seat, lineState }) {
      await makeSure();
      if (byPhone.has(phoneOf(owner))) return null;
      const person: Person = { id: pick(ID_ALPHABET, ID_LENGTH), createdAt: iso() };
      const area = areaOf(person.id);
      // All or nothing, so that nobody has an account without a place for it, or loses an invitation for nothing.
      const isIn = await change(async (sql) => {
        const used = await sql.query("UPDATE invitations SET used_at = $2 WHERE hash = $1 AND used_at IS NULL AND expires_at > $2::timestamptz RETURNING hash", [vault.fingerprint("invitation", readable(invitation)), iso()]);
        if (used.length === 0) return false;
        await sql.query("INSERT INTO people (id, phone, created_at) VALUES ($1, $2, $3)", [person.id, phoneOf(owner), person.createdAt]);
        if (seat.id !== null) await sql.query("DELETE FROM seats WHERE id = $1", [seat.id]);
        await createArea(sql, area);
        await enterArea(sql, area);
        await createKept(sql);
        await putKept(sql, vault, area, "phone", { owner, seat });
        await putKept(sql, vault, area, "phone-state", lineState);
        return true;
      }, () => (byId.has(person.id) ? true : null));
      if (!isIn) return null;
      byId.set(person.id, person);
      byPhone.set(phoneOf(owner), person);
      return person;
    },

    async remove(id) {
      const area = areaOf(id);
      let phone: KnownPhone | null = null;
      await change(async (sql) => {
        // First, because it waits for a new place that is just being saved.
        await sql.query("DELETE FROM people WHERE id = $1", [id]);
        await enterArea(sql, area);
        phone = await phoneFrom(sql, area);
        await enterArea(sql, SHARED_AREA);
        if (phone !== null && phone.seat.id !== null) await sql.query(HOLD_SEAT, [phone.seat.id, iso()]);
        await dropArea(sql, area);
        return true;
      }, () => (byId.has(id) ? null : true));
      byId.delete(id);
      for (const [fingerprint, person] of byPhone) if (person.id === id) byPhone.delete(fingerprint);
      return phone;
    },

    keepSeat: (id, phone) =>
      shared.transaction(async (sql) => {
        const { id: seatId } = phone.seat;
        const found = await sql.query("SELECT id FROM people WHERE id = $1 FOR UPDATE", [id]);
        if (found.length === 0) {
          if (seatId !== null) await sql.query(HOLD_SEAT, [seatId, iso()]);
          return false;
        }
        if (seatId !== null) await sql.query("DELETE FROM seats WHERE id = $1", [seatId]);
        await enterArea(sql, areaOf(id));
        await putKept(sql, vault, areaOf(id), "phone", phone);
        return true;
      }),

    async startSession(personId, browser) {
      const token = `bn_session_${randomBytes(32).toString("base64url")}`;
      return shared.transaction(async (sql) => {
        // Keeps the account from being deleted until this is done.
        if ((await sql.query("SELECT id FROM people WHERE id = $1 FOR KEY SHARE", [personId])).length === 0) return null;
        await dropOldSessions(sql);
        await sql.query("INSERT INTO sessions (hash, person_id, browser, created_at, used_at) VALUES ($1, $2, $3, $4, $4)", [hashOf(token), personId, browser, iso()]);
        await sql.query("DELETE FROM sessions WHERE person_id = $1 AND hash NOT IN (SELECT hash FROM sessions WHERE person_id = $1 ORDER BY used_at DESC, created_at DESC LIMIT $2)", [personId, MAX_SESSIONS]);
        return token;
      });
    },

    async session(token) {
      const [row] = await shared.query("SELECT hash, person_id, browser, created_at, used_at FROM sessions WHERE hash = $1", [hashOf(token)]);
      if (row === undefined) return null;
      const found = SessionRowSchema.parse(row);
      if (isOver(found) || !byId.has(found.person_id)) return null;
      if (clock() - Date.parse(found.used_at) >= SESSION_USED_STEP_MS) await shared.query("UPDATE sessions SET used_at = $2 WHERE hash = $1", [found.hash, iso()]);
      return { id: found.hash, personId: found.person_id };
    },

    async sessions(personId) {
      const rows = await shared.query("SELECT hash, person_id, browser, created_at, used_at FROM sessions WHERE person_id = $1 ORDER BY used_at DESC, created_at DESC", [personId]);
      return rows
        .map((row) => SessionRowSchema.parse(row))
        .filter((row) => !isOver(row))
        .map(({ hash, browser, created_at: createdAt, used_at: usedAt }) => ({ id: hash, browser, createdAt, usedAt }));
    },
    endSession: async ({ id, personId }) => void (await shared.query("DELETE FROM sessions WHERE hash = $1 AND person_id = $2", [id, personId])),
    endOtherSessions: async ({ id, personId }) => void (await shared.query("DELETE FROM sessions WHERE hash <> $1 AND person_id = $2", [id, personId])),

    holdSeat: async (id, until) => void (await shared.query(HOLD_SEAT, [id, iso(until)])),
    claimSeat: async (id, early) =>
      (await shared.query("UPDATE seats SET held_until = least(held_until, $2::timestamptz) WHERE id = $1 AND ($3::boolean OR held_until <= $2::timestamptz) RETURNING id", [id, iso(), early])).length > 0,
    letGoOfSeat: async (id) => void (await shared.query("DELETE FROM seats WHERE id = $1", [id])),
    overdueSeats: async () => (await shared.query("SELECT id FROM seats WHERE held_until <= $1::timestamptz", [iso()])).map((row) => IdRowSchema.parse(row).id),
  };
}
