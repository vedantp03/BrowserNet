import { Secret } from "@browsernet/contracts";
import { createArea, inArea, openPglite } from "@browsernet/core";
import { expect, it, onTestFinished } from "vitest";
import { createKept, createVault, isVaultKey, keptIn, newVaultKey } from "../src/vault.ts";

const open = () => createVault(new Secret(newVaultKey()));

it("opens what it sealed, and never writes the same twice", () => {
  const vault = open();
  const sealed = vault.seal("person_a/phone", "+1 415 555 0111 ✓");
  expect(sealed).not.toContain("0111");
  expect(vault.seal("person_a/phone", "+1 415 555 0111 ✓")).not.toBe(sealed);
  expect(vault.open("person_a/phone", sealed)).toBe("+1 415 555 0111 ✓");
});

it("does not open a value in another place, with another key, or after a change", () => {
  const vault = open();
  const sealed = vault.seal("person_a/phone", "+14155550111");
  const bytes = Buffer.from(sealed.slice(3), "base64url");
  const changed = Array.from(bytes, (_, index) => `v1.${Buffer.from(bytes.map((byte, at) => (at === index ? byte ^ 1 : byte))).toString("base64url")}`);
  for (const [other, place, value] of [
    [vault, "person_b/phone", sealed],
    [vault, "person_a/agents", sealed],
    [open(), "person_a/phone", sealed],
    ...changed.map((value) => [vault, "person_a/phone", value] as const),
    ...["", "v1.", "v1.AAAA", sealed.slice(0, -4), sealed.replace("v1", "v2")].map((value) => [vault, "person_a/phone", value] as const),
  ] as const) {
    expect(() => other.open(place, value)).toThrow("cannot be opened with this secret key");
  }
});

it("gives every purpose a secret of its own, which stays the same", () => {
  const key = new Secret(newVaultKey());
  const [vault, again] = [createVault(key), createVault(key)];
  const secrets = [vault.derive("operator"), vault.derive("app clients"), vault.fingerprint("phone", "x"), vault.fingerprint("invitation", "x"), vault.fingerprint("phone", "y")];
  expect(new Set(secrets).size).toBe(secrets.length);
  expect([again.derive("operator"), again.fingerprint("phone", "x")]).toEqual([secrets[0], secrets[2]]);
  expect(open().fingerprint("phone", "x")).not.toBe(secrets[2]);
});

it("only takes 32 random bytes as its key", () => {
  // As `openssl rand -base64 32` prints it.
  expect(isVaultKey(Buffer.alloc(32, 251).toString("base64"))).toBe(true);
  for (const key of ["", "password", "a".repeat(42), "a".repeat(44), Buffer.alloc(16).toString("base64"), "f".repeat(64)]) {
    expect(isVaultKey(key), key).toBe(false);
    expect(() => createVault(new Secret(key))).toThrow("32 random bytes");
  }
});

it("keeps the newest value of each name, in an area of its own", async () => {
  const database = await openPglite();
  onTestFinished(() => database.close());
  const vault = open();
  const fileIn = async (area: string) => {
    await createArea(database, area);
    const own = inArea(database, area);
    await createKept(own);
    return keptIn(own, vault, area)("phone");
  };
  const [ann, ben] = [await fileIn("person_ann"), await fileIn("person_ben")];
  expect(await ann.load()).toBeNull();
  const value = { step: 0 };
  // Each call saves what the value is now, whatever happens to it before the write.
  await Promise.all(Array.from({ length: 20 }, (_, step) => ann.save(Object.assign(value, { step }))));
  expect(await ann.load()).toEqual({ step: 19 });
  expect(await ben.load()).toBeNull();

  await database.query("INSERT INTO person_ben.kept SELECT name, body FROM person_ann.kept");
  await expect(ben.load()).rejects.toThrow("cannot be opened");
  await ann.clear();
  expect(await ann.load()).toBeNull();
});
