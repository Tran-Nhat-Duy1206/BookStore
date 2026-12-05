import type { RealCatalogSelection } from "./real-selection";

type Env = Readonly<Record<string, string | undefined>>;
export type StorefrontMode = "legacy" | "real" | "invalid";

function absoluteLocalPath(value: string | undefined): value is string {
  return (
    typeof value === "string" &&
    value.length <= 4096 &&
    !/^[\\/]{2}|\p{Cc}/u.test(value) &&
    (value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value))
  );
}

/** Pure routing decision; safe to use before any filesystem or catalog lookup. */
export function resolveStorefrontMode(env: Env = process.env): StorefrontMode {
  const requested =
    env.DATA_SOURCE === "real" ||
    env.REAL_CATALOG_ENABLED !== undefined ||
    env.REAL_CATALOG_SELECTION_DIR !== undefined ||
    env.REAL_CATALOG_PUBLIC_KEY_PATH !== undefined;
  if (!requested) return "legacy";
  if (
    env.DATA_SOURCE !== "real" ||
    env.REAL_CATALOG_ENABLED !== "1" ||
    !absoluteLocalPath(env.REAL_CATALOG_SELECTION_DIR) ||
    !absoluteLocalPath(env.REAL_CATALOG_PUBLIC_KEY_PATH) ||
    env.CATALOG_SYNTHETIC_PREVIEW === "1" ||
    env.CATALOG_PUBLICATION_REHEARSAL === "1" ||
    env.CATALOG_PUBLICATION_REHEARSAL_ROOT !== undefined
  )
    return "invalid";
  return "real";
}

type PublicSelection = Pick<RealCatalogSelection, "snapshot" | "contact">;
export type RealCatalogRead =
  | ({ ok: true } & PublicSelection)
  | { ok: false; reason: "disabled" | "unavailable" };

/** No cache, previous-state read, fixture fallback, or private evidence output. */
export async function readRealCatalog(
  env: Env = process.env,
): Promise<RealCatalogRead> {
  if (resolveStorefrontMode(env) !== "real")
    return { ok: false, reason: "disabled" };
  try {
    const { readRealSelection } = await import("./real-selection");
    const { snapshot, contact } = await readRealSelection(
      env.REAL_CATALOG_SELECTION_DIR!,
      env.REAL_CATALOG_PUBLIC_KEY_PATH!,
    );
    return { ok: true, snapshot, contact };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}
