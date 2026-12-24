import type http from "node:http";

// --- Login brute-force protection ---
// The whole security model rests on SETUP_PASSWORD (OpenClaw device auth is
// delegated away) and the panel sits on a public domain — so throttle guesses
// per client IP.
const LOGIN_MAX_FAILS = 5;
const LOGIN_WINDOW_MS = 15 * 60_000;
export const loginAttempts = new Map<
  string,
  { fails: number; first: number; lockedUntil: number }
>();

// Railway's edge sets X-Real-IP and replaces a caller-supplied copy.
// X-Forwarded-For is not documented there, and its first value can be forged.
export function clientIp(req: http.IncomingMessage): string {
  const realIp = (req.headers["x-real-ip"] as string | undefined)?.trim();
  return realIp || req.socket.remoteAddress || "unknown";
}

// Remaining lockout in ms (0 if not locked).
export function lockoutRemaining(ip: string): number {
  const e = loginAttempts.get(ip);
  if (!e) return 0;
  return e.lockedUntil > Date.now() ? e.lockedUntil - Date.now() : 0;
}

export function recordLoginFail(ip: string): void {
  const now = Date.now();
  for (const [k, e] of loginAttempts) {
    if (now - e.first > LOGIN_WINDOW_MS && now >= e.lockedUntil) loginAttempts.delete(k);
  }
  const e = loginAttempts.get(ip) ?? { fails: 0, first: now, lockedUntil: 0 };
  e.fails++;
  if (e.fails >= LOGIN_MAX_FAILS) e.lockedUntil = now + LOGIN_WINDOW_MS;
  loginAttempts.set(ip, e);
}
