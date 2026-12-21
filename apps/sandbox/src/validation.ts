import { z } from "zod";

export const COUNTRIES: Readonly<Record<string, string>> = {
  US: "United States",
  CA: "Canada",
  GB: "United Kingdom",
  IE: "Ireland",
  AU: "Australia",
  NZ: "New Zealand",
  DE: "Germany",
  FR: "France",
  NL: "Netherlands",
  SE: "Sweden",
  JP: "Japan",
  IN: "India",
};

export interface Contact {
  email: string;
  firstName: string;
  lastName: string;
  phone: string;
  line1: string;
  line2: string;
  city: string;
  region: string;
  postalCode: string;
  country: string;
}

export const CONTACT_FIELDS = [
  "email",
  "firstName",
  "lastName",
  "phone",
  "line1",
  "line2",
  "city",
  "region",
  "postalCode",
  "country",
] as const satisfies readonly (keyof Contact)[];

export const EMPTY_CONTACT: Contact = {
  email: "",
  firstName: "",
  lastName: "",
  phone: "",
  line1: "",
  line2: "",
  city: "",
  region: "",
  postalCode: "",
  country: "",
};

export interface Problem {
  code: "missing" | "invalid" | "address_undeliverable";
  message: string;
}

const REQUIRED: readonly [keyof Contact, string][] = [
  ["email", "Email is required"],
  ["firstName", "First name is required"],
  ["lastName", "Last name is required"],
  ["line1", "Address is required"],
  ["city", "City is required"],
  ["region", "State is required"],
  ["postalCode", "ZIP code is required"],
  ["country", "Country is required"],
];

const US_ZIP = /^\d{5}(?:-\d{4})?$/;
const POSTAL_CODE = /^[A-Za-z0-9][A-Za-z0-9 -]{1,15}$/;
const MAX_LENGTH = 120;

export function contactProblems(contact: Contact): Partial<Record<keyof Contact, Problem>> {
  const problems: Partial<Record<keyof Contact, Problem>> = {};
  for (const [field, message] of REQUIRED) {
    if (contact[field] === "") problems[field] = { code: "missing", message };
  }
  const flag = (field: keyof Contact, message: string, code: Problem["code"] = "invalid"): void => {
    if (contact[field] !== "") problems[field] ??= { code, message };
  };
  for (const field of CONTACT_FIELDS) {
    if (contact[field].length > MAX_LENGTH) flag(field, `Use at most ${MAX_LENGTH} characters`);
  }
  if (!z.email().safeParse(contact.email).success) flag("email", "Enter a valid email address");
  if (!/^[+()\d .-]{5,30}$/.test(contact.phone)) flag("phone", "Enter a valid phone number");
  if (!Object.hasOwn(COUNTRIES, contact.country)) flag("country", "We do not deliver to this country", "address_undeliverable");
  if (!(contact.country === "US" ? US_ZIP : POSTAL_CODE).test(contact.postalCode)) flag("postalCode", "Enter a valid ZIP code");
  return problems;
}

/** The only numbers this shop accepts. Both are published test numbers that no issuer will charge. */
const TEST_CARDS: ReadonlyMap<string, string> = new Map([
  ["4000009990001984", "visa"],
  ["4242424242424242", "visa"],
]);

export interface CardInput {
  number: string;
  expMonth: number;
  expYear: number;
  cvc: string;
  name: string;
  postalCode: string;
}

/** All that is ever kept of a card. */
export interface StoredCard {
  brand: string;
  last4: string;
}

export const CARD_FIELDS = ["number", "exp", "cvc", "name", "postalCode"] as const;
export type CardField = (typeof CARD_FIELDS)[number];
export type CardCheck = { ok: true; card: StoredCard } | { ok: false; errors: Partial<Record<CardField, string>> };

/** Error messages never repeat what was typed. */
export function checkCard(input: CardInput, now: Date): CardCheck {
  const errors: Partial<Record<CardField, string>> = {};
  const number = input.number.replace(/[ -]/g, "");
  const brand = TEST_CARDS.get(number);
  if (number === "") errors.number = "Enter a card number";
  else if (brand === undefined) errors.number = "This shop only accepts test cards";

  const monthIsReal = Number.isInteger(input.expMonth) && input.expMonth >= 1 && input.expMonth <= 12;
  if (!monthIsReal || !Number.isInteger(input.expYear) || input.expYear < 2000 || input.expYear > 2100) {
    errors.exp = "Enter the expiration date as MM / YY";
  } else if (input.expYear * 12 + input.expMonth < now.getFullYear() * 12 + now.getMonth() + 1) {
    errors.exp = "This card has expired";
  }
  if (!/^\d{3,4}$/.test(input.cvc)) errors.cvc = "Enter the 3-digit security code";
  if (input.name.trim() === "" || input.name.length > MAX_LENGTH) errors.name = "Enter the name on the card";
  if (!POSTAL_CODE.test(input.postalCode)) errors.postalCode = "Enter the billing ZIP code";

  if (brand === undefined || Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, card: { brand, last4: number.slice(-4) } };
}

/** Reads "12 / 30", "12/30", "12/2030" or "1230". Returns zeros, which `checkCard` refuses, for anything else. */
export function parseExpiry(text: string): { expMonth: number; expYear: number } {
  const match = /^(\d{2})\s*\/?\s*(?:20)?(\d{2})$/.exec(text.trim());
  if (!match) return { expMonth: 0, expYear: 0 };
  return { expMonth: Number(match[1]), expYear: 2000 + Number(match[2]) };
}
