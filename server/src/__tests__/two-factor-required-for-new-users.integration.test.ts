/**
 * Coverage for "new accounts must enrol a second factor": the instance
 * setting stamps the requirement on an account at sign-up, and the API refuses
 * that account everything but enrolment until an authenticator app is
 * verified. Driven through the real Better Auth mount, the real actor
 * middleware and a migrated Postgres.
 */

import { createHmac } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authUsers, createDb } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  createBetterAuthHandler,
  createBetterAuthInstance,
  resolveBetterAuthSession,
} from "../auth/better-auth.js";
import type { Config } from "../config.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/index.js";
import { twoFactorEnrollmentGuard } from "../middleware/two-factor-enrollment-guard.js";
import { authRoutes } from "../routes/auth.js";
import { instanceSettingsService } from "../services/instance-settings.js";

const ORIGIN = "http://127.0.0.1:41997";
const PASSWORD = "correct-horse-battery-staple";
const EXISTING_EMAIL = "existing@example.com";
const NEW_EMAIL = "newcomer@example.com";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function testConfig(): Config {
  return {
    deploymentMode: "authenticated",
    deploymentExposure: "private",
    authBaseUrlMode: "explicit",
    authPublicBaseUrl: ORIGIN,
    authDisableSignUp: false,
    allowedHostnames: ["127.0.0.1"],
    port: 41997,
  } as unknown as Config;
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function decodeBase32(input: string): Buffer {
  let bits = "";
  for (const char of input.replace(/=+$/, "").toUpperCase()) {
    const value = BASE32_ALPHABET.indexOf(char);
    if (value < 0) throw new Error(`Unexpected base32 character: ${char}`);
    bits += value.toString(2).padStart(5, "0");
  }
  const bytes: number[] = [];
  for (let offset = 0; offset + 8 <= bits.length; offset += 8) {
    bytes.push(Number.parseInt(bits.slice(offset, offset + 8), 2));
  }
  return Buffer.from(bytes);
}

/** RFC 6238 code for the secret inside an `otpauth://` URI, as an app would compute it. */
function totpCodeFromUri(totpUri: string, atMs = Date.now()): string {
  const url = new URL(totpUri);
  const secret = url.searchParams.get("secret");
  if (!secret) throw new Error("TOTP URI has no secret");
  const period = Number(url.searchParams.get("period") ?? 30);
  const digits = Number(url.searchParams.get("digits") ?? 6);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(atMs / 1000 / period)));
  const digest = createHmac("sha1", decodeBase32(secret)).update(counter).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** digits).padStart(digits, "0");
}

describeEmbeddedPostgres("required two-factor enrolment for new accounts", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;
  let app!: express.Express;
  let existing!: ReturnType<typeof request.agent>;
  let newcomer!: ReturnType<typeof request.agent>;
  const originalEnv = {
    secret: process.env.BETTER_AUTH_SECRET,
    rateLimit: process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED,
  };

  function post(agent: ReturnType<typeof request.agent>, path: string, body: Record<string, unknown>) {
    return agent.post(path).set("origin", ORIGIN).send(body);
  }

  function get(agent: ReturnType<typeof request.agent>, path: string) {
    return agent.get(path).set("origin", ORIGIN);
  }

  async function storedUser(email: string) {
    const [user] = await db.select().from(authUsers).where(eq(authUsers.email, email));
    return user;
  }

  beforeAll(async () => {
    process.env.BETTER_AUTH_SECRET = "better-auth-secret-for-required-two-factor-tests";
    process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED = "false";

    database = await startEmbeddedPostgresTestDatabase("paperclip-required-two-factor-");
    db = createDb(database.connectionString);

    const auth = createBetterAuthInstance(db, testConfig(), [ORIGIN]);
    app = express();
    app.use(express.json());
    app.use(
      actorMiddleware(db, {
        deploymentMode: "authenticated",
        resolveSession: (req) => resolveBetterAuthSession(auth, req),
      }),
    );
    app.use(twoFactorEnrollmentGuard());
    app.use("/api/auth", authRoutes(db));
    app.all("/api/auth/{*authPath}", createBetterAuthHandler(auth));
    // Stand-ins for the board API behind the guard.
    app.get("/api/companies", (_req, res) => res.json([]));
    app.get("/api/invites/:token", (_req, res) => res.json({ ok: true }));
    app.post("/api/invites/:token/accept", (_req, res) => res.json({ ok: true }));
    app.use(errorHandler);

    existing = request.agent(app);
    newcomer = request.agent(app);
  }, 30_000);

  afterAll(async () => {
    await database?.cleanup();
    if (originalEnv.secret === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = originalEnv.secret;
    if (originalEnv.rateLimit === undefined) delete process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED;
    else process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED = originalEnv.rateLimit;
  });

  it("leaves an account created while the setting is off unrestricted", async () => {
    const signUp = await post(existing, "/api/auth/sign-up/email", {
      email: EXISTING_EMAIL,
      password: PASSWORD,
      name: "Existing",
    });
    expect(signUp.status).toBe(200);
    expect((await storedUser(EXISTING_EMAIL))?.twoFactorRequired).toBe(false);

    const board = await get(existing, "/api/companies");
    expect(board.status).toBe(200);
  });

  it("requires enrolment from an account created after the setting is turned on", async () => {
    await instanceSettingsService(db).updateGeneral({ requireTwoFactorForNewUsers: true });

    const signUp = await post(newcomer, "/api/auth/sign-up/email", {
      email: NEW_EMAIL,
      password: PASSWORD,
      name: "Newcomer",
      // A sign-up request must not be able to opt itself out.
      twoFactorRequired: false,
    });
    expect((await storedUser(NEW_EMAIL))?.twoFactorRequired ?? "no account").not.toBe(false);
    if (signUp.status !== 200) {
      // The auth server refused the extra field outright; sign up cleanly.
      const clean = await post(newcomer, "/api/auth/sign-up/email", {
        email: NEW_EMAIL,
        password: PASSWORD,
        name: "Newcomer",
      });
      expect(clean.status).toBe(200);
    }
    expect((await storedUser(NEW_EMAIL))?.twoFactorRequired).toBe(true);

    const session = await get(newcomer, "/api/auth/get-session");
    expect(session.status).toBe(200);
    expect(session.body.user.twoFactorRequired).toBe(true);
    expect(session.body.user.twoFactorEnabled).toBe(false);

    const board = await get(newcomer, "/api/companies");
    expect(board.status).toBe(403);
    expect(board.body.code).toBe("two_factor_enrollment_required");

    // The invite can still be read, but not accepted.
    expect((await get(newcomer, "/api/invites/some-token")).status).toBe(200);
    const accept = await post(newcomer, "/api/invites/some-token/accept", {});
    expect(accept.status).toBe(403);
    expect(accept.body.code).toBe("two_factor_enrollment_required");
  });

  it("does not reach back to accounts that already existed", async () => {
    expect((await get(existing, "/api/companies")).status).toBe(200);
    expect((await get(existing, "/api/auth/get-session")).body.user.twoFactorRequired).toBe(false);
  });

  it("opens the API once the authenticator app is verified, and closes it if the factor is removed", async () => {
    const enable = await post(newcomer, "/api/auth/two-factor/enable", { password: PASSWORD });
    expect(enable.status).toBe(200);

    // Starting enrolment is not finishing it.
    expect((await get(newcomer, "/api/companies")).status).toBe(403);

    const verify = await post(newcomer, "/api/auth/two-factor/verify-totp", {
      code: totpCodeFromUri(enable.body.totpURI),
    });
    expect(verify.status).toBe(200);
    expect((await get(newcomer, "/api/companies")).status).toBe(200);
    expect((await post(newcomer, "/api/invites/some-token/accept", {})).status).toBe(200);

    const disable = await post(newcomer, "/api/auth/two-factor/disable", { password: PASSWORD });
    expect(disable.status).toBe(200);
    expect((await get(newcomer, "/api/companies")).status).toBe(403);
  });

  it("keeps the requirement on an account after the setting is turned off again", async () => {
    await instanceSettingsService(db).updateGeneral({ requireTwoFactorForNewUsers: false });
    expect((await get(newcomer, "/api/companies")).status).toBe(403);
    expect((await storedUser(NEW_EMAIL))?.twoFactorRequired).toBe(true);
  });

  it("lets an account without the requirement sign in afresh with the setting on and off", async () => {
    for (const requireTwoFactorForNewUsers of [true, false]) {
      await instanceSettingsService(db).updateGeneral({ requireTwoFactorForNewUsers });
      const fresh = request.agent(app);
      const signIn = await post(fresh, "/api/auth/sign-in/email", {
        email: EXISTING_EMAIL,
        password: PASSWORD,
      });
      expect(signIn.status).toBe(200);
      expect((await get(fresh, "/api/companies")).status).toBe(200);
      expect((await get(fresh, "/api/auth/get-session")).body.user.twoFactorRequired).toBe(false);
    }
    expect((await storedUser(EXISTING_EMAIL))?.twoFactorRequired).toBe(false);
  });
});
