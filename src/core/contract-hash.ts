import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

export type ContractHashes = Record<string, string | null>;

/** What each frozen file looks like right now; `null` = the design named a file that is not there. */
export async function contractHashes(cwd: string, paths: readonly string[]): Promise<ContractHashes> {
  const out: ContractHashes = {};
  for (const path of paths) {
    const file = isAbsolute(path) ? path : join(cwd, path);
    try {
      out[path] = createHash("sha256").update(await readFile(file)).digest("hex").slice(0, 16);
    } catch (error: unknown) {
      // Missing contract file is reported as null rather than thrown.
      if ((error as { code?: string } | null)?.code !== "ENOENT") {
        console.error("[contract-hash] could not read file", path, error);
      }
      out[path] = null;
    }
  }
  return out;
}

/** Files whose content moved since the baseline — edits, deletions and late additions alike. */
export function changedContracts(before: ContractHashes, after: ContractHashes): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((key) => (before[key] ?? null) !== (after[key] ?? null)).sort();
}
