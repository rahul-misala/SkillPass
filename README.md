# SkillPass: Certificate Issuance and Verification Platform

SkillPass decides who qualifies for a certificate, gets the certificate to the candidate's phone, and lets anyone, person or machine, check that it is genuine, even when parts of the system are failing.

> Status: in development. This README holds the requirements note, the assumptions made where the brief is unclear, the architecture, the event catalogue, the build order, key decisions, setup, deployment, the API and webhook contract, the test plan, AI usage and known limitations. The progress table below shows what exists in code today.

### Implementation progress

"Build scope" below is the target for this submission. This table is the current state of the code and is updated as each step lands.

| Area | State | What exists now |
|---|---|---|
| Monorepo, Docker Compose, one DB + role per service | **Done** | `docker compose up` starts all services healthy |
| `@skillpass/shared`: JWT, Zod `validate`, outbox, relay, inbox consumer, topology, correlation logging, event catalogue | **Done** | Unit tests plus integration tests against real Postgres and RabbitMQ |
| Append-only outbox (delete/truncate trigger) | **Done** | Migration `0001_outbox_append_only.sql` in every service |
| Demo seed data (districts, centres, course, users, partner key, webhook endpoint) | **Done** | Idempotent seeds run at startup |
| workflow: login, versioned rules, batches, CSV upload, eligibility, submit/resubmit, district → quality → state decisions, override, `batch.approved` | **Done** | Moments 1–3, NN-01/04/08/09/12. Rule v1 and a third Pune officer seeded. 47 workflow tests (8 unit, 39 against Postgres). |
| workflow: review tasks, delegation, SLA scheduler (moment 9) | **Done** | Only the assignee or their live delegate can decide; delegate votes count as the delegator's (A-06); reassign at 75%, escalate at deadline to the district senior, else the state office's stuck list, which the state office reassigns (it never votes). `FOR UPDATE SKIP LOCKED` scheduler. Covered by `delegation-sla.test.ts` (10 of the 47). |
| workflow: correction requests (FR-19 workflow side), full stuck-work view, consuming `certificate.*` / `notification.*` events | Not started | Until then workflow acks the `certificate.*`, `batch.issuance_completed` and `notification.*` events it is bound to as explicit no-ops, so its parking queue holds only real failures. The stuck-work view covers stuck tasks only. |
| notification: WhatsApp → SMS fallback, receipts, signed partner webhooks | **Done** | Consumes `certificate.issued` and `partner.webhook.requested`; DB-scheduled retries (SKIP LOCKED + lease); late-receipt handling (A-12); HMAC webhooks with jittered backoff and 72h dead-letter. 28 tests (15 unit, 13 against real Postgres, RabbitMQ and the mocks). Not built: the signed download link in the message, circuit breakers, state-office list/retry endpoints. |
| certificate: issuance, render worker, cancel, correction → replace, signed downloads, event feed | **Done** | `batch.approved` → one `PENDING` per `(batchId, candidateId)` with a random `SP-XXXX-XXXX-XX` number → render jobs via outbox on `certificate.render` (own retry tiers and parking) → PDF + QR to a deterministic key → `VALID` + `certificate.issued` (full state, `aggregateVersion`) → `batch.issuance_completed` once (row-level counter). Sweeper re-queues stale `PENDING`. State-office cancel (final, A-18); `correction.approved` → new `VALID` + old `REPLACED` in one transaction. HMAC download links (30 days, A-09), `GET /internal/events?afterSeq=`. NN-02/03/04 and the lifecycle are DB constraints and triggers; audit is append-only. 47 tests (5 unit, 42 integration): moments 4, 5, 8; NN-02/03/04. |
| verification: projection, cache, public page, partner bulk API, rate limits, lookup log → webhooks, rebuild | **Done** | `certificate.*` → `certificate_status` (highest `aggregateVersion` wins; trigger forbids a lower version and CANCELLED/REPLACED → VALID). Redis cache with versioned write-through (Lua compare-and-set) and 30 s TTL. Server-rendered `/verify/:number` and `/api/verify/:number` (A-14 fields only, per-IP limit). `POST /partner/v1/verify`: hashed keys, per-partner token buckets by requests and lookups plus a concurrency cap (A-15), separate pool, read `FOR SHARE` from Postgres with the lookup recorded in the same tx. Revoke/replace → `partner.webhook.requested` for each partner that checked it (A-16). `POST /admin/rebuild` replays certificate's feed. 43 tests (3 unit, 40 integration): NN-05/07/10, moments 6, 7, 10, 11. Admin key issue/revoke (FR-26) not built yet: the seeded demo key is used. |
| mocks: WhatsApp, SMS, partner portal stand-ins | **Done** | Idempotency keys (same key → same result); faults: `offline`, `failureRate`, `latencyMs`, `timeout`, `lateReceiptMs`; receipt callbacks; partner receiver verifies HMAC and dedupes by event id, but does not reject an old timestamp. 14 tests. |
| E2E: moment 6 against the Compose stack | **Done** | `e2e/moment6.test.ts` (3 tests, `E2E=1 npm run test:e2e`): approve with RabbitMQ stopped → `batch.approved` waits unpublished → broker back → published once → 3 `VALID` certificates, visible in verification. |
| web: plain functional SPA | **Done** (no SSE) | React Router pages at http://localhost:8080: login (demo accounts listed, JWT held in memory only), centre batches (create, CSV upload with 422 row/column errors, eligibility with reasons, submit), reviewer queue by deadline, batch view (candidates, rule version, revisions, decision history, approve / send back / reject with reason, state override), state office (rule versions, publish a new one, cancel a certificate by number), public verify with replaced-by link. Live updates by polling the open page every 3 s. API calls go through same-origin nginx paths `/api/{workflow,certificate,verification}/`, so no CORS. |

## Build scope for this submission

The full design is described below. For this submission some parts are simplified so the time goes into the core: correct approvals, exactly-once issuance, reliable delivery and always-on verification. Where this section and the design below differ, this section describes what is actually built.

### Built

- **workflow:** versioned course rules; batch upload with all-or-nothing validation and a row-level error report; eligibility pinned to a rule version; district (two-officer) → quality → state approval chain with send-back, reject and override-with-reason; delegation with time windows; SLA scheduler that reassigns and escalates; append-only audit trail (correction requests are not built yet, see [11](#11-known-limitations)); login issuing **HS256 JWTs signed with a shared secret**.
- **certificate:** idempotent issuance per `(batchId, candidateId)`; unique random numbers; PDF rendering with QR, stored on a **local Docker volume**; cancel; replace on correction; signed download links.
- **notification:** WhatsApp → SMS fallback with provider idempotency keys and late-receipt handling; HMAC-signed partner webhooks with backoff and a parking queue.
- **verification:** status projection; public verify page and QR; partner bulk API (up to 1,000 per request); Redis cache and per-key rate limiting; partner lookup log; projection rebuild.
  - The rebuild pulls certificate's `/internal/events` feed. That call is an **admin operation** started by an operator. It is **not on any request path**: no verify request, page or partner call ever reaches another service.
- **Messaging:** RabbitMQ topic exchange, per-service quorum queues, retry and parking queues, transactional outbox and inbox in every service.
- **Tracing:** a `correlationId` passed in HTTP and AMQP headers and written to every **pino** log line, so one ID follows a batch, certificate, message or event across services.
- **Candidate access:** the WhatsApp/SMS message carries the certificate number and the public verify link. Signed, expiring PDF download links exist (`GET /certificates/:id/download`), but are not yet put in the message (see [11](#11-known-limitations)).
- **web:** plain React SPA. Live updates poll the open page every 3 s; SSE is planned (see [11](#11-known-limitations)).
- **mocks:** WhatsApp, SMS and partner portal stand-ins with fault injection.
- **Ops:** Docker Compose single-command start, demo data, and automated tests for the moments and non-negotiables.

### Designed, not built yet

| Design | Built instead | Status |
|---|---|---|
| MinIO / S3 object storage for PDFs | Local Docker volume owned by the certificate service | **Next step** |
| OpenTelemetry collector + Jaeger traces | `correlationId` in pino logs | **Next step** |
| RS256 JWTs + JWKS verified offline by each service | HS256 JWTs with one shared secret | **Next step** |
| Candidate one-time code (OTP) by SMS on top of the signed link | Signed link only | **Next step** |
| Circuit breakers on provider and partner calls (3.2) | Per-call timeouts, DB-scheduled retries with backoff, dead-letter | **Next step** |
| Live updates over SSE (FR-27) | The SPA polls the open page every 3 s | **Next step** |

---

## Contents

1. [Requirements note](#1-requirements-note)
   - [1.1 Actors](#11-actors)
   - [1.2 Functional requirements](#12-functional-requirements)
   - [1.3 Non-negotiables](#13-non-negotiables)
2. [Assumptions](#2-assumptions)
3. [Architecture](#3-architecture)
   - [3.1 Architecture diagram](#31-architecture-diagram)
   - [3.2 Service boundaries](#32-service-boundaries)
   - [3.3 Messaging: RabbitMQ with transactional outbox and inbox](#33-messaging-rabbitmq-with-transactional-outbox-and-inbox)
   - [3.4 Event catalogue](#34-event-catalogue)
   - [3.5 How the moments that must work are met](#35-how-the-moments-that-must-work-are-met)
4. [Build order and why](#4-build-order-and-why)
5. [Key technical decisions](#5-key-technical-decisions)
6. [Local setup](#6-local-setup)
7. [Deployment](#7-deployment)
8. [API](#8-api)
   - [8.1 OpenAPI specification](#81-openapi-specification)
   - [8.2 Webhook signature guide](#82-webhook-signature-guide)
9. [Test plan](#9-test-plan)
10. [AI usage](#10-ai-usage)
11. [Known limitations](#11-known-limitations)

---

## 1. Requirements note

### 1.1 Actors

| Actor | What they want | How they get in | What they can do | What they must never see or do |
|---|---|---|---|---|
| **Training centre** (centre staff) | Qualifying candidates certified quickly | Login (JWT), scoped to their own centre | Create batches, upload candidates, see eligibility and why, submit, track status, fix and resubmit returned batches | See other centres' batches; approve anything |
| **District officer** | Clear the queue of batches from their district | Login, scoped to one district | See their queue, review, approve, reject, or send back with a reason; hand their queue to a colleague for a fixed period | Act on another district's batch; act on a batch twice; act through a hand-over that has ended |
| **Quality team** | A closer look at large batches | Login, state-wide quality role | Review large batches after the district stage: pass to the state office or send back with a reason | Give the final approval |
| **State office** | Fair rules, a final say, and control when things go wrong | Login, state-wide admin role | Create and version course rules; give final approval; override eligibility with a reason; see stuck work; cancel certificates; approve or reject corrections; issue and revoke partner API keys | Edit history: past decisions and old rule versions cannot be changed |
| **Candidate** | Their certificate on their phone, with correct details | No account. A signed link in the WhatsApp/SMS message, plus a one-time code sent to their registered phone | Receive, download, and ask for a correction to their details | See anyone else's certificate or details |
| **Employer / public** | To know if the certificate in front of them is real | Anonymous. They never log in | Check by certificate number or by scanning the QR code | Search by name or phone; see contact details, marks or attendance |
| **Partner job portal** | Bulk checks, and to be told when a checked certificate changes | API key issued by the state office | Verify up to 1,000 numbers per request within a fair-use limit; receive signed webhooks when a certificate they checked is cancelled or replaced | Go past their limit at others' expense; get data on certificates they have not asked about |
| **System actors** (scheduler, workers) | Move work forward without people chasing it | Service identity | Reassign or escalate overdue tasks, generate PDFs, retry deliveries | Make a human decision (approve, reject, override) |

### 1.2 Functional requirements

**Course rules (state office)**

- **FR-01** The state office defines each course's qualifying rules as data: minimum attendance %, minimum theory marks, and an optional practical with its own minimum. No code change or deploy is needed.
- **FR-02** Every change to a rule creates a new immutable version (`course, version, definition, author, reason, created_at`). Old versions are never edited.
- **FR-03** Every eligibility decision records the rule version it was judged by.

**Batches (training centre)**

- **FR-04** A centre creates a batch for one course and uploads candidates (name, candidate ID, phone, attendance, marks, practical result) from a CSV or XLSX file in the format it already keeps.
- **FR-05** Uploads are validated as a whole. If any row is invalid, nothing is saved and the centre gets a report of every error by row and column.
- **FR-06** The system works out eligibility per candidate against the pinned rule version and shows the reason for each fail (for example "attendance 68% < 75%").
- **FR-07** The centre submits the batch for approval and sees its current stage, who holds it, and its full history, live.
- **FR-08** A returned batch can be fixed (rows edited or re-uploaded) and resubmitted. Each submission is kept as a revision.

**Approvals (officers, quality team, state office)**

- **FR-09** Batches move through `DRAFT → SUBMITTED → DISTRICT_REVIEW → [QUALITY_REVIEW] → STATE_REVIEW → APPROVED`, or to `RETURNED` / `REJECTED`. Quality review applies only to large batches.
- **FR-10** A district approval needs agreement from at least two distinct officers of that district.
- **FR-11** Every reviewer sees a queue of what is waiting for them, ordered by deadline.
- **FR-12** Every reject or send-back carries a mandatory reason.
- **FR-13** An officer can delegate their queue to a colleague in the same district for a fixed time window. The delegation ends on its own at the end of that window and can be revoked early.
- **FR-14** Every pending task has a deadline (SLA). When a task is overdue, the system moves it to an available colleague, or escalates it to someone senior if there is none, with no human chasing.
- **FR-15** The state office gives the final approval and may override eligibility for a single candidate, with a mandatory reason.
- **FR-16** The state office has a "stuck work" view: overdue tasks, batches stuck in issuance, failed deliveries, failed webhooks, and messages parked in dead-letter queues.

**Certificates**

- **FR-17** After final approval, the system issues exactly one certificate per qualifying candidate. Each certificate has a unique, non-guessable number, a PDF, and a QR code that links to the verification page.
- **FR-18** The state office can cancel a certificate with a reason.
- **FR-19** A candidate can request a correction to their details (name spelling, for example) with an optional supporting note. When the state office approves it, a new certificate is issued and the old one is marked `REPLACED` and points to the new one. When the state office rejects it, the candidate is told why.

**Delivery**

- **FR-20** Each issued certificate is sent to the candidate on WhatsApp. If WhatsApp fails after retries, or no delivery receipt arrives in time, it is sent by SMS instead.
- **FR-21** The candidate can download their PDF through a signed, short-lived link.

**Verification**

- **FR-22** Anyone can verify a certificate without logging in, by number or by QR scan. The answer is `VALID`, `CANCELLED`, `REPLACED` (with a link to the replacement), or `NOT_FOUND`, plus minimal holder details.
- **FR-23** Partner portals can verify up to 1,000 certificate numbers in one API request and get one result per number.
- **FR-24** Partner traffic is rate-limited per API key. Clients over their limit get `429` with `Retry-After`.
- **FR-25** A partner gets an HMAC-signed webhook when a certificate it checked is cancelled or replaced. Delivery is retried until the partner comes back, for at least 24 hours.
- **FR-26** The state office can issue, rotate and revoke partner API keys and webhook secrets.

**Cross-cutting**

- **FR-27** Signed-in users see status changes live, without refreshing.
- **FR-28** Every decision (who, when, what, why, which rule version) is kept in an append-only audit trail that the state office can view per batch and per certificate.
- **FR-29** The verification data can be rebuilt from the event log and gives the same answers as before.
- **FR-30** Any batch, certificate, message or event can be traced end to end across services by one correlation ID.

### 1.3 Non-negotiables

These are invariants. Each one has at least one automated test, and each is enforced at the lowest layer that can enforce it (database constraint before application check).

| ID | Must never happen | Enforced by |
|---|---|---|
| **NN-01** | Someone acting at a step that is not theirs, or as someone else, including through a hand-over that has ended | The actor comes from the verified JWT only, never from the request body. The role, district and stage are checked on the server at decision time, and the delegation window is checked against the database clock inside the same transaction as the decision. |
| **NN-02** | A candidate holding two valid certificates for the same course | Partial unique index on `(candidate_id, course_id) WHERE status = 'VALID'` in the certificate database |
| **NN-03** | Two certificates sharing a number | Unique constraint on `certificate_number` |
| **NN-04** | A candidate who fails the course rules getting a certificate without a recorded override and reason | Issuance requires `eligible = true` OR an `override` row (actor, reason) carried in `batch.approved` |
| **NN-05** | A cancelled or replaced certificate showing as genuine anywhere: page, API, QR, cache | Explicit cache invalidation on status events, short cache TTL as a backstop, and status always read from the verification projection, never from the PDF or the QR |
| **NN-06** | An event lost, or acted on twice, because a service restarted at the wrong moment | Transactional outbox (no loss), inbox dedupe in the same transaction as the side effect (no double action), and manual acks after commit |
| **NN-07** | A stranger getting someone else's certificate or personal details, including through the API | Verification returns minimal fields only; certificate numbers are random, not sequential; no search by name or phone; per-IP and per-key rate limits; PDFs only through signed, expiring links |
| **NN-08** | A decision that cannot be traced to who made it, when, and under which rule | Append-only `decisions` / audit tables enforced by `BEFORE UPDATE OR DELETE` and `BEFORE TRUNCATE` triggers (each service's role owns its tables, so revoking grants alone would not stop it); every decision event carries `actorId`, `onBehalfOf`, `ruleVersion` and `reason` |
| **NN-09** | A batch moving forward twice on concurrent approvals | Unique `(batch_id, stage, officer_id)` on approvals, plus a conditional state transition (`UPDATE … WHERE state = X AND version = n`) |
| **NN-10** | Verification going down because another service is down | Verification has its own database, cache and process, and no synchronous calls to other services on the read path |
| **NN-11** | An unverifiable webhook | HMAC-SHA256 over `timestamp.body` with a per-partner secret, a timestamp header, and an event ID so the partner can dedupe |
| **NN-12** | Course rules hard-coded, or changed without a version | Rules held only as versioned rows; no rule constants in code |

---

## 2. Assumptions

These are the decisions made where the brief is silent or ambiguous. Each one is a default that can be configured or revisited.

| ID | Where the brief is unclear | Assumption |
|---|---|---|
| **A-01** | Which rule version applies to an in-flight batch | The rule version is **pinned when the batch is submitted**. A batch returned and resubmitted is re-evaluated against the rule version current at resubmission, and both revisions are kept. Batches already decided never change. |
| **A-02** | "Big batches need extra scrutiny" | "Big" means **more than 50 candidates** (a configurable threshold per course). Big batches go through `QUALITY_REVIEW` between the district and state stages. The 75-candidate batch in the brief qualifies. |
| **A-03** | "A district decision needs more than one officer" | **Approve** needs 2 distinct officers (configurable per district, minimum 2). **Reject**, which is final, also needs 2. **Send back** is non-final and fixable, so one officer can do it. The first send-back wins and cancels pending approvals for that revision. |
| **A-04** | Who the "someone senior" is for escalation | Each district has a designated senior officer. If they are absent or also overdue, the state office queue gets it. |
| **A-05** | SLA lengths | District review: 48h. Quality review: 48h. State review: 24h. Correction review: 72h. At 75% of the SLA, the task is reassigned to the least-loaded available officer in the district; when the deadline passes, it is escalated. All values live in config. |
| **A-06** | Delegation rules | A delegation goes only to an active officer **in the same district with the same role**, for a set `[from, to)` window. There are no chains: a delegate cannot delegate onward. Work that has been delegated still counts as the original officer's for the two-officer rule, so an officer and their delegate cannot both approve the same batch as two different people. |
| **A-07** | Can one person act at two stages? | No. An officer who approved at district level cannot act on the same batch at quality or state level. Centre staff can never approve. |
| **A-08** | How candidates are identified | Each candidate has a stable candidate ID (the mission's registration number) given by the centre. "Same candidate" means the same candidate ID. The phone number is contact data, not identity. |
| **A-09** | How candidates authenticate (they have no account) | The delivery message contains a signed link (HMAC, 30-day expiry), scoped to that one certificate. For this submission the signed link alone allows downloading the PDF and requesting a correction. **Next step:** also require a 6-digit one-time code sent by SMS to the registered phone. |
| **A-10** | What a correction can change | Only holder details that do not affect eligibility: name spelling, date of birth, father's or guardian's name. Changes to marks or attendance are out of scope; they go back through the centre as a new batch revision. |
| **A-11** | Correction outcome | The new certificate gets a **new number**. The old certificate shows `REPLACED → <new number>` forever. The replacement is valid immediately, and both events are kept. |
| **A-12** | "Exactly one certificate on their phone" when both channels are unreliable | "Exactly one certificate" means one certificate (one number, one PDF), not one message. The system never sends twice on the same channel; every attempt carries a provider idempotency key. If a late WhatsApp receipt arrives after the SMS fallback went out, the candidate may get the same certificate on both channels. That is accepted and recorded. |
| **A-13** | WhatsApp → SMS fallback timing | WhatsApp gets 3 attempts with backoff (about 10 minutes total), or is abandoned when no delivery receipt arrives within 15 minutes. Then SMS gets 5 attempts over about 1 hour. After that, the delivery shows as `FAILED` in the stuck-work view, and the state office can retry it. |
| **A-14** | What the public sees on verification | Status, certificate number, holder name, course, centre, and issue date. The holder name is shown in full, because an employer has to match it against the person in front of them. Phone, date of birth, marks and attendance are never shown. |
| **A-15** | Partner fair-use limits | Per key: **60 requests/min and 20,000 lookups/min** (token bucket counted by lookups, not requests), at most 1,000 numbers per request, and at most 4 concurrent requests. Limits are configurable per partner. |
| **A-16** | "Every portal that checked it" | Verification records each `(partner_id, certificate_number)` pair a partner has verified. Only those partners are notified. Partners do not subscribe to certificates they have not checked. |
| **A-17** | Webhook retry window | Exponential backoff with jitter for up to **72 hours** (the brief says an hour; the deployment plan says a day). After that, the webhook is dead-lettered and shown to the state office. Partners can also catch up through a `GET /partner/changes?since=` endpoint. |
| **A-18** | Cancellation finality | A cancellation is final. A wrongly cancelled certificate is fixed by issuing a new certificate through a correction, never by un-cancelling. |
| **A-19** | Verification freshness | Status changes reach verification within seconds. The target is under 60 seconds end to end at p99, which covers "an employer checking it a minute later". The cache TTL of 30s is a backstop for explicit invalidation. |
| **A-20** | Who issues user identities | User accounts, roles, districts and delegations live in the **workflow** service, which issues short-lived HS256 JWTs (15 minutes) signed with one secret shared by all services through environment config. Every service verifies tokens locally with that secret, so a workflow outage does not stop other services from checking existing sessions. Login is unavailable during that outage, which is acceptable because verification needs no login. The trade-off is that any service holding the secret could also mint tokens. **Next step:** RS256 with a JWKS endpoint, so only workflow can sign and the other services only verify. |
| **A-21** | Where the public verification page lives | Verification serves its own minimal server-rendered page at `/verify/:number`, so QR scans keep working even when the `web` SPA is down. |
| **A-22** | Spreadsheet format | CSV and XLSX with a published column template. Up to 500 rows per file. Re-uploading the same file to the same draft is idempotent (keyed by content hash). |
| **A-23** | Live updates for public users | Only signed-in users get live updates (SSE). Public and partner verification is request and response. |
| **A-24** | Data stores locally | One PostgreSQL container with **one database and one DB user per service**. A service cannot read another's database. In production these can be separate instances. Certificate PDFs are stored on a local Docker volume (`pdf-data`) mounted only into the certificate service and served only through signed download links. **Next step:** S3-compatible object storage (MinIO locally, S3 in production). |
| **A-25** | Languages | Certificates and messages are in English for this version. The template engine allows adding regional languages later. |

---

## 3. Architecture

### 3.1 Architecture diagram

```mermaid
flowchart LR
    %% ---------- Actors ----------
    subgraph actors["Actors"]
        direction TB
        CEN["Training centre"]
        OFF["District officer /<br/>Quality team"]
        STO["State office"]
        CAN["Candidate"]
        PUB["Employer / public"]
        PRT["Partner job portal"]
    end

    %% ---------- Edge ----------
    WEB["<b>web</b><br/>React + Vite SPA<br/>+ SSE realtime gateway"]

    %% ---------- Core services ----------
    subgraph core["Core services (Node.js · Express · TypeScript)"]
        direction TB
        WF["<b>workflow</b><br/>identity · rules · batches<br/>approvals · SLA scheduler<br/>corrections · audit"]
        CERT["<b>certificate</b><br/>numbering · lifecycle<br/>PDF workers · downloads"]
        NOTIF["<b>notification</b><br/>WhatsApp/SMS delivery<br/>partner webhooks"]
        VER["<b>verification</b><br/>public verify page · QR<br/>partner bulk API · projection"]
    end

    %% ---------- Broker ----------
    MQ{{"<b>RabbitMQ</b><br/>topic exchange: skillpass.events<br/>quorum queues · DLX · retry queues"}}

    %% ---------- Data stores ----------
    subgraph data["Data (each service owns its own)"]
        direction TB
        WFDB[("workflow_db<br/>+ outbox / inbox")]
        CERTDB[("certificate_db<br/>+ outbox / inbox")]
        NOTDB[("notification_db<br/>+ outbox / inbox")]
        VERDB[("verification_db<br/>+ outbox / inbox")]
        REDIS[("Redis<br/>verify cache · rate limits")]
        OBJ[("pdf-data<br/>local Docker volume<br/>certificate PDFs")]
    end

    %% ---------- Mocks ----------
    subgraph mocks["<b>mocks</b> (fault-injectable stand-ins)"]
        direction TB
        WA["WhatsApp mock"]
        SMS["SMS mock"]
        PPM["Partner portal mock<br/>(webhook receiver)"]
    end

    LOGS["pino JSON logs<br/>correlationId on every line"]

    %% ---------- Sync (HTTP) ----------
    CEN & OFF & STO & CAN --> WEB
    WEB -- "REST + JWT" --> WF
    WEB -- "REST + JWT / signed link" --> CERT
    WEB -- "REST + JWT (admin)" --> VER
    WEB -- "REST + JWT (admin)" --> NOTIF
    PUB -- "HTTPS /verify/:number · QR" --> VER
    PRT -- "HTTPS + API key<br/>POST /partner/v1/verify" --> VER

    %% ---------- Data ownership ----------
    WF --- WFDB
    CERT --- CERTDB
    CERT --- OBJ
    NOTIF --- NOTDB
    VER --- VERDB
    VER --- REDIS

    %% ---------- Async (events) ----------
    WF -. "outbox relay" .-> MQ
    CERT -. "outbox relay" .-> MQ
    NOTIF -. "outbox relay" .-> MQ
    VER -. "outbox relay" .-> MQ
    MQ -. "batch.approved · correction.approved" .-> CERT
    MQ -. "certificate.* · partner.webhook.requested" .-> NOTIF
    MQ -. "certificate.*" .-> VER
    MQ -. "batch.issuance_completed · certificate.issuance_failed" .-> WF
    MQ -. "all events (live updates)" .-> WEB

    %% ---------- Outbound to providers ----------
    NOTIF -- "send (idempotency key)" --> WA
    NOTIF -- "send (idempotency key)" --> SMS
    NOTIF -- "HMAC-signed webhook" --> PPM
    WA -. "late delivery receipts" .-> NOTIF
    SMS -. "late delivery receipts" .-> NOTIF

    %% ---------- Observability ----------
    WF & CERT & NOTIF & VER & WEB -. "structured logs" .-> LOGS
```

Solid arrows are synchronous HTTP. Dotted arrows are asynchronous: events through RabbitMQ, or callbacks. No service calls another service's API to finish a user's request; everything between services goes through events.

### 3.2 Service boundaries

| Service | Owns (source of truth) | Why this boundary | Must keep working when… |
|---|---|---|---|
| **workflow** | Users, roles, districts, delegations; course rules and versions; batches, candidates and eligibility results; approvals and decisions; SLA tasks; correction requests; audit trail | Every *human decision* and the rules they are judged by belong in one consistency boundary. The two-officer rule, delegation validity and rule pinning all need single-transaction checks. | — (it is the service that is allowed to go down; see Moment 6) |
| **certificate** | Certificate numbers, certificate lifecycle (`PENDING → VALID → CANCELLED / REPLACED`), PDF files, download links | The invariants "one valid certificate per candidate per course" and "unique numbers" need one owner with database constraints. PDF generation is heavy, bursty work that must scale separately from approvals. | workflow is down: it already holds everything it needs from `batch.approved` |
| **notification** | Delivery attempts per certificate and channel, provider receipts, partner webhook endpoints and signing secrets, webhook attempts | All *unreliable outbound I/O* sits behind one wall, with circuit breakers, backoff and provider idempotency. A flapping provider cannot hold threads or connections in any other service. | WhatsApp, SMS or a partner endpoint is down |
| **verification** | Read-optimised projection of certificate status, partner API keys and quotas, the partner lookup log ("who checked what") | This is the most critical read path (2M lookups a day, results-day bursts). It is isolated so it depends on nothing at read time but its own database and Redis, and it can be rebuilt from the certificate event log. | Everything else is down |
| **web** | Nothing persistent | Serves the SPA. Its SSE gateway consumes events from its own non-durable queue and pushes them to signed-in users. Clients refetch on reconnect, so it needs no inbox. | — |
| **mocks** | Fake provider state, plus a fault-injection config: failure rate, latency, timeouts, late receipts, offline switch | Lets tests and demos switch on outages ("WhatsApp offline", "partner down for an hour") through an admin endpoint | — |

**Cross-service data flow is event-carried state transfer.** `batch.approved` carries every qualifying candidate's details, pinned rule version and overrides. `certificate.*` events carry the certificate's full current state plus `aggregateVersion`. Consumers never call back to the producer for data, so a producer outage cannot block a consumer.

### 3.3 Messaging: RabbitMQ with transactional outbox and inbox

**Why RabbitMQ**

- The work is mostly *task distribution* (render 60k PDFs, send 60k messages, deliver webhooks) to competing consumers with manual acks. That is RabbitMQ's natural model.
- Dead-letter exchanges and per-queue TTLs give delayed retries and parking queues without extra infrastructure.
- Quorum queues give replicated, durable queues, and publisher confirms tell the relay when a message is safely stored.
- Peak load (about 60k issuances and 60k messages in an hour, roughly 35 msg/s plus fan-out) is far below what one node can handle. Kafka's partition management would add operating cost without benefit.
- **The trade-off:** RabbitMQ does not keep a replayable log. That gap is closed by keeping every service's **outbox table permanently as its event log**. That table is the "record of what happened" used for audit and for rebuilds (Moment 11).

**Topology**

- One durable topic exchange, `skillpass.events`, with routing key = event type (for example `certificate.revoked`).
- One quorum queue per consumer service, bound to the event types it needs (for example `verification.events` ← `certificate.#`). Several instances of a service share its queue as competing consumers.
- Retry: when a handler fails, the consumer republishes the message to `<svc>.retry.{5s,30s,5m}` with an incremented `x-attempt` header, then acks the original. The retry queues are TTL queues that dead-letter back to the main queue. After the last tier, or straight away for a message that fails schema validation, it moves to `<svc>.parking` with an `x-parked-reason` header, which raises an alert and shows in the stuck-work view.
- Internal work queues (not domain events), for example `certificate.render`, `notification.send.whatsapp`, `notification.send.sms` and `notification.webhook`, are also fed by the outbox, so a work item is never created without its state change.
- Long-horizon retries (WhatsApp/SMS/webhooks) are scheduled as rows in notification_db and claimed with SKIP LOCKED + lease; RabbitMQ TTL queues are only for short handler retries.
- WORK_QUEUES.notification is unused by design.

**Event envelope**

```text
eventId          UUID, globally unique (inbox dedupe key)
type             e.g. "certificate.revoked"
schemaVersion    integer, additive changes only within a version
aggregateType    e.g. "certificate"
aggregateId      e.g. certificate UUID
aggregateVersion monotonically increasing per aggregate (ordering)
occurredAt       producer timestamp (UTC)
correlationId    one ID per business flow (batch → certificates → messages)
causationId      eventId of the event that caused this one
traceparent      W3C trace context, carried as an AMQP header
actor            { id, role, onBehalfOf? } for human-initiated events
payload          event-specific, full state where noted
```

**Transactional outbox (producer side): no event is ever lost**

1. The state change and the `outbox` row are written in **one database transaction**. Either both happen or neither does.
2. An outbox relay in each service claims unpublished rows (`FOR UPDATE SKIP LOCKED`, so many relay instances are safe), publishes them with **publisher confirms**, then sets `published_at`.
3. If the relay crashes after publishing but before marking the row, the event is published again. That is safe because consumers dedupe. Delivery is **at least once**, and the inbox makes it effectively once.

**Transactional inbox (consumer side): no event is acted on twice**

1. The consumer receives the message with a manual ack and prefetch set to N.
2. In **one transaction** it inserts `inbox(consumer, event_id)` (primary key), applies the side effect, and writes any resulting outbox rows. If the insert conflicts, the event is a duplicate and is skipped.
3. It commits, **then** acks. A crash before commit means redelivery with nothing applied. A crash after commit but before ack means redelivery that is deduped by the inbox.

**Out-of-order and late events**

- Status projections (verification, web) store `last_aggregate_version` per aggregate and apply an event only if its version is higher. Because certificate events carry the full current state, a skipped intermediate event never leaves the projection wrong.
- Command-like consumers (certificate on `batch.approved`) are idempotent by business key: `(batch_id, candidate_id)` for issuance and `(correction_id)` for corrections.

```mermaid
sequenceDiagram
    autonumber
    participant O as Officer (web)
    participant WF as workflow
    participant WDB as workflow_db
    participant R as Outbox relay
    participant MQ as RabbitMQ
    participant C as certificate
    participant CDB as certificate_db

    O->>WF: POST /batches/:id/decision (approve)
    WF->>WDB: BEGIN · conditional state update · insert decision · insert outbox(batch.approved) · COMMIT
    WF-->>O: 202 Accepted (returns at once, issuance is async)
    R->>WDB: claim unpublished rows (SKIP LOCKED)
    R->>MQ: publish batch.approved (confirm)
    R->>WDB: mark published_at
    MQ->>C: deliver batch.approved
    C->>CDB: BEGIN · insert inbox(eventId) · create PENDING certificates · outbox(render jobs) · COMMIT
    C-->>MQ: ack
    Note over C,CDB: A crash at any step causes redelivery or republish,<br/>and the inbox and unique keys absorb the duplicate.
```

### 3.4 Event catalogue

Routing key = event type. All events use the envelope above. "Full state" means the payload carries the aggregate's complete current state, so consumers can apply it on its own.

| Event | Producer | Consumers | Emitted when | Key payload fields | Idempotency / ordering key |
|---|---|---|---|---|---|
| `rule.version_published` | workflow | web | The state office publishes a new rule version | `courseId`, `version`, `definition`, `reason`, `actor` | `(courseId, version)` |
| `batch.submitted` | workflow | web | A centre submits or resubmits a batch | `batchId`, `revision`, `centreId`, `districtId`, `courseId`, `ruleVersion`, `candidateCount`, `eligibleCount` | `(batchId, revision)` |
| `batch.stage_changed` | workflow | web | A batch moves stage (district → quality → state) | `batchId`, `revision`, `fromStage`, `toStage`, `decisions[]` | `aggregateVersion` |
| `batch.returned` | workflow | web | A reviewer sends a batch back | `batchId`, `revision`, `stage`, `reason`, `actor` | `aggregateVersion` |
| `batch.rejected` | workflow | web | A batch is rejected (final) | `batchId`, `revision`, `stage`, `reason`, `actors[]` | `aggregateVersion` |
| `batch.approved` | workflow | **certificate**, web | The state office gives final approval | `batchId`, `revision`, `courseId`, `ruleVersion`, `centreId`, `candidates[] {candidateId, name, dob, phone, result, override?{actor, reason}}`, `approvalChain[]` | `(batchId, revision)`, issued once per candidate by `(batchId, candidateId)` |
| `task.assigned` | workflow | web | A review task is created or picked up | `taskId`, `batchId`, `stage`, `assigneeId`, `dueAt` | `taskId` + `aggregateVersion` |
| `task.reassigned` | workflow | web | A delegation takes effect or the SLA scheduler reassigns | `taskId`, `fromId`, `toId`, `cause` (`DELEGATION` / `SLA` / `MANUAL`) | `taskId` + `aggregateVersion` |
| `task.escalated` | workflow | web, notification | A task passes its deadline | `taskId`, `batchId`, `escalatedTo`, `overdueBy` | `taskId` + `aggregateVersion` |
| `delegation.started` / `delegation.ended` | workflow | web | A delegation window opens or closes, or is revoked | `delegationId`, `fromOfficerId`, `toOfficerId`, `validFrom`, `validTo` | `delegationId` + `aggregateVersion` |
| `correction.requested` | workflow | web | A candidate requests a correction | `correctionId`, `certificateId`, `fieldsChanged{}`, `note` | `correctionId` |
| `correction.approved` | workflow | **certificate**, web | The state office approves a correction | `correctionId`, `certificateId`, `newDetails{}`, `actor`, `reason` | `correctionId` |
| `correction.rejected` | workflow | notification, web | The state office rejects a correction | `correctionId`, `certificateId`, `reason`, `actor` | `correctionId` |
| `certificate.issued` | certificate | **verification**, **notification**, web, workflow | A PDF is stored and the certificate becomes `VALID` | Full state: `certificateId`, `number`, `candidateId`, `courseId`, `batchId`, `holderName`, `centreName`, `issuedAt`, `status`, `replacesNumber?`, `pdfKey`, `contact{phone}` (notification only reads this) | `aggregateVersion` (verification keeps the highest) |
| `certificate.revoked` | certificate | **verification**, web | The state office cancels a certificate | Full state + `reason`, `actor`, `revokedAt` | `aggregateVersion` |
| `certificate.replaced` | certificate | **verification**, web | A correction issues a new certificate (in the same transaction as the new `certificate.issued`) | Full state of the old certificate + `replacedByNumber` | `aggregateVersion` |
| `certificate.issuance_failed` | certificate | workflow, web | PDF rendering fails after all retries | `certificateId`, `batchId`, `candidateId`, `error`, `attempts` | `(batchId, candidateId)` |
| `batch.issuance_completed` | certificate | workflow, web | Every qualifying candidate in a batch has a `VALID` certificate | `batchId`, `revision`, `issuedCount` | `(batchId, revision)`, emitted once through a conditional update |
| `partner.webhook.requested` | verification | **notification** | A certificate a partner checked is revoked or replaced | `partnerId`, `certificateNumber`, `newStatus`, `replacedByNumber?`, `sourceEventId` | `(partnerId, sourceEventId)` |
| `partner.key_revoked` | verification | notification, web | The state office revokes a partner's key | `partnerId`, `keyId`, `actor` | `keyId` |
| `notification.delivered` | notification | web, workflow | A delivery receipt confirms the message reached the candidate | `certificateId`, `channel`, `providerMessageId`, `deliveredAt`, `attempts` | `(certificateId, channel)` |
| `notification.channel_failed` | notification | web | WhatsApp has given up and SMS fallback starts | `certificateId`, `channel`, `lastError`, `attempts` | `(certificateId, channel)` |
| `notification.failed` | notification | web, workflow | Both channels have been tried and failed | `certificateId`, `attempts[]` | `certificateId` |
| `webhook.delivered` | notification | web | A partner returns 2xx | `partnerId`, `webhookId`, `attempts` | `webhookId` |
| `webhook.dead_lettered` | notification | web | The retry window has run out | `partnerId`, `webhookId`, `lastError` | `webhookId` |

**Internal work queues** (one service only, also fed by that service's outbox): `certificate.render`, `notification.send.whatsapp`, `notification.send.sms`, `notification.webhook`.

### 3.5 How the moments that must work are met

| # | Moment | Mechanism |
|---|---|---|
| 1 | Spreadsheet with bad rows | The whole file is parsed and validated in memory, then written in **one transaction**, or not at all, with a row and column error report |
| 2 | Pass mark raised | Rules are immutable versions; a batch pins `ruleVersion` at submission; every eligibility row and decision stores that version |
| 3 | Two officers approve at once | Unique `(batch_id, stage, officer_id)` plus a version-checked conditional transition. The second commit either becomes the counted second approval or is a no-op. The outbox row is written only by the transaction that moved the state. |
| 4 | 75 approved, flaky providers | One `PENDING` certificate per `(batchId, candidateId)`, and a delivery state machine with WhatsApp → SMS fallback, provider idempotency keys and late-receipt handling |
| 5 | PDF worker crashes halfway | Render jobs are unacked, so they are redelivered. Already-`VALID` certificates are skipped. PDF object keys are deterministic, so overwriting is safe. A sweeper re-queues stale `PENDING` rows. `batch.issuance_completed` fires once, when the count matches. |
| 6 | workflow down for 10 minutes | Verification has its own database and cache, with nothing synchronous upstream. Approved-but-unpublished events wait in workflow's outbox and go out on restart. |
| 7 | Fake certificate cancelled | `certificate.revoked` → verification updates its projection and evicts the Redis cache (seconds) → `partner.webhook.requested` for each partner that checked it → notification retries a signed webhook for up to 72h |
| 8 | Name correction | `correction.approved` → in one transaction, the new certificate is `VALID` and the old one `REPLACED → new`. Both events go out, and the audit keeps both. |
| 9 | Officer on leave with 10 batches | Delegation reroutes tasks. The SLA scheduler (`SKIP LOCKED` polling of `due_at`) reassigns at 75% of the SLA and escalates when the deadline passes. |
| 10 | 1,000 numbers in one request, abusive portal | One `WHERE number IN (…)` query on a **separate connection pool**, read from Postgres `FOR SHARE` (not from the Redis cache, see [5](#5-key-technical-decisions)), with the partner's lookups recorded in the same transaction. A per-key Redis token bucket counts lookups and requests and caps concurrent requests per key, giving `429` + `Retry-After`; a refused request costs nothing, and other keys and the public page are unaffected. |
| 11 | Verification data lost | Truncate the projection and replay certificate's retained outbox, in order, through a paged `/internal/events?afterSeq=` feed. The projection is deterministic (highest version wins), so it gives identical answers. |

---

## 4. Build order and why

Each step ends with its tests green and is committed on its own. The order follows the direction events flow: nothing downstream can be tested for real until the step upstream of it produces genuine events.

| Step | What | Why in this position | State |
|---|---|---|---|
| 0 | Monorepo, Compose, one database per service, `@skillpass/shared` (outbox, relay, inbox consumer, topology, JWT, validation, correlation logging, event catalogue) | Every service relies on the same reliability machinery. Building it once, with integration tests against real Postgres and RabbitMQ, means no service builds its own half-correct version. | **Done** |
| 1 | **workflow:** login, versioned rules, batches and CSV upload, eligibility, submit and resubmit (revisions), district → quality → state decisions, override, `batch.approved` | Every certificate starts from `batch.approved`. This step holds the most non-negotiables (NN-01, 04, 08, 09, 12) and three of the moments (1, 2, 3), so it carries the most risk and goes first. | **Done** |
| 2 | **certificate:** issuance per `(batchId, candidateId)`, random numbers, render queue, PDF + QR, `certificate.issued`, `batch.issuance_completed` | Consumes step 1's real events. NN-02, NN-03 and moment 5 live here. | **Done** (with step 5's cancel and replace) |
| 3 | **verification:** projection, public page, partner bulk API, Redis cache, rate limits | This is the read path that must always work (NN-05, NN-10). It is built before notification so issued certificates can be checked as soon as they exist. | **Done** |
| 4 | **notification + mocks:** WhatsApp → SMS fallback, receipts, signed partner webhooks, fault injection | Unreliable outbound I/O. It needs real `certificate.*` and `partner.webhook.requested` events, and mocks that fail on demand. | **Done** (no circuit breakers; signed link not in the message) |
| 5 | Cancel, corrections (replace), delegation, SLA scheduler, stuck-work view | These are lifecycle changes layered on flows that already work end to end (moments 7, 8, 9). | **Partly done:** cancel, replace on `correction.approved`, delegation and SLA scheduler are built; workflow's correction requests and the full stuck-work view are not |
| 6 | **web:** SPA screens per actor and live updates over SSE | The UI goes last so it is built against APIs that are already stable. Until then every flow can be driven with `curl` and tests. | **Done** without SSE (polls every 3 s) |
| 7 | Projection rebuild, end-to-end fault drills, docs pass | These prove moments 6 and 11 on the finished system. | **Partly done:** rebuild built and tested against a stub feed; moment 6 E2E automated; rebuild against the real feed and container-stop drills are manual |

## 5. Key technical decisions

| Decision | Chosen | Why | Trade-off accepted |
|---|---|---|---|
| Language and runtime | TypeScript (strict, `noUncheckedIndexedAccess`) on Node 22, Express 5 | One language across services, SPA and shared types. Event payload types come from the same Zod schemas that validate them. | Not the fastest runtime for PDF rendering; render workers scale out instead. |
| Repository | npm workspaces monorepo: `packages/shared`, `services/*`, `web` | Shared messaging code and the event catalogue change in one commit with their consumers. | Services are versioned together; independent release trains would need package publishing. |
| Data access | Drizzle ORM over `pg`, migrations generated by drizzle-kit, plus hand-written SQL for triggers | Typed queries, while plain SQL stays available for `FOR UPDATE SKIP LOCKED`, partial indexes and triggers. | Two sources of migrations (generated and hand-written) must be kept in order. |
| Invariants | **Database first:** unique keys, partial unique indexes, CHECKs and append-only triggers; application checks on top | A constraint holds under concurrency, retries and bugs. An `if` in code does not. | Some error messages come from Postgres and are mapped to HTTP errors. |
| Append-only history | `BEFORE UPDATE/DELETE/TRUNCATE` triggers on outbox, decisions, rule versions, revisions and overrides | Each service's role owns its tables, so revoking grants would not stop it. A trigger stops everyone, including migrations by mistake. | Tests cannot truncate these tables; each test file gets a fresh database (see [9](#9-test-plan)). |
| Broker | RabbitMQ, one topic exchange, quorum queues, TTL retry tiers, parking queue | Work distribution with manual acks fits the load (see 3.3). | No replayable log. The retained outbox fills that role. |
| Delivery guarantee | Transactional outbox + transactional inbox; ack after commit | At-least-once transport, effectively-once effects, with no distributed transactions. | Outbox and inbox tables grow; see [11](#11-known-limitations). |
| Concurrent approvals | `SELECT … FOR UPDATE` on the batch row, a decision insert guarded by `UNIQUE (revision_id, actor_id)`, then a version-checked `UPDATE … WHERE stage = $s AND version = $n`; the event is enqueued only when that update changes a row | Under READ COMMITTED, two concurrent approvals that do not lock would each count only their own vote, and the batch would never advance. The row lock serialises the vote count; the version check is a second guard. | Decisions on the same batch queue behind each other. That is fine at this scale. |
| Rule pinning | Rule version pinned at submission; candidates and eligibility frozen into an immutable revision | Moment 2: a decided batch can never be re-judged by a newer rule. | Resubmission re-evaluates against the current rule (A-01), which may surprise a centre; the revision history shows why. |
| Upload validation | Whole file parsed and validated in memory, then written in one transaction; 422 with `{row, column, message}` for every error | Moment 1: all or nothing, and one complete report instead of fix-one-error-at-a-time. | Files are capped at 500 rows (A-22) so this stays in memory. |
| Identity | HS256 JWT signed by workflow and verified locally by every service | Verification of existing sessions survives a workflow outage, with no extra infrastructure. | Any service holding the secret could mint tokens. RS256 + JWKS is the next step. |
| Actor identity | Actor always taken from the verified token; request bodies never carry actor, role or scope | NN-01: you cannot act as someone else by editing a request. | — |
| Validation | Zod on every HTTP input, every event (envelope + payload) and the environment config | One schema per boundary. Bad events go straight to parking instead of retrying forever. | — |
| Tracing | `correlationId` in HTTP and AMQP headers, carried by `AsyncLocalStorage` into every pino log line | One ID follows a batch across services with plain log search. | No timing spans yet; OpenTelemetry is the next step. |
| Cross-service data | Event-carried state transfer; no synchronous calls between services on any request path | A producer outage cannot block a consumer (NN-10, moment 6). | Payloads are larger. `batch.approved` carries every candidate. |
| Verification read path | Its own database, Redis cache with explicit invalidation plus a 30 s TTL, and its own server-rendered page | Must keep working when everything else is down, and QR scans must not depend on the SPA. | Up to the TTL of staleness if an invalidation is lost (backstop only). |
| Cache invalidation | Status events **write the new state through** to Redis with a version compare-and-set (Lua) instead of deleting the key; readers fill the cache with the same script | A plain `DEL` leaves a race: a reader loads VALID from Postgres, the revoke commits and deletes the key, then the reader writes VALID back for 30 s. With the version check, an older write is refused (NN-05). | The cache is written just before the projection commits; if the commit fails the event is redelivered and re-applied. |
| Partner bulk path reads Postgres, not the cache | One transaction: `SELECT … FOR SHARE` on the requested rows, then insert `(partner_id, number)` into the lookup log, then commit. The public page keeps the cache. | **The revoke/webhook race.** If a partner read VALID from the cache while a revoke was being applied, the revoke handler could query the lookup log before the partner's lookup row committed: the partner would have seen VALID and never get the webhook (A-16). With `FOR SHARE`, the handler's `UPDATE` waits for the partner's transaction and then sees its lookup row, or runs first and the partner reads CANCELLED. A test holds a lookup open and proves the revoke waits and still notifies. | Partner lookups always hit Postgres (on their own pool); a revoke on a row being read waits for that read to commit, which takes milliseconds. |
| Rate limits when Redis is down | Fall back to a per-process token bucket | Neither fails open (abuse reaches Postgres) nor rejects every caller (NN-10). | Limits are per instance, not global, until Redis returns. |

## 6. Local setup

### SETUP: fresh clone to a running system

```sh
git clone https://github.com/rahul-misala/SkillPass.git && cd SkillPass
docker compose up -d --build          # Postgres, RabbitMQ, Redis, all services, demo data
docker compose ps                     # wait until every service shows "healthy"
```

1. **Log in** with a demo account (password `demo1234`), for example `state@skillpass.demo`: `curl -X POST localhost:4001/auth/login -H 'content-type: application/json' -d '{"email":"state@skillpass.demo","password":"demo1234"}'`. All accounts are listed under [Demo accounts](#demo-accounts).
2. **Run the tests:** `npm ci && npm run build -w @skillpass/shared && npm test`. For the integration suites, see [Run the tests](#run-the-tests).
3. **Use the UI** at http://localhost:8080 (demo accounts are listed on the login page), or **run the scripted demo** on Windows: `powershell -ExecutionPolicy Bypass -File scripts/demo.ps1`. It drives the real stack over HTTP with `[OK]`/`[FAIL]` per step: a 75-row batch through approvals, issuance, WhatsApp failing then SMS, public and partner verify, a cancel with its signed partner webhook, workflow and certificate stopped while verification answers, and a projection rebuild. It takes about 12 minutes because it waits for the WhatsApp → SMS fallback (A-13). It reads the seeded course ID and delivery attempts from Postgres, and its moment 11 step truncates verification's projection on purpose. Sample upload file: `scripts/demo-batch.csv`.
4. **Stop one service and watch the rest cope:** `docker compose stop workflow`. Verification, downloads and deliveries keep working, and approvals made before the stop are published when you `docker compose start workflow` (moment 6). WhatsApp or SMS outages are switched on through the mocks, see [Fault injection](#fault-injection).
5. **Stop everything:** `docker compose down` (add `-v` to wipe the data).

### Prerequisites

- Docker Desktop (or Docker Engine) with Compose v2
- Node.js 22 or newer and npm, only needed to run tests or services outside Docker
- Free ports: 4001–4005, 5432, 5672, 6379, 8080, 15672

### Start everything

```sh
cp .env.example .env        # optional: compose has working defaults
docker compose up -d --build
docker compose ps           # every service should show "healthy"
```

On first start Postgres runs `infra/postgres/init/01-databases.sh`, which creates one database and one login role per service. Each service runs its migrations and its idempotent seed on startup.

| Component | URL | Notes |
|---|---|---|
| web | http://localhost:8080 | SPA |
| workflow | http://localhost:4001/health | identity, rules, batches, approvals |
| certificate | http://localhost:4002/health | |
| notification | http://localhost:4003/health | |
| verification | http://localhost:4004/health | public page `/verify/:number`, JSON `/api/verify/:number`, partner `POST /partner/v1/verify` (demo key `sp_demo_partner_key_0123456789abcdef`) |
| mocks | http://localhost:4005/admin/faults | fault injection |
| RabbitMQ UI | http://localhost:15672 | user `skillpass` / `skillpass` |
| Postgres | `localhost:5432` | superuser `postgres` / `postgres`; per-service users in `.env.example` |

### Demo accounts

All demo users have the password in `DEMO_USER_PASSWORD` (default `demo1234`).

| Email | Role | Scope |
|---|---|---|
| `centre.pune@skillpass.demo` | CENTRE | Pune Skills Centre |
| `centre.nashik@skillpass.demo` | CENTRE | Nashik Training Institute |
| `officer1.pune@skillpass.demo`, `officer2.pune@skillpass.demo`, `officer3.pune@skillpass.demo` | DISTRICT_OFFICER | Pune |
| `officer1.nashik@skillpass.demo` | DISTRICT_OFFICER | Nashik |
| `quality@skillpass.demo` | QUALITY | state-wide |
| `state@skillpass.demo` | STATE_OFFICE | state-wide |

The demo partner API key is `DEMO_PARTNER_API_KEY`. Its webhooks go to the partner mock and are signed with `DEMO_PARTNER_WEBHOOK_SECRET`.

### Fault injection

```sh
# WhatsApp offline
curl -X PUT localhost:4005/admin/faults/whatsapp -H 'content-type: application/json' -d '{"offline":true}'
# SMS fails 30% of the time with 2 s latency
curl -X PUT localhost:4005/admin/faults/sms -H 'content-type: application/json' -d '{"failureRate":0.3,"latencyMs":2000}'
# Back to normal
curl -X PUT localhost:4005/admin/faults/whatsapp -H 'content-type: application/json' -d '{}'
```

Providers are `whatsapp`, `sms` and `partner`. Fields are `offline`, `failureRate` (0–1), `latencyMs`, `timeout` and `lateReceiptMs`. The config is held in memory and resets when the mocks container restarts.

### Run the tests

```sh
npm ci
npm run build -w @skillpass/shared   # services import the built shared package
npm test                             # unit tests in every workspace

# Integration tests need Postgres, RabbitMQ and Redis from compose
docker compose up -d postgres rabbitmq redis
export TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres
export TEST_AMQP_URL=amqp://skillpass:skillpass@localhost:5672
export TEST_REDIS_URL=redis://localhost:6379
npm run test:integration                                   # shared messaging
npm run test:integration -w @skillpass/certificate
npm run test:integration -w @skillpass/notification
npm run test:integration -w @skillpass/verification

# End to end against the full stack (stops and starts the rabbitmq container; run it alone)
docker compose up -d --build
E2E=1 npm run test:e2e

# workflow service tests: each test file creates and drops its own workflow_test_* database
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres \
npm test -w @skillpass/workflow
```

PowerShell: set the variables first with `$env:TEST_DATABASE_URL="postgres://postgres:postgres@localhost:5432/postgres"`, `$env:TEST_AMQP_URL="amqp://skillpass:skillpass@localhost:5672"` and `$env:TEST_REDIS_URL="redis://localhost:6379"`.

Integration tests create and drop their own databases (`skillpass_*_test*`) and use randomly named queues with no bindings, so they never touch the running services' data.

### Run one service outside Docker

```sh
docker compose stop workflow
cd services/workflow
PORT=4001 \
DATABASE_URL=postgres://workflow_user:workflow_pw@localhost:5432/workflow_db \
RABBITMQ_URL=amqp://skillpass:skillpass@localhost:5672 \
JWT_SECRET=dev-only-change-me-at-least-32-characters-long \
DEMO_USER_PASSWORD=demo1234 \
npm run dev
```

### Reset

```sh
docker compose down -v   # removes pg-data, rabbit-data and pdf-data
```

The database init script runs only on an empty volume. After changing database passwords in `.env` you must reset with `-v`.

## 7. Deployment

The production plan is in [DEPLOYMENT.md](DEPLOYMENT.md). It covers the architecture diagram, hosting per component, scaling and backlog numbers for results day, failure handling (service crash, broker outage, Redis restart, WhatsApp and SMS outages, a partner down for a day, a slow database), partner API protection, PDF storage and access control, monitoring and alerting, rough monthly cost, configuration and secrets, and releases.

## 8. API

All services return errors as `application/problem+json`: `{ "status": 400, "title": "validation failed", "errors": [{ "path": "body.reason", "message": "…" }] }`. Every response carries `x-correlation-id`; send your own to tie a request to its logs.

Authentication:

- **Staff** (`CENTRE`, `DISTRICT_OFFICER`, `QUALITY`, `STATE_OFFICE`): `Authorization: Bearer <jwt>` from `POST /auth/login`. Role, centre and district come from the token only.
- **Partners:** `X-Api-Key: <key>` on `/partner/v1/*`.
- **Candidates:** the signed token from the WhatsApp/SMS link, as the `token` query parameter.
- **Public:** no authentication on `/verify/*`.

### 8.1 OpenAPI specification

The full contract is in [`docs/openapi.yaml`](docs/openapi.yaml): every path with `x-status` (`built`, `in-progress`, `planned`), the event catalogue (envelope, one payload schema per event, producers, consumers and idempotency keys in `x-event-catalogue`), and the signed partner webhook with how to verify it.

### 8.2 Webhook signature guide

When a certificate your portal has verified is cancelled or replaced, SkillPass sends a `POST` to your registered HTTPS endpoint. Every request is signed so you can prove it came from SkillPass and has not been changed or replayed (NN-11).

**Request**

```http
POST /your/webhook HTTP/1.1
Content-Type: application/json
X-SkillPass-Event-Id: 6f1c2a9e-4b7d-4e1a-9a55-1d2f3c4b5a6e
X-SkillPass-Timestamp: 1795862400
X-SkillPass-Signature: v1=5d41402abc4b2a76b9719d911017c592...

{"eventId":"6f1c2a9e-4b7d-4e1a-9a55-1d2f3c4b5a6e","type":"certificate.revoked","occurredAt":"2026-11-28T10:00:00Z","data":{"certificateNumber":"SP-7Q4K-93XD-2M","status":"CANCELLED"}}
```

| Header | Meaning |
|---|---|
| `X-SkillPass-Event-Id` | Unique ID of this notification. The same ID is sent on every retry; use it to dedupe. |
| `X-SkillPass-Timestamp` | Unix time in seconds when this attempt was signed. |
| `X-SkillPass-Signature` | `v1=` followed by the lowercase hex HMAC-SHA256. **Planned, not built:** during secret rotation there will be two comma-separated values (`v1=…,v1=…`), one per active secret; accept the request if either matches. Verifiers written with the code below already handle this. |

`type` is `certificate.revoked` (status `CANCELLED`) or `certificate.replaced` (status `REPLACED`, with `data.replacedByNumber`).

**How to verify**

1. Read the **raw request body** as bytes, before any JSON parsing or re-serialising.
2. Build the signed string: `<X-SkillPass-Timestamp>.<raw body>`.
3. Compute `HMAC-SHA256(secret, signedString)` and hex-encode it.
4. Compare with each `v1=` value using a **constant-time** comparison.
5. Reject if the timestamp is more than **5 minutes** from your clock (stops replays).
6. Skip if you have already processed this `X-SkillPass-Event-Id`, but still return `2xx`.

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifySkillPassWebhook(rawBody, headers, secret, toleranceSec = 300) {
  const ts = headers["x-skillpass-timestamp"];
  const sigHeader = headers["x-skillpass-signature"] ?? "";
  if (!ts || Math.abs(Date.now() / 1000 - Number(ts)) > toleranceSec) return false;
  const expected = createHmac("sha256", secret).update(`${ts}.`).update(rawBody).digest();
  return sigHeader.split(",").some((part) => {
    const [scheme, hex] = part.trim().split("=");
    if (scheme !== "v1" || !hex) return false;
    const got = Buffer.from(hex, "hex");
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}
// Express: app.post("/webhook", express.raw({ type: "application/json" }), (req, res) => { ... req.body is a Buffer ... })
```

**Delivery rules**

- Any `2xx` within 10 seconds counts as delivered. Anything else, a timeout or a connection error, is retried.
- Retries use exponential backoff with jitter for up to **72 hours** (A-17). After that the webhook is dead-lettered and shown to the state office.
- Order is not guaranteed across certificates. For one certificate, trust the latest `occurredAt` or re-check with `/partner/v1/verify`.
- If you were offline for longer than the retry window, catch up with `GET /partner/v1/changes?since=<timestamp>`.
- Secrets are issued, rotated and revoked by the state office (FR-26). **Planned, not built:** after a rotation both secrets sign requests until the old one is retired.

## 9. Test plan

Every non-negotiable and every moment has at least one automated test, written before the code it covers.

### Layers

| Layer | What it covers | Tooling | Isolation |
|---|---|---|---|
| Unit | Pure logic: eligibility evaluation and reason strings, CSV row validation, routing rules (quality threshold, two-officer count), event schemas, JWT checks | Vitest | No I/O |
| Service integration | One service's HTTP API against a real Postgres: constraints, transactions, concurrency, outbox rows written | Vitest + supertest on `buildApp`, real Postgres | **Fresh, uniquely named database per test file**, migrated from scratch. Outbox and decision tables are append-only by trigger, so tests never truncate or delete. |
| Messaging integration | Outbox relay, inbox consumer, retries, parking, crash and redelivery | Vitest, real Postgres + RabbitMQ | Fresh database, randomly named queues with no bindings |
| End to end | Moments across services, with faults switched on in the mocks | Compose stack + test driver over HTTP | `docker compose down -v` between runs |

Concurrency tests fire requests with `Promise.all` against a real database. A mocked database cannot show the race in moment 3.

### Coverage map

| Requirement | Test | Layer | State |
|---|---|---|---|
| JWT: missing, wrong secret, expired, `alg=none`, unknown role → 401; wrong role → 403 | `shared/test/auth.test.ts` | Unit | **Exists** |
| Event catalogue complete; bad envelopes and payloads rejected | `shared/test/events.test.ts` | Unit | **Exists** |
| Correlation ID on every log line; `validate()` → 400 | `shared/test/http.test.ts` | Unit | **Exists** |
| NN-06: duplicate delivery applied once; two relays never double-claim; crash before commit → redelivered and handled once | `shared/test/integration/messaging.test.ts` | Messaging | **Exists** |
| Moment 1 / FR-05: CSV with bad rows → 422 with every row and column error; zero rows saved; existing draft rows unchanged | `workflow/test/upload.test.ts` | Service | **Exists** |
| Moment 2 / FR-02, FR-03, A-01: rule change creates a new version; old version unchanged; a decided batch keeps its version; a new batch uses the new one; every decision stores `ruleVersion` | `workflow/test/rule-versions.test.ts`, `auth-rules.test.ts` | Service | **Exists** |
| Moment 3 / NN-09: two officers approve concurrently → stage moves once, exactly one outbox row, version +1; same officer twice concurrently → one 201, one 403 | `workflow/test/decisions.test.ts` (15 pairs at once; fails if the row lock is removed) | Service | **Exists** |
| NN-01, A-07: same officer twice, other district, centre user, wrong stage, one person at two stages → 403; actor taken from the token, not the body | `workflow/test/decisions.test.ts` | Service | **Exists** |
| NN-04 / FR-15: ineligible candidate certified only with a state override and reason; missing reason → 400; non-state → 403 | `workflow/test/final-approval.test.ts` | Service | **Exists** |
| NN-08: UPDATE or DELETE on decisions, rule versions, revisions, overrides, outbox → error | `workflow/test/append-only.test.ts` | Service | **Exists** |
| NN-12: no rule constants in code; eligibility reads only the rule row | `workflow/test/eligibility.test.ts`, `auth-rules.test.ts` (rules only from `course_rules` rows) | Service | **Exists** |
| FR-08: returned batch fixed and resubmitted → revision 2, both kept | `workflow/test/decisions.test.ts`, `rule-versions.test.ts` | Service | **Exists** |
| FR-12: return or reject without reason → 400 (and DB CHECK) | `workflow/test/decisions.test.ts`, `final-approval.test.ts` | Service | **Exists** |
| NN-02, NN-03, NN-04: two valid certificates for one candidate and course impossible; duplicate numbers impossible; ineligible without override impossible; one-way lifecycle; append-only audit | `certificate/test/integration/constraints.test.ts` (raw SQL against the schema) | Service | **Exists** |
| Moment 4 / FR-17: 75-candidate `batch.approved` delivered twice and re-emitted with a new event id → exactly 75 certificates and 75 render jobs; random, unique numbers | `certificate/test/integration/issuance.test.ts` | Messaging | **Exists** |
| Moment 5: render worker dies after 30 of 75 → redelivery gives 75 `VALID`, same numbers, 75 `certificate.issued`, one `batch.issuance_completed`; half-written PDF overwritten; fresh jobs for `VALID` rows are no-ops (fails if the `PENDING` guard is removed); sweeper re-queues lost jobs; last attempt → `certificate.issuance_failed` | `certificate/test/integration/render-crash.test.ts` | Messaging | **Exists** |
| FR-21, NN-07, moment 11: signed link → PDF; tampered, expired, foreign or extended link → 403; cancelled → 410; feed pages every domain event in `seq` order | `certificate/test/integration/download-feed.test.ts` | Service | **Exists** |
| NN-05, out-of-order: revoked/replaced never back to VALID when an older event is redelivered; v3 then v2 leaves v3; DB trigger rejects CANCELLED → VALID and a non-increasing version | `verification/test/integration/projection.test.ts` | Service | **Exists** |
| NN-05, Moment 7: revoke replaces the cached VALID at once; a slow reader cannot write VALID back; Redis down → answers from Postgres | `verification/test/integration/cache.test.ts` | Service | **Exists** |
| NN-07, A-14, A-21: only allow-listed fields; escaped server-rendered page; per-IP limit → 429 + `Retry-After`, other IPs unaffected | `verification/test/integration/public.test.ts` | Service | **Exists** |
| Moment 10, FR-23/24, A-15: 1,000 numbers → 1,000 results in order; over lookups, requests or concurrency → 429 + `Retry-After`; other keys and the public page unaffected; 1,001 → 400; revoked key → 401 | `verification/test/integration/partner.test.ts` | Service | **Exists** |
| Moment 7, FR-25, A-16: revoke/replace → one `partner.webhook.requested` per partner that checked it; stale or repeated events send nothing; a revoke during an open partner lookup waits and still notifies | `verification/test/integration/webhooks.test.ts` | Service | **Exists** |
| NN-10, Moment 6: upstreams down → page, JSON and partner API answer, zero outbound HTTP calls or fetches on the read path | `verification/test/integration/isolation.test.ts` | Service | **Exists** (compose drill: `docker compose stop workflow certificate`, then curl) |
| Moment 4, A-12: WhatsApp fails → 3 attempts then exactly one SMS; duplicate event → one message; late receipt after fallback recorded or unsent SMS cancelled; provider timeout retried with the same idempotency key | `notification/test/integration/delivery.test.ts`, `notification/test/decide.test.ts` | Messaging + mocks | **Exists** |
| NN-11: v1 = HMAC-SHA256 over `timestamp.body`; headers and body follow 8.2; mock receiver verifies and dedupes by event id, rejects a bad signature; partner offline 1 h then online → delivered once with a valid signature; dead-letter after 72 h | `notification/test/sign.test.ts`, `notification/test/integration/webhooks.test.ts`, `mocks/test/providers.test.ts` | Unit + Service + mocks | **Exists**, except an old timestamp being rejected (not tested; the mock does not check timestamp age) |
| Moment 6 / NN-06: approve with RabbitMQ stopped → `batch.approved` unpublished, nothing issued, verification answers → broker back → published once → 3 `VALID` certificates, visible in verification | `e2e/moment6.test.ts` | E2E | **Exists** |
| Moment 8, FR-18, A-18: cancel → `certificate.revoked`, final, 8 concurrent cancels → one 200; NN-01 actor from the token only; correction → new `VALID` + old `REPLACED` → new in one transaction, both events, audit kept; idempotent by `correctionId`; PDF failure leaves the old one `VALID` | `certificate/test/integration/lifecycle.test.ts` | Service | **Exists** |
| Moment 9, NN-01, A-04/05/06: only assignee or live delegate decides; revoked or expired delegation → 403; delegate + delegator never two votes; least-loaded assignment; SLA reassign at 75%, escalate at the deadline to senior, else state stuck list; locked tasks skipped by a second scheduler | `workflow/test/delegation-sla.test.ts` (4 s SLAs from config; the SKIP LOCKED test fails if SKIP LOCKED is removed) | Service | **Exists** |
| Moment 11 / FR-29: snapshot every answer, lose/corrupt the projection and cache, replay the paged feed (duplicates, stale versions, non-certificate events) → identical answers; no webhooks re-sent; one run at a time; feed failure → FAILED | `verification/test/integration/rebuild.test.ts` (stub of certificate's feed) | Service | **Exists**; E2E against the real feed planned |

The full map of all 11 moments and NN-01..NN-12 to test files and test names, with gaps marked, is in [docs/TEST-PLAN.md](docs/TEST-PLAN.md).

### Running

See [Run the tests](#run-the-tests). `npm test` needs nothing else; workflow's service tests are skipped unless `TEST_DATABASE_URL` is set, and the other integration suites skip without their `TEST_*` variables.

### Latest run

Against a freshly built Compose stack (`docker compose down -v`, then `up -d --build`). `npm run typecheck` is clean in every workspace. All tests pass.

| Package | Unit | Integration (real Postgres / RabbitMQ / Redis) | Total |
|---|---|---|---|
| `@skillpass/shared` | 68 | 3 | 71 |
| workflow | 8 | 39 | 47 |
| certificate | 5 | 42 | 47 |
| notification | 15 | 13 | 28 |
| verification | 3 | 40 | 43 |
| mocks | 14 | n/a | 14 |
| **All** | **113** | **137** | **250** |

Plus 3 E2E tests in `e2e/moment6.test.ts`, run separately with `E2E=1 npm run test:e2e`.

## 10. AI usage

**A bug the tests caught**

The first concurrency test for Moment 3 passed even with the row lock removed, because a single pair of requests never actually overlapped. I removed the lock to check, the test still passed, so it now fires 15 concurrent pairs; it fails without the lock and passes with it.


## 11. Known limitations

**By design for this submission** (see "Designed, not built yet"):

- **No MinIO / S3:** PDFs are on a local Docker volume, so the certificate service cannot run more than one replica until object storage replaces it.
- HS256 with one shared secret: any service holding `JWT_SECRET` could mint tokens. RS256 + JWKS is the next step.
- **No candidate OTP:** candidates are authenticated by the signed link alone. Anyone who gets hold of the link can download the PDF until it expires. An SMS one-time code is the next step.
- **No OpenTelemetry / Jaeger:** tracing is a correlation ID in pino logs, with no timing spans.
- **No circuit breakers:** notification protects itself with per-call timeouts, DB-scheduled retries with backoff and dead-lettering, but does not trip a breaker on a provider or partner that keeps failing, so it keeps trying at the backoff rate.

**Current behaviour to be aware of**

- Uploads accept **CSV only** for now; XLSX (FR-04) follows. Files are capped at 500 rows.
- The upload template includes a `dob` column, because `batch.approved` carries date of birth for the certificate.
- A split district vote (one approve, one reject) opens a tie-break task for a third officer. In a district with too few free officers (the demo's Nashik has one), the missing task goes to the state office's stuck list, and the state office must reassign it to someone who can vote.
- Delegation does not move tasks: the delegate acts on the delegator's tasks while the window is live, so nothing needs undoing when it ends. An officer whose task was taken away for lateness gets no other task on that revision.
- SLA deadlines are fixed when a task is created; an SLA reassignment does not restart the clock, so the new assignee may be escalated soon after.
- A batch with no eligible or overridden candidate cannot be given final approval (409). It must be returned or rejected.
- Resubmitting a returned batch re-evaluates it against the current rule version (A-01), so a candidate eligible in revision 1 can become ineligible in revision 2.
- A candidate may receive the same certificate on both WhatsApp and SMS if a late WhatsApp receipt arrives after the SMS fallback (A-12).
- The verification cache can serve a stale status for up to 30 seconds if an invalidation is lost; normal propagation is seconds (A-19).
- **Rebuild NOT_FOUND window:** a rebuild truncates the projection and then replays page by page, so until the replay reaches a number, a lookup that misses the Redis cache answers `NOT_FOUND` (it never answers VALID for a cancelled certificate). This fits moment 11, where the data is already lost; a shadow table swapped in at the end would remove the window.
- **Course shows the course ID:** `certificate.*` events carry `courseId` only, so the verify page and API show the ID in the `course` field (A-14 asks for the course). Adding an optional `courseName` to `batch.approved` and the certificate state, without breaking either, is the follow-up.
- **No admin key issue/revoke:** partner API keys cannot yet be issued, rotated or revoked through the API (FR-26 is planned); the seeded demo key is used.
- **Rate-limiter in-memory fallback:** partner and per-IP limits are per instance while Redis is unreachable or slower than 500 ms, so a caller can briefly get more than its global budget.
- Outbox and inbox tables grow without limit. The outbox is kept on purpose as the event log; inbox rows older than the longest retry window could be pruned, but no pruning job exists yet.
- Migrations run at service startup. With several replicas they should run as a separate job (see [DEPLOYMENT.md](DEPLOYMENT.md#10-releases-and-operations)).
- Fault-injection settings in the mocks are held in memory and reset on restart.
- Messages and certificates are English only (A-25).
- **web live updates poll, SSE is planned:** the open page refetches every 3 s; the SSE gateway described in 3.2 (FR-27) is not built.
- **web session is in memory:** a page reload signs you out (the JWT is never written to storage).
- **web course choice:** there is no course list API, so the centre and state office pick the course from their existing batches (or paste its ID).
- **web cancel by number:** cancel takes the certificate ID and no API looks a certificate up by number, so the state office page resolves the number by scanning certificate's event feed. Fine for the demo; a lookup endpoint is the follow-up.
- **Verification per-IP limit behind the web proxy:** verification does not trust `X-Forwarded-For` (`TRUST_PROXY` unset), so every browser using the SPA shares nginx's IP and one per-IP bucket (120/min).
- workflow does not show issuance or delivery progress yet. It receives `certificate.issued`, `certificate.issuance_failed`, `batch.issuance_completed`, `notification.delivered` and `notification.failed`, but acks them as no-ops (logged as "not used by workflow yet"), so a batch's view stops at `APPROVED`. Issuance state lives in certificate and delivery state in notification.
- **No correction requests in workflow (API or UI):** for FR-19, certificate already applies `correction.approved` (new `VALID` + old `REPLACED` in one transaction), but workflow has no endpoint or screen to request or approve a correction, so today only tests produce that event.
- The rest of the stuck-work view (stuck issuance, failed deliveries and webhooks, parked messages) is not built, so FR-16 is only partly met.
- **Signed download link not in messages:** notification sends the number and the public verify link. The state office can mint a 30-day link with `POST /certificates/:id/download-link`.
- **A candidate already certified in another batch stalls that batch:** NN-02 stops the second certificate for the same candidate and course. It stays `PENDING` with `certificate.issuance_failed`, and that batch never emits `batch.issuance_completed`. It needs the stuck-work view to resolve.
- The PDF also shows the course by ID, for the same reason as the verify page above.
- **Mock partner receiver accepts any timestamp:** it verifies the HMAC and dedupes by event id, but does not reject a request whose `X-SkillPass-Timestamp` is too old or in the future, so replay protection (README 8.2's tolerance check) is not exercised by a test.
- **Integration-test migration copy:** `packages/shared/test/integration/migrations/` is a hand copy of the outbox/inbox migrations every service ships (`0000_init.sql`, `0001_outbox_append_only.sql`). If a service's outbox migration changes, the copy must be updated by hand or the shared messaging tests run against a stale schema.
- **`npm test` on Windows also runs integration files** for shared, certificate and notification: their `--exclude 'test/integration/**'` glob does not apply under `cmd`. Without the `TEST_*` variables those files skip, so nothing fails, but the counts differ from the [latest run](#latest-run) table. verification's script uses `"**/integration/**"`, which works.
- A `pdf-data` volume created before this change is owned by root and the certificate container cannot write to it; recreate it with `docker compose down -v`.
