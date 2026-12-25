import { randomBytes } from "node:crypto";
import { type AccountInfo, AccountInfoSchema, NewInvitationSchema, PhoneCodeAnswerSchema, type PhoneSignIn, PhoneSignInAnswerSchema, PhoneSignInSchema, Secret, TextConversationSchema } from "@browsernet/contracts";
import { type Database, openPglite, openPostgres } from "@browsernet/core";
import { expect, onTestFinished, vi } from "vitest";
import { LONG_AGO, FakeShop } from "../../../packages/shop/test/fake-shop.ts";
import { PHOTON_KEY, PROJECT, startFakePhoton } from "../../../packages/texting/test/fake-photon.ts";
import { newDatabase, POSTGRES_URL } from "../../../packages/core/test/real-postgres.ts";
import { type SharedOptions, type Shared, startShared } from "../src/shared.ts";
import { newVaultKey } from "../src/vault.ts";

export const ANN = "+14155550111";
export const BEN = "+14155550122";
export const CAT = "+14155550133";

export const until = (check: () => void | Promise<void>, timeout = 15_000) => vi.waitFor(check, { timeout, interval: 10 });

/** Something that others wait for until `open` is called. */
export function gate() {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => void (open = resolve));
  return { opened, open: () => open() };
}

export interface Answer {
  status: number;
  body: unknown;
}

export const codeIn = (text: string | undefined): string => /^(\d{8}) is your BrowserNet code/.exec(text ?? "")?.[1] ?? "no code";

/** On a real server where one is at hand. There, several statements run at the same time. */
async function openDatabase(): Promise<Database> {
  if (POSTGRES_URL === undefined) return openPglite();
  const { url, drop } = await newDatabase(POSTGRES_URL);
  const database = openPostgres({ connectionString: url });
  return { ...database, close: () => database.close().then(drop) };
}

/** A BrowserNet that people share, with stand-ins for Photon and Shop. The database outlives restarts. */
export async function openWorld({ database: given, ...options }: Partial<SharedOptions> = {}) {
  const [photon, shop, kept] = await Promise.all([startFakePhoton(), new FakeShop().start(), given ?? openDatabase()]);
  const database: Database = { ...kept, close: async () => undefined };
  const key = options.key ?? new Secret(newVaultKey());
  /** How far the clock is ahead. */
  const time = { ahead: 0 };
  const reports: string[] = [];
  let shared: Shared | null = null;

  async function start(changes: Partial<SharedOptions> = {}): Promise<Shared> {
    shared = await startShared({
      key,
      database,
      photon: { projectId: PROJECT, apiKey: new Secret(PHOTON_KEY), baseUrl: photon.url, gapMs: 0 },
      port: 0,
      playMoney: true,
      shop: { url: shop.url, authUrl: shop.url, sitesSince: LONG_AGO },
      shopRegistration: { clientId: shop.registration.clientId, clientSecret: new Secret(shop.registration.clientSecret) },
      timing: { reconcileInitialMs: 20, reconcileMaxMs: 50, orderWatchIntervalMs: 50 },
      clock: () => Date.now() + time.ahead,
      report: (context, error) => void reports.push(`${context}: ${error instanceof Error ? error.message : "?"}`),
      ...options,
      ...changes,
    });
    return shared;
  }
  onTestFinished(async () => {
    await shared?.close();
    await Promise.all([photon.close(), shop.stop(), kept.close()]);
  });
  await start();

  const running = (): Shared => {
    if (shared === null) throw new Error("It is not running");
    return shared;
  };

  async function call(credential: string | null, method: "GET" | "POST", path: string, body?: unknown): Promise<Answer> {
    const response = await fetch(`${running().apiUrl}${path}`, {
      method,
      headers: { "idempotency-key": randomBytes(8).toString("hex"), ...(credential !== null && { authorization: `Bearer ${credential}` }), ...(body !== undefined && { "content-type": "application/json" }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as unknown };
  }

  const invite = async (): Promise<string> => NewInvitationSchema.parse((await call(running().operatorToken, "POST", "/v1/invitations")).body).code;

  async function ask(phone: string, invitation?: string): Promise<PhoneSignIn> {
    const answer = PhoneSignInAnswerSchema.parse((await call(null, "POST", "/v1/phone-sign-ins", { phone, ...(invitation !== undefined && { invitation }) })).body);
    if ("problem" in answer) throw new Error(answer.problem);
    return answer.signIn;
  }
  const look = async (id: string): Promise<PhoneSignIn> => PhoneSignInSchema.parse((await call(null, "GET", `/v1/phone-sign-ins/${id}`)).body);
  const enter = (id: string, code: string, browser: string | null = "Test browser") => call(null, "POST", `/v1/phone-sign-ins/${id}/code`, { code, browser });
  async function sessionFrom(id: string, code: string, browser?: string): Promise<string> {
    const answer = PhoneCodeAnswerSchema.parse((await enter(id, code, browser)).body);
    if ("problem" in answer) throw new Error(answer.problem);
    return answer.session;
  }

  /** Somebody new, from the invitation to their first text. */
  async function signUp(phone: string): Promise<string> {
    const { id } = await ask(phone, await invite());
    const before = photon.textsTo(phone).length;
    photon.receive("Hi BrowserNet, this is my phone.", { from: phone });
    await until(() => expect(photon.textsTo(phone).length).toBeGreaterThan(before));
    const session = await sessionFrom(id, codeIn(photon.textsTo(phone).at(-1)));
    await until(() => expect(photon.textsTo(phone).at(-1)).toMatch(/^Welcome to BrowserNet/));
    return session;
  }

  /** Somebody who has an account, in another browser. */
  async function signIn(phone: string, browser?: string): Promise<string> {
    time.ahead += 31_000;
    const before = photon.textsTo(phone).length;
    const { id } = await ask(phone);
    await until(() => expect(photon.textsTo(phone).length).toBeGreaterThan(before));
    return sessionFrom(id, codeIn(photon.textsTo(phone).at(-1)), browser);
  }

  /** They text, and get a new answer. */
  async function getsAnswer(phone: string): Promise<void> {
    const before = photon.textsTo(phone).length;
    photon.receive("help", { from: phone });
    await until(() => expect(photon.textsTo(phone).slice(before)).toEqual([expect.stringContaining("Text me what you want")]));
  }

  const account = async (session: string): Promise<AccountInfo> => AccountInfoSchema.parse((await call(session, "GET", "/v1/account")).body);
  const texts = async (session: string): Promise<string[]> => TextConversationSchema.parse((await call(session, "GET", "/v1/texts")).body).messages.map(({ text }) => text);

  async function connectShop(session: string): Promise<void> {
    const status = (await call(session, "POST", "/v1/store-account/connect", {})).body as { signIn: { url: string } };
    expect((await call(session, "POST", "/v1/store-account/finish", shop.allow(status.signIn.url))).body).toMatchObject({ state: "connected" });
  }

  return {
    photon,
    shop,
    database,
    key,
    time,
    reports,
    running,
    call,
    invite,
    ask,
    look,
    enter,
    sessionFrom,
    signUp,
    signIn,
    getsAnswer,
    account,
    texts,
    connectShop,
    async restart(changes?: Partial<SharedOptions>) {
      await shared?.close();
      shared = null;
      return start(changes);
    },
  };
}
