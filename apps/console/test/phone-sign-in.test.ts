import { describe, expect, it, vi } from "vitest";
import { ANN, BEN, codeIn, openWorld, until } from "../../api/test/shared-world.ts";
import { deleteAccount, signOut, signOutElsewhere, UNDER_WAY_FIELD } from "../lib/account.ts";
import { createOwnerApi, createSignInApi, type SignInApi } from "../lib/api.ts";
import { type ApiSource } from "../lib/connections.ts";
import { enterCode, sendNewCode, SIGN_IN_OVER, startSignIn } from "../lib/phone-sign-in.ts";
import { readSession } from "../lib/session.ts";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1";
const headers = new Headers({ host: "localhost:4200", origin: "http://localhost:4200", "user-agent": IPHONE });
const form = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(values)) data.set(name, value);
  return data;
};

describe("signing in against the API", () => {
  it("goes from a phone number to an account and out again", async () => {
    const world = await openWorld();
    const { apiUrl } = world.running();
    const api = createSignInApi({ apiUrl });
    const source = async () => api;

    expect(await startSignIn(headers, form({ phone: " " }), source)).toEqual({ kind: "refused", message: "Write your phone number." });
    expect(await startSignIn(headers, form({ phone: ANN, invitation: "nope" }), source)).toMatchObject({ kind: "refused", message: expect.stringContaining("This invitation does not work") });
    const started = await startSignIn(headers, form({ phone: ANN, invitation: await world.invite() }), source);
    if (started.kind !== "done") throw new Error(started.message);
    expect(await api.get(started.value)).toMatchObject({ ok: true, data: { state: "text_first" } });
    world.photon.receive("hi", { from: ANN });
    await until(() => expect(world.photon.textsTo(ANN)).toHaveLength(1));
    expect(await enterCode(headers, started.value, form({ code: "" }), source)).toEqual({ kind: "refused", message: "Write the code from the text." });
    expect(await sendNewCode(headers, started.value, source)).toEqual({ kind: "done", value: null });
    const entered = await enterCode(headers, started.value, form({ code: codeIn(world.photon.textsTo(ANN)[0]) }), source);
    const session = entered.kind === "done" ? readSession(entered.value) : null;
    if (session === null) throw new Error("no session");

    const owner: ApiSource = async () => ({ ok: true, api: createOwnerApi({ apiUrl, ownerToken: session }, { isSession: true }) });
    const connection = await owner();
    if (!connection.ok) throw new Error("no API");
    expect(await connection.api.account()).toMatchObject({ ok: true, data: { sessions: [{ browser: "Safari on iPhone", isThis: true }] } });
    expect(await signOutElsewhere(headers, owner)).toEqual({ kind: "done", value: null });
    expect(await signOut(headers, owner)).toEqual({ kind: "done", value: null });
    expect(await connection.api.info()).toEqual({ ok: false, problem: { kind: "signed_out" } });
    expect(await signOut(headers, owner)).toMatchObject({ kind: "refused", message: expect.stringContaining("sign in again") });

    const ben = await world.signUp(BEN);
    const theirs: ApiSource = async () => ({ ok: true, api: createOwnerApi({ apiUrl, ownerToken: readSession(ben) ?? session }, { isSession: true }) });
    // The page asked about one purchase, and now there is none. The question has to be right.
    expect(await deleteAccount(headers, form({ [UNDER_WAY_FIELD]: "1" }), theirs)).toMatchObject({ kind: "refused", message: expect.stringContaining("Nothing was deleted") });
    expect((await world.account(ben)).underWay).toBe(0);
    expect(await deleteAccount(headers, form({ [UNDER_WAY_FIELD]: "0" }), theirs)).toEqual({ kind: "done", value: null });
  });

  it("says when the sign-in is over, or BrowserNet does not answer", async () => {
    const world = await openWorld();
    const gone = createSignInApi({ apiUrl: world.running().apiUrl });
    const id = "a".repeat(43);
    expect(await enterCode(headers, id, form({ code: "12345678" }), async () => gone)).toEqual({ kind: "refused", message: SIGN_IN_OVER });
    expect(await sendNewCode(headers, id, async () => gone)).toEqual({ kind: "refused", message: SIGN_IN_OVER });
    expect(await enterCode(headers, null, form({ code: "12345678" }), async () => gone)).toEqual({ kind: "refused", message: SIGN_IN_OVER });
    const down = createSignInApi({ apiUrl: "http://127.0.0.1:1" });
    expect(await startSignIn(headers, form({ phone: ANN }), async () => down)).toMatchObject({ kind: "refused", message: expect.stringContaining("not answering") });
    expect(await startSignIn(headers, form({ phone: ANN }), async () => null)).toMatchObject({ kind: "refused" });
  });
});

it.each<[string, Record<string, string>]>([
  ["another site", { host: "localhost:4200", origin: "https://evil.example" }],
  ["a rebound name", { host: "evil.example", origin: "http://evil.example" }],
  ["no origin", { host: "localhost:4200" }],
])("nobody is signed in or out from %s", async (_name, values) => {
  const contacted = vi.fn(async (): Promise<SignInApi | null> => null);
  const owner = vi.fn<ApiSource>(async () => ({ ok: false, problem: { kind: "signed_out" } }));
  const foreign = new Headers(values);
  const id = "a".repeat(43);
  for (const result of [
    await startSignIn(foreign, form({ phone: ANN }), contacted),
    await sendNewCode(foreign, id, contacted),
    await enterCode(foreign, id, form({ code: "12345678" }), contacted),
    await signOut(foreign, owner),
    await signOutElsewhere(foreign, owner),
    await deleteAccount(foreign, form({ [UNDER_WAY_FIELD]: "0" }), owner),
  ]) {
    expect(result).toMatchObject({ kind: "refused", message: expect.stringContaining("did not come from") });
  }
  expect(contacted).not.toHaveBeenCalled();
  expect(owner).not.toHaveBeenCalled();
});
