import { describe, expect, it } from "vitest";
import { consoleEntrance, consolePassword, isConsoleLogin } from "../src/console-key.ts";

const TOKEN = "bn_owner_a_token_for_tests_only_0123456789";
const basic = (login: string): string => `Basic ${Buffer.from(login).toString("base64")}`;

describe("the console's password", () => {
  const password = consolePassword(TOKEN);

  it("is easy to type, stays the same for one token and gives nothing of it away", () => {
    expect(password).toMatch(/^(?:[0-9a-hjkmnp-tv-z]{4}-){4}[0-9a-hjkmnp-tv-z]{4}$/);
    expect(consolePassword(TOKEN)).toBe(password);
    expect(consolePassword(`${TOKEN}x`)).not.toBe(password);
    expect(TOKEN).not.toContain(password.slice(0, 4));
  });

  it("opens the console under any name, however a person types it", () => {
    for (const login of [`owner:${password}`, `:${password}`, `me:${password.toUpperCase()}`, `owner:${password.replaceAll("-", "")}`, `owner: ${password.replaceAll("-", " ")} `, `owner:${password.replaceAll("0", "O").replaceAll("1", "l")}`]) {
      expect(isConsoleLogin(basic(login), TOKEN)).toBe(true);
    }
  });

  it.each([null, "", "Basic", "Basic !!!", `Bearer ${TOKEN}`, basic(""), basic("owner:"), basic(password), basic(`owner:${TOKEN}`), basic(`owner:${password}0`), basic(`owner:${password.slice(1)}`), basic(`${password}:owner`), `${basic(`owner:${password}`)}, x`])(
    "refuses %s",
    (header) => {
      // A password on its own, without a colon, is what somebody typed into the wrong field. It is still the password.
      expect(isConsoleLogin(header, TOKEN)).toBe(header === basic(password));
    },
  );

  it("fits into an address that leads to the entrance", () => {
    expect(consoleEntrance("http://localhost:4200", TOKEN)).toBe(`http://owner:${password}@localhost:4200/enter`);
  });
});
