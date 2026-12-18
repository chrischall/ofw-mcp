// Wire-level constants shared by client.ts (general API calls) and
// auth-password.ts (form-login). Kept in a leaf module to avoid an import
// cycle between client.ts → auth.ts → auth-password.ts.

import { readEnvVar } from '@chrischall/mcp-utils';
import { VERSION } from './version.js';

export const BASE_URL = 'https://ofw.ourfamilywizard.com';

// Required on every OFW API request. `ofw-version` is the OFW protocol
// version, not this package's version — do NOT bump it during a release.
// Not exported: requests take `ofwProtocolHeaders()`, which adds the
// User-Agent.
const OFW_PROTOCOL_HEADERS = {
  'ofw-client': 'WebApplication',
  'ofw-version': '1.0.0',
} as const;

// Without this, Node's fetch sends `User-Agent: node`. One user's requests
// with that label drew HTTP 429 while a browser label drew 200 (#488). It did
// not reproduce on another account on 2026-12-18, where `node`, this label and
// a browser label all drew 200. So name this server honestly, and leave any
// other label to OFW_USER_AGENT.
export const DEFAULT_OFW_USER_AGENT = `ofw-mcp/${VERSION} (+https://github.com/chrischall/ofw-mcp)`;

/**
 * Protocol headers plus the User-Agent, for every OFW API and login request.
 * An OFW_USER_AGENT that cannot be sent as a header throws an error naming the
 * variable; fetch's own error would not.
 */
export function ofwProtocolHeaders(): Record<string, string> {
  const headers = {
    ...OFW_PROTOCOL_HEADERS,
    'User-Agent': readEnvVar('OFW_USER_AGENT') ?? DEFAULT_OFW_USER_AGENT,
  };
  try {
    new Headers(headers);
  } catch {
    throw new Error(
      'OFW_USER_AGENT cannot be sent as an HTTP header. Use plain text on one line, '
      + 'without curly quotes or emoji, or unset it to use the default.',
    );
  }
  return headers;
}

// OFW doesn't return a token expiry, so we synthesize one. Six hours is
// empirically long enough to be useful and short enough that the 401
// re-auth replay path stays a rare event rather than the common case.
export const OFW_TOKEN_TTL_MS = 6 * 60 * 60 * 1000;

// How early we treat a token as expiring. Re-auth before this skew so a
// long-running request doesn't get a stale token mid-flight.
export const OFW_TOKEN_EXPIRY_SKEW_MS = 5 * 60 * 1000;

// The only host the authenticated API path is ever allowed to contact.
// Derived from BASE_URL so the two cannot drift.
const ALLOWED_HOST = new URL(BASE_URL).host;

/**
 * The one OTHER host family this server fetches: signed `*.oaiusercontent.com`
 * file URLs that `ofw_upload_expense_pdf` downloads a receipt from (its `url`
 * mode). That fetch carries no OFW credential and is checked per redirect hop
 * by `assertReceiptUrl` in tools/expenses.ts, not by `assertOfwUrl`. mint.yaml's
 * hosted egress allowlist names exactly these two hosts — tests pin it.
 */
export const RECEIPT_HOST_SUFFIX = '.oaiusercontent.com';

/**
 * Enforced egress allowlist for every request that carries the OFW bearer
 * token or a login: its fully-constructed URL passes through here before
 * `fetch` (API calls in client.ts, the form login in auth-password.ts). The
 * credential-free remote-receipt download is the one exception, held to
 * `RECEIPT_HOST_SUFFIX` instead.
 *
 * Today this always passes, and that is the point. Every URL is
 * `${BASE_URL}${path}` with a path that begins with '/', so no id or query
 * value interpolated into a path can move the host — an '@' can never land in
 * the authority component when a '/' already precedes it. The check exists so
 * that stays true after a future refactor: a code change (or a compromised
 * dependency) that pointed `fetch` somewhere else would throw here instead of
 * carrying the bearer token or a message body off-host. It makes "the
 * credential only ever goes to OFW" a structural invariant rather than a
 * code-review promise.
 *
 * Scope, stated honestly: this is a PRE-FLIGHT check on the URL we construct.
 * It does not follow redirects, so it is not a complete egress control — an
 * OFW-served 3xx to another host is still followed by `fetch` (which does at
 * least drop Authorization on a cross-origin redirect, per the fetch spec).
 */
export function assertOfwUrl(rawUrl: string): void {
  let host: string;
  try {
    host = new URL(rawUrl).host;
  } catch {
    throw new Error(`ofw-mcp: refusing malformed request URL "${rawUrl}"`);
  }
  if (host !== ALLOWED_HOST) {
    throw new Error(
      `ofw-mcp: refusing request to non-OFW host "${host}" — only ${ALLOWED_HOST} is allowed.`,
    );
  }
}
