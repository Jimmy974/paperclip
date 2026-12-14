import type { RequestHandler } from "express";

export const TWO_FACTOR_ENROLLMENT_REQUIRED_CODE = "two_factor_enrollment_required";

/**
 * What an account that still owes a second factor may reach:
 * - `/api/auth/*`: its own session and profile, the Better Auth enrolment
 *   endpoints, and sign-out;
 * - health, liveness and readiness, which the UI reads before it knows who is
 *   signed in;
 * - reading one invite, so the invite page can keep showing what the account
 *   is about to join while it enrols. Accepting the invite stays refused.
 */
function isAllowedWhileEnrollmentPending(method: string, path: string): boolean {
  if (path === "/api/auth" || path.startsWith("/api/auth/")) return true;
  if (method !== "GET" && method !== "HEAD") return false;
  if (/^\/api\/(health|liveness|ready)(\/|$)/.test(path)) return true;
  return /^\/api\/invites\/[^/]+\/?$/.test(path);
}

/**
 * Refuses the API to a signed-in account that was told at sign-up to enrol a
 * second factor and has not finished. Mounted on the app right after the actor
 * middleware, so it covers every router under `/api`, not only the main one.
 * Paths outside `/api` (the UI bundle) pass: the UI needs to load in order to
 * show the enrolment screen.
 */
export function twoFactorEnrollmentGuard(): RequestHandler {
  return (req, res, next) => {
    if (req.actor?.type !== "board" || req.actor.twoFactorEnrollmentRequired !== true) {
      next();
      return;
    }
    const path = req.path;
    if (!(path === "/api" || path.startsWith("/api/")) || isAllowedWhileEnrollmentPending(req.method, path)) {
      next();
      return;
    }
    res.status(403).json({
      error: "Set up two-factor authentication to continue.",
      code: TWO_FACTOR_ENROLLMENT_REQUIRED_CODE,
    });
  };
}
