/** Where Shopify keeps the product pictures of all its stores. */
export const PRODUCT_IMAGE_HOST = "cdn.shopify.com";

export function contentSecurityPolicy(nonce: string, development: boolean): string {
  // React and the dev overlay need eval, inline styles and a socket. Production gets none of them.
  const directives = [
    "default-src 'none'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ""}`,
    development ? "style-src 'self' 'unsafe-inline'" : `style-src 'self' 'nonce-${nonce}'`,
    `img-src 'self' https://${PRODUCT_IMAGE_HOST}`,
    "font-src 'self'",
    `connect-src 'self'${development ? " ws:" : ""}`,
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ];
  return directives.join("; ");
}

export const STATIC_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Frame-Options": "DENY",
  // Other sites learn nothing. With "no-referrer", browsers would hide the origin of a form that is sent before the scripts run, and the check of it would fail.
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), geolocation=(), microphone=(), payment=()",
};
