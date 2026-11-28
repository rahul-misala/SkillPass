import { describe, expect, it } from "vitest";
import {
  CONSUMERS,
  EventPayloadSchemas,
  EventSchemaError,
  EventTypes,
  makeEnvelope,
  parseEvent,
  PRODUCERS,
} from "../src/index.js";
import { samplePayloads } from "./fixtures.js";

describe("event catalogue (README 3.4)", () => {
  it("has a producer for every event type", () => {
    for (const t of EventTypes) expect(PRODUCERS[t]).toBeDefined();
  });

  it("every consumer binding refers to a catalogued event", () => {
    for (const keys of Object.values(CONSUMERS)) for (const k of keys) expect(EventTypes).toContain(k);
  });

  it.each(EventTypes.filter((t) => EventPayloadSchemas[t] !== null))("%s accepts a valid payload", (type) => {
    const env = makeEnvelope({
      type,
      aggregateType: "test",
      aggregateId: "a-1",
      aggregateVersion: 1,
      correlationId: "c-1",
      payload: samplePayloads[type],
    });
    expect(parseEvent(JSON.parse(JSON.stringify(env))).type).toBe(type);
  });

  it.each(EventTypes.filter((t) => EventPayloadSchemas[t] !== null))("%s rejects an empty payload", (type) => {
    const env = makeEnvelope({
      type,
      aggregateType: "test",
      aggregateId: "a-1",
      aggregateVersion: 1,
      correlationId: "c-1",
      payload: {},
    });
    expect(() => parseEvent(env)).toThrow(EventSchemaError);
  });

  it("TODO events are validated by envelope only", () => {
    const env = makeEnvelope({
      type: "partner.key_revoked",
      aggregateType: "partner",
      aggregateId: "p-1",
      aggregateVersion: 1,
      correlationId: "c-1",
      payload: { anything: true },
    });
    expect(parseEvent(env).payload).toEqual({ anything: true });
  });

  it("rejects unknown types and bad envelopes", () => {
    const env = makeEnvelope({
      type: "nope.unknown",
      aggregateType: "x",
      aggregateId: "1",
      aggregateVersion: 1,
      correlationId: "c",
      payload: {},
    });
    expect(() => parseEvent(env)).toThrow(/unknown event type/);
    expect(() => parseEvent({ ...env, type: "certificate.issued", eventId: "not-a-uuid" })).toThrow(
      /invalid envelope/,
    );
  });

  it("envelope carries every README 3.3 field", () => {
    const env = makeEnvelope({
      type: "batch.issuance_completed",
      aggregateType: "batch",
      aggregateId: "b-1",
      aggregateVersion: 3,
      correlationId: "corr",
      causationId: "00000000-0000-4000-8000-000000000001",
      actor: { id: "u1", role: "STATE_OFFICE" },
      traceparent: "00-abc-def-01",
      payload: samplePayloads["batch.issuance_completed"],
    });
    expect(Object.keys(env).sort()).toEqual(
      [
        "actor",
        "aggregateId",
        "aggregateType",
        "aggregateVersion",
        "causationId",
        "correlationId",
        "eventId",
        "occurredAt",
        "payload",
        "schemaVersion",
        "traceparent",
        "type",
      ].sort(),
    );
  });
});

describe("internal work items", () => {
  it("certificate.render_requested is never bound to a domain events queue", () => {
    for (const keys of Object.values(CONSUMERS)) expect(keys).not.toContain("certificate.render_requested");
  });
});
