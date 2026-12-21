import Link from "next/link";

export default function NotFound() {
  return (
    <>
      <header className="page-head">
        <h1>There is nothing at this address</h1>
        <p className="lede">BrowserNet has no purchase or page here. The address may be incomplete.</p>
      </header>
      <Link className="button button-primary" href="/">
        See your purchases
      </Link>
    </>
  );
}
