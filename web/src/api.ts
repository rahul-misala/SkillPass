/**
 * Same-origin proxy paths (nginx in compose, Vite in dev), so the browser never makes a
 * cross-origin call and the services need no CORS. Override with VITE_* env at build time.
 */
const env = import.meta.env;
export const WORKFLOW = env.VITE_WORKFLOW_URL ?? "/api/workflow";
export const CERTIFICATE = env.VITE_CERTIFICATE_URL ?? "/api/certificate";
export const VERIFICATION = env.VITE_VERIFICATION_URL ?? "/api/verification";

export type Role = "CENTRE" | "DISTRICT_OFFICER" | "QUALITY" | "STATE_OFFICE";
export interface Session {
  token: string;
  role: Role;
  name: string;
  sub: string;
}

/** The JWT lives in memory only: a reload signs you out. */
let session: Session | null = null;
export const getSession = () => session;
export const setSession = (s: Session | null) => {
  session = s;
};

type ProblemBody = { title?: string; errors?: Array<{ row?: number; column?: string; path?: string; message: string }> } & Record<string, unknown>;

export class ApiError extends Error {
  readonly status: number;
  readonly body: ProblemBody;
  constructor(status: number, body: ProblemBody) {
    super(body?.title ?? `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

export async function api<T = unknown>(base: string, path: string, init: { method?: string; body?: unknown; csv?: string } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (session) headers.authorization = `Bearer ${session.token}`;
  let body: string | undefined;
  if (init.csv !== undefined) {
    headers["content-type"] = "text/csv";
    body = init.csv;
  } else if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  const res = await fetch(`${base}${path}`, { method: init.method ?? (body ? "POST" : "GET"), headers, body });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) throw new ApiError(res.status, data);
  return data as T;
}

export async function login(email: string, password: string): Promise<Session> {
  const r = await api<{ token: string; role: Role; name: string }>(WORKFLOW, "/auth/login", { body: { email, password } });
  const payload = JSON.parse(atob(r.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { sub: string };
  const s = { token: r.token, role: r.role, name: r.name, sub: payload.sub };
  setSession(s);
  return s;
}

export interface Batch {
  id: string;
  stage: string;
  courseId: string;
  centreId: string;
  currentRevision: number;
  createdAt: string;
  stageDueAt?: string | null;
}
export interface Eligibility {
  ruleVersion: number;
  pinned: boolean;
  candidates: Array<{ candidateId: string; eligible: boolean; reasons: string[]; override?: { actorId: string; reason: string } | null }>;
}
export interface VerifyResult {
  number: string;
  status: "VALID" | "CANCELLED" | "REPLACED" | "NOT_FOUND";
  holderName?: string;
  course?: string;
  centre?: string;
  issuedAt?: string;
  replacedBy?: string;
}
