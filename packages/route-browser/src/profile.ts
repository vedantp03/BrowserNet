import { z } from "zod";

const Text = z.string().min(1).max(120);

/** What a step means to BrowserNet, whatever the shop calls it. */
export const StepKindSchema = z.enum([
  "contact",
  "shipping",
  "payment",
  "processing",
  "confirmed",
  "declined",
  "three_ds",
  "login",
  "challenge",
  "out_of_stock",
  "expired",
]);
export type StepKind = z.infer<typeof StepKindSchema>;

/** A form field, found by its visible label, or by its `autocomplete` token when the label does not match. */
const FieldSchema = z.strictObject({ label: Text, autocomplete: Text.optional(), optional: z.boolean().optional() });
export type Field = z.infer<typeof FieldSchema>;

const path = (...placeholders: string[]) =>
  z
    .string()
    .startsWith("/")
    .refine((value) => placeholders.every((name) => value.includes(`{${name}}`)), `must contain ${placeholders.join(", ")}`);

/** Describes one kind of shop as data. Labels and names have to match in full. */
export const CheckoutProfileSchema = z.strictObject({
  paths: z.strictObject({
    product: path("sku"),
    checkout: path("sessionId"),
    /** Where the payment is posted. Nothing may post here except the one approved submission. */
    submit: path("sessionId"),
    order: path("orderId"),
  }),
  /** The element and attribute that name the current step, and what each name means. */
  step: z.strictObject({ element: Text, attribute: Text, names: z.record(z.string(), StepKindSchema) }),
  product: z.strictObject({ quantity: FieldSchema, addToCart: Text }),
  contact: z.strictObject({
    fields: z.strictObject({
      email: FieldSchema,
      firstName: FieldSchema,
      lastName: FieldSchema,
      phone: FieldSchema,
      line1: FieldSchema,
      line2: FieldSchema,
      city: FieldSchema,
      region: FieldSchema,
      postalCode: FieldSchema,
      country: FieldSchema,
    }),
    next: Text,
  }),
  shipping: z.strictObject({ group: Text, next: Text }),
  payment: z.strictObject({
    fields: z.strictObject({
      number: FieldSchema,
      expiry: FieldSchema,
      cvc: FieldSchema,
      name: FieldSchema,
      postalCode: FieldSchema,
    }),
    /** Built from MM, YY and YYYY. */
    expiryFormat: z.string().regex(/^MM\D*(?:YY|YYYY)$/),
    /** Title of the iframe that holds the card fields, when the shop uses one. */
    frameTitle: Text,
    submit: Text,
  }),
  summary: z.strictObject({
    label: Text,
    itemAttribute: Text,
    /** Cell positions in an item row. */
    cells: z.strictObject({ title: z.int().min(0), quantity: z.int().min(0), unitPrice: z.int().min(0) }),
    rows: z.strictObject({
      subtotal: Text,
      /** Added together. The first is required and the others count when they are shown. */
      shipping: z.array(Text).min(1),
      tax: Text,
      discount: Text,
      total: Text,
    }),
  }),
  order: z.strictObject({
    idAttribute: Text,
    statusAttribute: Text,
    statuses: z.strictObject({ placed: Text, cancelled: Text }),
    total: Text,
    refunded: Text,
    /** Rows that are only shown once there is something to say. */
    cancelReason: Text.optional(),
    shipment: z
      .strictObject({
        status: Text,
        statuses: z.strictObject({ shipped: Text, delayed: Text.optional(), out_for_delivery: Text.optional(), delivered: Text, problem: Text }),
        carrier: Text,
        trackingNumber: Text,
      })
      .optional(),
  }),
  /** Dialogs that may be closed, each by its accessible name and the name of its close button. */
  overlays: z.array(z.strictObject({ dialog: Text, close: Text })),
});
export type CheckoutProfile = z.infer<typeof CheckoutProfileSchema>;

export const SANDBOX_STORE: CheckoutProfile = {
  paths: {
    product: "/products/{sku}",
    checkout: "/checkout/{sessionId}",
    submit: "/checkout/{sessionId}/pay",
    order: "/orders/{orderId}",
  },
  step: {
    element: "main",
    attribute: "data-step",
    names: Object.fromEntries(StepKindSchema.options.map((kind) => [kind, kind])),
  },
  product: { quantity: { label: "Quantity" }, addToCart: "Add to cart" },
  contact: {
    fields: {
      email: { label: "Email", autocomplete: "email" },
      firstName: { label: "First name", autocomplete: "given-name" },
      lastName: { label: "Last name", autocomplete: "family-name" },
      phone: { label: "Phone", autocomplete: "tel", optional: true },
      line1: { label: "Address", autocomplete: "address-line1" },
      line2: { label: "Apartment", autocomplete: "address-line2", optional: true },
      city: { label: "City", autocomplete: "address-level2" },
      region: { label: "State", autocomplete: "address-level1" },
      postalCode: { label: "ZIP code", autocomplete: "postal-code" },
      country: { label: "Country", autocomplete: "country" },
    },
    next: "Continue to shipping",
  },
  shipping: { group: "Delivery option", next: "Continue to payment" },
  payment: {
    fields: {
      number: { label: "Card number", autocomplete: "cc-number" },
      expiry: { label: "Expiration date (MM / YY)", autocomplete: "cc-exp" },
      cvc: { label: "Security code", autocomplete: "cc-csc" },
      name: { label: "Name on card", autocomplete: "cc-name" },
      postalCode: { label: "Billing ZIP", autocomplete: "postal-code" },
    },
    expiryFormat: "MM / YY",
    frameTitle: "Secure card payment",
    submit: "Pay now",
  },
  summary: {
    label: "Order summary",
    itemAttribute: "data-sku",
    cells: { title: 0, quantity: 1, unitPrice: 2 },
    rows: { subtotal: "Subtotal", shipping: ["Shipping", "Handling"], tax: "Tax", discount: "Discount", total: "Total" },
  },
  order: {
    idAttribute: "data-order-id",
    statusAttribute: "data-order-status",
    statuses: { placed: "Placed", cancelled: "Cancelled" },
    total: "Total",
    refunded: "Refunded",
    cancelReason: "Reason",
    shipment: {
      status: "Delivery",
      statuses: { shipped: "Shipped", delivered: "Delivered", problem: "Delivery problem" },
      carrier: "Carrier",
      trackingNumber: "Tracking number",
    },
  },
  overlays: [{ dialog: "Join our newsletter", close: "No thanks" }],
};

export function fillPath(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => encodeURIComponent(values[name] ?? ""));
}

export function matchesPath(template: string, pathname: string): boolean {
  const pattern = template
    .split(/\{\w+\}/)
    .map((literal) => literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^/]+");
  return new RegExp(`^${pattern}/?$`).test(pathname);
}
