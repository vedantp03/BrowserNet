import { describe, expect, it } from "vitest";
import { LINE_NUMBER } from "../../../packages/texting/test/fake-photon.ts";
import { NewAgentKeySchema } from "@browsernet/contracts";
import { type Database, openPglite } from "@browsernet/core";
import { faulty } from "./faulty-database.ts";
import { ANN, BEN, CAT, codeIn, gate, openWorld, until } from "./shared-world.ts";

describe("a new account", () => {
  it("takes an invitation, a text from the phone and the code that comes back", async () => {
    const world = await openWorld();
    const { photon, call } = world;
    const invitation = await world.invite();
    const asked = await world.ask("(415) 555-0111", ` ${invitation.toUpperCase()} `);
    expect(asked).toMatchObject({ state: "text_first", isNew: true, phone: "+1 ... 0111", toText: { number: LINE_NUMBER, text: "Hi BrowserNet, this is my phone." }, problem: null });
    // Nothing is sent to a phone that has not written first.
    expect(photon.texts).toEqual([]);

    photon.receive("Hi BrowserNet, this is my phone.", { from: ANN });
    await until(async () => expect(await world.look(asked.id)).toMatchObject({ state: "code_sent", toText: null }));
    const [text] = photon.textsTo(ANN);
    expect(text).toMatch(/^\d{8} is your BrowserNet code\. It works for 10 minutes, on the page where you asked for it\. Do not give it to anybody\./);
    const code = codeIn(text);
    const { status, body } = await world.enter(asked.id, `${code.slice(0, 4)} ${code.slice(4)}`);
    expect({ status, body }).toEqual({ status: 200, body: { session: expect.stringMatching(/^bn_session_/), isNew: true } });
    const { session } = body as { session: string };
    expect(await world.account(session)).toMatchObject({ phone: "+1 ... 0111", underWay: 0, sessions: [{ browser: "Test browser", isThis: true }] });

    await until(() => expect(photon.textsTo(ANN).at(-1)).toMatch(/^Welcome to BrowserNet\. Your phone is connected/));
    // The conversation begins with the welcome. The code is nowhere in it.
    expect(await world.texts(session)).toEqual([photon.textsTo(ANN).at(-1)]);
    expect((await call(session, "GET", "/v1/app")).body).toMatchObject({ hasAccounts: true, canTextPhones: true, stdio: null, mode: "play" });
    // The code, the sign-in and the invitation are used up.
    expect((await world.enter(asked.id, code)).status).toBe(404);
    await expect(world.ask(BEN, invitation)).rejects.toThrow("This invitation does not work");
    expect(photon.seats.map(({ handle }) => handle)).toEqual([ANN]);
  });

  it("is not made without an invitation, and the page does not say whether a phone has one", async () => {
    const world = await openWorld();
    await world.signUp(ANN);
    world.time.ahead += 60_000;
    const [known, unknown] = [await world.ask(ANN), await world.ask(BEN)];
    const different = { id: "", phone: "", resendAt: "", expiresAt: "", request: "" };
    expect({ ...unknown, ...different }).toEqual({ ...known, ...different });
    for (const { request } of [known, unknown]) expect(request).toMatch(/^CODE \d{4}$/);
    await until(() => expect(codeIn(world.photon.textsTo(ANN).at(-1))).toMatch(/^\d{8}$/));
    expect(world.photon.textsTo(BEN)).toEqual([]);
    expect(await world.look(unknown.id)).toMatchObject({ state: "code_sent", problem: null });
    // Texting changes nothing for somebody who was not invited.
    world.photon.receive("let me in", { from: BEN });
    expect(await world.enter(unknown.id, "12345678")).toMatchObject({ status: 200, body: { problem: expect.stringContaining("not the code") } });
    expect(world.photon.textsTo(BEN)).toEqual([]);
    for (const invitation of ["wrong", "0000-0000-0000-0000"]) await expect(world.ask(BEN, invitation)).rejects.toThrow("This invitation does not work");
    expect(world.photon.seats.map(({ handle }) => handle)).toEqual([ANN]);
  });

  it("takes one place at a time for each invitation, however that is written", async () => {
    const world = await openWorld();
    const invitation = await world.invite();
    await world.ask(ANN, invitation);
    await world.ask(BEN, invitation.toUpperCase());
    await until(() => expect(world.photon.seats.map(({ handle }) => handle)).toEqual([BEN]));
  });

  it("does not let one invitation find out who has an account", async () => {
    const world = await openWorld();
    await world.signUp(ANN);
    const invitation = await world.invite();
    for (let i = 0; i < 4; i += 1) await world.ask(`+1415555020${i}`, invitation);
    // Typing one's own number again does not count.
    for (let i = 0; i < 3; i += 1) await world.ask(BEN, invitation);
    for (const phone of [ANN, "+14155550209"]) await expect(world.ask(phone, invitation.toUpperCase())).rejects.toThrow("tried with too many phones");
    // It still works for the ones before.
    await world.ask(BEN, invitation);
    await until(() => expect(world.photon.seats.map(({ handle }) => handle)).toEqual([ANN, BEN]));
  });

  it("goes to the first of two phones that use the same invitation, and only one of them takes a place", async () => {
    const world = await openWorld();
    const invitation = await world.invite();
    const first = await world.ask(ANN, invitation);
    const second = await world.ask(BEN, invitation);
    expect((await world.call(null, "GET", `/v1/phone-sign-ins/${first.id}`)).status).toBe(404);
    await until(() => expect(world.photon.seats.map(({ handle }) => handle)).toEqual([BEN]));
    world.photon.receive("hi", { from: ANN });
    world.photon.receive("hi", { from: BEN });
    await until(async () => expect((await world.look(second.id)).state).toBe("code_sent"));
    expect(world.photon.textsTo(ANN)).toEqual([]);
    await world.sessionFrom(second.id, codeIn(world.photon.textsTo(BEN)[0]));
  });

  it("gives the place back when nobody finishes, also after a restart", async () => {
    const world = await openWorld();
    await world.ask(ANN, await world.invite());
    expect(world.photon.seats).toHaveLength(1);
    world.time.ahead += 31 * 60_000;
    await world.ask("+14155550199");
    await until(() => expect(world.photon.seats).toEqual([]));

    await world.ask(BEN, await world.invite());
    expect(world.photon.seats).toHaveLength(1);
    await world.restart();
    world.time.ahead += 60 * 60_000;
    await world.ask("+14155550199");
    await until(() => expect(world.photon.seats).toEqual([]));
  });

  it("does not hand out a place that is just being given back", async () => {
    const world = await openWorld();
    const invitation = await world.invite();
    const release = gate();
    let releases = 0;
    world.photon.waitFor = async (method) => {
      if (method !== "DELETE") return;
      releases += 1;
      await release.opened;
    };
    await world.ask(ANN, invitation);
    world.time.ahead += 31 * 60_000;
    // Whoever comes next has the old place given back.
    await world.ask(CAT);
    await until(() => expect(releases).toBe(1));
    const asking = world.ask(ANN, invitation);
    // They do not wait for a place that is not theirs.
    await world.ask(BEN, await world.invite());
    release.open();
    const { id } = await asking;
    expect(world.photon.seats.map(({ handle }) => handle).toSorted()).toEqual([ANN, BEN]);
    world.photon.receive("hi", { from: ANN });
    await until(() => expect(world.photon.textsTo(ANN)).toHaveLength(1));
    await world.sessionFrom(id, codeIn(world.photon.textsTo(ANN)[0]));
  });

  it("sends another code when the one before did not go out or did not arrive", async () => {
    const world = await openWorld();
    const { id } = await world.ask(ANN, await world.invite());
    world.photon.failures.push(...Array.from({ length: 4 }, () => ({ status: 503, code: "TRY_LATER" })));
    world.photon.receive("hi", { from: ANN });
    await until(async () => expect((await world.look(id)).state).toBe("trouble"));
    world.photon.failures.length = 0;
    world.photon.receive("hi", { from: ANN });
    await until(async () => expect((await world.look(id)).state).toBe("code_sent"));
    expect(world.photon.textsTo(ANN)).toHaveLength(1);
    world.photon.failLast();
    await until(async () => expect((await world.look(id)).state).toBe("trouble"));
    world.photon.receive("hi", { from: ANN });
    await until(async () => expect((await world.look(id)).state).toBe("code_sent"));
    expect(world.photon.textsTo(ANN)).toHaveLength(2);
    await world.sessionFrom(id, codeIn(world.photon.textsTo(ANN).at(-1)));
  });

  it("does not lose a place that cannot be written down", async () => {
    const { database, faults } = faulty(await openPglite());
    const world = await openWorld({ database });
    faults.push({ statement: /INSERT INTO seats/ });
    await expect(world.ask(ANN, await world.invite())).rejects.toThrow("Try again");
    expect(faults).toEqual([]);
    expect(world.photon.seats).toEqual([]);
  });

  it("finds the account that was made although the database did not say so", async () => {
    const { database, faults } = faulty(await openPglite());
    const world = await openWorld({ database });
    const { id } = await world.ask(ANN, await world.invite());
    world.photon.receive("hi", { from: ANN });
    await until(() => expect(world.photon.textsTo(ANN)).toHaveLength(1));
    const code = codeIn(world.photon.textsTo(ANN)[0]);
    // The answer gets lost, and so does the look at what has become of it.
    faults.push({ statement: /INSERT INTO people/, afterCommit: true }, { statement: /SELECT id, phone, created_at FROM people/ });
    expect((await world.enter(id, code)).status).toBe(500);
    expect(faults).toEqual([]);
    // The same code still works, and it is one account with its place.
    await world.sessionFrom(id, code);
    world.time.ahead += 60 * 60_000;
    await world.ask(CAT);
    await world.signIn(ANN);
    expect(world.photon.seats.map(({ handle }) => handle)).toEqual([ANN]);
  });

  it("keeps the place of an account that was made while somebody looked for places to give back", async () => {
    const real = await openPglite();
    const late = gate();
    /** Holds back the next answer that names an overdue place. */
    let isDue = false;
    let isHeld = false;
    const database: Database = {
      ...real,
      async transaction(work) {
        let namesOne = false;
        const result = await real.transaction((sql) =>
          work({
            async query(statement, parameters) {
              const rows = await sql.query(statement, parameters);
              namesOne ||= /SELECT id FROM seats/.test(statement) && rows.length > 0;
              return rows;
            },
          }),
        );
        if (namesOne && isDue) {
          isDue = false;
          isHeld = true;
          await late.opened;
        }
        return result;
      },
    };
    const world = await openWorld({ database });
    const { id } = await world.ask(ANN, await world.invite());
    world.photon.receive("hi", { from: ANN });
    await until(() => expect(world.photon.textsTo(ANN)).toHaveLength(1));
    // As if her time was over for the database already, and not yet for the page.
    await world.database.query("UPDATE browsernet_people.seats SET held_until = now() - interval '1 day'");
    isDue = true;
    await world.ask(CAT);
    await until(() => expect(isHeld).toBe(true));
    await world.sessionFrom(id, codeIn(world.photon.textsTo(ANN)[0]));
    late.open();
    await world.getsAnswer(ANN);
    expect(world.photon.seats.map(({ handle }) => handle)).toEqual([ANN]);
  });

  it("does not keep BrowserNet from closing when Photon hangs", async () => {
    const world = await openWorld();
    const hanging = gate();
    let requests = 0;
    world.photon.waitFor = async (method, path) => {
      if (method !== "POST" || !path.endsWith("/assignments")) return;
      requests += 1;
      await hanging.opened;
    };
    const invitations = [await world.invite(), await world.invite(), await world.invite()];
    const asking = invitations.map((invitation) => world.ask(ANN, invitation).catch(() => undefined));
    await until(() => expect(requests).toBe(1));
    const began = performance.now();
    await world.running().close();
    // The program gives itself 20 seconds.
    expect(performance.now() - began).toBeLessThan(12_000);
    expect(requests).toBe(1);
    hanging.open();
    await Promise.all(asking);
  });

  it("does not have to wait for somebody else's phone", async () => {
    const world = await openWorld();
    const { id } = await world.ask(ANN, await world.invite());
    world.photon.receive("hi", { from: ANN });
    await until(() => expect(world.photon.textsTo(ANN)).toHaveLength(1));
    const place = gate();
    world.photon.waitFor = (method, _path, body) => (method === "POST" && body.includes(BEN) ? place.opened : Promise.resolve());
    const asking = world.ask(BEN, await world.invite());
    await world.sessionFrom(id, codeIn(world.photon.textsTo(ANN)[0]));
    place.open();
    expect((await asking).state).toBe("text_first");
  });

  it("says what is wrong with an SMS, a full plan and a phone that is none", async () => {
    const world = await openWorld();
    const { id } = await world.ask(ANN, await world.invite());
    // Anybody can send an SMS that names this number.
    world.photon.receive("hi", { from: ANN, transport: "sms" });
    await until(async () => expect(await world.look(id)).toMatchObject({ state: "not_imessage", toText: { number: LINE_NUMBER } }));
    expect(world.photon.texts).toEqual([]);
    world.photon.receive("hi", { from: ANN });
    await until(async () => expect((await world.look(id)).state).toBe("code_sent"));

    world.photon.full = { status: 409, code: "SHARED_LINE_CAP_EXCEEDED" };
    await expect(world.ask(BEN, await world.invite())).rejects.toThrow("no room for another phone");
    await expect(world.ask("my phone", await world.invite())).rejects.toThrow("no phone number");
  });

  it("tells somebody who texts the code where it goes, and keeps it valid", async () => {
    const world = await openWorld();
    const { id } = await world.ask(ANN, await world.invite());
    world.photon.receive("hi", { from: ANN });
    await until(() => expect(world.photon.textsTo(ANN)).toHaveLength(1));
    const code = codeIn(world.photon.textsTo(ANN)[0]);
    world.photon.receive(code, { from: ANN });
    await until(() => expect(world.photon.textsTo(ANN).at(-1)).toMatch(/goes into the BrowserNet page/));
    await world.sessionFrom(id, code);
  });

  it("keeps a code from the agent that answers the texts, however it is written and wherever it is typed", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const agent = await world.call(session, "POST", "/v1/agents", { name: "Hermes" });
    const { key, agent: { id } } = NewAgentKeySchema.parse(agent.body);
    await world.call(session, "POST", "/v1/texts/helpers", { id });
    const heard: string[] = [];
    const next = async (): Promise<void> => {
      const { body } = await world.call(key, "POST", "/v1/texts/turns/next", { waitMs: 100 });
      heard.push(JSON.stringify(body));
    };
    await next();

    const before = world.photon.textsTo(ANN).length;
    await world.ask(ANN);
    await until(() => expect(world.photon.textsTo(ANN).length).toBeGreaterThan(before));
    const code = codeIn(world.photon.textsTo(ANN).at(-1));
    const spelled = [`${code.slice(0, 4)}.${code.slice(4)}`, [...code].join(" _ "), code.replace(/\d/g, (digit) => String.fromCharCode(0xff10 + Number(digit)))];
    for (const text of spelled) {
      const count = world.photon.textsTo(ANN).length;
      world.photon.receive(text, { from: ANN });
      await until(() => expect(world.photon.textsTo(ANN)).toHaveLength(count + 1));
      expect(world.photon.textsTo(ANN).at(-1)).toMatch(/goes into the BrowserNet page/);
      await world.call(session, "POST", "/v1/texts", { text: `it says ${text}`, seen: null });
      await until(() => expect(world.photon.textsTo(ANN).at(-1)).toMatch(/so I removed it/));
    }
    await next();
    expect(heard).toEqual([expect.stringContaining('"turn":null'), expect.stringContaining('"turn":null')]);
    const { body } = await world.call(session, "GET", "/v1/texts");
    for (const text of [code, ...spelled]) expect(JSON.stringify(body)).not.toContain(text);
  });

  it("works in the second of two windows, without another text", async () => {
    const world = await openWorld();
    const invitation = await world.invite();
    const first = await world.ask(ANN, invitation);
    world.photon.receive("hi", { from: ANN });
    await until(async () => expect((await world.look(first.id)).state).toBe("code_sent"));
    const second = await world.ask(ANN, invitation);
    expect(second.state).toBe("code_sent");
    // The code that is on the phone already works in both.
    expect(world.photon.textsTo(ANN)).toHaveLength(1);
    await world.sessionFrom(second.id, codeIn(world.photon.textsTo(ANN)[0]));
  });
});

describe("signing in again", () => {
  it("only takes the code, and each browser is signed in on its own", async () => {
    const world = await openWorld();
    const first = await world.signUp(ANN);
    const second = await world.signIn(ANN, "Another browser");
    expect(second).not.toBe(first);
    expect((await world.account(second)).sessions).toMatchObject([{ browser: "Another browser", isThis: true }, { browser: "Test browser", isThis: false }]);
    const third = await world.signIn(ANN);
    expect((await world.call(second, "POST", "/v1/account/sign-out", {})).status).toBe(200);
    expect((await world.call(second, "GET", "/v1/purchases")).status).toBe(401);
    expect((await world.call(first, "POST", "/v1/account/sign-out-elsewhere", {})).status).toBe(200);
    expect((await world.call(third, "GET", "/v1/purchases")).status).toBe(401);
    expect((await world.account(first)).sessions).toHaveLength(1);
    // None of that is part of the conversation, or of what an agent sees.
    expect((await world.texts(first)).join()).not.toMatch(/code/);
  });

  it("survives a restart, but not a month without use, and not half a year with it", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    await world.restart();
    expect((await world.account(session)).sessions).toHaveLength(1);
    const day = 24 * 60 * 60_000;
    for (let month = 0; month < 6; month += 1) {
      world.time.ahead += 29 * day;
      expect((await world.call(session, "GET", "/v1/purchases")).status).toBe(200);
    }
    world.time.ahead += 7 * day;
    expect((await world.call(session, "GET", "/v1/purchases")).status).toBe(401);
    const next = await world.signIn(ANN);
    world.time.ahead += 31 * day;
    expect((await world.call(next, "GET", "/v1/purchases")).status).toBe(401);
  });

  it("stops guessing, and stops sending codes that a browser asks for", async () => {
    const world = await openWorld();
    await world.signUp(ANN);
    world.time.ahead += 60 * 60_000;
    const before = world.photon.textsTo(ANN).length;
    const { id } = await world.ask(ANN);
    await until(() => expect(world.photon.textsTo(ANN)).toHaveLength(before + 1));
    const code = codeIn(world.photon.textsTo(ANN).at(-1));
    const wrong = code === "00000000" ? "11111111" : "00000000";
    for (let tries = 0; tries < 5; tries += 1) expect((await world.enter(id, wrong)).body).toEqual({ problem: expect.stringContaining("not the code") });
    for (const last of [wrong, code]) expect((await world.enter(id, last)).body).toEqual({ problem: expect.stringContaining("wrong too often") });

    const again = async () => (await world.call(null, "POST", `/v1/phone-sign-ins/${id}/new-code`, {})).body;
    // Not at once.
    expect(await again()).toMatchObject({ signIn: { state: "code_sent" } });
    expect((await world.enter(id, code)).body).toEqual({ problem: expect.stringContaining("wrong too often") });
    // Five in an hour, whoever asks.
    for (let sent = 1; sent < 5; sent += 1) {
      world.time.ahead += 31_000;
      expect(await again()).toMatchObject({ signIn: { state: "code_sent" } });
    }
    world.time.ahead += 31_000;
    expect(await again()).toMatchObject({ signIn: { state: "ask_by_text" } });
    expect(await world.ask(ANN)).toMatchObject({ state: "ask_by_text" });
    await until(() => expect(world.photon.textsTo(ANN)).toHaveLength(before + 5));

    // And twelve in a day.
    for (let hour = 0; hour < 2; hour += 1) {
      world.time.ahead += 61 * 60_000;
      for (let asked = 0; asked < 6; asked += 1) await world.ask(ANN);
    }
    await until(() => expect(world.photon.textsTo(ANN)).toHaveLength(before + 12));
    world.time.ahead += 24 * 60 * 60_000;
    await world.signIn(ANN);
    expect(world.photon.textsTo(ANN)).toHaveLength(before + 13);
  });

  it("cannot be prevented by a stranger who knows the number", async () => {
    const world = await openWorld();
    await world.signUp(ANN);
    world.time.ahead += 60 * 60_000;
    const { id } = await world.ask(ANN);
    await until(() => expect(codeIn(world.photon.textsTo(ANN).at(-1))).toMatch(/^\d{8}$/));
    const code = codeIn(world.photon.textsTo(ANN).at(-1));

    // The stranger has all the codes sent, and guesses until none is left.
    const strangers = [];
    for (let asked = 0; asked < 8; asked += 1) strangers.push(await world.ask(ANN));
    for (const stranger of strangers) for (let tries = 0; tries < 7; tries += 1) await world.enter(stranger.id, "00000000");
    // A code only works in the browser that it was sent for, and only that one can use up its tries.
    expect((await world.enter(strangers[0]?.id ?? "", code)).body).toEqual({ problem: expect.stringContaining("wrong too often") });
    await world.sessionFrom(id, code);

    // The next time, no code comes by itself. Whoever has the phone can still ask for one with it.
    const mine = await world.ask(ANN);
    expect(mine).toMatchObject({ state: "ask_by_text", toText: { number: null, text: expect.stringMatching(/^CODE \d{4}$/) } });
    const unknown = await world.ask(BEN);
    for (let asked = 0; asked < 5; asked += 1) await world.ask(BEN);
    const { id: _, phone: __, toText: ___, expiresAt: ____, request: _____, ...shown } = mine;
    // It still does not say who has an account.
    expect(await world.ask(BEN)).toMatchObject({ ...shown, request: expect.stringMatching(/^CODE \d{4}$/) });
    expect(unknown.state).toBe("code_sent");

    const before = world.photon.textsTo(ANN).length;
    world.photon.receive(` ${mine.toText?.text.toLowerCase()}. `, { from: ANN });
    await until(async () => expect(await world.look(mine.id)).toMatchObject({ state: "code_sent", toText: null }));
    await until(() => expect(world.photon.textsTo(ANN)).toHaveLength(before + 1));
    const session = await world.sessionFrom(mine.id, codeIn(world.photon.textsTo(ANN).at(-1)));
    // None of it is part of the conversation, or starts a search.
    expect((await world.texts(session)).join()).not.toMatch(/code/i);

    world.photon.receive(mine.toText?.text ?? "", { from: ANN });
    await until(() => expect(world.photon.textsTo(ANN).at(-1)).toMatch(/^That sign-in is over/));
  });

  it("does not take a code after ten minutes, or for another phone", async () => {
    const world = await openWorld();
    await world.signUp(ANN);
    await world.signUp(BEN);
    world.time.ahead += 60_000;
    const [ann, ben] = [await world.ask(ANN), await world.ask(BEN)];
    await until(() => expect(codeIn(world.photon.textsTo(ANN).at(-1))).toMatch(/^\d{8}$/));
    const code = codeIn(world.photon.textsTo(ANN).at(-1));
    expect((await world.enter(ben.id, code)).body).toEqual({ problem: expect.stringContaining("not the code") });
    world.time.ahead += 10 * 60_000;
    expect((await world.enter(ann.id, code)).body).toEqual({ problem: expect.stringContaining("run out") });
    world.time.ahead += 21 * 60_000;
    expect((await world.enter(ann.id, code)).status).toBe(404);
  });

  it("asks for a text again when the way to the phone was lost, and answers it with the code", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    world.time.ahead += 60_000;
    // Somebody took the place away at Photon.
    world.photon.seats = [];
    world.photon.failures.push({ status: 403, code: "SHARED_LINE_NOT_ASSIGNED" });
    const { id } = await world.ask(ANN);
    await until(async () => expect(await world.look(id)).toMatchObject({ state: "text_first", toText: { number: LINE_NUMBER, text: expect.stringMatching(/^CODE \d{4}$/) } }));
    expect(world.photon.seats.map(({ handle }) => handle)).toEqual([ANN]);
    // They may be texting about something else, and somebody else may have asked for the code.
    await world.getsAnswer(ANN);
    expect((await world.look(id)).state).toBe("text_first");
    const said = await world.texts(session);
    world.photon.receive((await world.look(id)).toText?.text ?? "", { from: ANN });
    await until(async () => expect((await world.look(id)).state).toBe("code_sent"));
    await until(() => expect(codeIn(world.photon.textsTo(ANN).at(-1))).toMatch(/^\d{8}$/));
    await world.sessionFrom(id, codeIn(world.photon.textsTo(ANN).at(-1)));
    expect(await world.texts(session)).toEqual(said);
  });

  it("says so when the code did not arrive, and only on the page that it was for", async () => {
    const world = await openWorld();
    await world.signUp(ANN);
    world.time.ahead += 60_000;
    const before = world.photon.textsTo(ANN).length;
    const first = await world.ask(ANN);
    await until(() => expect(world.photon.textsTo(ANN)).toHaveLength(before + 1));
    const second = await world.ask(ANN);
    await until(() => expect(world.photon.textsTo(ANN)).toHaveLength(before + 2));
    world.photon.failLast();
    await until(async () => expect(await world.look(second.id)).toMatchObject({ state: "trouble", problem: expect.stringContaining("did not reach your phone") }));
    expect((await world.look(first.id)).state).toBe("code_sent");
  });

  it("says whose code it is when somebody else asked for one as well", async () => {
    const world = await openWorld();
    await world.signUp(ANN);
    world.time.ahead += 60_000;
    const before = world.photon.textsTo(ANN).length;
    const mine = await world.ask(ANN);
    await until(() => expect(world.photon.textsTo(ANN)).toHaveLength(before + 1));
    await world.ask(ANN);
    await until(() => expect(world.photon.textsTo(ANN)).toHaveLength(before + 2));
    const [first, second] = world.photon.textsTo(ANN).slice(before).map(codeIn);
    expect((await world.enter(mine.id, second ?? "")).body).toEqual({ problem: expect.stringContaining("another page") });
    await world.sessionFrom(mine.id, first ?? "");
  });

  it("still does not say who has an account after more numbers than it can count", async () => {
    const world = await openWorld({ maxCounted: 500 });
    await world.signUp(ANN);
    world.time.ahead += 25 * 60 * 60_000;
    const before = world.photon.textsTo(ANN).length;
    const askOften = async (phone: string) => {
      let state = "";
      for (let asked = 0; asked < 6; asked += 1) ({ state } = await world.ask(phone));
      return state;
    };
    expect([await askOften(ANN), await askOften(BEN)]).toEqual(["ask_by_text", "ask_by_text"]);
    for (let asked = 0; asked < 500; asked += 100) await Promise.all(Array.from({ length: 100 }, (_, index) => world.ask(`+1212${2_000_000 + asked + index}`)));
    expect([(await world.ask(ANN)).state, (await world.ask(BEN)).state]).toEqual(["code_sent", "code_sent"]);
    // The page forgets, and the phone still gets no more than its five.
    await world.getsAnswer(ANN);
    expect(world.photon.textsTo(ANN).slice(before).filter((text) => codeIn(text) !== "no code")).toHaveLength(5);
  });

  it("keeps answering the phone when the database fails while its place is renewed", async () => {
    const { database, faults } = faulty(await openPglite());
    const world = await openWorld({ database });
    await world.signUp(ANN);
    world.time.ahead += 60_000;
    world.photon.seats = [];
    world.photon.failures.push({ status: 403, code: "SHARED_LINE_NOT_ASSIGNED" });
    faults.push({ statement: /INSERT INTO kept/, parameters: /^\["phone"/ });
    const { id } = await world.ask(ANN);
    await until(async () => expect((await world.look(id)).state).toBe("trouble"));
    expect(faults).toEqual([]);
    await world.getsAnswer(ANN);
  });

  it("says so when no text can be sent, and works again afterwards", async () => {
    const world = await openWorld();
    await world.signUp(ANN);
    world.time.ahead += 60_000;
    world.photon.key = "changed";
    const { id } = await world.ask(ANN);
    await until(async () => expect(await world.look(id)).toMatchObject({ state: "trouble", problem: expect.any(String) }));
    world.photon.key = "photon-test-key";
    world.time.ahead += 31_000;
    expect((await world.call(null, "POST", `/v1/phone-sign-ins/${id}/new-code`, {})).body).toMatchObject({ signIn: { state: "code_sent", problem: null } });
    await until(() => expect(codeIn(world.photon.textsTo(ANN).at(-1))).toMatch(/^\d{8}$/));
    await world.sessionFrom(id, codeIn(world.photon.textsTo(ANN).at(-1)));
  });
});

describe("the operator", () => {
  it("can invite, and nothing else. Nobody else can", async () => {
    const world = await openWorld();
    const session = await world.signUp(CAT);
    const { operatorToken } = world.running();
    for (const credential of [null, session, "bn_operator_x", `${operatorToken}x`]) expect((await world.call(credential, "POST", "/v1/invitations")).status).toBe(401);
    for (const path of ["/v1/purchases", "/v1/account", "/v1/texts", "/v1/agents", "/v1/app"]) expect((await world.call(operatorToken, "GET", path)).status).toBe(401);
    expect((await world.call(operatorToken, "POST", "/v1/invitations")).body).toEqual({ code: expect.stringMatching(/^[0-9a-hjkmnp-tv-z]{4}(-[0-9a-hjkmnp-tv-z]{4}){3}$/), expiresAt: expect.any(String) });
  });
});
