import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/** An app that has introduced itself. That alone gives it no access. */
export interface AppClient {
  id: string;
  appName: string;
  redirectUris: string[];
}

/**
 * Remembers apps without keeping a list: the ID that an app gets says everything about it, signed. Anybody may
 * register apps, so a list could be flooded until the real ones are pushed out.
 */
export interface AppClients {
  register(appName: string, redirectUris: string[]): AppClient;
  /** Null for an ID that did not come from here. */
  find(id: string): AppClient | null;
}

const PREFIX = "app_";
/** It becomes part of an address in the owner's browser, where a few thousand characters are too many for some. */
export const MAX_CLIENT_ID = 4_000;
const ContentSchema = z.tuple([z.string(), z.array(z.string()).min(1)]);

export function createAppClients({ key, earlier = () => null }: { key: string; /** Finds apps from the time when there was a list. */ earlier?: (id: string) => AppClient | null }): AppClients {
  const sign = (content: string): Buffer => createHmac("sha256", key).update(`browsernet app ${content}`).digest();

  return {
    register(appName, redirectUris) {
      const content = Buffer.from(JSON.stringify([appName, redirectUris])).toString("base64url");
      return { id: `${PREFIX}${content}.${sign(content).toString("base64url")}`, appName, redirectUris };
    },
    find(id) {
      const [, content, signature] = /^app_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(id) ?? [];
      if (content === undefined || signature === undefined) return earlier(id);
      if (!timingSafeEqual(Buffer.from(signature, "base64url"), sign(content))) return null;
      const [appName, redirectUris] = ContentSchema.parse(JSON.parse(Buffer.from(content, "base64url").toString("utf8")));
      return { id, appName, redirectUris };
    },
  };
}
