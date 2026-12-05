import { extname, isAbsolute, resolve } from "node:path";
import {
  activateSelection,
  CatalogSelectionError,
  initializeSelectionRoot,
  readLocalInput,
  replaceActiveSelection,
  withdrawSelection,
  writeNewLocalOutput,
} from "../src/modules/catalog-publication/local-selection";
import {
  createSyntheticIntake,
  isSyntheticFixtureId,
  prepareSyntheticPublication,
} from "../src/modules/catalog-publication/synthetic-snapshots";

const usage = `Synthetic catalog rehearsal only — no real activation authority
  materialize --fixture a|b --input ABS.csv --intake-approvals ABS.json
  prepare --fixture a|b --input ABS.csv --intake-approvals ABS.json --candidate ABS.json --publication-approval ABS.json --approved-at ISO --window-seconds N
  init --root ABS
  activate --root ABS --candidate ABS.json --publication-approval ABS.json --evaluated-at ISO
  replace --root ABS --candidate ABS.json --publication-approval ABS.json --evaluated-at ISO
  withdraw --root ABS`;

class UsageError extends Error {}
class RehearsalInputError extends Error {}

function flags(args: string[], names: readonly string[]) {
  if (args.length !== names.length * 2) throw new UsageError();
  const result = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i];
    const value = args[i + 1];
    if (
      !names.includes(name) ||
      result.has(name) ||
      !value ||
      value.startsWith("--")
    ) {
      throw new UsageError();
    }
    result.set(name, value);
  }
  return (key: string) => {
    const value = result.get(key);
    if (value === undefined) throw new UsageError();
    return value;
  };
}

function paths(
  values: readonly (readonly [string, ".csv" | ".json"])[],
): string[] {
  const seen = new Set<string>();
  return values.map(([value, extension]) => {
    if (!isAbsolute(value) || extname(value).toLowerCase() !== extension) {
      throw new UsageError();
    }
    const name = resolve(value);
    const key = process.platform === "win32" ? name.toLowerCase() : name;
    if (seen.has(key)) throw new UsageError();
    seen.add(key);
    // Storage checks the original path, not an alias normalized for comparison.
    return value;
  });
}

async function main(argv: string[]): Promise<void> {
  const [command, ...args] = argv;
  if (command === "materialize" || command === "prepare") {
    const get = flags(args, [
      "--fixture",
      "--input",
      "--intake-approvals",
      ...(command === "prepare"
        ? [
            "--candidate",
            "--publication-approval",
            "--approved-at",
            "--window-seconds",
          ]
        : []),
    ]);
    const id = get("--fixture");
    if (!isSyntheticFixtureId(id)) throw new UsageError();
    const pair = [
      [get("--input"), ".csv"],
      [get("--intake-approvals"), ".json"],
    ] as const;
    if (command === "materialize") {
      const [input, approval] = paths(pair);
      const fixed = createSyntheticIntake(id);
      await writeNewLocalOutput(input, fixed.intakeBytes);
      await writeNewLocalOutput(approval, fixed.intakeApprovalBytes);
      console.log(`Synthetic-only intake pair materialized: ${id}`);
      return;
    }
    const [input, approval, candidate, publicationApproval] = paths([
      ...pair,
      [get("--candidate"), ".json"],
      [get("--publication-approval"), ".json"],
    ]);
    const seconds = get("--window-seconds");
    if (!/^[1-9]\d{0,3}$/u.test(seconds) || Number(seconds) > 3600)
      throw new UsageError();
    const known = createSyntheticIntake(id);
    const prepared = prepareSyntheticPublication(
      id,
      await readLocalInput(input, known.intakeBytes.byteLength),
      await readLocalInput(approval, known.intakeApprovalBytes.byteLength),
      get("--approved-at"),
      Number(seconds),
    );
    if (!prepared) throw new RehearsalInputError();
    await writeNewLocalOutput(candidate, prepared.candidateBytes);
    await writeNewLocalOutput(
      publicationApproval,
      prepared.publicationApprovalBytes,
    );
    console.log(
      `Synthetic-only candidate and exercise decision prepared: ${id}`,
    );
    return;
  }
  if (command === "init" || command === "withdraw") {
    const get = flags(args, ["--root"]);
    const root = get("--root");
    if (!isAbsolute(root)) throw new UsageError();
    if (command === "init") {
      await initializeSelectionRoot(root);
      console.log("Synthetic-only rehearsal root initialized.");
    } else {
      await withdrawSelection(root);
      console.log("Synthetic-only selection withdrawn.");
    }
    return;
  }
  if (command === "activate" || command === "replace") {
    const get = flags(args, [
      "--root",
      "--candidate",
      "--publication-approval",
      "--evaluated-at",
    ]);
    const root = get("--root");
    if (!isAbsolute(root)) throw new UsageError();
    const [candidate, approval] = paths([
      [get("--candidate"), ".json"],
      [get("--publication-approval"), ".json"],
    ]);
    const select =
      command === "activate" ? activateSelection : replaceActiveSelection;
    const snapshot = await select(
      root,
      await readLocalInput(candidate, 1024 * 1024),
      await readLocalInput(approval, 1024 * 1024),
      get("--evaluated-at"),
    );
    console.log(
      `Synthetic-only selection ${command === "activate" ? "activated" : "replaced"}: ${snapshot.snapshotId}`,
    );
    return;
  }
  throw new UsageError();
}

void main(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof UsageError) {
    console.error(usage);
    process.exitCode = 2;
  } else if (error instanceof CatalogSelectionError) {
    console.error(`Synthetic catalog rehearsal refused: ${error.code}`);
    process.exitCode = 1;
  } else if (error instanceof RehearsalInputError) {
    console.error(
      "Synthetic catalog rehearsal refused: input_not_fixed_synthetic_pair",
    );
    process.exitCode = 1;
  } else {
    console.error("Synthetic catalog rehearsal failed: unexpected_error");
    process.exitCode = 1;
  }
});
