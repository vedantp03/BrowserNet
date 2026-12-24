/** When it is not known whether something was done, because no answer came or none that can be read. */
export const UNCLEAR = {
  approval: "BrowserNet did not give a clear answer, so your approval may or may not have been recorded. Reload the page to see. Deciding again cannot pay twice.",
  decline: "BrowserNet did not give a clear answer, so your decline may or may not have been recorded. Reload the page to see. Deciding again cannot pay twice.",
  purchase: "BrowserNet did not give a clear answer. Reload the page to see where this purchase stands.",
  text: "BrowserNet did not give a clear answer, so your text may or may not have been sent. Reload the page to see.",
  signIn: "BrowserNet did not answer. Reload the page and try again.",
  other: "BrowserNet did not give a clear answer. Reload the page to see where things stand.",
} as const;
