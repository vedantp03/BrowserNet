/** Pages that the proxy answers itself. They hold nothing but these words, so they need nothing of the console. */
function page(nonce: string, title: string, body: string, head = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
${head}<style nonce="${nonce}">
:root { color-scheme: light dark; --paper: #eceeec; --ink: #14201b; }
@media (prefers-color-scheme: dark) { :root { --paper: #0f1412; --ink: #e5ebe8; } }
body { max-width: 36rem; margin: 4rem auto; padding: 0 1.25rem; background: var(--paper); color: var(--ink); font: 1rem/1.5 system-ui, sans-serif; }
h1 { margin: 0 0 1rem; font-size: 1.75rem; line-height: 1.2; }
p { margin: 0 0 1rem; }
a { color: inherit; }
</style>
</head>
<body>
${body}
</body>
</html>
`;
}

/** Shown when the browser's prompt was closed. */
export const lockedPage = (nonce: string): string =>
  page(
    nonce,
    "Password needed - BrowserNet",
    `<h1>The console needs its password</h1>
<p>It keeps other programs on this computer from approving purchases in your name.</p>
<p>The name and the password are in the window where you started BrowserNet. Reload this page to enter them.</p>`,
  );

/**
 * Leads from an address that holds the password to the plain one. A page under the first cannot load anything
 * more, and a redirect would not do: Next makes it relative, and a relative address keeps the password.
 * `host` has passed the host check.
 */
export const entrancePage = (nonce: string, host: string): string =>
  page(nonce, "Opening BrowserNet", `<p><a href="http://${host}/">Open your console</a></p>`, `<meta http-equiv="refresh" content="0;url=http://${host}/">\n`);
