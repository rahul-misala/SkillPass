import express from "express";
import { SignJWT } from "jose";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { requireAuth, requireRole, signToken, type AuthedRequest } from "../src/index.js";

const SECRET = "test-secret-test-secret-test-secret-1234";

function app() {
  const a = express();
  a.get("/state-only", requireAuth(SECRET), requireRole("STATE_OFFICE"), (req, res) => {
    res.json({ actor: (req as AuthedRequest).auth.sub });
  });
  return a;
}

describe("JWT role middleware (HS256)", () => {
  it("401 without a token", async () => {
    expect((await request(app()).get("/state-only")).status).toBe(401);
  });

  it("200 for the right role; actor comes from the token", async () => {
    const token = await signToken({ sub: "u-state", role: "STATE_OFFICE" }, SECRET);
    const res = await request(app()).get("/state-only").set("authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.actor).toBe("u-state");
  });

  it("403 for the wrong role", async () => {
    const token = await signToken({ sub: "u1", role: "DISTRICT_OFFICER", districtId: "d1" }, SECRET);
    const res = await request(app()).get("/state-only").set("authorization", `Bearer ${token}`);
    expect(res.status).toBe(403);
  });

  it("401 for a token signed with another secret", async () => {
    const token = await signToken({ sub: "u1", role: "STATE_OFFICE" }, "x".repeat(40));
    expect((await request(app()).get("/state-only").set("authorization", `Bearer ${token}`)).status).toBe(401);
  });

  it("401 for an expired token", async () => {
    const token = await new SignJWT({ role: "STATE_OFFICE" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("u1")
      .setIssuer("skillpass")
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(new TextEncoder().encode(SECRET));
    expect((await request(app()).get("/state-only").set("authorization", `Bearer ${token}`)).status).toBe(401);
  });

  it("401 for alg=none", async () => {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const token = `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub: "u1", role: "STATE_OFFICE", iss: "skillpass" })}.`;
    expect((await request(app()).get("/state-only").set("authorization", `Bearer ${token}`)).status).toBe(401);
  });

  it("401 for an unknown role claim", async () => {
    const token = await new SignJWT({ role: "ROOT" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("u1")
      .setIssuer("skillpass")
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(SECRET));
    expect((await request(app()).get("/state-only").set("authorization", `Bearer ${token}`)).status).toBe(401);
  });
});
