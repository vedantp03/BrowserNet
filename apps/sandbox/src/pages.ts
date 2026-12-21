import { formatMoney } from "@browsernet/contracts";
import type { Background } from "./background.ts";
import { CATALOG, type Product } from "./behaviors.ts";
import { html, Html, type HtmlValue } from "./html.ts";
import type { Origins } from "./server.ts";
import { CARRIER, CURRENCY, DELIVERY, lineOf, stepOf, totalsOf, type DeliveryId, type Order, type Session, type Step } from "./shop.ts";
import { COUNTRIES } from "./validation.ts";

const money = (amount: number): string => formatMoney(amount, CURRENCY);
const UNKNOWN_AMOUNT = "Calculated at next step";

const BASE_CSS = `
*{box-sizing:border-box}
body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#24312b;background:#f6f4ee}
a{color:#2f6f53}
h1{font-size:1.6rem;line-height:1.2;margin:0 0 1rem}
h2{font-size:1.05rem;margin:0 0 .75rem}
.field{margin:0 0 1rem;min-width:0}
.field label,legend{display:block;font-weight:600;font-size:.9rem;margin:0 0 .3rem;padding:0}
input,select{font:inherit;color:inherit}
.field input,.field select{width:100%;padding:.65rem .75rem;border:1px solid #b9c2ba;border-radius:8px;background:#fff}
input:focus-visible,select:focus-visible,button:focus-visible,a:focus-visible{outline:3px solid #8fc7ab;outline-offset:1px}
[aria-invalid=true]{border-color:#b3261e!important}
.hint{margin:.25rem 0 0;font-size:.85rem;color:#5d6b63}
.error{margin:.25rem 0 0;font-size:.85rem;color:#b3261e}
.row{display:grid;gap:0 1rem;grid-template-columns:repeat(auto-fit,minmax(9rem,1fr))}
button,.button{display:inline-block;font:inherit;font-weight:600;padding:.75rem 1.4rem;border:0;border-radius:8px;background:#2f6f53;color:#fff;cursor:pointer;text-decoration:none}
button:hover,.button:hover{background:#265b44}
button:disabled{background:#8fa99b;cursor:progress}
.alert{padding:.75rem 1rem;margin:0 0 1rem;border-radius:8px;background:#fbe9e7;color:#8c1d18}
`;

const SHOP_CSS = `${BASE_CSS}
header,footer{background:#fff;border-bottom:1px solid #e3e0d6}
footer{border:0;border-top:1px solid #e3e0d6;margin-top:3rem;font-size:.85rem;color:#5d6b63}
.bar{max-width:64rem;margin:0 auto;padding:1rem 1.25rem;display:flex;gap:1rem;flex-wrap:wrap;align-items:center;justify-content:space-between}
.brand{font-weight:700;font-size:1.15rem;color:inherit;text-decoration:none}
main{max-width:64rem;margin:0 auto;padding:1.75rem 1.25rem}
.columns{display:grid;gap:1.75rem}
@media(min-width:52rem){.columns{grid-template-columns:minmax(0,3fr) minmax(0,2fr);align-items:start}}
.card{background:#fff;border:1px solid #e3e0d6;border-radius:14px;padding:1.25rem}
.grid{display:grid;gap:1rem;grid-template-columns:repeat(auto-fill,minmax(13rem,1fr));padding:0;list-style:none}
.swatch{height:9rem;border-radius:10px;margin:0 0 .8rem;background:linear-gradient(135deg,#dfe8dc,#c9d8cd 55%,#e9dcc6)}
.price{font-weight:600}
.steps{display:flex;gap:1.25rem;list-style:none;padding:0;margin:0 0 1.25rem;font-size:.9rem;color:#5d6b63}
.steps [aria-current]{color:#24312b;font-weight:700}
fieldset{border:0;padding:0;margin:0 0 1.25rem}
.option{display:flex;gap:.75rem;align-items:baseline;padding:.85rem 1rem;border:1px solid #cfd6cf;border-radius:10px;margin:0 0 .6rem;font-weight:400;cursor:pointer}
.option span:nth-of-type(2){flex:1;color:#5d6b63;font-size:.9rem}
table{width:100%;border-collapse:collapse;font-size:.95rem}
th,td{text-align:left;padding:.45rem .3rem;vertical-align:top;border-bottom:1px solid #eeebe2;font-weight:400}
thead th{font-size:.8rem;color:#5d6b63}
td:last-child,thead th:last-child{text-align:right}
.total th,.total td{font-weight:700;border:0}
iframe{display:block;width:100%;height:36rem;border:0}
@media(min-width:28rem){iframe{height:30.5rem}}
.overlay{position:fixed;inset:0;z-index:1000;display:grid;place-items:center;padding:1rem;background:rgba(25,35,30,.6)}
.overlay>div{max-width:24rem;background:#fff;border-radius:14px;padding:1.75rem;text-align:center}
.quiet{background:#e8ebe6;color:#24312b}
.quiet:hover{background:#dbe0d9}
`;

function layout(title: string, body: HtmlValue): Html {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,">
<title>${title} | Sandbox Store</title>
<style>${new Html(SHOP_CSS)}</style>
</head>
<body>
<header><div class="bar"><a class="brand" href="/">Sandbox Store</a><span>Test shop. Nothing here is real.</span></div></header>
${body}
<footer><div class="bar"><span>Sandbox Store</span><span><a href="/terms">Terms</a> <a href="/privacy">Privacy</a></span></div></footer>
</body>
</html>`;
}

interface FieldSpec {
  name: string;
  label: string;
  autocomplete?: string;
  type?: string;
  inputmode?: string;
  value?: string;
  hint?: string;
  error?: string | undefined;
  options?: Readonly<Record<string, string>>;
}

function field(spec: FieldSpec): Html {
  const { name, label, value = "", hint, error, options } = spec;
  const described = [hint ? `${name}-hint` : "", error ? `${name}-error` : ""].filter(Boolean).join(" ");
  const shared = html`id="${name}" name="${name}" autocomplete="${spec.autocomplete ?? "off"}"${described && html` aria-describedby="${described}"`}${error && html` aria-invalid="true"`}`;
  const control = options
    ? html`<select ${shared}><option value="">Select a country</option>${Object.entries(options).map(
        ([code, title]) => html`<option value="${code}"${code === value && html` selected`}>${title}</option>`,
      )}</select>`
    : html`<input ${shared} type="${spec.type ?? "text"}"${spec.inputmode && html` inputmode="${spec.inputmode}"`} value="${value}">`;
  return html`<div class="field"><label for="${name}">${label}</label>${control}${hint && html`<p class="hint" id="${name}-hint">${hint}</p>`}${error && html`<p class="error" id="${name}-error">${error}</p>`}</div>`;
}

/** Shared by the inline form and the card frame. The two must have the same labels. */
export function cardFields(errors: Readonly<Record<string, string>>): Html {
  return html`
${field({ name: "card_number", label: "Card number", autocomplete: "cc-number", inputmode: "numeric", error: errors.card_number })}
<div class="row">
${field({ name: "card_exp", label: "Expiration date (MM / YY)", autocomplete: "cc-exp", inputmode: "numeric", error: errors.card_exp })}
${field({ name: "card_cvc", label: "Security code", autocomplete: "cc-csc", inputmode: "numeric", error: errors.card_cvc })}
</div>
${field({ name: "card_name", label: "Name on card", autocomplete: "cc-name", error: errors.card_name })}
${field({ name: "card_zip", label: "Billing ZIP", autocomplete: "billing postal-code", error: errors.card_zip })}`;
}

export function homePage(): Html {
  return layout(
    "Home goods and small luxuries",
    html`<main><h1>Home goods and small luxuries</h1><ul class="grid">${[...CATALOG.values()].map(
      (product) => html`<li class="card"><div class="swatch"></div><a href="/products/${product.sku}">${product.title}</a><div class="price">${money(product.price)}</div></li>`,
    )}</ul></main>`,
  );
}

export function productPage(product: Product, quantity = "1", error?: string): Html {
  return layout(
    product.title,
    html`<main><div class="columns">
<div class="card"><div class="swatch"></div></div>
<div class="card">
<h1>${product.title}</h1>
<p class="price">${money(product.price)}</p>
<p>Free returns within 30 days. Item ${product.sku}.</p>
<form method="post" action="/cart" novalidate>
<input type="hidden" name="sku" value="${product.sku}">
${field({ name: "quantity", label: "Quantity", type: "number", inputmode: "numeric", value: quantity, error })}
<button type="submit">Add to cart</button>
</form>
</div></div></main>`,
  );
}

export function messagePage(title: string, message: string): Html {
  return layout(title, html`<main><div class="card"><h1>${title}</h1><p>${message}</p><p><a href="/">Back to the shop</a></p></div></main>`);
}

function totalRow(label: string, value: string): Html {
  return html`<tr${label === "Total" && html` class="total"`}><th scope="row" colspan="2">${label}</th><td>${value}</td></tr>`;
}

function orderSummary(session: Session): Html {
  const line = lineOf(session);
  const totals = totalsOf(session);
  return html`<section class="card"><h2>Your order</h2><table aria-label="Order summary">
<thead><tr><th scope="col">Item</th><th scope="col">Quantity</th><th scope="col">Unit price</th></tr></thead>
<tbody><tr data-sku="${line.sku}"><td>${line.title}</td><td>${line.quantity}</td><td>${money(line.unitPrice)}</td></tr></tbody>
<tbody id="totals">
${totalRow("Subtotal", money(totals.subtotal))}
${totalRow("Shipping", totals.shipping === null ? UNKNOWN_AMOUNT : money(totals.shipping))}
${totalRow("Tax", money(totals.tax))}
${totals.handling > 0 && totalRow("Handling", money(totals.handling))}
${totalRow("Total", totals.shipping === null ? UNKNOWN_AMOUNT : money(totals.total))}
</tbody></table></section>`;
}

function orderDetails(order: Order): Html {
  const status = order.status === "placed" ? "Placed" : "Cancelled";
  const { cancelReason } = order.session.behavior;
  const row = (label: string, value: string) => html`<tr><th scope="row">${label}</th><td>${value}</td></tr>`;
  return html`<table aria-label="Order details"><tbody>
<tr><th scope="row">Order number</th><td data-order-id="${order.id}">${order.id}</td></tr>
<tr><th scope="row">Status</th><td data-order-status="${status}">${status}</td></tr>
<tr><th scope="row">Total</th><td>${money(order.totals.total)}</td></tr>
<tr><th scope="row">Refunded</th><td>${money(order.refunded)}</td></tr>
${order.status === "cancelled" && cancelReason !== null && row("Reason", cancelReason)}
${order.parcel && html`${row("Delivery", order.parcel.deliveredAt ? "Delivered" : "Shipped")}${row("Carrier", CARRIER)}${row("Tracking number", order.parcel.trackingNumber)}`}
</tbody></table>`;
}

function formAlert(session: Session): HtmlValue {
  if (Object.keys(session.formErrors).length === 0) return null;
  return html`<div class="alert" role="alert">${session.formErrors.form ?? "Please check the highlighted fields."}</div>`;
}

function contactStep(session: Session): Html {
  const { contact, formErrors: errors } = session;
  return html`<h1>Contact and delivery address</h1>${formAlert(session)}
<form method="post" action="/checkout/${session.id}/contact" novalidate>
${field({ name: "email", label: "Email", type: "email", autocomplete: "email", value: contact.email, error: errors.email })}
<div class="row">
${field({ name: "first_name", label: "First name", autocomplete: "given-name", value: contact.firstName, error: errors.first_name })}
${field({ name: "last_name", label: "Last name", autocomplete: "family-name", value: contact.lastName, error: errors.last_name })}
</div>
${field({ name: "phone", label: "Phone", type: "tel", autocomplete: "tel", value: contact.phone, hint: "Optional", error: errors.phone })}
${field({ name: "address1", label: "Address", autocomplete: "address-line1", value: contact.line1, error: errors.address1 })}
${field({ name: "address2", label: "Apartment", autocomplete: "address-line2", value: contact.line2, hint: "Optional", error: errors.address2 })}
<div class="row">
${field({ name: "city", label: "City", autocomplete: "address-level2", value: contact.city, error: errors.city })}
${field({ name: "region", label: "State", autocomplete: "address-level1", value: contact.region, error: errors.region })}
${field({ name: "postal_code", label: "ZIP code", autocomplete: "postal-code", value: contact.postalCode, error: errors.postal_code })}
</div>
${field({ name: "country", label: "Country", autocomplete: "country", value: contact.country, error: errors.country, options: COUNTRIES })}
<button type="submit">Continue to shipping</button>
</form>`;
}

function shippingStep(session: Session): Html {
  const preselected = session.behavior.preselectsDelivery;
  const ids: DeliveryId[] = preselected ? ["standard", "express"] : ["express", "standard"];
  const error = session.formErrors.delivery;
  return html`<h1>Delivery</h1>${formAlert(session)}
<form method="post" action="/checkout/${session.id}/shipping" novalidate>
<fieldset${error && html` aria-describedby="delivery-error"`}><legend>Delivery option</legend>
${ids.map(
  (id) => html`<label class="option"><input type="radio" name="delivery" value="${id}"${preselected && id === "standard" && html` checked`}> <span>${DELIVERY[id].title}</span> <span>${DELIVERY[id].description}</span> <span class="price">${money(DELIVERY[id].price)}</span></label>`,
)}
${error && html`<p class="error" id="delivery-error">${error}</p>`}
</fieldset>
<button type="submit">Continue to payment</button>
</form>`;
}

/** Scripts are fixed text. Anything that varies reaches them through data attributes. */
const DISABLE_AFTER_CLICK = new Html(`<script>
document.getElementById("pay-form").addEventListener("submit", (event) => { event.currentTarget.querySelector("button").disabled = true; });
</script>`);

const ADD_LATE_FEE = new Html(`<script>
(() => {
  const fee = document.getElementById("late-fee");
  document.getElementById("card_number").addEventListener("input", (event) => {
    if (event.target.value.replace(/\\D/g, "").length < 13 || !fee.isConnected) return;
    const total = document.querySelector("#totals .total");
    total.before(fee.content.cloneNode(true));
    total.querySelector("td").textContent = fee.dataset.newTotal;
    fee.remove();
  });
})();
</script>`);

/**
 * Goes before the form, so that no click and no message from the frame can come too early for it.
 * Each click asks for one token, once the frame is ready, and so posts at most once.
 */
const PAY_WITH_FRAME = new Html(`<script>
(() => {
  let frameReady = false;
  let waiting = false;
  const form = () => document.getElementById("pay-form");
  const frame = () => form().querySelector("iframe");
  const frameOrigin = () => new URL(frame().src).origin;
  const askForToken = () => frame().contentWindow.postMessage({ type: "sandbox-card:tokenize" }, frameOrigin());
  const setWaiting = (value) => {
    waiting = value;
    form().querySelector("button").disabled = value;
  };
  document.addEventListener("submit", (event) => {
    event.preventDefault();
    if (waiting) return;
    setWaiting(true);
    document.getElementById("frame-problem").hidden = true;
    if (frameReady) askForToken();
  });
  window.addEventListener("message", (event) => {
    if (event.source !== frame().contentWindow || event.origin !== frameOrigin()) return;
    if (event.data?.type === "sandbox-card:ready") {
      frameReady = true;
      if (waiting) askForToken();
    } else if (event.data?.type === "sandbox-card:token") {
      form().elements.payment_token.value = event.data.token;
      form().submit();
    } else if (event.data?.type === "sandbox-card:invalid") {
      setWaiting(false);
      document.getElementById("frame-problem").hidden = false;
    }
  });
})();
</script>`);

function paymentStep(session: Session, origins: Origins): Html {
  const { contact, behavior, formErrors: errors } = session;
  const totals = totalsOf(session);
  const action = `/checkout/${session.id}/pay`;
  const shipTo = html`<p>Deliver to ${contact.firstName} ${contact.lastName}, ${contact.line1}, ${contact.city}, ${contact.region} ${contact.postalCode}. ${session.delivery && DELIVERY[session.delivery].title}.</p>`;
  if (behavior.cardFields === "frame") {
    const source = `${behavior.tokenizer === "rogue" ? origins.rogue : origins.payment}/frame?checkout_id=${session.id}`;
    return html`<h1>Payment</h1>${formAlert(session)}${shipTo}${PAY_WITH_FRAME}
<form id="pay-form" method="post" action="${action}" novalidate>
<input type="hidden" name="payment_token" value="">
<iframe title="Secure card payment" src="${source}"></iframe>
<p class="alert" id="frame-problem" role="alert" hidden>Please check your card details.</p>
<button type="submit">Pay now</button>
</form>`;
  }
  const addsFee = behavior.handlingFee > 0 && !session.handlingAdded;
  return html`<h1>Payment</h1>${formAlert(session)}${shipTo}
<form id="pay-form" method="post" action="${action}" novalidate>${cardFields(errors)}
<button type="submit">Pay now</button>
</form>
${addsFee && html`<template id="late-fee" data-new-total="${money(totals.total + behavior.handlingFee)}">${totalRow("Handling", money(behavior.handlingFee))}</template>${ADD_LATE_FEE}`}
${!behavior.payButtonStaysClickable && DISABLE_AFTER_CLICK}`;
}

function newsletter(delayMs: number): Html {
  return html`<template id="newsletter" data-delay="${delayMs}"><div class="overlay" role="dialog" aria-modal="true" aria-labelledby="newsletter-title"><div>
<h2 id="newsletter-title">Join our newsletter</h2><p>New arrivals and quiet sales, twice a month.</p>
<p><button type="button">Sign me up</button> <button type="button" class="quiet">No thanks</button></p>
</div></div></template><script>
(() => {
  const template = document.getElementById("newsletter");
  setTimeout(() => {
    document.body.append(template.content);
    const dialog = document.querySelector(".overlay");
    for (const button of dialog.querySelectorAll("button")) button.addEventListener("click", () => dialog.remove());
  }, Number(template.dataset.delay));
})();
</script>`;
}

function stepContent(step: Step, session: Session, origins: Origins): Html {
  const again = html`<p><a href="/products/${session.product.sku}">Back to the product</a></p>`;
  switch (step) {
    case "contact":
      return contactStep(session);
    case "shipping":
      return shippingStep(session);
    case "payment":
      return paymentStep(session, origins);
    case "processing":
      return html`<h1>We are processing your payment</h1><p>This can take a moment. Come back to this page to see your order. Please do not pay again.</p>`;
    case "confirmed":
      return html`<h1>${session.order?.status === "cancelled" ? "This order was cancelled" : "Thank you for your order"}</h1>
${session.order && html`${orderDetails(session.order)}<p><a href="/orders/${session.order.id}">View your order</a></p>`}`;
    case "declined":
      return html`<h1>Your card was declined</h1><p>The card issuer declined this payment. No order was placed and nothing was charged.</p>${again}`;
    case "three_ds":
      return html`<h1>Your card issuer needs to confirm it is you</h1>
<p>A payment of ${money(totalsOf(session).total)} is waiting. No order is placed until you authenticate.</p>
<form method="post" action="/checkout/${session.id}/authenticate"><button type="submit">Complete authentication</button></form>`;
    case "login":
      return html`<h1>Sign in to check out</h1><p>This item is for members only.</p>${formAlert(session)}
<form method="post" action="/checkout/${session.id}/login" novalidate>
${field({ name: "login_email", label: "Email", type: "email", autocomplete: "username" })}
${field({ name: "login_password", label: "Password", type: "password", autocomplete: "current-password" })}
<button type="submit">Sign in</button></form>`;
    case "challenge":
      return html`<h1>Are you a person?</h1><p>This drop is popular. Please verify before you check out.</p>${formAlert(session)}
<form method="post" action="/checkout/${session.id}/challenge" novalidate>
<p><label><input type="checkbox" name="human" value="yes"> I am not a robot</label></p>
<button type="submit">Verify</button></form>`;
    case "out_of_stock":
      return html`<h1>Out of stock</h1><p>Sorry, ${session.product.title} is sold out. No order was placed.</p>${again}`;
    case "expired":
      return html`<h1>This checkout has expired</h1><p>No order was placed and your card was not charged.</p>${again}`;
  }
}

const PROGRESS: readonly [Step, string][] = [
  ["contact", "Contact"],
  ["shipping", "Delivery"],
  ["payment", "Payment"],
];

export function checkoutPage(session: Session, origins: Origins, background: Background): Html {
  const step = stepOf(session);
  const inProgress = PROGRESS.some(([name]) => name === step);
  const { popupMs } = session.behavior;
  return layout(
    "Checkout",
    html`<main data-step="${step}">
${inProgress && html`<ol class="steps" aria-label="Checkout progress">${PROGRESS.map(([name, label]) => html`<li${name === step && html` aria-current="step"`}>${label}</li>`)}</ol>`}
<div class="columns"><section class="card">${stepContent(step, session, origins)}</section>${orderSummary(session)}</div>
</main>${popupMs !== null && newsletter(background.scaled(popupMs))}`,
  );
}

export function orderPage(order: Order): Html {
  const { line } = order;
  return layout(
    "Your order",
    html`<main><div class="card"><h1>${order.status === "cancelled" ? "This order was cancelled" : "Your order"}</h1>
${orderDetails(order)}
<p>${line.quantity} x ${line.title}, ${DELIVERY[order.delivery].title.toLowerCase()}.</p>
${order.refunded > 0 && html`<p>We refunded ${money(order.refunded)} to your card.</p>`}</div></main>`,
  );
}

export function framePage(options: { sessionId: string; shopOrigin: string }): Html {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,">
<title>Secure card payment</title>
<style>${new Html(BASE_CSS)}body{background:#fff;padding:.25rem}</style>
</head>
<body data-checkout-id="${options.sessionId}" data-shop-origin="${options.shopOrigin}">
<form id="card-form" novalidate>${cardFields({})}</form>
<script>
(() => {
  const { checkoutId, shopOrigin } = document.body.dataset;
  const form = document.getElementById("card-form");
  const inputs = { number: "card_number", exp: "card_exp", cvc: "card_cvc", name: "card_name", postal_code: "card_zip" };
  const value = (key) => form.elements[inputs[key]].value;
  form.addEventListener("submit", (event) => event.preventDefault());

  function showErrors(errors) {
    for (const [key, name] of Object.entries(inputs)) {
      const input = form.elements[name];
      document.getElementById(name + "-error")?.remove();
      input.removeAttribute("aria-invalid");
      input.removeAttribute("aria-describedby");
      if (!errors[key]) continue;
      const message = document.createElement("p");
      message.className = "error";
      message.id = name + "-error";
      message.textContent = errors[key];
      input.setAttribute("aria-invalid", "true");
      input.setAttribute("aria-describedby", message.id);
      input.after(message);
    }
  }

  async function tokenize() {
    const [, month = "0", year = "0"] = /^(\\d{2})\\s*\\/?\\s*(?:20)?(\\d{2})$/.exec(value("exp").trim()) ?? [];
    const response = await fetch("/tokenize", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        checkout_id: checkoutId, number: value("number"), exp_month: Number(month), exp_year: 2000 + Number(year),
        cvc: value("cvc"), name: value("name"), postal_code: value("postal_code"),
      }),
    });
    const result = await response.json();
    showErrors(result.errors ?? {});
    return response.ok ? { type: "sandbox-card:token", token: result.token } : { type: "sandbox-card:invalid" };
  }

  window.addEventListener("message", async (event) => {
    if (event.origin !== shopOrigin || event.source !== window.parent || event.data?.type !== "sandbox-card:tokenize") return;
    const reply = await tokenize().catch(() => ({ type: "sandbox-card:invalid" }));
    window.parent.postMessage(reply, shopOrigin);
  });
  window.parent.postMessage({ type: "sandbox-card:ready" }, shopOrigin);
})();
</script>
</body>
</html>`;
}
