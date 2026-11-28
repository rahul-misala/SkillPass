# SkillPass deployment plan

This is the production plan for the load in the brief. It follows how the code works today. Where the plan needs something the code does not do yet, it says so and lists it under [Changes needed before production](#11-changes-needed-before-production).

| Load | Figure | Per second |
|---|---|---|
| Registered users / daily active | 200,000 / 20,000 | — |
| Results-day peak | 800 batches approved in one hour, 75 candidates each | 60,000 PDFs and 60,000 messages an hour, so **16.7/s** of each |
| Partner API | 50 portals, 2,000,000 lookups a day, in bursts | 23/s on average; plan for **~500/s** in bursts (20× the average) |
| Broker traffic at peak | About 10 deliveries per certificate (render job, `certificate.issued` to 4 queues, delivery events, receipts) | **~170 messages/s** |

Contents: [1 Architecture](#1-architecture) · [2 Hosting](#2-hosting-per-component) · [3 Scaling](#3-scaling) · [4 Failure handling](#4-failure-handling) · [5 Partner API protection](#5-partner-api-protection) · [6 Certificate files](#6-certificate-file-storage-and-access-control) · [7 Monitoring](#7-monitoring-and-alerting) · [8 Cost](#8-rough-monthly-cost) · [9 Configuration and secrets](#9-configuration-and-secrets) · [10 Releases and operations](#10-releases-and-operations) · [11 Changes needed](#11-changes-needed-before-production)

---

## 1. Architecture

```mermaid
flowchart LR
    subgraph Internet
        STAFF[Staff browsers]
        CAND[Candidates<br/>QR scan / link]
        PARTNER[50 partner portals]
        WA[WhatsApp provider]
        SMS[SMS provider]
    end

    CDN[CloudFront + WAF<br/>per-IP rules]
    ALB[Application Load Balancer]

    subgraph ECS["ECS Fargate · ap-south-1 · 2 AZs"]
        WEB[web<br/>SPA + SSE]
        WF[workflow<br/>×2]
        CERT[certificate API<br/>×2]
        REND[certificate render<br/>workers ×2–6]
        NOTIF[notification<br/>×2–4]
        VER[verification<br/>×3–6]
    end

    subgraph Data["Managed data stores"]
        PGA[(RDS Postgres A<br/>workflow_db · certificate_db<br/>notification_db)]
        PGV[(RDS Postgres V<br/>verification_db)]
        MQ{{Amazon MQ RabbitMQ<br/>3 nodes · quorum queues}}
        REDIS[(ElastiCache Redis<br/>cache + rate limits)]
        S3[(S3 private bucket<br/>certificate PDFs)]
    end

    STAFF & CAND & PARTNER --> CDN --> ALB
    ALB --> WEB & WF & CERT & VER
    ALB -- receipts --> NOTIF

    WF -- "outbox: batch.approved,<br/>correction.approved" --> MQ
    MQ -- batch.approved --> CERT
    CERT -- "outbox: render jobs<br/>(certificate.render)" --> MQ
    MQ -- render jobs --> REND
    REND -- "outbox: certificate.issued,<br/>batch.issuance_completed" --> MQ
    MQ -- "certificate.*" --> VER
    MQ -- certificate.issued --> NOTIF
    VER -- "outbox: partner.webhook.requested" --> MQ
    MQ -- partner.webhook.requested --> NOTIF
    NOTIF -- "outbox: notification.*" --> MQ
    MQ -- "certificate.* · notification.*" --> WF
    MQ -- all events --> WEB

    WF --- PGA
    CERT --- PGA
    REND --- PGA
    NOTIF --- PGA
    VER --- PGV
    VER --- REDIS
    REND -- PUT --> S3
    CERT -- GET --> S3
    NOTIF --> WA & SMS
    NOTIF -- signed webhooks --> PARTNER
    VER -. "rebuild only:<br/>GET /internal/events" .-> CERT
```

How events move, as the code does it:

- **Transactional outbox.** Every service writes its state change and its `outbox` row in one transaction. A relay in each replica claims rows with `FOR UPDATE SKIP LOCKED`, publishes them with publisher confirms, then marks them published. Outbox rows are never deleted (a trigger blocks it), so each service's outbox is also its permanent event log.
- **Transactional inbox.** Each consumer inserts `inbox(consumer, event_id)`, applies the side effect and writes any new outbox rows in one transaction, then acks. Failures go through `<svc>.retry.{5s,30s,5m}` and then `<svc>.parking`.
- **Event-carried state.** `batch.approved` carries every candidate, and `certificate.*` events carry the full certificate state plus `aggregateVersion`. No service calls another on a request path. The one cross-service call, verification's rebuild from certificate's `/internal/events`, is an operator action.
- **Separate databases.** Each service owns its own database and login role. In production, workflow, certificate and notification each keep their own database and role but share **one RDS instance**. Verification gets its **own instance**, because it must keep answering when everything else is struggling (NN-10). See [Cost](#8-rough-monthly-cost) for that trade-off.

## 2. Hosting per component

**Region:** AWS **ap-south-1 (Mumbai)** across two availability zones, with backups copied to **ap-south-2 (Hyderabad)**. The users are in India, and phone numbers and dates of birth are personal data under the DPDP Act 2023, so keeping them in India is the simple, defensible choice.

| Component | Hosted on | Why |
|---|---|---|
| workflow, certificate API, notification, web | **ECS Fargate**, 2+ tasks each across 2 AZs, behind one ALB | The services already ship as stateless containers (one Dockerfile each). Fargate runs them without a cluster to patch. Every background loop is safe with many replicas: the outbox relay and delivery/webhook claims use `SKIP LOCKED`, consumers compete on one queue, and the inbox absorbs duplicates. |
| certificate render workers | **The same image as a separate ECS service**, running only the `certificate.render` consumer, autoscaled on queue depth | PDF work is bursty (only on results day) and must not compete with the API for CPU. The brief puts it in its own scaling unit (README 3.2). |
| verification | **ECS Fargate**, 3+ tasks, behind **CloudFront + AWS WAF** | It is the public surface and the busiest read path. The WAF adds per-IP rate rules and blocks bad bots before traffic reaches the tasks. Responses are `Cache-Control: no-store`, because a cached `VALID` could outlive a cancellation (NN-05). CloudFront terminates TLS and absorbs connection floods; it does not cache answers. |
| PostgreSQL | **RDS for PostgreSQL**, Multi-AZ: instance **A** (workflow, certificate, notification databases), instance **V** (verification) | Managed backups, point-in-time recovery and failover. The certificate and workflow outboxes are the event log, so they are backed up as primary data. |
| RabbitMQ | **Amazon MQ for RabbitMQ, 3-node cluster** | The topology uses quorum queues, which need a majority of 3 nodes. A managed cluster means nobody hand-runs Erlang upgrades. |
| Redis | **ElastiCache**, primary + replica | Holds only the status cache (30 s TTL) and rate-limit counters. Losing it costs latency, never correctness ([4.3](#43-redis-restart)). |
| PDF files | **S3**, private bucket | Shared by every certificate replica, durable, cheap. Today's local Docker volume cannot be shared, so certificate cannot run more than one replica until this lands ([6](#6-certificate-file-storage-and-access-control)). |
| Secrets | **AWS Secrets Manager**, injected as environment variables | All configuration is environment variables validated by Zod at startup ([9](#9-configuration-and-secrets)). |
| Logs, metrics, alarms | **CloudWatch** (Logs, Metrics, Alarms) + SNS to on-call | Logs are already JSON with `service` and `correlationId`. |

## 3. Scaling

### 3.1 What scales horizontally

Everything except the data stores. Each part and the mechanism that makes extra replicas safe:

| Part | Scale signal | Why many replicas are safe (from the code) |
|---|---|---|
| verification | CPU > 60% or p99 > 300 ms; 3 → 6 tasks | Stateless. Rate limits live in Redis, so all replicas share one bucket per key. |
| certificate render workers | `certificate.render` queue depth > 2,000; 2 → 6 tasks | Competing consumers. Each job locks its certificate row (`FOR UPDATE`) and skips anything no longer `PENDING`. PDF keys are deterministic, so a re-render overwrites the same object. |
| notification | Deliveries due but unclaimed > 1,000; 2 → 4 tasks | Deliveries and webhooks are rows claimed with `SKIP LOCKED` and a 30 s lease. Every send carries a provider idempotency key. |
| workflow, certificate API | CPU; 2 → 4 tasks | Row locks and conditional updates (moment 3); the SLA scheduler uses `SKIP LOCKED`. |
| Outbox relays | Run inside every replica | `FOR UPDATE SKIP LOCKED` claims; a duplicate publish is absorbed by the inbox. |

The data stores scale up rather than out. One RDS instance per group and one 3-node broker carry this load with large headroom (below).

### 3.2 Throughput at peak, stage by stage

| Stage | What one unit does (from the code) | Capacity | Needed at peak |
|---|---|---|---|
| `batch.approved` → 75 `PENDING` rows | One transaction per batch: 75-row insert plus 75 outbox rows | Thousands of batches/hour on one replica | 800/hour |
| Render worker | Measured **~10 ms CPU per PDF** (pdfkit + qrcode on a laptop core). Each job is one transaction of about 7 statements, plus an S3 PUT of ~5.6 KB, so ~50–60 ms end to end. Prefetch 4 (`RENDER_PREFETCH`). | **~65 PDFs/s per task**, so ~130/s with 2 tasks | 16.7/s (8× headroom) |
| Outbox relay | Batches of 100, published in parallel with confirms; loops immediately while the batch is full | Hundreds to thousands/s per service | ~50/s in certificate's outbox |
| RabbitMQ | 3-node quorum cluster | Thousands of messages/s | ~170/s |
| **Notification delivery worker** | Claims 20 deliveries, sends them in parallel, then sleeps `WORKER_POLL_MS` (1 s) **after every round**, even a full one | **~15/s per task** with a 300 ms provider; **~1.8/s** when WhatsApp hangs to the 10 s timeout | 16.7/s first sends, plus retries and receipts |
| Verification lookups | Redis `GET`, then a unique-index read in Postgres on a miss. A partner request with 1,000 numbers is one `WHERE number = ANY(...)` query. | Thousands of lookups/s across 3 tasks | ~500/s in bursts |
| Verification partner writes | Every number a partner finds is upserted into `partner_lookups` (A-16, needed for webhooks) in the same transaction | One 1,000-row upsert per request | Up to ~330 rows/s per busy key |
| Certificate DB writes | About 8 writes per certificate (insert, inbox, update, audit, outbox, counter, relay mark) | An `m6g.large` handles several thousand simple writes/s | ~140/s |

### 3.3 What limits throughput at peak

1. **The notification delivery worker (in our code).** One task delivers about 15/s, just under the 16.7/s peak. It drops to ~2/s per task while WhatsApp times out, because every round waits for its slowest send. The plan is 4 tasks on results day plus two small changes ([11](#11-changes-needed-before-production)): loop again immediately when a round claimed a full batch, as the outbox relay already does, and make the batch size configurable. Together these lift one task to ~40–100/s.
2. **Provider limits (outside our code).** WhatsApp Business caps business-initiated messages per number per 24 h by tier (1k / 10k / 100k / unlimited). 60,000 unique candidates in a day needs the **100k tier or higher, arranged weeks ahead**. Default throughput is about 80 messages/s per number. SMS in India needs DLT-registered templates, and the provider's throughput (TPS) must cover a WhatsApp outage: 60,000 SMS in about an hour means ≥ 20 TPS sustained. Both figures are to be confirmed with the chosen providers.
3. **Verification partner bursts on the verification database.** The reads are cheap. The lookup-log upserts are the heaviest writes in the system. They run on a separate connection pool (moment 10), so they can saturate that pool but not the public path. The per-key concurrency cap (4) bounds them.

### 3.4 How the backlog is cleared

Every stage holds its backlog durably, so a burst only delays work, never loses it:

| Backlog | Where it waits | Worst case: all 60,000 at once |
|---|---|---|
| Approved batches | workflow outbox, then `certificate.events` | Seconds |
| PDFs | `certificate.render` (quorum queue, unacked until commit) | 2 tasks at ~130/s: **~8 min**. Autoscale to 6 (~400/s, DB-bound at ~3,200 writes/s): **~3 min**. |
| Messages | `deliveries` rows due now (`next_attempt_at`) | 4 tasks today (~60/s): **~17 min**. With the [11](#11-changes-needed-before-production) changes, 4 tasks (~200/s) hit the provider limit first: at 80/s, **~13 min**. |
| Verification projection | `verification.events` | Seconds; each event is one versioned upsert |
| Stale `PENDING` certificates | The sweeper re-queues rows untouched for 5 min (`SWEEP_STALE_MS`) | Backstop only |

Render workers scale back to 2 when the queue is empty for 15 minutes. Because the brief's peak is a known date (results day), we **pre-scale** notification to 4 and render to 4 that morning rather than wait for autoscaling to react.

## 4. Failure handling

### 4.1 A service crash

| Service | What happens | Recovery |
|---|---|---|
| Any consumer | Messages are acked only after the transaction commits. A crash before commit means redelivery with nothing applied; a crash after commit is deduped by the inbox (NN-06). | ECS restarts the task; the broker redelivers its unacked messages. |
| Outbox relay | A crash between publish and mark republishes the event; consumers dedupe it. | Automatic |
| **workflow** | Login, uploads and approvals stop. Existing JWTs still verify everywhere (shared secret, A-20). Verification, downloads and deliveries keep working; approvals already committed wait in workflow's outbox (moment 6). | Published on restart. 2 tasks across AZs make a full outage rare. |
| **certificate render** | Unacked render jobs are redelivered. Already-`VALID` rows are skipped, PDFs are overwritten safely at their deterministic key, and `batch.issuance_completed` still fires once (moment 5, tested by killing a worker after 30 of 75). | Automatic. The sweeper re-queues anything stuck in `PENDING` for 5 minutes. |
| **notification** | A send claimed by a dead task is reclaimed when its 30 s lease expires. The provider sees the same idempotency key, so the candidate gets one message. Receipts posted while it is down are retried by the provider; if none arrives in 15 min, the receipt timeout moves to SMS. | Automatic |
| **verification** | 3+ tasks behind the ALB; a dead task is replaced. It needs nothing upstream to answer. | Automatic |

### 4.2 A broker outage

- **One node down:** quorum queues keep a majority (2 of 3), so nothing visible happens.
- **The whole cluster down:**
  - All HTTP paths keep working, because none of them call the broker synchronously. Approvals, cancellations and corrections still commit, with their events queued in each service's outbox. The relay sees the broker disconnected and publishes nothing.
  - Notification keeps working through deliveries it already holds, because its retries and fallbacks are rows in its own database, not broker messages.
  - What stops: new certificates are not rendered, and verification does not learn about new issues or cancellations. **A cancellation made during the outage is not visible on the verify page until the broker returns.** This is the NN-05 risk, and it lasts exactly as long as the outage, so it pages immediately.
- **Recovery:** connections reconnect automatically (amqp-connection-manager), and each relay drains its outbox in `seq` order, 100 rows at a time back to back. An hour of peak backlog (~60,000 events in certificate's outbox) drains in minutes, and consumers dedupe anything sent twice.

### 4.3 Redis restart

- **Cache:** empty after a restart, so lookups fall through to Postgres. That is an indexed read; ~500/s is well within instance V. The cache is write-through with a version check (an older state can never overwrite a newer one), and a cache error is logged, never fatal.
- **Rate limits:** while Redis is unreachable, the limiter falls back to **per-process token buckets**, so limits never switch off. Each key effectively gets N× its limit, where N is the number of verification tasks (3–6), until Redis is back. Concurrency counters restart from zero. This is accepted for the minutes a Redis failover takes.
- No Redis persistence is needed: nothing in it is the source of truth.

### 4.4 WhatsApp outage

- Each delivery tries WhatsApp 3 times (retries after 2 and 8 minutes, 10 s timeout each), or gives up when no receipt arrives within 15 minutes (A-13). Then it emits `notification.channel_failed` and starts SMS. Candidates get their SMS **about 10–15 minutes after issue**.
- A WhatsApp receipt that arrives after the SMS went out is recorded as late (A-12). If the SMS has not gone out yet, it is cancelled. Each channel is used at most once per certificate.
- **No circuit breaker is built.** During a full outage every delivery still spends its 3 WhatsApp attempts, and each round waits up to 10 s, which cuts worker throughput sharply ([3.2](#32-throughput-at-peak-stage-by-stage)). Mitigation now: scale notification out when the WhatsApp failure-ratio alarm fires. Planned: a breaker that sends new deliveries straight to SMS while WhatsApp is failing ([11](#11-changes-needed-before-production)).

### 4.5 SMS outage

- **WhatsApp up:** no effect; SMS is only the fallback.
- **Both down:** SMS gets 5 attempts over about an hour (2, 8, 20, 30 minutes apart). Then the delivery is `FAILED` and `notification.failed` is emitted for workflow and the stuck-work view. Retrying failed deliveries from the state office is planned, not built.
- The certificate itself stays valid and verifiable throughout. Only the message is late.

### 4.6 A partner webhook down for a day

- Each webhook is a row in notification's database with its signed body frozen at creation. Retries back off exponentially with equal jitter: 30 s base, doubling, capped at 60 minutes between attempts.
- Over a day that is about 30 attempts. Each times out after 10 s, and the rows are claimed with leases, so a dead partner holds no threads and delays no other partner.
- When the partner returns, it receives everything **within an hour** (the maximum gap). It dedupes with `X-SkillPass-Event-Id`, which is the same on every retry.
- After 72 hours a webhook is dead-lettered (`webhook.dead_lettered`, shown to the state office). A partner can also re-check with `POST /partner/v1/verify`. A `/partner/v1/changes` catch-up feed is planned.

### 4.7 A slow database

- **Blast radius:** one service's database. A slow certificate database cannot slow verification (separate instance). A slow instance A slows workflow, certificate and notification together; that is the cost of sharing it ([8](#8-rough-monthly-cost)).
- **Backpressure, not loss:**
  - Consumers hold at most `prefetch` messages, so a slow handler just leaves work queued in RabbitMQ.
  - Relays publish more slowly while rows wait in the outbox.
  - Notification claims fewer rows per round.
  - Verification keeps answering cache hits (30 s TTL), and partner traffic cannot take public connections (separate pool).
- **Controls:**
  - Per-role `statement_timeout`: 5 s for API roles, 30 s for workers.
  - Pool sizes kept below RDS `max_connections`.
  - RDS Performance Insights to find the slow statement.
- **Health checks:** `/health` returns 503 when the database ping fails. Use it as the ALB readiness check only, not as the ECS liveness check. Otherwise a slow database would make ECS kill and restart every task at once ([11](#11-changes-needed-before-production)).

## 5. Partner API protection

The protections are in verification's code (in progress now):

| Layer | Control |
|---|---|
| **Keys** | `X-Api-Key` (16–200 characters). Only its SHA-256 hash is stored. A key belongs to one partner, and revoking it (`revoked_at`) or suspending the partner gives 401 immediately. The state office issues, rotates and revokes keys (FR-26; the admin endpoints are planned). |
| **Per-key limits (A-15)** | Redis token buckets, checked atomically in one Lua script using Redis time so every replica shares one clock: **60 requests/min** and **20,000 lookups/min**, where every number in a bulk request costs one token. At most **1,000 numbers per request** and **4 concurrent requests per key**. Refused requests get **429 with `Retry-After`** and use up no tokens. Limits are per partner rows, so each can be tuned. |
| **Isolation** | Partner queries use their own Postgres pool, so a portal's burst cannot starve QR-code scans (moment 10). Public `/verify` has its own per-IP bucket, and the WAF adds an outer per-IP rule. |
| **Minimal data** | Answers include status, number, holder name, course, centre and issue date only (A-14). There is no search by name or phone. |
| **No enumeration** | Numbers are 10 random Crockford-base32 characters, 2^50 ≈ 1.1 × 10^15 values. Even with 10 million certificates issued, a key guessing at its full 20,000/min finds one real number every **~4 days**, and that reveals only the fields above. An alarm on any key whose `NOT_FOUND` share exceeds 50% catches guessing long before that. |
| **Who checked what** | Every lookup that finds a number is recorded per partner (`partner_lookups`). That drives webhooks (A-16) and is the audit trail when a key is abused. |
| **Global ceiling** | Planned: a global partner bucket so all 50 keys bursting at once cannot exceed what instance V can absorb ([11](#11-changes-needed-before-production)). |

## 6. Certificate file storage and access control

- **Today:** PDFs go to a local Docker volume (`pdf-data`), mounted only into the certificate service, through a small `PdfStore` interface (`put`, `open`).
- **Production:** an S3 implementation of the same interface ([11](#11-changes-needed-before-production)).
- **Keys:** `certificates/<certificateId>.pdf`, deterministic. A re-render after a crash overwrites the same object (moment 5).
- **Size:** ~5.6 KB per PDF, so 60,000 a day is ~340 MB and a million certificates is ~5.6 GB. Storage cost is negligible.
- **Bucket:**
  - Block Public Access on, SSE-KMS encryption, versioning on.
  - A lifecycle rule moves objects to Glacier Instant Retrieval after a year.
  - Only the certificate task role may `PutObject`/`GetObject` under `certificates/`; nobody else has read access.
- **Access:**
  - Candidates download through `GET /certificates/:id/download?exp=&sig=`: an HMAC-SHA256 over the certificate ID and expiry, 30-day expiry (A-09), checked in constant time.
  - A tampered, expired or foreign link gets the same 403. Only a `VALID` certificate's PDF is served: cancelled or replaced gives 410 (NN-05).
  - Responses are `private, no-store`. In production the endpoint can redirect to a 60-second S3 presigned URL instead of streaming.
  - The state office mints links with `POST /certificates/:id/download-link`.
- **The PDF never states a status.** The QR code points at the live verify page, so a printed copy of a cancelled certificate still scans as `CANCELLED`.
- **Backups:** S3 durability plus versioning; cross-region replication to ap-south-2 is optional.

## 7. Monitoring and alerting

**What exists now:**
- JSON logs on every line with `service`, `correlationId`, `eventId` and `causationId`, so one ID traces a batch through certificates, messages and webhooks (FR-30).
- `GET /health` per service (database, broker, Redis).
- Every operational state is a queryable row: outbox, deliveries, webhooks, `issuance_batches`.

**To add:** a Prometheus-format `/metrics` endpoint per service (or CloudWatch embedded metrics) for the counters below, and OpenTelemetry spans; the envelope already carries `traceparent`.

| Signal | Source | Alert (pages unless marked ticket) |
|---|---|---|
| Oldest unpublished outbox row, per service | `outbox WHERE published_at IS NULL` | > 60 s |
| Messages in any `*.parking` queue | RabbitMQ | > 0 (ticket); > 50 (page) |
| Broker node down, memory alarm, unacked message age | Amazon MQ metrics | Any node down; unacked age > 5 min |
| `certificate.render` depth and oldest message | RabbitMQ | Oldest > 15 min |
| Batches approved but not complete | `issuance_batches WHERE completed_at IS NULL AND created_at < now() - 30 min` | > 0 |
| `certificate.issuance_failed` | outbox / logs | > 0 (ticket) |
| WhatsApp failure ratio (5 min) | `delivery_attempts` | > 20%: provider outage, scale notification |
| Deliveries `FAILED` (both channels) | `deliveries` | > 1% of the hour's issues |
| Delivery backlog: due and unclaimed | `deliveries` | > 5,000 or oldest > 10 min |
| Webhooks dead-lettered | `webhook.dead_lettered` | > 0 (ticket to partner manager) |
| Verification p99 latency and 5xx rate | ALB | p99 > 500 ms or 5xx > 1% for 5 min |
| 429s per key; `NOT_FOUND` share per key | verification logs | `NOT_FOUND` > 50% over 10 min (abuse) |
| Redis unreachable, so the limiter is on in-process fallback | verification logs | > 2 min |
| RDS CPU, connections, p95 query time, replication lag, free storage | CloudWatch / Performance Insights | CPU > 80% for 10 min; connections > 80% of max |
| Projection lag: newest `certificate.*` seq vs verification's version | both databases | > 60 s (A-19 target) |

Dashboards: one "results day" board (approvals/min, render queue, PDFs/s, deliveries/s by channel, provider error rate, verify p99) and one per service. Alarms go through SNS to the on-call rota. Every alert links to a runbook entry in [10](#10-releases-and-operations).

## 8. Rough monthly cost

These are approximate AWS ap-south-1 on-demand list prices in USD, rounded. Treat them as an order of magnitude and check them in the AWS pricing calculator before budgeting.

| Item | Size | ~USD/month |
|---|---|---|
| ECS Fargate | workflow 2×(0.5 vCPU, 1 GB); certificate API 2×(0.5, 1); render 2×(1, 2) baseline; notification 2×(0.5, 1); verification 3×(1, 2); web 2×(0.25, 0.5). Results-day scale-out adds a few dollars. | 360 |
| RDS PostgreSQL | 2 × `db.m6g.large` Multi-AZ (A and V), gp3 storage, backups | 650 |
| Amazon MQ RabbitMQ | 3-node cluster, `mq.m5.large` | 660 |
| ElastiCache Redis | `cache.t4g.medium` primary + replica | 100 |
| ALB, NAT gateways (2 AZs), data transfer | — | 150 |
| CloudFront + WAF | ~65 M requests/month | 55 |
| S3 | A few GB, ~1 M PUTs | 10 |
| CloudWatch logs, metrics, alarms | ~150 GB logs | 150 |
| Secrets Manager, ECR, cross-region backup copies | — | 35 |
| **Infrastructure total** | | **≈ 2,150** |
| WhatsApp (utility template, India) | ~$0.0014 per message (indicative) | ~140 per 100k certificates |
| SMS fallback (transactional, India) | ~$0.002 per SMS (indicative) | ~20 per 100k certificates at 10% fallback |

**Trade-offs behind it:**
- **One shared RDS instance for workflow, certificate and notification** saves ~$300/month against one instance each. Each keeps its own database and login role (no service can read another's), but they share CPU and I/O, so a runaway query in one slows the others ([4.7](#47-a-slow-database)). Verification stays separate because NN-10 requires it. Split instance A when one tenant's load justifies it.
- **The 3-node broker is the largest single line.** A single-instance broker (~$220) would save ~$440, but losing the node would lose messages already handed to queues; outbox rows are marked published once confirmed, so they would not resend themselves. Quorum queues on 3 nodes are what make "no event lost" hold through a node failure. CloudAMQP or self-run brokers on 3 small EC2 instances are cheaper still, at the cost of operations work.
- **Fargate vs EC2:** Fargate costs ~20–30% more per vCPU, but there are no hosts to patch or bin-pack. At ~10 vCPUs baseline the difference is under $100/month.
- **The lean option, ≈ $1,000/month:** single-AZ RDS (`t4g.medium` × 2), a smaller self-managed broker, fewer baseline tasks, VPC endpoints instead of NAT. It gives up automatic database failover and makes broker upgrades our job. That is acceptable for a pilot, not for results day.
- **Messaging is the cost that grows with use.** At 1 million certificates a year, provider charges (~$1,600/year) are smaller than the infrastructure (~$26,000/year), which is mostly fixed and covers the peak.

## 9. Configuration and secrets

- **Validation:** all configuration is environment variables, validated by Zod at startup. A service with bad config exits immediately with a readable error instead of half-starting.
- **Secrets** come from Secrets Manager, never from images or the repository; `.env.example` values are for local use only. They are:
  - `JWT_SECRET`
  - database passwords
  - `DOWNLOAD_LINK_SECRET` (certificate's signed-link key)
  - `PROVIDER_CALLBACK_TOKEN`
  - partner webhook secrets
- **`JWT_SECRET`** must be the same in every service and at least 32 characters. Rotating it logs everyone out. RS256 with JWKS (next step) removes the shared secret.
- **Rotating `DOWNLOAD_LINK_SECRET`** invalidates links already sent. Planned: accept the previous key for 30 days.
- **workflow:**
  - SLAs (A-05): `SLA_DISTRICT_SECONDS`, `SLA_QUALITY_SECONDS`, `SLA_STATE_SECONDS` (defaults 48 h, 48 h, 24 h).
  - `SLA_POLL_MS` (default 30 s) sets the scheduler interval. Every replica runs the scheduler, and `SKIP LOCKED` keeps them off each other's tasks.
  - `JWT_TTL` (default `15m`) sets staff token lifetime.
- **certificate:**
  - `PDF_DIR`, `VERIFY_BASE_URL` (the QR target), `PUBLIC_BASE_URL` (download links)
  - `RENDER_PREFETCH` (default 4)
  - `SWEEP_EVERY_MS` and `SWEEP_STALE_MS` (defaults 60 s and 5 min)
- **notification:** `WORKER_POLL_MS` (default 1 s), provider URLs, `RECEIPT_CALLBACK_URL`.

## 10. Releases and operations

### Releases

1. CI builds images from the repository root (each Dockerfile builds `@skillpass/shared` plus one service), tagged with the commit SHA.
2. **Migrations:**
   - Services currently run migrations on startup. With more than one replica, run them as a one-off ECS task before the rollout.
   - Keep each migration additive: new nullable columns or tables first, then backfill, then constraints in a later release. That way old and new versions run side by side.
3. **Events:** changes within one `schemaVersion` are additive only (for example `centreName` on `batch.approved`). A breaking payload change ships as a new `schemaVersion`; consumers accept both versions before producers switch.
4. **Rollout:** one service at a time, rolling. The ALB readiness check is `GET /health`.
5. **Rollback** is redeploying the previous image. Because migrations are additive, the old code still runs against the new schema.
6. **Results day:** a change freeze from the day before, and pre-scaling as in [3.4](#34-how-the-backlog-is-cleared).

### Runbook

- **Parked messages:** inspect in the RabbitMQ console (the `x-parked-reason` header says why). Once the cause is fixed, move them back to `<svc>.events` or `certificate.render`. The inbox makes a replay safe.
- **Batch stuck in issuance:** find its `PENDING` rows and `last_error` in `certificates`.
  - A render failure: fix the cause and let the sweeper re-queue the row, or clear `last_error`.
  - An NN-02 clash (the candidate already holds a `VALID` certificate for the course): decide through cancel or correction.
- **Verification data lost (moment 11):** truncate the projection, page certificate's `GET /internal/events?afterSeq=0` to the end, and apply each event. Highest `aggregateVersion` wins, so the answers are identical. The live queue keeps delivering meanwhile.
- **workflow outage:** verification, downloads and deliveries keep working. Approved events wait in workflow's outbox and are published on restart (moment 6).
- **Provider outage:** confirm with the WhatsApp failure-ratio alarm, scale notification out, and tell the state office that candidates will get SMS (10–15 min delay).
- **Abusive partner:** revoke the key (effective immediately), and use `partner_lookups` to see what it checked.

## 11. Changes needed before production

These are small and none changes the design:

1. **S3 `PdfStore`** (certificate). It is required before certificate can run more than one replica.
2. **Notification worker:**
   - Loop again immediately after a full batch, as the outbox relay does.
   - Make the batch size an environment variable.
   - Add a WhatsApp circuit breaker that routes new deliveries straight to SMS while the provider is failing.
3. **Separate liveness from readiness:** a plain process check for ECS liveness, and the dependency-checking `/health` for ALB readiness only.
4. **`/metrics` endpoints and tracing spans** for the signals in [7](#7-monitoring-and-alerting).
5. **A global partner rate bucket** on top of the per-key ones.
6. **Migrations as a one-off release task** instead of on startup.
7. **The download link in the WhatsApp/SMS message**, plus a grace period for the previous link key after rotation.
