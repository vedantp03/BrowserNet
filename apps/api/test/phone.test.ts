import { AppInfoSchema, Secret, type TextConversation, TextConversationSchema } from "@browsernet/contracts";
import { expect, it, onTestFinished, vi } from "vitest";
import { LINE_NUMBER, OWNER_NUMBER, PHOTON_KEY, PROJECT, startFakePhoton } from "../../../packages/texting/test/fake-photon.ts";
import { createSecretMemory } from "../src/secret-file.ts";
import { startStack } from "../src/stack.ts";

const SETUP = { owner: "(415) 555-0100" };
/** What is on the page while the owner still has to send the first text. */
const WAITING = { state: "waiting", owner: "the number ending in 0100", number: LINE_NUMBER, problem: null };

async function open() {
  const photon = await startFakePhoton();
  onTestFinished(() => photon.close());
  const files = { account: createSecretMemory(), state: createSecretMemory() };
  const start = async (project: string | null = PROJECT) => {
    const stack = await startStack({ routes: ["ucp"], ports: { api: 0, sandbox: 0, payment: 0, rogue: 0 }, timeScale: 0.05, timing: { walletPollMs: 20, reconcileInitialMs: 20, reconcileMaxMs: 100, orderWatchIntervalMs: 100 }, phoneFiles: files, ...(project !== null && { photon: { projectId: project, apiKey: new Secret(PHOTON_KEY), baseUrl: photon.url } }) });
    onTestFinished(() => stack.close());
    const call = async (path: string, body?: unknown): Promise<unknown> => {
      const response = await fetch(`${stack.apiUrl}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${stack.ownerToken}`, ...(body !== undefined && { "content-type": "application/json" }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      expect(response.ok).toBe(true);
      return response.json();
    };
    const conversation = async (): Promise<TextConversation> => TextConversationSchema.parse(await call("/v1/texts"));
    return { ...stack, call, conversation };
  };
  const until = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 15_000, interval: 10 });
  return { photon, files, start, until };
}

it("is connected in the console, and then everything goes by text: search, YES, order", async () => {
  const { photon, files, start, until } = await open();
  const app = await start();
  expect((await app.conversation()).phone).toBeNull();
  expect(await app.call("/v1/texts/phone", SETUP)).toEqual({ problem: null });
  await until(async () => expect((await app.conversation()).phone).toEqual(WAITING));
  expect(photon.seats.map(({ handle }) => handle)).toEqual([OWNER_NUMBER]);

  photon.receive("wool socks");
  await until(() => expect(photon.texts.at(-1)).toMatch(/Buy it\? Reply YES, NO or CHEAPER/));
  photon.receive("YES");
  await until(() => expect(photon.texts.at(-1)).toMatch(/^Ordered: /));
  expect(JSON.stringify([await app.conversation(), await app.call("/v1/app"), await files.account.load(), await files.state.load()])).not.toContain(PHOTON_KEY);

  // After a restart it goes on by itself, and tells nothing twice.
  const before = photon.texts.length;
  await app.close();
  const again = await start();
  await until(async () => expect((await again.conversation()).phone?.state).toBe("connected"));
  photon.receive("help");
  await until(() => expect(photon.texts.length).toBeGreaterThan(before));
  expect(photon.texts.slice(before)).toEqual([expect.stringContaining("Text me what you want")]);

  expect(await again.call("/v1/texts/phone/disconnect", {})).toEqual({ problem: null });
  expect((await again.conversation()).phone).toBeNull();
  expect(await files.account.load()).toBeNull();
  expect(await files.state.load()).toBeNull();
  // Somebody else can have the place.
  expect(photon.seats).toEqual([]);
});

it("keeps what was connected when a new try is wrong, and forgets where the old number was", async () => {
  const { photon, files, start, until } = await open();
  const app = await start();
  expect(await app.call("/v1/texts/phone", { owner: "my phone" })).toEqual({ problem: expect.stringContaining("no phone number or email") });
  photon.full = { status: 409, code: "SHARED_LINE_CAP_EXCEEDED" };
  expect(await app.call("/v1/texts/phone", SETUP)).toEqual({ problem: "BrowserNet's Photon plan has no room for another phone." });
  expect((await app.conversation()).phone).toBeNull();
  expect(await files.account.load()).toBeNull();

  photon.full = null;
  await app.call("/v1/texts/phone", SETUP);
  await until(async () => expect((await app.conversation()).phone?.state).toBe("waiting"));
  photon.receive("hi");
  await until(async () => expect((await app.conversation()).phone?.state).toBe("connected"));
  photon.full = { status: 409, code: "SHARED_LINE_CAP_EXCEEDED" };
  expect(await app.call("/v1/texts/phone", { owner: "someone@example.com" })).toMatchObject({ problem: expect.any(String) });
  expect((await app.conversation()).phone).toMatchObject({ state: "connected", owner: "the number ending in 0100" });

  // Nothing may go to the old number once there is a new one.
  photon.full = null;
  await app.call("/v1/texts/phone", { owner: "someone@example.com" });
  await until(async () => expect((await app.conversation()).phone).toMatchObject({ state: "waiting", owner: "s***@example.com" }));
  expect(photon.seats.map(({ handle }) => handle)).toEqual(["someone@example.com"]);
  const before = photon.texts.length;
  photon.receive("YES", { from: OWNER_NUMBER });
  await until(async () => expect((await app.conversation()).phone?.problem).toContain("the number ending in 0100"));
  await app.call("/v1/texts", { text: "help" });
  await until(async () => expect((await app.conversation()).messages.at(-1)?.from).toBe("browsernet"));
  expect(photon.texts).toHaveLength(before);
});

it("takes a number that was added in the dashboard already, and connects it again after a restart only in the same project", async () => {
  const { photon, start, until } = await open();
  photon.addSeat(OWNER_NUMBER);
  const app = await start();
  expect(await app.call("/v1/texts/phone", SETUP)).toEqual({ problem: null });
  await until(async () => expect((await app.conversation()).phone).toEqual(WAITING));
  expect(photon.seats).toHaveLength(1);
  await app.close();
  const elsewhere = await start("pho_prj_other");
  expect((await elsewhere.conversation()).phone).toBeNull();
  expect(await elsewhere.call("/v1/texts/phone", SETUP)).toEqual({ problem: "Photon does not know BrowserNet's project. Check PHOTON_PROJECT_ID in .env, then start BrowserNet again." });
  await elsewhere.close();
  const again = await start();
  await until(async () => expect((await again.conversation()).phone).toEqual(WAITING));
});

it("says what is missing when nobody has set up a project", async () => {
  const { start } = await open();
  const app = await start(null);
  expect(AppInfoSchema.parse(await app.call("/v1/app")).canTextPhones).toBe(false);
  expect(await app.call("/v1/texts/phone", SETUP)).toEqual({ problem: "This BrowserNet cannot text phones yet. It needs PHOTON_PROJECT_ID and PHOTON_API_KEY in its .env file." });
});
