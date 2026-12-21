// Started by runtime.test.ts under `tsx`, the way BrowserNet runs outside of tests.
import { createBrowserRoute } from "../src/index.ts";
import { contextFor, hooksFor, TEST_TIMING } from "./helpers.ts";
import { startShop } from "./shop.ts";

const shop = await startShop();
const route = createBrowserRoute({ timing: TEST_TIMING });
try {
  const ctx = contextFor(shop.merchant, "SKU-1");
  const quoted = await route.quote(ctx);
  if (quoted.kind !== "quoted") throw new Error(`No quote: ${quoted.kind}`);
  const result = await route.execute(ctx, quoted.quote, quoted.routeState, hooksFor(shop.merchant, quoted.quote));
  const inspected = await route.inspect(ctx, quoted.routeState);
  process.stdout.write(JSON.stringify({ result: result.kind, inspected: inspected.kind, posts: shop.posts().length }));
} finally {
  await route.close?.();
  await shop.close();
}
