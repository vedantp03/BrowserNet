"use client";

export default function ErrorPage({ retry }: { error: unknown; retry: () => void }) {
  return (
    <>
      <header className="page-head">
        <h1>This page could not be shown</h1>
        <p className="lede">Something went wrong in BrowserNet. If you had just pressed a button, it may or may not have worked. Try again to see where things stand.</p>
      </header>
      <button type="button" className="button button-primary" onClick={() => retry()}>
        Try again
      </button>
    </>
  );
}
