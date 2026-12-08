/**
 * End-to-end coverage for the optional second sign-in factor, driven through
 * the real Better Auth mount against the real Drizzle schema and a migrated
 * Postgres.
 *
 * As with credential sign-up, the Drizzle adapter validates every plugin
 * field against the schema on each write, so a `two_factor` table or
 * `user.two_factor_enabled` column that drifts from Better Auth's `twoFactor`
 * model fails here rather than as a 500 on a board user's profile page.
 */

import { createHmac } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authTwoFactors, authUsers, createDb } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { createBetterAuthHandler, createBetterAuthInstance } from "../auth/better-auth.js";
import type { Config } from "../config.js";

const ORIGIN = "http://127.0.0.1:41998";
const EMAIL = "operator@example.com";
const PASSWORD = "correct-horse-battery-staple";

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
    port: 41998,
  } as unknown as Config;
}

function hasSessionCookie(response: request.Response): boolean {
  const raw = response.headers["set-cookie"];
  const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];
  // A cleared cookie is still a `set-cookie` header; only a non-empty value
  // is a session.
  return cookies.some((cookie) => /session_token=[^;]+/.test(cookie) && !/Max-Age=0/i.test(cookie));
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

describeEmbeddedPostgres("Better Auth two-factor sign-in against the real schema", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;
  let app!: express.Express;
  let totpUri = "";
  let backupCodes: string[] = [];
  const originalEnv = {
    secret: process.env.BETTER_AUTH_SECRET,
    rateLimit: process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED,
  };

  function post(agent: ReturnType<typeof request.agent>, path: string, body: Record<string, unknown>) {
    return agent.post(`/api/auth${path}`).set("origin", ORIGIN).send(body);
  }

  async function passwordStep() {
    const agent = request.agent(app);
    const response = await post(agent, "/sign-in/email", { email: EMAIL, password: PASSWORD });
    return { agent, response };
  }

  beforeAll(async () => {
    process.env.BETTER_AUTH_SECRET = "better-auth-secret-for-two-factor-tests";
    process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED = "false";

    database = await startEmbeddedPostgresTestDatabase("paperclip-better-auth-two-factor-");
    db = createDb(database.connectionString);

    const auth = createBetterAuthInstance(db, testConfig(), [ORIGIN]);
    app = express();
    app.all("/api/auth/{*authPath}", createBetterAuthHandler(auth));
  }, 30_000);

  afterAll(async () => {
    await database?.cleanup();
    if (originalEnv.secret === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = originalEnv.secret;
    if (originalEnv.rateLimit === undefined) delete process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED;
    else process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED = originalEnv.rateLimit;
  });

  it("keeps sign-in password-only until the authenticator app is verified", async () => {
    const owner = request.agent(app);
    const signUp = await post(owner, "/sign-up/email", { email: EMAIL, password: PASSWORD, name: "Operator" });
    expect(signUp.status).toBe(200);

    const wrongPassword = await post(owner, "/two-factor/enable", { password: "not-the-password" });
    expect(wrongPassword.status).toBe(400);

    const enable = await post(owner, "/two-factor/enable", { password: PASSWORD });
    expect(enable.status).toBe(200);
    expect(enable.body.totpURI).toMatch(/^otpauth:\/\/totp\/Paperclip:/);
    expect(enable.body.backupCodes).toHaveLength(10);
    totpUri = enable.body.totpURI;
    backupCodes = enable.body.backupCodes;

    // The secret and the backup codes are encrypted at rest.
    const [stored] = await db.select().from(authTwoFactors);
    expect(stored?.verified).toBe(false);
    expect(stored?.secret).not.toContain(new URL(totpUri).searchParams.get("secret")!);
    expect(stored?.backupCodes).not.toContain(backupCodes[0]!);

    // An abandoned enrolment must not lock the user out.
    const unverified = await passwordStep();
    expect(unverified.response.body.twoFactorRedirect).toBeUndefined();
    expect(hasSessionCookie(unverified.response)).toBe(true);

    const badCode = await post(owner, "/two-factor/verify-totp", { code: "000000" });
    expect(badCode.status).toBe(401);

    const verify = await post(owner, "/two-factor/verify-totp", { code: totpCodeFromUri(totpUri) });
    expect(verify.status).toBe(200);

    const [user] = await db.select().from(authUsers).where(eq(authUsers.email, EMAIL));
    expect(user?.twoFactorEnabled).toBe(true);
  });

  it("withholds the session until a valid authenticator code is supplied", async () => {
    const { agent, response } = await passwordStep();
    expect(response.status).toBe(200);
    expect(response.body.twoFactorRedirect).toBe(true);
    expect(response.body.twoFactorMethods).toEqual(["totp"]);
    expect(hasSessionCookie(response)).toBe(false);

    const noSession = await agent.get("/api/auth/get-session").set("origin", ORIGIN);
    expect(noSession.body?.session ?? null).toBeNull();

    const badCode = await post(agent, "/two-factor/verify-totp", { code: "000000" });
    expect(badCode.status).toBe(401);
    expect(hasSessionCookie(badCode)).toBe(false);

    const verify = await post(agent, "/two-factor/verify-totp", { code: totpCodeFromUri(totpUri) });
    expect(verify.status).toBe(200);
    expect(hasSessionCookie(verify)).toBe(true);

    const session = await agent.get("/api/auth/get-session").set("origin", ORIGIN);
    expect(session.body?.user?.email).toBe(EMAIL);
  });

  it("rejects a code sent without the password step", async () => {
    const stranger = request.agent(app);
    const verify = await post(stranger, "/two-factor/verify-totp", { code: totpCodeFromUri(totpUri) });
    expect(verify.status).toBe(401);
    expect(hasSessionCookie(verify)).toBe(false);
  });

  it("accepts each backup code exactly once", async () => {
    const first = await passwordStep();
    const redeemed = await post(first.agent, "/two-factor/verify-backup-code", { code: backupCodes[0] });
    expect(redeemed.status).toBe(200);
    expect(hasSessionCookie(redeemed)).toBe(true);

    const second = await passwordStep();
    const reused = await post(second.agent, "/two-factor/verify-backup-code", { code: backupCodes[0] });
    expect(reused.status).toBe(401);
    expect(hasSessionCookie(reused)).toBe(false);
  });

  it("returns to password-only sign-in once the factor is turned off", async () => {
    const { agent } = await passwordStep();
    const verify = await post(agent, "/two-factor/verify-totp", { code: totpCodeFromUri(totpUri) });
    expect(verify.status).toBe(200);

    const disable = await post(agent, "/two-factor/disable", { password: PASSWORD });
    expect(disable.status).toBe(200);
    expect(await db.select().from(authTwoFactors)).toHaveLength(0);

    const after = await passwordStep();
    expect(after.response.body.twoFactorRedirect).toBeUndefined();
    expect(hasSessionCookie(after.response)).toBe(true);
  });
});
