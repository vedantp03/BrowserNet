import { ReceiptSchema } from "@browsernet/contracts";
import { startStack } from "@browsernet/api";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { createMcpServer } from "../src/index.ts";

const PurchaseResultSchema = z.looseObject({ purchase: z.looseObject({ purchase_id: z.string(), state: z.string() }) });

it("buys BN-OK on the real stack, with the owner approving outside MCP", async () => {
  const stack = await startStack({
    routes: ["ucp"],
    ports: { api: 0, sandbox: 0, payment: 0, rogue: 0 },
    timeScale: 0.05,
    timing: { walletPollMs: 20 },
  });
  onTestFinished(() => stack.close());
  const server = createMcpServer(stack);
  const client = new Client({ name: "test", version: "1.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  onTestFinished(() => client.close());
  await client.listTools();
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    return result.structuredContent;
  };
  const owner = (path: string, init: RequestInit = {}) =>
    fetch(`${stack.apiUrl}${path}`, { ...init, headers: { authorization: `Bearer ${stack.ownerToken}`, "content-type": "application/json" } });

  const { products } = z.object({ products: z.array(z.object({ offers: z.array(z.object({ merchant_id: z.string(), sku: z.string() })) })) }).parse(await call("search_products", { query: "ceramic pour-over" }));
  const [offer] = products.flatMap(({ offers }) => offers);
  expect(offer?.sku).toBe("BN-OK");
  const request = { merchant_id: offer?.merchant_id, sku: offer?.sku, quantity: 1, max_total: 6000, reason: "MCP test", request_id: "mcp-test-1" };
  const { purchase_id } = PurchaseResultSchema.parse(await call("request_purchase", request)).purchase;
  expect(PurchaseResultSchema.parse(await call("request_purchase", request)).purchase.purchase_id).toBe(purchase_id);

  const quoted = await call("wait_for_purchase", { purchase_id });
  expect(quoted).toMatchObject({ still_waiting: false, purchase: { state: "awaiting_approval", quote: { display_total: "$50.36" } } });

  const { quoteHash } = z.object({ quoteHash: z.string() }).parse(await (await owner(`/v1/purchases/${purchase_id}`)).json());
  expect((await owner(`/v1/purchases/${purchase_id}/approve`, { method: "POST", body: JSON.stringify({ quoteHash }) })).status).toBe(200);

  expect(await call("wait_for_purchase", { purchase_id })).toMatchObject({ still_waiting: false, purchase: { state: "confirmed", order: { total: 5036 } } });
  const receipt = ReceiptSchema.parse(await (await owner(`/v1/purchases/${purchase_id}/receipt`)).json());
  expect(await call("get_receipt", { purchase_id })).toMatchObject({ receipt: { purchase_id, untrusted_merchant_data: { order_id: receipt.order.id } } });

  const late = await client.callTool({ name: "cancel_purchase", arguments: { purchase_id } });
  expect(late.isError).toBe(true);
});
