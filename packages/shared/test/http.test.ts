import { Writable } from "node:stream";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp, errorHandler, validate, withCorrelation } from "../src/index.js";
import { createLogger, currentCorrelationId } from "../src/logger.js";

describe("correlation + validation", () => {
  it("generates a correlation id when absent and exposes it in context", async () => {
    const app = createApp(createLogger("t", "silent"));
    app.get("/x", (_req, res) => {
      res.json({ id: currentCorrelationId() });
    });
    const res = await request(app).get("/x");
    expect(res.body.id).toBeTruthy();
    expect(res.headers["x-correlation-id"]).toBe(res.body.id);
  });

  it("every log line inside withCorrelation carries correlationId", () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const log = createLogger("t", "info", sink);
    withCorrelation("corr-xyz", () => log.info("hello"));
    expect(JSON.parse(lines[0]!).correlationId).toBe("corr-xyz");
  });

  it("validate() returns 400 with field errors", async () => {
    const log = createLogger("t", "silent");
    const app = createApp(log);
    app.post("/x", validate("body", z.object({ n: z.number() })), (req, res) => {
      res.json(req.body);
    });
    app.use(errorHandler(log));
    const bad = await request(app).post("/x").send({ n: "1" });
    expect(bad.status).toBe(400);
    expect(bad.body.errors[0].path).toBe("n");
    expect((await request(app).post("/x").send({ n: 1 })).body).toEqual({ n: 1 });
  });
});
