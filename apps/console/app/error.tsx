"use client";

export default function ErrorPage({ retry }: { error: unknown; retry: () => void }) {
  return (
    <>
      <header className="page-head">
        <h1>This page could not be shown</h1>
        <p className="lede">Something went wrong in the console. This page did not approve or pay anything. The console’s log has the cause.</p>
      </header>
      <button type="button" className="button button-primary" onClick={() => retry()}>
        Try again
      </button>
    </>
  );
}
