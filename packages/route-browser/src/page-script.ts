import type { ElementHandle, Frame, Page } from "playwright";
import { z } from "zod";
import type { CheckoutProfile } from "./profile.ts";

/** The parts of a profile that the page script needs, in a form that can be sent to the page. */
export type PageProfile = Pick<CheckoutProfile, "step" | "summary" | "order">;

type Command =
  | { op: "look"; profile: PageProfile }
  | { op: "summary"; profile: PageProfile }
  | { op: "order"; profile: PageProfile }
  /** On a card field: where its document came from, and whether it holds a value. */
  | { op: "field" }
  | { op: "set"; value: string }
  | { op: "option" }
  | { op: "choose" }
  /** On a button. With `expected`, clicks only if the summary still reads exactly like that. */
  | { op: "press"; profile: PageProfile; expected: string | null };

const RowsSchema = z.array(z.object({ label: z.string(), value: z.string() })).max(200);

export const LookSchema = z.object({
  document: z.number(),
  origin: z.string(),
  ready: z.boolean(),
  step: z.string().nullable(),
});

export const SummarySchema = z.object({
  /** Tells a reloaded page from the one that was read before. */
  document: z.number(),
  origin: z.string(),
  step: z.string().nullable(),
  items: z.array(z.object({ sku: z.string(), cells: z.array(z.string()).max(20) })).max(100),
  rows: RowsSchema,
  /** Where the form of the pay button sends the page. Null without a button. */
  target: z.object({ action: z.string().nullable(), method: z.string().nullable() }).nullable(),
});
export type SummaryText = z.infer<typeof SummarySchema>;

/** `text` is the summary as one JSON string, so that two readings can be compared exactly. */
export const ReadingSchema = z.object({ text: z.string(), enabled: z.boolean() });

export const OrderTextSchema = z.object({
  origin: z.string(),
  id: z.array(z.string()),
  status: z.array(z.string()),
  rows: RowsSchema,
});

export const CardFieldSchema = z.object({ origin: z.string(), filled: z.boolean() });

export const PressSchema = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("pressed") }),
  z.object({ outcome: z.enum(["gone", "covered", "disabled"]) }),
  z.object({ outcome: z.literal("changed"), now: z.string() }),
]);
export type Press = z.infer<typeof PressSchema>;

export const OptionSchema = z.object({ checked: z.boolean(), enabled: z.boolean(), text: z.string() });

/**
 * Runs in the page, so it must be self-contained: no imports, and no names from this module.
 * Everything a decision rests on is read in one call, because the page can change between two calls.
 */
function script(element: Node | null, command: Command): unknown {
  const MAX_TEXT = 400;
  const isVisible = (el: Element) => el.isConnected && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const textOf = (el: Element) => (el instanceof HTMLElement ? el.innerText : (el.textContent ?? "")).slice(0, MAX_TEXT);
  const same = (a: string, b: string) => a.replace(/\s+/g, " ").trim().toLowerCase() === b.replace(/\s+/g, " ").trim().toLowerCase();
  // Called through the prototype, since a form control named "getAttribute" would shadow the method on its form.
  const attribute = (el: Element, name: string) => Element.prototype.getAttribute.call(el, name);

  const currentStep = (profile: PageProfile) => {
    const holder = document.querySelector(`${profile.step.element}[${profile.step.attribute}]`);
    return holder ? (attribute(holder, profile.step.attribute) ?? "").slice(0, MAX_TEXT) : null;
  };

  const summaryTables = (profile: PageProfile) =>
    [...document.querySelectorAll("table")].filter((table) => {
      const ids = attribute(table, "aria-labelledby");
      const named = ids?.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
      const name = named ?? attribute(table, "aria-label") ?? table.caption?.textContent ?? "";
      return same(name, profile.summary.label) && isVisible(table);
    });

  const labelled = (rows: Iterable<HTMLTableRowElement>) =>
    [...rows].flatMap((row) => {
      const cells = [...row.cells].filter(isVisible);
      const first = cells[0];
      const last = cells.at(-1);
      return first && last && first !== last ? [{ label: textOf(first), value: textOf(last) }] : [];
    });

  const destination = (control: Element) => {
    const form = control instanceof HTMLButtonElement || control instanceof HTMLInputElement ? control.form : null;
    if (!form) return { action: null, method: null };
    // A submit button can override both the address and the method of its form.
    const action = attribute(control, "formaction") ?? attribute(form, "action") ?? "";
    const method = attribute(control, "formmethod") ?? attribute(form, "method") ?? "get";
    const base = action.trim() === "" ? document.URL : document.baseURI;
    return { action: URL.canParse(action, base) ? new URL(action, base).href : "", method: method.toLowerCase() };
  };

  const isEnabled = (el: Element) => !el.matches(":disabled") && attribute(el, "aria-disabled") !== "true";

  const readSummary = (profile: PageProfile, button: Element | null) => {
    const tables = summaryTables(profile);
    const table = tables.length === 1 ? tables[0] : undefined;
    const visibleRows = table ? [...table.rows].filter(isVisible) : [];
    const isItem = (row: Element) => row.hasAttribute(profile.summary.itemAttribute);
    return {
      document: performance.timeOrigin,
      origin: location.origin,
      step: currentStep(profile),
      items: visibleRows.filter(isItem).map((row) => ({
        sku: attribute(row, profile.summary.itemAttribute) ?? "",
        cells: [...row.cells].map(textOf),
      })),
      rows: labelled(visibleRows.filter((row) => !isItem(row))),
      target: button ? destination(button) : null,
    };
  };

  const el = element instanceof Element ? element : null;
  switch (command.op) {
    case "look":
      return {
        document: performance.timeOrigin,
        origin: location.origin,
        ready: document.readyState !== "loading",
        step: currentStep(command.profile),
      };

    case "summary":
      return { text: JSON.stringify(readSummary(command.profile, el)), enabled: el !== null && isVisible(el) && isEnabled(el) };

    case "order": {
      const { idAttribute, statusAttribute } = command.profile.order;
      const values = (name: string) =>
        [...document.querySelectorAll(`[${name}]`)].filter(isVisible).map((holder) => {
          const shown = textOf(holder).trim();
          return shown === "" ? (attribute(holder, name) ?? "") : shown;
        });
      const summaries = summaryTables(command.profile);
      const tableRows = [...document.querySelectorAll("tr")].filter((row) => isVisible(row) && !summaries.some((table) => table.contains(row)));
      const terms = [...document.querySelectorAll("dt")].filter(isVisible).flatMap((term) => {
        const value = term.nextElementSibling;
        return value?.tagName === "DD" && isVisible(value) ? [{ label: textOf(term), value: textOf(value) }] : [];
      });
      return { origin: location.origin, id: values(idAttribute), status: values(statusAttribute), rows: [...labelled(tableRows), ...terms] };
    }

    case "field": {
      if (!(el instanceof HTMLInputElement)) return null;
      return { origin: el.ownerDocument.location.origin, filled: el.isConnected && el.value !== "" };
    }

    case "set": {
      // Sets the value directly instead of sending keystrokes, which follow the focus: a dialog that takes
      // the focus at the wrong moment would receive the card number.
      if (!el || !isVisible(el) || !isEnabled(el)) return false;
      const bare = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
      if (el instanceof HTMLSelectElement) {
        const option = [...el.options].find((candidate) => candidate.value === command.value || same(candidate.text, command.value));
        if (!option) return false;
        el.value = option.value;
      } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        if (el.readOnly) return false;
        el.focus({ preventScroll: true });
        const prototype = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        // Frameworks put their own setter on the element, and only notice changes made through the native one.
        Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(el, command.value);
      } else {
        return false;
      }
      el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText" }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      if (document.activeElement === el) {
        el.blur();
      } else {
        el.dispatchEvent(new FocusEvent("blur"));
        el.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      }
      return el instanceof HTMLSelectElement || bare(el.value) === bare(command.value);
    }

    case "option": {
      if (!(el instanceof HTMLInputElement)) return null;
      return { checked: el.checked, enabled: isEnabled(el), text: [...(el.labels ?? [])].filter(isVisible).map(textOf).join(" ") };
    }

    case "choose": {
      if (!(el instanceof HTMLInputElement)) return false;
      el.click();
      return el.checked;
    }

    case "press": {
      if (!(el instanceof HTMLElement) || !el.isConnected) return { outcome: "gone" };
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      if (command.expected !== null) {
        const now = JSON.stringify(readSummary(command.profile, el));
        if (now !== command.expected) return { outcome: "changed", now };
      }
      if (!isVisible(el)) return { outcome: "gone" };
      if (!isEnabled(el)) return { outcome: "disabled" };
      const box = el.getBoundingClientRect();
      const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      if (!top || !el.contains(top)) return { outcome: "covered" };
      // Nothing can run between the comparison above and this line, because both are in one task.
      HTMLElement.prototype.click.call(el);
      return { outcome: "pressed" };
    }
  }
}

// `tsx` compiles with a setting that wraps inner functions in calls to a `__name` helper, which does not
// exist in the page, so the source that is sent brings its own.
const SOURCE = `const __name = (fn) => fn; return (${script.toString()})`;

// Both casts restore the parameter types of `script`, which `Function` cannot express. Results stay
// `unknown` until a schema has checked them.
const onElement = new Function("element", "command", `${SOURCE}(element, command);`) as (element: Node, command: Command) => unknown;
const onDocument = new Function("command", `${SOURCE}(null, command);`) as (command: Command) => unknown;

export type Handle = ElementHandle<Node>;

/** Whether two controls are submitted together. */
export function shareForm(field: Handle, button: Handle): Promise<boolean> {
  return field.evaluate((a, b) => a instanceof HTMLInputElement && b instanceof HTMLButtonElement && a.form !== null && a.form === b.form, button);
}

export function runOn(target: Page | Frame | Handle, command: Command): Promise<unknown> {
  return "ownerFrame" in target ? target.evaluate(onElement, command) : target.evaluate(onDocument, command);
}
