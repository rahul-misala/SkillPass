import { useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { api, CERTIFICATE, getSession, login, VERIFICATION, WORKFLOW, type Batch, type Eligibility, type Session, type VerifyResult } from "./api";
import { ErrorBox, errorText, fmt, useAction, usePoll } from "./util";

const DEMO = [
  ["centre.pune@skillpass.demo", "Training centre (Pune)"],
  ["centre.nashik@skillpass.demo", "Training centre (Nashik)"],
  ["officer1.pune@skillpass.demo", "District officer (Pune)"],
  ["officer2.pune@skillpass.demo", "District officer (Pune)"],
  ["officer3.pune@skillpass.demo", "District officer (Pune)"],
  ["officer1.nashik@skillpass.demo", "District officer (Nashik)"],
  ["quality@skillpass.demo", "Quality team"],
  ["state@skillpass.demo", "State office"],
] as const;

export const homeFor = (s: Session) => (s.role === "CENTRE" ? "/centre" : "/queue");

// ---------------------------------------------------------------- 1. Login
export function LoginPage({ onLogin }: { onLogin: (s: Session) => void }) {
  const [email, setEmail] = useState("centre.pune@skillpass.demo");
  const [password, setPassword] = useState("demo1234");
  const [error, setError] = useState<string>();
  const nav = useNavigate();
  async function submit(e: FormEvent) {
    e.preventDefault();
    try {
      const s = await login(email, password);
      onLogin(s);
      nav(homeFor(s));
    } catch (err) {
      setError(errorText(err));
    }
  }
  return (
    <section>
      <h1>Sign in</h1>
      <form onSubmit={submit}>
        <label>
          Email <input value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          Password <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <button>Sign in</button>
      </form>
      <ErrorBox text={error} />
      <h2>Demo accounts</h2>
      <p>
        Password for every account: <code>demo1234</code>. Click one to fill the form.
      </p>
      <table>
        <tbody>
          {DEMO.map(([e, label]) => (
            <tr key={e}>
              <td>
                <button className="link" onClick={() => setEmail(e)}>
                  {e}
                </button>
              </td>
              <td>{label}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>
        Anyone can <Link to="/verify">verify a certificate</Link> without signing in.
      </p>
    </section>
  );
}

// ---------------------------------------------------------------- 2. Centre
export function CentrePage() {
  const batches = usePoll(() => api<Batch[]>(WORKFLOW, "/batches"), []);
  const [courseId, setCourseId] = useState("");
  const create = useAction();
  const nav = useNavigate();
  const known = [...new Set((batches.data ?? []).map((b) => b.courseId))];
  const course = courseId || known[0] || "";
  return (
    <section>
      <h1>My batches</h1>
      <h2>Create a batch</h2>
      <p>
        Course ID{" "}
        <input list="courses" value={course} onChange={(e) => setCourseId(e.target.value)} size={40} placeholder="course uuid" />
        <datalist id="courses">
          {known.map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>{" "}
        <button
          disabled={!course || create.busy}
          onClick={() =>
            create.run(async () => {
              const b = await api<Batch>(WORKFLOW, "/batches", { body: { courseId: course } });
              nav(`/batches/${b.id}`);
            })
          }
        >
          Create
        </button>
      </p>
      <p className="hint">There is no course list API yet, so the course comes from your earlier batches (demo: Electrician Level 3).</p>
      <ErrorBox text={create.error} />
      <ErrorBox text={batches.error} />
      <BatchTable batches={batches.data ?? []} />
    </section>
  );
}

function BatchTable({ batches }: { batches: Batch[] }) {
  return (
    <table>
      <thead>
        <tr>
          <th>Batch</th>
          <th>Stage</th>
          <th>Revision</th>
          <th>Created</th>
        </tr>
      </thead>
      <tbody>
        {batches.map((b) => (
          <tr key={b.id}>
            <td>
              <Link to={`/batches/${b.id}`}>{b.id.slice(0, 8)}</Link>
            </td>
            <td>{b.stage}</td>
            <td>{b.currentRevision}</td>
            <td>{fmt(b.createdAt)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ---------------------------------------------------------------- 3. Reviewer queue
interface QueueRow {
  taskId: string;
  batchId: string;
  stage: string;
  dueAt: string;
  onBehalfOf: string | null;
}
export function QueuePage() {
  const s = getSession()!;
  const queue = usePoll(() => api<QueueRow[]>(WORKFLOW, "/queue"), []);
  const all = usePoll(() => (s.role === "STATE_OFFICE" ? api<Batch[]>(WORKFLOW, "/batches") : Promise.resolve([] as Batch[])), []);
  return (
    <section>
      <h1>My queue</h1>
      <ErrorBox text={queue.error} />
      <table>
        <thead>
          <tr>
            <th>Due</th>
            <th>Batch</th>
            <th>Stage</th>
            <th>On behalf of</th>
          </tr>
        </thead>
        <tbody>
          {(queue.data ?? []).map((q) => (
            <tr key={q.taskId} className={new Date(q.dueAt) < new Date() ? "overdue" : ""}>
              <td>{fmt(q.dueAt)}</td>
              <td>
                <Link to={`/batches/${q.batchId}`}>{q.batchId.slice(0, 8)}</Link>
              </td>
              <td>{q.stage}</td>
              <td>{q.onBehalfOf ?? ""}</td>
            </tr>
          ))}
          {queue.data?.length === 0 && (
            <tr>
              <td colSpan={4}>Nothing waiting for you.</td>
            </tr>
          )}
        </tbody>
      </table>
      {s.role === "STATE_OFFICE" && (
        <>
          <h2>All batches</h2>
          <BatchTable batches={all.data ?? []} />
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- Batch detail (centre + reviewers)
interface BatchDetail extends Batch {
  revisions: Array<{ revision: number; ruleVersion: number; submittedAt: string; candidateCount: number; eligibleCount: number }>;
  decisions: Array<{ id: string; stage: string; decision: string; actorId: string; onBehalfOf: string | null; reason: string | null; ruleVersion: number; decidedAt: string }>;
  openTasks: Array<{ taskId: string; stage: string; assigneeId: string | null; dueAt: string }>;
}

export function BatchPage() {
  const { id } = useParams();
  const s = getSession()!;
  const batch = usePoll(() => api<BatchDetail>(WORKFLOW, `/batches/${id}`), [id]);
  const elig = usePoll(() => api<Eligibility>(WORKFLOW, `/batches/${id}/eligibility`), [id]);
  const b = batch.data;
  const editable = b && ["DRAFT", "RETURNED"].includes(b.stage);
  const reload = () => Promise.all([batch.reload(), elig.reload()]);

  return (
    <section>
      <h1>Batch {id?.slice(0, 8)}</h1>
      <ErrorBox text={batch.error} />
      {b && (
        <p>
          Stage <strong>{b.stage}</strong> · revision {b.currentRevision} · course <code>{b.courseId}</code>
          {b.stageDueAt ? ` · stage due ${fmt(b.stageDueAt)}` : ""}
        </p>
      )}

      {s.role === "CENTRE" && editable && <CentreEdit id={id!} after={reload} />}

      <h2>
        Candidates {elig.data && `(rule v${elig.data.ruleVersion}${elig.data.pinned ? ", pinned at submission" : ", current rule, not pinned yet"})`}
      </h2>
      <ErrorBox text={elig.error} />
      <table>
        <thead>
          <tr>
            <th>Candidate</th>
            <th>Eligible</th>
            <th>Reasons</th>
            <th>Override</th>
          </tr>
        </thead>
        <tbody>
          {(elig.data?.candidates ?? []).map((c) => (
            <tr key={c.candidateId} className={c.eligible ? "" : "fail"}>
              <td>{c.candidateId}</td>
              <td>{c.eligible ? "yes" : "no"}</td>
              <td>{c.reasons.join("; ")}</td>
              <td>{c.override ? c.override.reason : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {s.role !== "CENTRE" && b && <Decide id={id!} stage={b.stage} after={reload} />}
      {s.role === "STATE_OFFICE" && b?.stage === "STATE_REVIEW" && (
        <Override id={id!} candidates={(elig.data?.candidates ?? []).filter((c) => !c.eligible && !c.override).map((c) => c.candidateId)} after={reload} />
      )}

      <h2>Revisions</h2>
      <table>
        <thead>
          <tr>
            <th>Revision</th>
            <th>Rule version</th>
            <th>Submitted</th>
            <th>Eligible / candidates</th>
          </tr>
        </thead>
        <tbody>
          {(b?.revisions ?? []).map((r) => (
            <tr key={r.revision}>
              <td>{r.revision}</td>
              <td>v{r.ruleVersion}</td>
              <td>{fmt(r.submittedAt)}</td>
              <td>
                {r.eligibleCount} / {r.candidateCount}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2>Decision history</h2>
      <table>
        <thead>
          <tr>
            <th>When</th>
            <th>Stage</th>
            <th>Decision</th>
            <th>By</th>
            <th>On behalf of</th>
            <th>Rule</th>
            <th>Reason</th>
          </tr>
        </thead>
        <tbody>
          {(b?.decisions ?? []).map((d) => (
            <tr key={d.id}>
              <td>{fmt(d.decidedAt)}</td>
              <td>{d.stage}</td>
              <td>{d.decision}</td>
              <td>
                <code>{d.actorId.slice(0, 8)}</code>
              </td>
              <td>{d.onBehalfOf ? <code>{d.onBehalfOf.slice(0, 8)}</code> : ""}</td>
              <td>v{d.ruleVersion}</td>
              <td>{d.reason ?? ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

const SAMPLE_CSV = `candidate_id,name,dob,phone,attendance_pct,theory_marks,practical_marks
C001,Asha Patil,2001-04-12,+919800000001,92,71,80
C002,Ravi Kulkarni,2000-11-03,+919800000002,68,65,70
C003,Meena Joshi,2002-01-25,+919800000003,88,55,62`;

function CentreEdit({ id, after }: { id: string; after: () => Promise<unknown> }) {
  const [csv, setCsv] = useState(SAMPLE_CSV);
  const upload = useAction();
  const submit = useAction();
  return (
    <>
      <h2>Upload candidates (CSV)</h2>
      <p>
        <input
          type="file"
          accept=".csv,text/csv"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            if (f) setCsv(await f.text());
          }}
        />
      </p>
      <textarea rows={6} cols={90} value={csv} onChange={(e) => setCsv(e.target.value)} />
      <p>
        <button disabled={upload.busy} onClick={() => upload.run(async () => (await api(WORKFLOW, `/batches/${id}/candidates`, { method: "PUT", csv }), await after()), "Uploaded")}>
          Upload (replaces all rows)
        </button>{" "}
        <button disabled={submit.busy} onClick={() => submit.run(async () => (await api(WORKFLOW, `/batches/${id}/submit`, { method: "POST" }), await after()), "Submitted")}>
          Submit for review
        </button>
      </p>
      <ErrorBox text={upload.error} />
      <ErrorBox text={submit.error} />
      {(upload.ok || submit.ok) && <p className="ok">{upload.ok ?? submit.ok}</p>}
    </>
  );
}

function Decide({ id, stage, after }: { id: string; stage: string; after: () => Promise<unknown> }) {
  const [reason, setReason] = useState("");
  const act = useAction();
  if (!stage.endsWith("_REVIEW")) return null;
  const send = (decision: string) =>
    act.run(async () => {
      await api(WORKFLOW, `/batches/${id}/decisions`, { body: { decision, ...(reason ? { reason } : {}) } });
      setReason("");
      await after();
    }, `${decision} recorded`);
  return (
    <>
      <h2>Decide</h2>
      <p>
        Reason (required to send back or reject) <input value={reason} onChange={(e) => setReason(e.target.value)} size={60} />
      </p>
      <p>
        <button disabled={act.busy} onClick={() => send("APPROVE")}>
          Approve
        </button>{" "}
        <button disabled={act.busy} onClick={() => send("RETURN")}>
          Send back
        </button>{" "}
        <button disabled={act.busy} onClick={() => send("REJECT")}>
          Reject
        </button>
      </p>
      <ErrorBox text={act.error} />
      {act.ok && <p className="ok">{act.ok}</p>}
    </>
  );
}

function Override({ id, candidates, after }: { id: string; candidates: string[]; after: () => Promise<unknown> }) {
  const [candidateId, setCandidate] = useState("");
  const [reason, setReason] = useState("");
  const act = useAction();
  if (candidates.length === 0) return null;
  const chosen = candidateId || candidates[0]!;
  return (
    <>
      <h2>Override an ineligible candidate</h2>
      <p>
        <select value={chosen} onChange={(e) => setCandidate(e.target.value)}>
          {candidates.map((c) => (
            <option key={c}>{c}</option>
          ))}
        </select>{" "}
        Reason <input value={reason} onChange={(e) => setReason(e.target.value)} size={50} />{" "}
        <button
          disabled={act.busy}
          onClick={() => act.run(async () => (await api(WORKFLOW, `/batches/${id}/overrides`, { body: { candidateId: chosen, reason } }), setReason(""), await after()), "Override recorded")}
        >
          Override
        </button>
      </p>
      <ErrorBox text={act.error} />
      {act.ok && <p className="ok">{act.ok}</p>}
    </>
  );
}

// ---------------------------------------------------------------- State office tools
interface RuleRow {
  version: number;
  definition: { minAttendancePct: number; minTheoryMarks: number; practical?: { minMarks: number } };
  reason: string;
  createdAt: string;
}

export function StatePage() {
  const batches = usePoll(() => api<Batch[]>(WORKFLOW, "/batches"), []);
  const known = [...new Set((batches.data ?? []).map((b) => b.courseId))];
  const [course, setCourse] = useState("");
  const courseId = course || known[0] || "";
  return (
    <section>
      <h1>State office</h1>
      <p>
        Course <input list="state-courses" value={courseId} onChange={(e) => setCourse(e.target.value)} size={40} />
        <datalist id="state-courses">
          {known.map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
      </p>
      {courseId && <Rules courseId={courseId} />}
      <CancelCertificate />
    </section>
  );
}

function Rules({ courseId }: { courseId: string }) {
  const rules = usePoll(() => api<RuleRow[]>(WORKFLOW, `/courses/${courseId}/rules`), [courseId]);
  const latest = rules.data?.[rules.data.length - 1];
  const [att, setAtt] = useState("");
  const [theory, setTheory] = useState("");
  const [practical, setPractical] = useState("");
  const [reason, setReason] = useState("");
  const act = useAction();
  const d = latest?.definition;
  const num = (v: string, fallback?: number) => (v === "" ? fallback : Number(v));
  return (
    <>
      <h2>Course rules</h2>
      <ErrorBox text={rules.error} />
      <table>
        <thead>
          <tr>
            <th>Version</th>
            <th>Attendance %</th>
            <th>Theory</th>
            <th>Practical</th>
            <th>Reason</th>
            <th>Published</th>
          </tr>
        </thead>
        <tbody>
          {(rules.data ?? []).map((r) => (
            <tr key={r.version}>
              <td>v{r.version}</td>
              <td>{r.definition.minAttendancePct}</td>
              <td>{r.definition.minTheoryMarks}</td>
              <td>{r.definition.practical?.minMarks ?? "none"}</td>
              <td>{r.reason}</td>
              <td>{fmt(r.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h3>Publish a new version</h3>
      <p>
        Attendance % <input value={att} placeholder={String(d?.minAttendancePct ?? "")} onChange={(e) => setAtt(e.target.value)} size={5} /> Theory{" "}
        <input value={theory} placeholder={String(d?.minTheoryMarks ?? "")} onChange={(e) => setTheory(e.target.value)} size={5} /> Practical{" "}
        <input value={practical} placeholder={String(d?.practical?.minMarks ?? "")} onChange={(e) => setPractical(e.target.value)} size={5} /> Reason{" "}
        <input value={reason} onChange={(e) => setReason(e.target.value)} size={40} />{" "}
        <button
          disabled={act.busy || !d}
          onClick={() =>
            act.run(async () => {
              const p = num(practical, d!.practical?.minMarks);
              await api(WORKFLOW, `/courses/${courseId}/rules`, {
                body: {
                  definition: {
                    minAttendancePct: num(att, d!.minAttendancePct),
                    minTheoryMarks: num(theory, d!.minTheoryMarks),
                    ...(p !== undefined ? { practical: { minMarks: p } } : {}),
                  },
                  reason,
                },
              });
              setAtt("");
              setTheory("");
              setPractical("");
              setReason("");
              await rules.reload();
            }, "New version published")
          }
        >
          Publish
        </button>
      </p>
      <p className="hint">Empty fields keep the latest version's value. Batches already submitted keep the version they were pinned to.</p>
      <ErrorBox text={act.error} />
      {act.ok && <p className="ok">{act.ok}</p>}
    </>
  );
}

interface FeedPage {
  events: Array<{ seq: number; event: { type: string; payload: { certificateId?: string; number?: string } } }>;
  nextSeq: number;
  hasMore: boolean;
}

/**
 * Cancel takes the certificate's id, and no API looks a certificate up by number. The state office
 * can read certificate's event feed, so the number is resolved from its certificate.issued event.
 */
async function certificateIdFor(number: string): Promise<string> {
  let after = 0;
  for (;;) {
    const page = await api<FeedPage>(CERTIFICATE, `/internal/events?afterSeq=${after}&limit=1000`);
    const hit = page.events.find((e) => e.event.type === "certificate.issued" && e.event.payload.number === number);
    if (hit) return hit.event.payload.certificateId!;
    if (!page.hasMore) throw new Error(`no certificate ${number}`);
    after = page.nextSeq;
  }
}

function CancelCertificate() {
  const [number, setNumber] = useState("");
  const [reason, setReason] = useState("");
  const act = useAction();
  return (
    <>
      <h2>Cancel a certificate</h2>
      <p>
        Number <input value={number} onChange={(e) => setNumber(e.target.value.trim().toUpperCase())} placeholder="SP-XXXX-XXXX-XX" /> Reason{" "}
        <input value={reason} onChange={(e) => setReason(e.target.value)} size={40} />{" "}
        <button
          disabled={act.busy || !number}
          onClick={() =>
            act.run(async () => {
              const id = await certificateIdFor(number);
              await api(CERTIFICATE, `/certificates/${id}/cancel`, { body: { reason } });
            }, `${number} cancelled. Cancellation is final.`)
          }
        >
          Cancel certificate
        </button>
      </p>
      <ErrorBox text={act.error} />
      {act.ok && (
        <p className="ok">
          {act.ok} <Link to={`/verify/${number}`}>Check it</Link>
        </p>
      )}
    </>
  );
}

// ---------------------------------------------------------------- 4. Public verify
export function VerifyPage() {
  const { number } = useParams();
  const [input, setInput] = useState(number ?? "");
  const nav = useNavigate();
  const result = usePoll(
    () => (number ? api<VerifyResult>(VERIFICATION, `/api/verify/${encodeURIComponent(number)}`) : Promise.resolve(undefined)),
    [number],
  );
  const r = result.data;
  return (
    <section>
      <h1>Verify a certificate</h1>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          nav(`/verify/${encodeURIComponent(input.trim().toUpperCase())}`);
        }}
      >
        <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="SP-XXXX-XXXX-XX" size={24} /> <button>Verify</button>
      </form>
      <ErrorBox text={result.error} />
      {r && (
        <div className={`result ${r.status}`}>
          <h2>{r.status}</h2>
          {r.status === "NOT_FOUND" ? (
            <p>No certificate with number {r.number} exists.</p>
          ) : (
            <table>
              <tbody>
                <tr>
                  <th>Number</th>
                  <td>{r.number}</td>
                </tr>
                <tr>
                  <th>Holder</th>
                  <td>{r.holderName}</td>
                </tr>
                <tr>
                  <th>Course</th>
                  <td>{r.course}</td>
                </tr>
                <tr>
                  <th>Centre</th>
                  <td>{r.centre}</td>
                </tr>
                <tr>
                  <th>Issued</th>
                  <td>{r.issuedAt}</td>
                </tr>
                {r.replacedBy && (
                  <tr>
                    <th>Replaced by</th>
                    <td>
                      <Link to={`/verify/${r.replacedBy}`} onClick={() => setInput(r.replacedBy!)}>
                        {r.replacedBy}
                      </Link>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          )}
        </div>
      )}
    </section>
  );
}
