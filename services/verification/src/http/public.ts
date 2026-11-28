import { Router, type RequestHandler } from "express";
import { validate } from "@skillpass/shared";
import { z } from "zod";
import type { Limiter } from "../limits.js";
import type { createLookup } from "../verify/lookup.js";
import type { VerifyResult } from "../verify/result.js";
import { tooMany } from "./problem.js";

const Params = z.object({ number: z.string().trim().min(1).max(64) });

export interface PublicDeps {
  lookup: ReturnType<typeof createLookup>;
  limiter: Limiter;
  publicPerIpPerMin: number;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const LABEL: Record<VerifyResult["status"], string> = {
  VALID: "This certificate is genuine and valid.",
  CANCELLED: "This certificate has been cancelled. It is not valid.",
  REPLACED: "This certificate has been replaced and is no longer valid.",
  NOT_FOUND: "No certificate with this number exists.",
};

/** A-21: server-rendered, no JS, so QR scans work when the SPA is down. Only A-14 fields. */
export function renderPage(r: VerifyResult): string {
  const row = (k: string, v?: string) => (v ? `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>` : "");
  const replaced = r.replacedBy
    ? `<p>Replaced by <a href="/verify/${encodeURIComponent(r.replacedBy)}">${esc(r.replacedBy)}</a>.</p>`
    : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>SkillPass verification: ${esc(r.number)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:2rem auto;padding:0 1rem}
.s{font-weight:700;padding:.5rem 1rem;border-radius:.4rem;display:inline-block}
.VALID{background:#dff5e1;color:#14532d}.CANCELLED,.REPLACED{background:#fde2e2;color:#7f1d1d}.NOT_FOUND{background:#eee;color:#333}
th{text-align:left;padding-right:1rem}</style></head>
<body><h1>Certificate ${esc(r.number)}</h1>
<p class="s ${r.status}">${r.status}</p><p>${LABEL[r.status]}</p>${replaced}
<table>${row("Holder", r.holderName)}${row("Course", r.course)}${row("Centre", r.centre)}${row("Issued", r.issuedAt)}</table>
</body></html>`;
}

export function publicRouter(deps: PublicDeps): Router {
  const router = Router();

  const perIp: RequestHandler = (req, res, next) => {
    deps.limiter
      .take([{ key: `ip:${req.ip}`, capacity: deps.publicPerIpPerMin, windowMs: 60_000, cost: 1 }])
      .then((r) => (r.ok ? next() : tooMany(res, r.retryAfterS)))
      .catch(next);
  };

  router.get("/api/verify/:number", validate("params", Params), perIp, async (req, res) => {
    const result = await deps.lookup.one(req.params.number as string);
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  });

  router.get("/verify/:number", validate("params", Params), perIp, async (req, res) => {
    const result = await deps.lookup.one(req.params.number as string);
    res.setHeader("Cache-Control", "no-store");
    res.type("html").send(renderPage(result));
  });

  return router;
}
