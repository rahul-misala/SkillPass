import request from "supertest";
import { describe, expect, it } from "vitest";
import { createLogger } from "@skillpass/shared";
import { buildApp } from "../src/app.js";

const log = createLogger("verification-test", "silent");

describe("verification GET /health", () => {
  it("returns 200 when every dependency is up", async () => {
    const app = buildApp({ log, checks: { db: () => true, broker: () => true, redis: () => true } });
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ service: "verification", status: "ok" });
  });

  it("returns 503 when a dependency is down", async () => {
    const app = buildApp({ log, checks: { db: () => false, broker: () => true, redis: () => true } });
    const res = await request(app).get("/health");
    expect(res.status).toBe(503);
    expect(res.body.deps.db).toBe("down");
  });

  it("echoes x-correlation-id", async () => {
    const app = buildApp({ log, checks: {} });
    const res = await request(app).get("/health").set("x-correlation-id", "corr-123");
    expect(res.headers["x-correlation-id"]).toBe("corr-123");
  });
});
