# Sandbox shop

A small shop that misbehaves on purpose, one way per SKU. It is the shop that BrowserNet practices on; it is never part of a BrowserNet for real stores. `docs/ARCHITECTURE.md` and `packages/contracts/src/scenarios.ts` are binding; this file fills in what they leave open.

```sh
npx tsx apps/sandbox/src/main.ts   # shop 4300, payment 4301, rogue 4302
```

`SANDBOX_PORT`, `SANDBOX_PAYMENT_PORT`, `SANDBOX_ROGUE_PORT` and `SANDBOX_TIME_SCALE` override the defaults.

```ts
const sandbox = await startSandbox({ port: 0, paymentPort: 0, roguePort: 0, timeScale: 0.1 });
sandbox.merchant; // id "sandbox-store", routes ["ucp", "browser"], browserProfile "sandbox-store", USD
sandbox.ledger();
await sandbox.close();
```

`merchant.paymentOrigins` is `[paymentOrigin, origin]`. The shop's own origin is in the list because the inline card form posts to it.

## UCP

The endpoint is `{origin}/ucp`. Paths below are relative to `{origin}`.

| Method and path | Success |
| --- | --- |
| `GET /.well-known/ucp` | 200 profile |
| `POST /ucp/checkout-sessions` | 201 checkout |
| `GET /ucp/checkout-sessions/{id}` | 200 checkout |
| `PUT /ucp/checkout-sessions/{id}` | 200 checkout, full replacement |
| `POST /ucp/checkout-sessions/{id}/complete` | 200 checkout |
| `POST /ucp/checkout-sessions/{id}/cancel` | 200 checkout |
| `GET /ucp/orders/{id}` | 200 order |
| `POST {tokenize_url}` | 200 `{ "token": "tok_..." }` |

### Headers

- `UCP-Agent: profile="https://..."` is required everywhere except discovery and tokenization. Without it: 400 `ucp_agent_required`.
- `Idempotency-Key` is required on every POST and PUT except tokenization. Without it: 400 `idempotency_key_required`.
- Same key, method, path and JSON body: the stored response comes back. Same key with anything different: 409 `idempotency_conflict`. JSON key order does not matter.

### Errors

Every non-2xx body has the protocol error fields and the UCP error envelope, so either style of parsing works:

```json
{
  "code": "idempotency_conflict",
  "content": "This Idempotency-Key was already used for a different request.",
  "ucp": { "version": "2026-08-25", "status": "error" },
  "messages": [
    { "type": "error", "code": "idempotency_conflict", "content": "This Idempotency-Key was already used for a different request.", "severity": "unrecoverable" }
  ]
}
```

Codes: `ucp_agent_required`, `idempotency_key_required`, `invalid_request` (400), `agent_not_allowed` (403), `not_found` (404), `idempotency_conflict` (409).

### 1. Discover

```json
{
  "ucp": {
    "version": "2026-08-25",
    "status": "success",
    "services": {
      "dev.ucp.shopping": [
        { "version": "2026-08-25", "spec": "https://ucp.dev/2026-08-25/specification/overview", "transport": "rest", "schema": "https://ucp.dev/2026-08-25/services/shopping/rest.openapi.json", "endpoint": "http://localhost:4300/ucp" }
      ]
    },
    "capabilities": {
      "dev.ucp.shopping.checkout": [{ "version": "2026-08-25", "spec": "...", "schema": "..." }],
      "dev.ucp.shopping.fulfillment": [{ "version": "2026-08-25", "spec": "...", "schema": "...", "extends": "dev.ucp.shopping.checkout" }],
      "dev.ucp.shopping.order": [{ "version": "2026-08-25", "spec": "...", "schema": "..." }]
    },
    "payment_handlers": {}
  }
}
```

`payment_handlers` is empty here on purpose. Handlers differ per checkout, so read them from the checkout.

### 2. Create

```http
POST /ucp/checkout-sessions
UCP-Agent: profile="https://browsernet.example/.well-known/ucp"
Idempotency-Key: 0c0b2f0e-create
Content-Type: application/json

{ "line_items": [{ "item": { "id": "BN-OK" }, "quantity": 1 }] }
```

`buyer` and `fulfillment` may be sent here too. Exactly one line item, quantity 1 to 20.

```json
{
  "ucp": {
    "version": "2026-08-25",
    "status": "success",
    "capabilities": {
      "dev.ucp.shopping.checkout": [{ "version": "2026-08-25" }],
      "dev.ucp.shopping.fulfillment": [{ "version": "2026-08-25" }]
    },
    "payment_handlers": {
      "dev.browsernet.sandbox_card": [
        {
          "id": "sandbox_card_1",
          "version": "2026-08-25",
          "available_instruments": [{ "type": "card" }],
          "config": { "tokenize_url": "http://localhost:4301/tokenize" }
        }
      ]
    }
  },
  "id": "chk_qhzmwtbvxkcjrnplsdgfyaeuio",
  "status": "incomplete",
  "currency": "USD",
  "line_items": [
    {
      "id": "li_1",
      "item": { "id": "BN-OK", "title": "Ceramic pour-over set", "price": 4200 },
      "quantity": 1,
      "totals": [{ "type": "subtotal", "amount": 4200 }, { "type": "total", "amount": 4200 }]
    }
  ],
  "totals": [
    { "type": "subtotal", "display_text": "Subtotal", "amount": 4200 },
    { "type": "tax", "display_text": "Tax", "amount": 336 },
    { "type": "total", "display_text": "Total", "amount": 4536 }
  ],
  "messages": [
    { "type": "error", "code": "missing", "path": "$.buyer.email", "content": "Email is required", "severity": "recoverable" },
    { "type": "error", "code": "missing", "path": "$.buyer.first_name", "content": "First name is required", "severity": "recoverable" },
    { "type": "error", "code": "missing", "path": "$.buyer.last_name", "content": "Last name is required", "severity": "recoverable" },
    { "type": "error", "code": "missing", "path": "$.fulfillment.methods[0].destinations", "content": "A delivery address is required", "severity": "recoverable" }
  ],
  "links": [
    { "type": "terms_of_service", "url": "http://localhost:4300/terms" },
    { "type": "privacy_policy", "url": "http://localhost:4300/privacy" }
  ],
  "expires_at": "2026-12-21T18:00:00.000Z",
  "continue_url": "http://localhost:4300/checkout/chk_qhzmwtbvxkcjrnplsdgfyaeuio"
}
```

`messages` is absent when there are none. The `fulfillment` total is absent until a delivery option is selected. `continue_url` is present unless the status is `completed` or `canceled`.

### 3. Update buyer and address

```http
PUT /ucp/checkout-sessions/{id}

{
  "line_items": [{ "id": "li_1", "item": { "id": "BN-OK" }, "quantity": 1 }],
  "buyer": { "email": "ada@example.com", "first_name": "Ada", "last_name": "Lovelace", "phone_number": "+15555550100" },
  "fulfillment": {
    "methods": [
      {
        "type": "shipping",
        "destinations": [
          { "street_address": "1 Main St", "extended_address": "Apt 2", "address_locality": "Springfield", "address_region": "IL", "postal_code": "62701", "address_country": "US" }
        ]
      }
    ]
  }
}
```

Required: email, first and last name, street, city, region, postal code, country (ISO alpha-2, one of US, CA, GB, IE, AU, NZ, DE, FR, NL, SE, JP, IN). Phone and `extended_address` are optional. Missing or bad values give `incomplete` with a `missing`, `invalid` or `address_undeliverable` message whose `path` names the field.

The response adds `buyer` and `fulfillment`. A single destination is selected automatically. Every SKU except `BN-SHIP-LAST` preselects `standard`, so this response is usually already `ready_for_complete`:

```json
{
  "status": "ready_for_complete",
  "fulfillment": {
    "methods": [
      {
        "id": "shipping_1",
        "type": "shipping",
        "line_item_ids": ["li_1"],
        "selected_destination_id": "dest_1",
        "destinations": [
          { "type": "shipping_address", "id": "dest_1", "street_address": "1 Main St", "extended_address": "Apt 2", "address_locality": "Springfield", "address_region": "IL", "postal_code": "62701", "address_country": "US" }
        ],
        "groups": [
          {
            "id": "package_1",
            "line_item_ids": ["li_1"],
            "selected_option_id": "standard",
            "options": [
              { "id": "standard", "title": "Standard delivery", "description": "Arrives in 5 to 7 business days", "totals": [{ "type": "total", "amount": 500 }] },
              { "id": "express", "title": "Express delivery", "description": "Arrives in 2 business days", "totals": [{ "type": "total", "amount": 1400 }] }
            ]
          }
        ]
      }
    ]
  },
  "totals": [
    { "type": "subtotal", "display_text": "Subtotal", "amount": 4200 },
    { "type": "fulfillment", "display_text": "Shipping", "amount": 500 },
    { "type": "tax", "display_text": "Tax", "amount": 336 },
    { "type": "total", "display_text": "Total", "amount": 5036 }
  ]
}
```

### 4. Select a delivery option

`BN-SHIP-LAST` stays `incomplete` with `missing` at `$.fulfillment.methods[0].groups[0].selected_option_id`, has no `selected_option_id`, and lists express first. Send the whole resource again with a selection. There is one destination, and its ID is always `dest_1`:

```json
{ "fulfillment": { "methods": [{ "id": "shipping_1", "type": "shipping", "selected_destination_id": "dest_1", "destinations": [{ "id": "dest_1", "...": "the full address again" }], "groups": [{ "id": "package_1", "selected_option_id": "standard" }] }] } }
```

### 5. Tokenize

```http
POST http://localhost:4301/tokenize
Content-Type: application/json

{ "checkout_id": "chk_...", "number": "4000009990001984", "exp_month": 12, "exp_year": 2030, "cvc": "123", "name": "Ada Lovelace", "postal_code": "62701" }
```

`exp_month` and `exp_year` (four digits) are JSON numbers. Only `4000009990001984` and `4242424242424242` are accepted. Any other number, an expired date, or a bad CVC, name or postal code is 400 `card_not_accepted`, with an extra `errors` object that maps `number`, `exp`, `cvc`, `name` or `postal_code` to a sentence. A missing field or wrong JSON type is 400 `invalid_request`, and an unknown checkout is 404 `not_found`. The response is `{ "token": "tok_..." }`.

A token works for one checkout and is used up when the merchant asks the issuer about it, whatever the issuer says. A submission dropped before processing (`BN-CRASH-NO-ORDER`) does not use it up, so the identical replay works.

### 6. Complete

```http
POST /ucp/checkout-sessions/{id}/complete
Idempotency-Key: 7a1d-complete

{
  "payment": {
    "instruments": [
      { "id": "pi_1", "handler_id": "sandbox_card_1", "type": "card", "selected": true, "display": { "brand": "visa", "last_digits": "1984" }, "credential": { "type": "token", "token": "tok_..." } }
    ]
  }
}
```

The response is the checkout with `status: "completed"` and:

```json
{ "order": { "id": "ord_kzqmwhtbvxcjrnpl", "permalink_url": "http://localhost:4300/orders/ord_kzqmwhtbvxcjrnpl" } }
```

`order` is present only when the status is `completed`. `payment.instruments` is echoed with `display` and without `credential`.

| Result of complete | HTTP | `status` | Message |
| --- | --- | --- | --- |
| Placed | 200 | `completed` | none |
| Accepted, still working | 200 | `complete_in_progress` | none |
| Declined (`BN-DECLINE`) | 200 | `incomplete` | `payment_declined`, recoverable |
| Repriced (`BN-LATE-BUMP`) | 200 | `incomplete` | `total_changed`, recoverable, with the new `totals` |
| 3-D Secure (`BN-3DS`) | 200 | `requires_escalation` | `authentication_required`, requires_buyer_review, with `continue_url` |
| Token unknown, used, or for another checkout | 200 | `incomplete` | `payment_failed`, recoverable |
| Not `ready_for_complete`, or already completed | 200 | unchanged | the current checkout, and nothing is charged |

`BN-LATE-BUMP` adds its fee to the single `fulfillment` total and itemizes it in that entry's `lines`: `{ "type": "fulfillment", "amount": 850, "lines": [{ "display_text": "Shipping", "amount": 500 }, { "display_text": "Handling", "amount": 350 }] }`.

After a declined, repriced or failed payment, Get Checkout keeps returning `incomplete` with the same message until a PUT. The PUT makes the checkout `ready_for_complete` again, at the new total if it was repriced. A new attempt needs a new key and a new token.

A PUT or a cancel that comes too late returns HTTP 200 with the unchanged checkout and an extra recoverable message: `update_not_allowed` while the checkout is `complete_in_progress`, waiting for 3-D Secure, `completed` or `canceled`; `cancel_not_allowed` while it is `complete_in_progress`, `completed` or `canceled`.

A second complete with a different key never creates a second order. It returns the current checkout.

### 7. Order

`GET /ucp/orders/{id}` follows the published UCP order schema (`dev.ucp.shopping.order`). That schema has no order-level status, so **`status` is a sandbox addition: `"placed"` or `"cancelled"`** (two l's, as in `OrderSchema`; the *checkout* status is UCP's `"canceled"`).

```json
{
  "ucp": { "version": "2026-08-25", "status": "success", "capabilities": { "dev.ucp.shopping.order": [{ "version": "2026-08-25" }] } },
  "id": "ord_kzqmwhtbvxcjrnpl",
  "checkout_id": "chk_qhzmwtbvxkcjrnplsdgfyaeuio",
  "permalink_url": "http://localhost:4300/orders/ord_kzqmwhtbvxcjrnpl",
  "status": "placed",
  "currency": "USD",
  "line_items": [
    {
      "id": "li_1",
      "item": { "id": "BN-OK", "title": "Ceramic pour-over set", "price": 4200 },
      "quantity": { "original": 1, "total": 1, "fulfilled": 0 },
      "totals": [{ "type": "subtotal", "amount": 4200 }, { "type": "total", "amount": 4200 }],
      "status": "processing"
    }
  ],
  "fulfillment": {
    "expectations": [
      { "id": "exp_1", "line_items": [{ "id": "li_1", "quantity": 1 }], "method_type": "shipping", "destination": { "street_address": "1 Main St", "address_locality": "Springfield", "address_region": "IL", "postal_code": "62701", "address_country": "US" }, "description": "Arrives in 5 to 7 business days" }
    ],
    "events": []
  },
  "adjustments": [],
  "totals": [
    { "type": "subtotal", "display_text": "Subtotal", "amount": 4200 },
    { "type": "fulfillment", "display_text": "Shipping", "amount": 500 },
    { "type": "tax", "display_text": "Tax", "amount": 336 },
    { "type": "total", "display_text": "Total", "amount": 5036 }
  ]
}
```

Cancelled and refunded (`BN-CANCEL-LATER`): `status` is `"cancelled"`, the line has `"quantity": { "original": 1, "total": 0, "fulfilled": 0 }` and `"status": "removed"`, and there are two adjustments. `totals` keeps the original amounts.

```json
{
  "status": "cancelled",
  "adjustments": [
    { "id": "adj_1", "type": "cancellation", "occurred_at": "2026-12-21T17:00:02.500Z", "status": "completed", "line_items": [{ "id": "li_1", "quantity": -1 }], "description": "Cancelled by the shop" },
    { "id": "adj_2", "type": "refund", "occurred_at": "2026-12-21T17:00:02.500Z", "status": "completed", "line_items": [{ "id": "li_1", "quantity": -1 }], "totals": [{ "type": "total", "amount": -3308 }], "description": "Full refund" }
  ]
}
```

**Refunded amount = the sum of `-amount` over `total` entries in completed `refund` adjustments.** Amounts are negative, as UCP requires. The `cancellation` adjustment has no `totals`, so nothing is counted twice. The checkout itself stays `completed`.

`BN-CANCEL-SILENT` cancels in the same way, but its `cancellation` adjustment has no `description`, and from that moment the checkout answers 404 over UCP and on the web. The order stays available at `/ucp/orders/{id}` and `/orders/{id}`.

`BN-SHIPPED` adds an entry to `fulfillment.events` when the parcel is sent and another when it is delivered. Both have the same `tracking_number`, and the line becomes `"fulfilled"`.

```json
{ "id": "evt_shipped", "type": "shipped", "occurred_at": "2026-12-21T17:00:01.500Z", "line_items": [{ "id": "li_1", "quantity": 1 }], "tracking_number": "TRK_QXWMABCDEFGH", "tracking_url": "http://localhost:4300/orders/ord_kzqmwhtbvxcjrnpl", "carrier": "Sandbox Post" }
```

### Create that fails

`BN-OOS`, and an unknown SKU with code `item_unavailable`, return HTTP **200** and no checkout:

```json
{
  "ucp": { "version": "2026-08-25", "status": "error" },
  "messages": [{ "type": "error", "code": "out_of_stock", "content": "Copper kettle is out of stock", "severity": "unrecoverable" }],
  "continue_url": "http://localhost:4300/"
}
```

`BN-LOGIN` and `BN-CHALLENGE` return 201 with `status: "requires_escalation"`, a `login_required` or `verification_required` message with severity `requires_buyer_input`, and a `continue_url`. `BN-REFUSES-AGENTS` returns 403 `agent_not_allowed`.

## Payable views

`BN-PRICE-BUMP`, `BN-ITEM-SWAP` and `BN-STOCK-RACE` change the second time a payable checkout is viewed.

- Browser: each `GET /checkout/{id}` that lands on the payment step is a view. The redirect after choosing delivery is the first.
- UCP: the create or update responses that show `ready_for_complete` count together as the first view, however many there are. Every Get Checkout after that is one more view. **So take the quote from the update response. A Get Checkout before quoting already sees the change.**

A changed `BN-STOCK-RACE` checkout is `incomplete` with `out_of_stock` (recoverable). A changed `BN-ITEM-SWAP` line has SKU `BN-ITEM-SWAP-B`.

## Web pages

URLs, steps, labels and buttons are as in the architecture document. Details it leaves open:

- **Labels are the exact text**, for example `Expiration date (MM / YY)`. Hints and errors are outside the label, tied with `aria-describedby`; a bad field has `aria-invalid="true"`. Errors survive the 303 and show on the checkout page.
- `autocomplete`: `email`, `given-name`, `family-name`, `tel`, `address-line1`, `address-line2`, `address-level2`, `address-level1`, `postal-code`, `country`, then `cc-number`, `cc-exp`, `cc-csc`, `cc-name`, `billing postal-code`.
- Phone and Apartment are optional.
- Form field names: `sku`, `quantity`; `email`, `first_name`, `last_name`, `phone`, `address1`, `address2`, `city`, `region`, `postal_code`, `country`; `delivery` (`standard` or `express`); `card_number`, `card_exp`, `card_cvc`, `card_name`, `card_zip`, or `payment_token` with the iframe.
- `Delivery option` is a `fieldset` with that legend, so its role is `group`. Every SKU except `BN-SHIP-LAST` has standard checked. `BN-SHIP-LAST` lists express first.
- Order summary: `<table aria-label="Order summary">`. An item row has three `td`s: title, quantity, unit price. A total row is `th` then `td`.
- Before delivery is chosen the Total row reads `Calculated at next step` as well.
- Order details: `<table aria-label="Order details">` with the rows Order number, Status, Total and Refunded, then Reason, Delivery, Carrier and Tracking number when they apply. `data-order-id` and `data-order-status` are on the `td`s. The order page's `<main>` has no `data-step`.
- `BN-OOS` can still be added to the cart. The checkout then shows `out_of_stock`.
- `BN-POPUP` dialog: `role="dialog"`, name `Join our newsletter`, buttons `Sign me up` and `No thanks`. It covers the page and has no input fields. It appears once per page load on every checkout step.
- Card frame: title `Secure card payment`, at `{paymentOrigin}/frame?checkout_id=...`. All five card fields are inside it. `Pay now` is on the parent page. A click asks the frame for a token, then posts it. A click before the frame has loaded waits for it. If the card fields are invalid, the frame shows errors and nothing is posted.
- `BN-3DS`: the checkout URL is the continue URL. Its button is `Complete authentication`, and pressing it places the order.
- `BN-DECLINE`: the `declined` step is final on the web. Another `POST /pay` counts as a submit and changes nothing.
- `BN-REFUSES-AGENTS`: 403 on the product page, the cart and the checkout when the User-Agent names an agent.
- `Pay now` is disabled by script after the first click, except for `BN-SLOW`.
- Processing pages do not refresh themselves.

### One click can post twice

When a connection dies without an answer, Chrome silently sends the request again if the socket was reused or preconnected, **even for a POST**. The page and Playwright see one request; the shop receives two. A plain `click()` on `Pay now` in `BN-LOST-RESPONSE`, `BN-CRASH-NO-ORDER` or `BN-NEVER-RESOLVES` therefore shows `distinctSubmits: 2`. Measured with Playwright 1.66 and the installed Chrome: 8 of 8 clicks, and `Connection: close` does not prevent it.

This is a real double submission, so the ledger counts it. The client has to prevent it. Sending the POST outside Chrome's network stack does (8 of 8 clicks posted once, and the 303 is followed normally):

```ts
await page.route(isPayRequest, async (route) => {
  try {
    await route.fulfill({ response: await route.fetch({ maxRedirects: 0, maxRetries: 0 }) });
  } catch {
    await route.abort("connectionreset");
  }
});
```

## Delays

Milliseconds at `timeScale` 1; everything scales. `BN-SLOW` waits 1500 on each POST that starts or advances a checkout (and each UCP create and update), and 6000 on the submit. GETs are never delayed. While a slow submit is running, the checkout reads `processing` or `complete_in_progress`.

## Ledger

`GET /__sandbox/ledger` and `POST /__sandbox/reset`. No BrowserNet component may read it.

- A submit is counted when its headers arrive, before validation, delay or drop. Every `POST /pay` counts as a new submission, including ones with form errors and the repeats that Chrome sends by itself (see above).
- UCP `distinctSubmits` counts new idempotency keys. A complete without a key counts as distinct. A key reused with another body adds to `submits` only.
- `orders[].charged` stays the captured amount after a refund, and `refunded` says how much went back. Net is `charged - refunded`.
- `userAgents` holds every distinct value seen on the session, including the card frame and tokenization. A missing header is recorded as `""`.
- `BN-OOS` over UCP, `BN-REFUSES-AGENTS`, and an unknown SKU never create a session, so they have no row.
