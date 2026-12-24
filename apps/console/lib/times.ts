import "server-only";
import { cookies } from "next/headers";
import { cache } from "react";
import { type Times, timesIn, ZONE_COOKIE, zoneFrom } from "./format.ts";
import { publicUrl } from "./request-guard.ts";

/** The time zone of the person who looks at the page. Their browser says it in a cookie, from the second page on. */
export const ownZone = cache(async () => zoneFrom((await cookies()).get(ZONE_COOKIE)?.value, publicUrl() !== null));

export const localTimes = async (): Promise<Times> => timesIn(await ownZone());
