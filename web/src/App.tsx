import { useState, type ReactNode } from "react";
import { BrowserRouter, Link, Navigate, Route, Routes, useNavigate } from "react-router";
import { getSession, setSession, type Role, type Session } from "./api";
import { BatchPage, CentrePage, homeFor, LoginPage, QueuePage, StatePage, VerifyPage } from "./pages";

function Guard({ session, roles, children }: { session: Session | null; roles?: Role[]; children: ReactNode }) {
  if (!session) return <Navigate to="/login" replace />;
  if (roles && !roles.includes(session.role)) return <Navigate to={homeFor(session)} replace />;
  return <>{children}</>;
}

function Nav({ session, onLogout }: { session: Session | null; onLogout: () => void }) {
  const nav = useNavigate();
  return (
    <nav>
      <strong>SkillPass</strong>
      {session?.role === "CENTRE" && <Link to="/centre">My batches</Link>}
      {session && session.role !== "CENTRE" && <Link to="/queue">My queue</Link>}
      {session?.role === "STATE_OFFICE" && <Link to="/state">State office</Link>}
      <Link to="/verify">Verify</Link>
      <span className="spacer" />
      {session ? (
        <>
          <span>
            {session.name} ({session.role})
          </span>
          <button
            onClick={() => {
              onLogout();
              nav("/login");
            }}
          >
            Sign out
          </button>
        </>
      ) : (
        <Link to="/login">Sign in</Link>
      )}
    </nav>
  );
}

export default function App() {
  const [session, setState] = useState<Session | null>(getSession());
  const onLogin = (s: Session) => setState(s);
  const onLogout = () => {
    setSession(null);
    setState(null);
  };
  return (
    <BrowserRouter>
      <Nav session={session} onLogout={onLogout} />
      <main>
        <Routes>
          <Route path="/login" element={<LoginPage onLogin={onLogin} />} />
          <Route path="/verify" element={<VerifyPage />} />
          <Route path="/verify/:number" element={<VerifyPage />} />
          <Route path="/centre" element={<Guard session={session} roles={["CENTRE"]}><CentrePage /></Guard>} />
          <Route path="/queue" element={<Guard session={session} roles={["DISTRICT_OFFICER", "QUALITY", "STATE_OFFICE"]}><QueuePage /></Guard>} />
          <Route path="/state" element={<Guard session={session} roles={["STATE_OFFICE"]}><StatePage /></Guard>} />
          <Route path="/batches/:id" element={<Guard session={session}><BatchPage /></Guard>} />
          <Route path="*" element={<Navigate to={session ? homeFor(session) : "/login"} replace />} />
        </Routes>
      </main>
    </BrowserRouter>
  );
}
