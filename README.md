# SkillPass: Certificate Issuance and Verification Platform

SkillPass decides who qualifies for a certificate, gets the certificate to the candidate's phone, and lets anyone, person or machine, check that it is genuine, even when parts of the system are failing.

> Status: design draft. This README holds the requirements note, the assumptions made where the brief is unclear, the architecture and the event catalogue. Setup, deployment, API docs and test notes will follow in their own sections and files.

## Build scope for this submission

The full design is described below. For this submission some parts are simplified so the time goes into the core: correct approvals, exactly-once issuance, reliable delivery and always-on verification. Where this section and the design below differ, this section describes what is actually built.

### Built

- **workflow:** versioned course rules; batch upload with all-or-nothing validation and a row-level error report; eligibility pinned to a rule version; district (two-officer) → quality → state approval chain with send-back, reject and override-with-reason; delegation with time windows; SLA scheduler that reassigns and escalates; correction requests; append-only audit trail; login issuing **HS256 JWTs signed with a shared secret**.
- **certificate:** idempotent issuance per `(batchId, candidateId)`; unique random numbers; PDF rendering with QR, stored on a **local Docker volume**; cancel; replace on correction; signed download links.
- **notification:** WhatsApp → SMS fallback with provider idempotency keys and late-receipt handling; HMAC-signed partner webhooks with backoff and a parking queue.
- **verification:** status projection; public verify page and QR; partner bulk API (up to 1,000 per request); Redis cache and per-key rate limiting; partner lookup log; projection rebuild.
  - The rebuild pulls certificate's `/internal/events` feed. That call is an **admin operation** started by an operator. It is **not on any request path**: no verify request, page or partner call ever reaches another service.
- **Messaging:** RabbitMQ topic exchange, per-service quorum queues, retry and parking queues, transactional outbox and inbox in every service.
- **Tracing:** a `correlationId` passed in HTTP and AMQP headers and written to every **pino** log line, so one ID follows a batch, certificate, message or event across services.
- **Candidate access:** the **signed link** in the WhatsApp/SMS message is enough to download a PDF or request a correction.
- **web:** plain React SPA with live updates over SSE.
- **mocks:** WhatsApp, SMS and partner portal stand-ins with fault injection.
- **Ops:** Docker Compose single-command start, demo data, and automated tests for the moments and non-negotiables.

### Designed, not built yet

| Design | Built instead | Status |
|---|---|---|
| MinIO / S3 object storage for PDFs | Local Docker volume owned by the certificate service | **Next step** |
| OpenTelemetry collector + Jaeger traces | `correlationId` in pino logs | **Next step** |
| RS256 JWTs + JWKS verified offline by each service | HS256 JWTs with one shared secret | **Next step** |
| Candidate one-time code (OTP) by SMS on top of the signed link | Signed link only | **Next step** |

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
| **NN-08** | A decision that cannot be traced to who made it, when, and under which rule | Append-only `decisions` / audit tables with no UPDATE or DELETE grants; every decision event carries `actorId`, `onBehalfOf`, `ruleVersion` and `reason` |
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
- Retry: a failed handler `nack`s, and the message is dead-lettered to `<svc>.retry.{5s,30s,5m}` (TTL queues that dead-letter back to the main queue). After the last retry it moves to `<svc>.parking`, which raises an alert and shows in the stuck-work view.
- Internal work queues (not domain events), for example `certificate.render`, `notification.send.whatsapp`, `notification.send.sms` and `notification.webhook`, are also fed by the outbox, so a work item is never created without its state change.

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
| 10 | 1,000 numbers in one request, abusive portal | A single `WHERE number = ANY($1)` query with Redis cache. A per-key Redis token bucket counts lookups and caps concurrent requests per key, giving `429` + `Retry-After`. A separate connection pool for partner traffic keeps public lookups unaffected. |
| 11 | Verification data lost | Truncate the projection and replay certificate's retained outbox, in order, through a paged `/internal/events?afterSeq=` feed. The projection is deterministic (highest version wins), so it gives identical answers. |

---

*Coming next: build order and why, key technical decisions, local setup (`SETUP.md`), `DEPLOYMENT.md`, OpenAPI spec and webhook signature guide, test plan, AI usage, known limitations.*
