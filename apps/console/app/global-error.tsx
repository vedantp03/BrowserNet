"use client";

import ErrorPage from "./error.tsx";
import "./globals.css";

/** For what goes wrong around the pages, where nothing else of the console is left. */
export default function GlobalErrorPage(props: { error: unknown; retry: () => void }) {
  return (
    <html lang="en">
      <body>
        <main id="content">
          <ErrorPage {...props} />
        </main>
      </body>
    </html>
  );
}
