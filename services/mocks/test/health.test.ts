import request from "supertest";
import { describe, expect, it } from "vitest";
import { createLogger } from "@skillpass/shared";
import { buildApp } from "../src/app.js";

const app = buildApp({
  log: createLogger("mocks-test", "silent"),
  providerToken: "provider-token-0123456789",
  partnerSecret: "whsec_test_0123456789abcdef",
});

describe("mocks", () => {
  it("GET /health returns 200", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
  });

  it("PUT /admin/faults/:provider validates input with Zod", async () => {
    const bad = await request(app).put("/admin/faults/whatsapp").send({ failureRate: 2 });
    expect(bad.status).toBe(400);
    const unknown = await request(app).put("/admin/faults/fax").send({});
    expect(unknown.status).toBe(400);
    const ok = await request(app).put("/admin/faults/whatsapp").send({ offline: true });
    expect(ok.status).toBe(200);
    expect(ok.body.offline).toBe(true);
  });
});
