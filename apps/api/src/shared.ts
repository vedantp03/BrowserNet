import { timingSafeEqual } from "node:crypto";
import { type AccountInfo, type Actor, CatalogError, type ProductCatalog, type PurchaseState, type Secret } from "@browsernet/contracts";
import { type Database, openStore } from "@browsernet/core";
import { createPhotonService, hintAt, openPhoneHub, type PhotonOptions } from "@browsernet/texting";
import { z } from "zod";
import type { Accounts } from "./account-routes.ts";
import { personIn } from "./agents.ts";
import { createApi } from "./api.ts";
import { createAppClients } from "./app-clients.ts";
import { bearerOf } from "./auth.ts";
import { closeAll, type Closer } from "./closers.ts";
import { ApiError } from "./errors.ts";
import { openFrontDesk } from "./front-desk.ts";
import { openPeople, type Person, type Session } from "./people.ts";
import { openOwnPhone, type OwnPhone, phoneIn, PHOTON_TIMEOUT_MS } from "./phone.ts";
import { DEFAULT_API_PORT, DEFAULT_CONSOLE_URL, listenForAgents } from "./serve.ts";
import { createSignIn } from "./sign-in.ts";
import { type Caller, openSpace, type OpenSpace, spaceUnavailable } from "./space.ts";
import { createStores, type StoresOptions } from "./stores.ts";
import type { TextHelperOptions } from "./text-helpers.ts";
import { createVault } from "./vault.ts";

/** At once while BrowserNet starts. Each opens a few files' worth of data and asks Shop about open orders. */
const OPENING_AT_ONCE = 4;
const CLOSING_AT_ONCE = 20;
/** Before a space that did not open is tried again. The wait doubles up to a minute. */
const RETRY_MS = 5_000;
const MAX_RETRY_MS = 60_000;
/** Of one person. Shop counts those of all people together, and does not say where its limit is. This keeps one agent that runs wild from using all of it. */
const MAX_SEARCHES_PER_MINUTE = 40;
const MINUTE_MS = 60_000;
/** The owner has said yes, and it is not known yet what became of it. */
const UNDER_WAY: PurchaseState[] = ["approved", "paying", "submitted", "handed_off"];
const MAX_UNDER_WAY = 200;

export interface SharedOptions extends StoresOptions {
  /** Encrypts what is private in the database. Without the same key, none of it can be read again. */
  key: Secret;
  /** Is closed at the end. Only one BrowserNet may use it at a time. */
  database: Database;
  /** People sign in with their phones, so there is no way in without it. */
  photon: PhotonOptions;
  consoleUrl?: string;
  /** How to reach the apps that wake agents. Only tests change it. */
  helperReach?: TextHelperOptions["reach"];
  /** Where all of it is found when it is on the internet, the console too. */
  publicUrl?: string;
  port?: number;
  clock?: () => number;
  /** The first wait after a space did not open. Only tests change it. */
  retryMs?: number;
  /** Phones whose requests for codes are counted. Only tests change it. */
  maxCounted?: number;
  report?: (context: string, error: unknown) => void;
}

export interface Shared {
  apiUrl: string;
  /** Makes invitations. */
  operatorToken: string;
  /** Since when no texts have come in, or null while they do. */
  textsCutOffSince(): number | null;
  close(): Promise<void>;
}

/** What makes invitations. It comes from the key, so that there is only one secret to keep. */
export const operatorTokenOf = (key: Secret): string => `bn_operator_${createVault(key).derive("operator")}`;

interface Home {
  space: OpenSpace<OwnPhone>;
  closers: Closer[];
}

const defaultReport = (context: string, error: unknown): void => console.error(`[browsernet] ${context}: ${error instanceof Error ? error.message : "unknown error"}`);

function limited(catalog: ProductCatalog, clock: () => number): ProductCatalog {
  let recent: number[] = [];
  function count(): void {
    recent = recent.filter((at) => clock() - at < MINUTE_MS);
    if (recent.length >= MAX_SEARCHES_PER_MINUTE) throw new CatalogError("RATE_LIMITED", "That was a lot of searches. Wait a minute, then try again.");
    recent.push(clock());
  }
  return {
    async search(search, signal) {
      count();
      return catalog.search(search, signal);
    },
    async lookup(lookup, signal) {
      count();
      return catalog.lookup(lookup, signal);
    },
  };
}

async function forEach<T>(items: T[], atOnce: number, work: (item: T) => Promise<void>): Promise<void> {
  const waiting = [...items];
  await Promise.all(
    Array.from({ length: atOnce }, async () => {
      for (let item = waiting.shift(); item !== undefined; item = waiting.shift()) await work(item);
    }),
  );
}

/** One BrowserNet for many people. Each has a space of their own, and signs in with their phone. */
export async function startShared({ key, database, photon, publicUrl, consoleUrl = publicUrl ?? DEFAULT_CONSOLE_URL, port = DEFAULT_API_PORT, clock = Date.now, retryMs = RETRY_MS, report = defaultReport, ...options }: SharedOptions): Promise<Shared> {
  const closers: Closer[] = [() => database.close()];
  try {
    const vault = createVault(key);
    const people = await openPeople({ database, vault, clock });
    const stores = createStores(options, consoleUrl);
    const modeFile = people.sharedFile("mode");
    const mode = z.enum(["live", "play"]).nullable().parse(await modeFile.load());
    // Otherwise what was bought with play money would be listed as really bought.
    if (mode !== null && mode !== stores.mode) throw new Error(`These accounts are for ${mode === "play" ? "play money" : "real purchases"}. Use another database for ${mode === "play" ? "real purchases" : "play money"}.`);
    if (mode === null) await modeFile.save(stores.mode);
    const service = createPhotonService(photon);

    const homes = new Map<string, Promise<Home>>();
    /** Whose space did not open. It is tried again without being asked for, because orders and texts do not ask. */
    const failures = new Map<string, { count: number; /** Nobody who asks has it tried again before. */ until: number; timer: NodeJS.Timeout }>();
    let isClosing = false;
    /** Their accounts are being deleted, so nothing may open or reach their space any more. */
    const leaving = new Set<string>();

    async function openHome({ id }: Person): Promise<Home> {
      const own: Closer[] = [];
      try {
        const area = people.area(id);
        const store = await openStore(area.database);
        own.push(() => store.close());
        const phoneFiles = { account: area.file("phone"), state: area.file("phone-state") };
        const { owner } = await phoneIn(phoneFiles.account);
        const shopping = await stores.open({ id, store, accountFile: area.file("shop-account"), closers: own });
        const space = await openSpace({
          ...shopping,
          catalog: limited(shopping.catalog, clock),
          owner: { kind: "owner", id },
          personId: id,
          mode: stores.mode,
          limits: stores.limits,
          files: { agents: area.file("agents"), texts: area.file("texts"), helper: area.file("helper") },
          // Nobody's agent runs on a computer that they share with others.
          helperHome: null,
          ...(publicUrl !== undefined && { connectionsUrl: `${publicUrl}/connections` }),
          // Only with a registration does Shop let BrowserNet renew a connection.
          isShopLasting: options.shopRegistration !== undefined,
          holdsCode: (text) => desk.holdsCode(owner, text),
          openPhone: (texts) => openOwnPhone({ texts, service: hub.serviceFor(owner), files: phoneFiles, conversation: stores.mode, aside: (text) => desk.aside(owner, text), keepSeat: (phone) => people.keepSeat(id, phone) }),
          ...(options.helperReach && { helperReach: options.helperReach }),
          closers: own,
        });
        return { space, closers: own };
      } catch (error) {
        await closeAll(own).catch(() => undefined);
        throw error;
      }
    }

    async function homeOf(person: Person): Promise<Home> {
      if (leaving.has(person.id) || people.get(person.id) === null) throw new Error("This account is gone");
      const known = homes.get(person.id);
      if (known !== undefined) return known;
      const failure = failures.get(person.id);
      if (isClosing || (failure !== undefined && failure.until > performance.now())) throw spaceUnavailable();
      const opening = openHome(person);
      homes.set(person.id, opening);
      opening.then(
        () => letGoOfFailure(person.id),
        (error: unknown) => {
          report("could not open somebody's account, and will try again", error);
          homes.delete(person.id);
          letGoOfFailure(person.id);
          if (isClosing) return;
          const count = (failure?.count ?? 0) + 1;
          const timer = setTimeout(() => void homeOf(person).catch(() => undefined), Math.min(retryMs * 2 ** (count - 1), MAX_RETRY_MS));
          timer.unref();
          failures.set(person.id, { count, until: performance.now() + retryMs / 2, timer });
        },
      );
      return opening;
    }

    function letGoOfFailure(id: string): void {
      clearTimeout(failures.get(id)?.timer);
      failures.delete(id);
    }

    const hub = await openPhoneHub({
      service,
      store: people.sharedFile("phone-hub"),
      hasLine: (owner) => people.find(owner) !== null,
      onOther: (event) => desk.receive(event),
      clock,
    });
    const desk = openFrontDesk({ people, service, hub, phoneOf: async (person) => (await homeOf(person)).space.phone, consoleUrl, clock, ...(options.maxCounted !== undefined && { maxCounted: options.maxCounted }) });
    closers.push(() => hub.close());
    closers.push(async () => {
      isClosing = true;
      for (const id of [...failures.keys()]) letGoOfFailure(id);
      const errors: unknown[] = [];
      await forEach([...homes.values()], CLOSING_AT_ONCE, async (opening) => {
        const home = await opening.catch(() => null);
        if (home !== null) await closeAll(home.closers).catch((error: unknown) => errors.push(error));
      });
      if (errors.length > 0) throw new AggregateError(errors, "Some accounts did not close cleanly");
    });
    closers.push(() => desk.close());

    async function identify(authorization: string | undefined): Promise<Caller | null> {
      const token = bearerOf(authorization);
      if (token === null) return null;
      const session = token.startsWith("bn_session_") ? await people.session(token) : null;
      const id = session?.personId ?? personIn(token);
      const person = id === null ? null : people.get(id);
      if (person === null || leaving.has(person.id)) return null;
      const space = await homeOf(person).then((home) => home.space, () => null);
      // They can still sign out or delete everything.
      if (session !== null) return { actor: { kind: "owner", id: person.id }, space, session };
      if (space === null) throw spaceUnavailable();
      const agentId = space.agents.identify(token);
      return agentId === null ? null : { actor: { kind: "agent", id: agentId }, space, session: null };
    }

    const personOf = ({ personId }: Session): Person => {
      const person = people.get(personId);
      if (person === null || leaving.has(personId)) throw new ApiError(401, "UNAUTHORIZED", "This account is gone");
      return person;
    };

    async function account(session: Session): Promise<AccountInfo> {
      const person = personOf(session);
      const home = await homeOf(person).catch(() => null);
      const [{ owner }, sessions, underWay] = await Promise.all([
        phoneIn(people.area(person.id).file("phone")),
        people.sessions(person.id),
        home?.space.service.listPurchases({ kind: "owner", id: person.id }, { states: UNDER_WAY, limit: MAX_UNDER_WAY }),
      ]);
      return {
        phone: hintAt(owner),
        createdAt: person.createdAt,
        sessions: sessions
          .map(({ id, browser, createdAt, usedAt }) => ({ browser, signedInAt: createdAt, lastUsedAt: usedAt, isThis: id === session.id }))
          .toSorted((a, b) => Number(b.isThis) - Number(a.isThis)),
        underWay: underWay?.length ?? null,
      };
    }

    async function deleteAccount(session: Session): Promise<void> {
      const person = personOf(session);
      leaving.add(person.id);
      try {
        const home = await homes.get(person.id)?.catch(() => null);
        homes.delete(person.id);
        letGoOfFailure(person.id);
        // What cannot be read or saved any more does not matter now.
        if (home != null) await closeAll(home.closers).catch((error: unknown) => report("somebody's account did not close cleanly", error));
        const phone = await people.remove(person.id);
        if (phone !== null) hub.forget(phone.owner);
        if (phone !== null && phone.seat.id !== null) await desk.giveBack(phone.seat.id);
      } finally {
        leaving.delete(person.id);
        // It is still there when the database did not go along, and then their phone has to be answered.
        if (people.get(person.id) !== null) void homeOf(person).catch(() => undefined);
      }
    }

    const operatorToken = operatorTokenOf(key);
    const accounts: Accounts = {
      isOperator(authorization) {
        const presented = Buffer.from(bearerOf(authorization) ?? "");
        const expected = Buffer.from(operatorToken);
        return presented.length === expected.length && timingSafeEqual(presented, expected);
      },
      invite: () => people.createInvitation(),
      startSignIn: (request) => desk.start(request),
      signIn: (id) => desk.get(id),
      sendNewCode: (id) => desk.sendNewCode(id),
      async enterCode(id, entry) {
        const answer = await desk.enter(id, entry);
        if (answer === null || !("session" in answer) || !answer.isNew) return answer;
        const session = await people.session(answer.session);
        const person = session && people.get(session.personId);
        // Not waited for. The person is in, whatever becomes of the text.
        if (person !== null) void homeOf(person).then(({ space }) => space.texts.welcome(), () => undefined);
        return answer;
      },
      account,
      signOut: (session) => people.endSession(session),
      signOutElsewhere: (session) => people.endOtherSessions(session),
      deleteAccount,
    };

    const api = createApi({
      identify,
      signIn: createSignIn({
        clients: createAppClients({ key: vault.derive("app clients") }),
        async agentsOf(token) {
          const id = personIn(token);
          const person = id === null ? null : people.get(id);
          return person === null || leaving.has(person.id) ? null : (await homeOf(person)).space.agents;
        },
        consoleUrl,
        clock,
      }),
      accounts,
      publicUrl,
      info: { mode: stores.mode, limits: stores.limits, canTextPhones: true, stdio: null },
    });
    const apiUrl = await listenForAgents(api, port, closers);

    // Not a reason to stop: agents and the console work without it, and it may come back.
    const checked = service.check(AbortSignal.timeout(PHOTON_TIMEOUT_MS)).catch((error: unknown) => report("texts do not work, so nobody can sign in", error));
    closers.push(() => checked);

    // Orders have to be followed and texts answered, also for people who do not come back to the console.
    const opening = forEach(people.everybody(), OPENING_AT_ONCE, (person) => homeOf(person).then(() => undefined, () => undefined));
    closers.push(() => {
      isClosing = true;
      return opening;
    });

    let closing: Promise<void> | undefined;
    return { apiUrl, operatorToken, textsCutOffSince: () => hub.cutOffSince(), close: () => (closing ??= closeAll(closers)) };
  } catch (error) {
    await closeAll(closers).catch(() => undefined);
    throw error;
  }
}
