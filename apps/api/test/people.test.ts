import { Secret } from "@browsernet/contracts";
import { openPglite } from "@browsernet/core";
import { expect, it, onTestFinished } from "vitest";
import { openPeople } from "../src/people.ts";
import { createVault, newVaultKey } from "../src/vault.ts";
import { faulty } from "./faulty-database.ts";

const ANN = "+14155550111";
const BEN = "+14155550122";
const DAY_MS = 24 * 60 * 60_000;
const SEAT = { id: "seat_1", number: "+14155550199" };

async function openAll() {
  const real = await openPglite();
  onTestFinished(() => real.close());
  const { database, faults } = faulty(real);
  const vault = createVault(new Secret(newVaultKey()));
  const time = { now: Date.parse("2026-03-04T10:00:00.000Z") };
  const reopen = () => openPeople({ database, vault, clock: () => time.now });
  const people = await reopen();
  const join = async (owner: string) => {
    const person = await people.add({ owner, invitation: (await people.createInvitation()).code, seat: SEAT, lineState: {} });
    if (person === null) throw new Error("They did not get an account");
    return person;
  };
  const signIn = async (personId: string, browser: string | null = null) => {
    const token = await people.startSession(personId, browser);
    if (token === null) throw new Error("They have no account");
    return token;
  };
  return { database, faults, people, reopen, join, signIn, time };
}

it("uses an invitation once, however it is typed", async () => {
  const { people, time } = await openAll();
  const { code } = await people.createInvitation();
  expect(code).toMatch(/^[0-9a-hjkmnp-tv-z]{4}(-[0-9a-hjkmnp-tv-z]{4}){3}$/);
  for (const typed of [code, code.toUpperCase(), code.replaceAll("-", " "), ` ${code.replaceAll("-", "")} `, code.replaceAll("0", "O").replaceAll("1", "l")]) expect(await people.findInvitation(typed), typed).toBe(code.replaceAll("-", ""));
  for (const typed of ["", code.slice(0, -1), `${code}a`]) expect(await people.findInvitation(typed), typed).toBeNull();

  const added = await Promise.all([ANN, BEN].map((owner) => people.add({ owner, invitation: code, seat: { id: null, number: null }, lineState: {} })));
  expect(added.filter((person) => person !== null)).toHaveLength(1);
  expect(people.everybody()).toHaveLength(1);
  expect(await people.findInvitation(code)).toBeNull();

  const late = await people.createInvitation();
  time.now += 30 * DAY_MS + 1;
  expect(await people.findInvitation(late.code)).toBeNull();
});

it("leaves nothing behind when somebody cannot join", async () => {
  const { database, people, join } = await openAll();
  await join(ANN);
  const areas = () => database.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'person_%'");
  const { code } = await people.createInvitation();
  expect(await people.add({ owner: ANN, invitation: code, seat: SEAT, lineState: {} })).toBeNull();
  expect(await people.add({ owner: BEN, invitation: "0000-0000-0000-0000", seat: SEAT, lineState: {} })).toBeNull();
  expect(await areas()).toHaveLength(1);
  expect(await people.findInvitation(code)).not.toBeNull();
});

it("ends a session after 30 days without use, and after 180 days in any case", async () => {
  const { people, join, time, signIn } = await openAll();
  const ann = await join(ANN);
  const [idle, used] = [await signIn(ann.id), await signIn(ann.id, "Safari")];
  for (let days = 0; days < 175; days += 25) {
    expect(await people.session(used), `after ${days} days`).toMatchObject({ personId: ann.id });
    time.now += 25 * DAY_MS;
  }
  expect(await people.session(idle)).toBeNull();
  expect((await people.sessions(ann.id)).map(({ browser }) => browser)).toEqual(["Safari"]);
  time.now += 6 * DAY_MS;
  expect(await people.session(used)).toBeNull();
  expect(await people.sessions(ann.id)).toEqual([]);
});

it("keeps the 20 sessions that were used last, and does not touch those of others", async () => {
  const { people, join, time, signIn } = await openAll();
  const [ann, ben] = [await join(ANN), await join(BEN)];
  const other = await signIn(ben.id);
  const tokens: string[] = [];
  for (let index = 0; index < 22; index += 1) {
    time.now += 1_000;
    tokens.push(await signIn(ann.id));
  }
  const alive = await Promise.all(tokens.map((token) => people.session(token)));
  expect(alive.map((session) => session !== null)).toEqual([false, false, ...Array.from({ length: 20 }, () => true)]);

  const last = alive.at(-1);
  if (last == null) throw new Error("There is no last session");
  await people.endOtherSessions(last);
  expect(await people.sessions(ann.id)).toMatchObject([{ id: last.id }]);
  await people.endSession({ id: last.id, personId: ben.id });
  expect(await people.sessions(ann.id)).toHaveLength(1);
  expect(await people.session(other)).toMatchObject({ personId: ben.id });
});

it("finds everybody again after a restart, and nobody who was deleted", async () => {
  const { database, people, reopen, join, signIn } = await openAll();
  const [ann, ben] = [await join(ANN), await join(BEN)];
  const session = await signIn(ann.id);
  await people.remove(ann.id);
  expect(await people.overdueSeats()).toEqual(["seat_1"]);
  const again = await reopen();
  expect([again.find(ANN), again.get(ann.id), await again.session(session)]).toEqual([null, null, null]);
  expect(again.find(BEN)).toEqual(ben);
  expect(await database.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'person_%'")).toEqual([{ nspname: `person_${ben.id}` }]);
  expect(JSON.stringify(await database.query("SELECT * FROM browsernet_people.people"))).not.toContain("5550122");
});

it("remembers a place at the phone service until it is given back or taken", async () => {
  const { people, join, time, reopen } = await openAll();
  await people.holdSeat("seat_1", time.now + 1_000);
  await people.holdSeat("seat_2", time.now + 1_000);
  expect(await people.overdueSeats()).toEqual([]);
  // Whoever joins with it keeps it.
  await join(ANN);
  time.now += 1_000;
  expect(await (await reopen()).overdueSeats()).toEqual(["seat_2"]);
  await people.letGoOfSeat("seat_2");
  expect(await people.overdueSeats()).toEqual([]);
});

it("knows who there is when the database's answer gets lost", async () => {
  const { people, reopen, faults, join, signIn } = await openAll();
  faults.push({ statement: /INSERT INTO people/, afterCommit: true });
  const ann = await join(ANN);
  expect(people.find(ANN)).toEqual(ann);
  expect(await people.session(await signIn(ann.id))).toMatchObject({ personId: ann.id });

  faults.push({ statement: /DELETE FROM people/, afterCommit: true });
  await people.remove(ann.id);
  expect([people.find(ANN), people.get(ann.id)]).toEqual([null, null]);
  expect(await people.overdueSeats()).toEqual(["seat_1"]);
  expect((await reopen()).everybody()).toEqual([]);
});

it("changes nothing when a change fails", async () => {
  const { people, faults, join } = await openAll();
  const ann = await join(ANN);
  // The last step, so everything before it has to be undone.
  faults.push({ statement: /DROP SCHEMA/ });
  await expect(people.remove(ann.id)).rejects.toThrow("Connection terminated");
  expect(people.find(ANN)).toEqual(ann);
  expect(await people.overdueSeats()).toEqual([]);
  faults.push({ statement: /INSERT INTO people/ });
  const { code } = await people.createInvitation();
  await expect(people.add({ owner: BEN, invitation: code, seat: SEAT, lineState: {} })).rejects.toThrow("Connection terminated");
  expect(people.find(BEN)).toBeNull();
  expect(await people.findInvitation(code)).not.toBeNull();
});

it("only lets a place go that is on the list", async () => {
  const { people, join, time } = await openAll();
  await people.holdSeat("seat_1", time.now + 1_000);
  await people.holdSeat("seat_2", time.now + 1_000);
  expect(await people.claimSeat("seat_1", false)).toBe(false);
  await join(ANN);
  time.now += 1_000;
  // It is hers now, whatever somebody read before.
  for (const early of [false, true]) expect(await people.claimSeat("seat_1", early)).toBe(false);
  expect(await people.claimSeat("seat_2", false)).toBe(true);
  await people.holdSeat("seat_2", time.now + 1_000);
  expect(await people.claimSeat("seat_2", true)).toBe(true);
  // From now on it is overdue, for when it cannot be given back at once.
  expect(await people.overdueSeats()).toEqual(["seat_2"]);
});

it("knows whose a new place is, also while the account is being deleted", async () => {
  const { people, join, faults } = await openAll();
  const [ann, ben] = [await join(ANN), await join(BEN)];
  await people.holdSeat("seat_2", 0);
  expect(await people.keepSeat(ann.id, { owner: ANN, seat: { id: "seat_2", number: "+14155550198" } })).toBe(true);
  expect(await people.overdueSeats()).toEqual([]);
  expect(await people.remove(ann.id)).toEqual({ owner: ANN, seat: { id: "seat_2", number: "+14155550198" } });
  expect(await people.keepSeat(ann.id, { owner: ANN, seat: { id: "seat_3", number: "+14155550197" } })).toBe(false);
  expect((await people.overdueSeats()).toSorted()).toEqual(["seat_2", "seat_3"]);

  // Nothing of it stays when it fails half way.
  faults.push({ statement: /INSERT INTO kept/ });
  await expect(people.keepSeat(ben.id, { owner: BEN, seat: { id: "seat_4", number: null } })).rejects.toThrow("Connection terminated");
  expect((await people.remove(ben.id))?.seat).toEqual(SEAT);
});

it("deletes an account whose phone cannot be read any more", async () => {
  const { database, people, join } = await openAll();
  const ann = await join(ANN);
  await database.query(`UPDATE person_${ann.id}.kept SET body = 'v1.broken' WHERE name = 'phone'`);
  expect(await people.remove(ann.id)).toBeNull();
  expect(people.everybody()).toEqual([]);
});

it("signs nobody in whose account is gone", async () => {
  const { people, join } = await openAll();
  const ann = await join(ANN);
  await people.remove(ann.id);
  expect(await people.startSession(ann.id, null)).toBeNull();
});
