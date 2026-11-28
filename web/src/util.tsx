import { useEffect, useRef, useState } from "react";
import { ApiError } from "./api";

/**
 * Live updates by polling the open page every 3 s (SSE is planned, see README Known limitations).
 * Returns the latest data, the last error, and reload() for use after an action.
 */
export function usePoll<T>(load: () => Promise<T>, deps: unknown[], everyMs = 3000) {
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<string | undefined>();
  const loadRef = useRef(load);
  loadRef.current = load;
  const reload = async () => {
    try {
      setData(await loadRef.current());
      setError(undefined);
    } catch (e) {
      setError(errorText(e));
    }
  };
  useEffect(() => {
    void reload();
    const t = setInterval(() => void reload(), everyMs);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return { data, error, reload };
}

export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    const details = (e.body.errors ?? []).map((x) => (x.row ? `row ${x.row}, ${x.column}: ${x.message}` : `${x.path ?? ""} ${x.message}`));
    return [`${e.status} ${e.message}`, ...details].join("\n");
  }
  return e instanceof Error ? e.message : String(e);
}

export const fmt = (iso?: string | null) => (iso ? new Date(iso).toLocaleString() : "");

export function ErrorBox({ text }: { text?: string }) {
  return text ? <pre className="error">{text}</pre> : null;
}

/** Runs an action, shows its error, and calls `after` on success. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [ok, setOk] = useState<string>();
  async function run(f: () => Promise<unknown>, okText = "Done") {
    setBusy(true);
    setError(undefined);
    setOk(undefined);
    try {
      await f();
      setOk(okText);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, ok, run };
}
