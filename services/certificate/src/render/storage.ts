import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import type { Readable } from "node:stream";

/** A-24: PDFs on a local volume, addressed by deterministic keys. Next step: S3-compatible storage. */
export interface PdfStore {
  put(key: string, bytes: Buffer): Promise<void>;
  open(key: string): Promise<Readable | null>;
}

export function fileStore(root: string): PdfStore {
  const base = resolve(root);
  const pathOf = (key: string) => {
    const p = resolve(base, key);
    if (!p.startsWith(base + sep)) throw new Error(`pdf key escapes store: ${key}`);
    return p;
  };
  return {
    /** Temp file then rename: readers never see a half-written PDF, and re-renders overwrite atomically. */
    async put(key, bytes) {
      const p = pathOf(key);
      await mkdir(dirname(p), { recursive: true });
      const tmp = `${p}.${randomUUID()}.tmp`;
      await writeFile(tmp, bytes);
      await rename(tmp, p);
    },
    async open(key) {
      const p = pathOf(key);
      try {
        if (!(await stat(p)).isFile()) return null;
      } catch {
        return null;
      }
      return createReadStream(p);
    },
  };
}
