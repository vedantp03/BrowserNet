import type { Merchant } from "@browsernet/contracts";

/**
 * Every Shopify store has one of these, and nobody else can have one. A name of any other kind could be
 * anybody's server, so such stores are left out although Shop may list them.
 */
const STORE_DOMAIN = /^[a-z0-9][a-z0-9-]{0,62}\.myshopify\.com$/;

export function isStoreDomain(domain: string): boolean {
  return STORE_DOMAIN.test(domain);
}

/** Any Shopify store as a merchant, from its domain alone. The owner pays there, so it needs no registration. */
export function findShopMerchant(id: string, currency: string): Merchant | null {
  if (!isStoreDomain(id)) return null;
  return { id, name: id, origin: `https://${id}`, paymentOrigins: [], routes: ["shop"], currency, mode: "live", payer: "owner" };
}

/** The host of an https address without `www.` or a dot at its end, or null. */
export function siteHost(url: string | null | undefined): string | null {
  if (url == null || !URL.canParse(url)) return null;
  const { protocol, hostname, username, password } = new URL(url);
  return protocol === "https:" && username === "" && password === "" ? hostname.replace(/^www\./, "").replace(/\.$/, "") : null;
}

/** A website however somebody writes it, such as "Merino.example" or "http://www.merino.example/shop". Null when it is none. */
export function namedSite(text: string): string | null {
  const host = siteHost(`https://${text.trim().replace(/^https?:\/\//i, "")}`);
  return host !== null && host.includes(".") ? host : null;
}
