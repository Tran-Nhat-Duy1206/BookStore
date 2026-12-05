import {
  CatalogSelectionError,
  readSelection,
  type CatalogSelectionFailure,
} from "./local-selection";
import type { PublicationCandidateSnapshot } from "./validate-snapshot";

type RehearsalEnv = Readonly<Record<string, string | undefined>>;

export function isCatalogRehearsalEnabled(env?: RehearsalEnv): boolean {
  // Keep a direct NODE_ENV check in the default path so a production bundle
  // cannot opt in by changing an unrelated runtime environment value.
  if (env === undefined) {
    return (
      process.env.NODE_ENV === "development" &&
      process.env.CATALOG_PUBLICATION_REHEARSAL === "1"
    );
  }
  return (
    env.NODE_ENV === "development" && env.CATALOG_PUBLICATION_REHEARSAL === "1"
  );
}

export type SelectedCatalogResult =
  | { ok: true; snapshot: PublicationCandidateSnapshot }
  | { ok: false; code: "disabled" | CatalogSelectionFailure };

/** A fresh, fail-closed server read. No stale, previous, or fixture fallback. */
export async function readSelectedCatalog(
  env?: RehearsalEnv,
  evaluatedAt = new Date().toISOString(),
): Promise<SelectedCatalogResult> {
  if (!isCatalogRehearsalEnabled(env)) return { ok: false, code: "disabled" };
  const root = (env ?? process.env).CATALOG_PUBLICATION_REHEARSAL_ROOT;
  if (!root) return { ok: false, code: "invalid_root" };
  try {
    return { ok: true, snapshot: await readSelection(root, evaluatedAt) };
  } catch (error) {
    return {
      ok: false,
      code: error instanceof CatalogSelectionError ? error.code : "io_failed",
    };
  }
}
