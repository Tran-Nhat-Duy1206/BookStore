import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  activateSelection,
  initializeSelectionRoot,
  readSelection,
  replaceActiveSelection,
  SELECTION_FILE,
  SELECTION_LOCK,
  withdrawSelection,
} from "../../src/modules/catalog-publication/local-selection";
import {
  isCatalogRehearsalEnabled,
  readSelectedCatalog,
} from "../../src/modules/catalog-publication/local-source";
import {
  createSyntheticFixture,
  SYNTHETIC_EVALUATED_AT,
} from "../../src/modules/catalog-publication/synthetic-snapshots";
import { validatePublicationSnapshot } from "../../src/modules/catalog-publication/validate-snapshot";

const fixtureWindowSeconds = 900;
const expiresAt = new Date(
  Date.parse(SYNTHETIC_EVALUATED_AT) + fixtureWindowSeconds * 1_000,
).toISOString();
const tempParent = realpathSync(tmpdir());
const ownedRoots = new Map<string, ReturnType<typeof ownedIdentity>>();

function ownedIdentity(path: string) {
  const stat = lstatSync(path, { bigint: true });
  expect(stat.isDirectory()).toBe(true);
  return { dev: stat.dev, ino: stat.ino };
}

function scratch() {
  const root = mkdtempSync(
    join(tempParent, "bookstore-local-publication-test-"),
  );
  ownedRoots.set(root, ownedIdentity(root));
  return root;
}

afterEach(() => {
  for (const [root, identity] of ownedRoots) {
    // Only these exact paths, returned by mkdtemp and still owned, are removed.
    expect(realpathSync(root)).toBe(root);
    expect(ownedIdentity(root)).toEqual(identity);
    rmSync(root, { recursive: true, force: true });
    ownedRoots.delete(root);
  }
});

function expectedSnapshot(id: "a" | "b") {
  const fixture = createSyntheticFixture(id);
  const verified = validatePublicationSnapshot(
    fixture.candidateBytes,
    fixture.publicationApprovalBytes,
    SYNTHETIC_EVALUATED_AT,
  );
  if (!verified.ok) throw new Error("Synthetic test fixture did not validate");
  return verified.snapshot;
}

async function select(root: string, id: "a" | "b" = "a", replace = false) {
  const fixture = createSyntheticFixture(id);
  const command = replace ? replaceActiveSelection : activateSelection;
  return command(
    root,
    fixture.candidateBytes,
    fixture.publicationApprovalBytes,
    SYNTHETIC_EVALUATED_AT,
  );
}

function serialize(value: unknown) {
  return Buffer.from(JSON.stringify(value));
}

function rootForSource(root: string): Record<string, string | undefined> {
  return {
    NODE_ENV: "development",
    CATALOG_PUBLICATION_REHEARSAL: "1",
    CATALOG_PUBLICATION_REHEARSAL_ROOT: root,
  };
}

describe("synthetic local catalog selection", () => {
  it("selects validated bytes and returns only the public snapshot", async () => {
    const root = join(scratch(), "selection-root");
    await initializeSelectionRoot(root);
    await expect(
      readSelection(root, SYNTHETIC_EVALUATED_AT),
    ).rejects.toMatchObject({ code: "selection_missing" });
    await select(root);
    const loaded = await readSelectedCatalog(
      rootForSource(root),
      SYNTHETIC_EVALUATED_AT,
    );
    expect(loaded).toEqual({ ok: true, snapshot: expectedSnapshot("a") });
    for (const key of [
      "quantity",
      "reviewedAt",
      "approvedAt",
      "validUntil",
      "snapshotSha256",
      "candidateBase64",
      "approvalBase64",
      "stock",
    ]) {
      expect(JSON.stringify(loaded)).not.toContain(`\"${key}\":`);
    }
  });

  it("replaces the selector and supports explicit withdrawal without fallback", async () => {
    const root = join(scratch(), "selection-root");
    await initializeSelectionRoot(root);
    await expect(select(root, "b", true)).rejects.toMatchObject({
      code: "selection_not_active",
    });
    await select(root, "a");
    const selector = join(root, SELECTION_FILE);
    const first = readFileSync(selector);
    const firstIdentity = lstatSync(selector, { bigint: true });
    await expect(select(root, "b")).rejects.toMatchObject({
      code: "selection_already_active",
    });
    expect(readFileSync(selector)).toEqual(first);
    await select(root, "b", true);
    const replacementIdentity = lstatSync(selector, { bigint: true });
    expect(replacementIdentity.dev).toBe(firstIdentity.dev);
    expect(replacementIdentity.ino).not.toBe(firstIdentity.ino);
    expect(readFileSync(selector)).not.toEqual(first);
    expect(readdirSync(root)).not.toContain(SELECTION_LOCK);
    expect(
      readdirSync(root).some((name) =>
        name.startsWith(".catalog-rehearsal-pending-"),
      ),
    ).toBe(false);
    expect(await readSelection(root, SYNTHETIC_EVALUATED_AT)).toEqual(
      expectedSnapshot("b"),
    );
    // A previous selector copied into a different file must never be discovered.
    writeFileSync(join(root, "prior-selection.json"), first, { flag: "wx" });
    await withdrawSelection(root);
    await expect(
      readSelection(root, SYNTHETIC_EVALUATED_AT),
    ).rejects.toMatchObject({ code: expect.any(String) });
    expect(readFileSync(join(root, "prior-selection.json"))).toEqual(first);
    expect(JSON.parse(readFileSync(selector, "utf8"))).toEqual({
      schemaVersion: 1,
      state: "withdrawn",
    });
  });

  it("rejects a byte-drifted replacement before mutating the current selector", async () => {
    const root = join(scratch(), "selection-root");
    await initializeSelectionRoot(root);
    await select(root);
    const selector = join(root, SELECTION_FILE);
    const before = readFileSync(selector);
    const fixture = createSyntheticFixture("b");
    const drifted = Buffer.concat([
      Buffer.from(fixture.candidateBytes),
      Buffer.from("\n"),
    ]);
    await expect(
      replaceActiveSelection(
        root,
        drifted,
        fixture.publicationApprovalBytes,
        SYNTHETIC_EVALUATED_AT,
      ),
    ).rejects.toThrow();
    expect(readFileSync(selector)).toEqual(before);
    expect(await readSelection(root, SYNTHETIC_EVALUATED_AT)).toEqual(
      expectedSnapshot("a"),
    );
  });

  it("revalidates selected bytes for digest drift and validity at each read", async () => {
    const root = join(scratch(), "selection-root");
    await initializeSelectionRoot(root);
    await select(root);
    const selector = join(root, SELECTION_FILE);
    const before = readFileSync(selector);
    await expect(readSelection(root, expiresAt)).rejects.toMatchObject({
      code: expect.any(String),
    });
    expect(readFileSync(selector)).toEqual(before);
    const selected = JSON.parse(before.toString("utf8")) as {
      candidateBase64: string;
    };
    selected.candidateBase64 = Buffer.concat([
      Buffer.from(selected.candidateBase64, "base64"),
      Buffer.from("\n"),
    ]).toString("base64");
    writeFileSync(selector, serialize(selected));
    await expect(
      readSelection(root, SYNTHETIC_EVALUATED_AT),
    ).rejects.toMatchObject({ code: expect.any(String) });
  });

  it("does not return an older selection after corruption or selector loss", async () => {
    const root = join(scratch(), "selection-root");
    await initializeSelectionRoot(root);
    await select(root);
    const selector = join(root, SELECTION_FILE);
    renameSync(selector, join(root, "retained-selector.json"));
    await expect(
      readSelection(root, SYNTHETIC_EVALUATED_AT),
    ).rejects.toMatchObject({ code: expect.any(String) });
    writeFileSync(selector, "{", { flag: "wx" });
    await expect(
      readSelection(root, SYNTHETIC_EVALUATED_AT),
    ).rejects.toMatchObject({ code: expect.any(String) });
  });

  it("refuses to adopt existing directories and selectors with multiple hard links", async () => {
    const work = scratch();
    await expect(initializeSelectionRoot(work)).rejects.toMatchObject({
      code: "root_already_exists",
    });
    const root = join(work, "selection-root");
    await initializeSelectionRoot(root);
    await select(root);
    const selector = join(root, SELECTION_FILE);
    const original = readFileSync(selector);
    const alias = join(work, "selector-alias.json");
    linkSync(selector, alias);
    await expect(
      readSelection(root, SYNTHETIC_EVALUATED_AT),
    ).rejects.toMatchObject({ code: "unsafe_entry" });
    await expect(select(root, "b")).rejects.toMatchObject({
      code: "unsafe_entry",
    });
    expect(readFileSync(selector)).toEqual(original);
    expect(readFileSync(alias)).toEqual(original);
  });

  it("does not adopt an existing lock or staged bytes after simulated interruption", async () => {
    const root = join(scratch(), "selection-root");
    await initializeSelectionRoot(root);
    await select(root);
    const selector = join(root, SELECTION_FILE);
    const before = readFileSync(selector);
    const lock = join(root, SELECTION_LOCK);
    const staged = join(root, ".catalog-rehearsal-pending-synthetic-test");
    mkdirSync(lock, { mode: 0o700 });
    const interruptedLock = ownedIdentity(lock);
    writeFileSync(staged, "uncommitted bytes", { flag: "wx" });
    await expect(select(root, "b")).rejects.toMatchObject({
      code: "lock_held",
    });
    await expect(withdrawSelection(root)).rejects.toMatchObject({
      code: "lock_held",
    });
    expect(readFileSync(selector)).toEqual(before);
    expect(ownedIdentity(lock)).toEqual(interruptedLock);
    expect(readFileSync(staged, "utf8")).toBe("uncommitted bytes");
    await expect(
      readSelection(root, SYNTHETIC_EVALUATED_AT),
    ).rejects.toMatchObject({
      code: "lock_held",
    });
  });
});

describe("local catalog source environment gate", () => {
  it.each([
    ["development", undefined],
    ["development", ""],
    ["development", "0"],
    ["development", "true"],
    ["development", " 1"],
    ["development", "1 "],
    ["production", "1"],
    ["test", "1"],
    [undefined, "1"],
  ])(
    "rejects NODE_ENV %j and flag %j before looking up a root",
    async (mode, flag) => {
      const env = {
        NODE_ENV: mode,
        CATALOG_PUBLICATION_REHEARSAL: flag,
        get CATALOG_PUBLICATION_REHEARSAL_ROOT(): string {
          throw new Error("disabled read must not inspect the root setting");
        },
      };
      expect(isCatalogRehearsalEnabled(env)).toBe(false);
      expect(
        await readSelectedCatalog(env, SYNTHETIC_EVALUATED_AT),
      ).toMatchObject({
        ok: false,
      });
    },
  );

  it("requires exact development opt-in for selection and never looks elsewhere", async () => {
    const initialized = join(scratch(), "selection-root");
    const unrelated = scratch();
    await initializeSelectionRoot(initialized);
    await select(initialized);
    expect(isCatalogRehearsalEnabled(rootForSource(initialized))).toBe(true);
    expect(
      await readSelectedCatalog(
        rootForSource(initialized),
        SYNTHETIC_EVALUATED_AT,
      ),
    ).toEqual({ ok: true, snapshot: expectedSnapshot("a") });
    expect(
      await readSelectedCatalog(
        rootForSource(unrelated),
        SYNTHETIC_EVALUATED_AT,
      ),
    ).toMatchObject({ ok: false });
  });
});

function cli(...args: string[]) {
  const env = { NODE_ENV: "test", PATH: process.env.PATH } as const;
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/rehearse-catalog-publication.ts", ...args],
    { cwd: process.cwd(), encoding: "utf8", timeout: 15_000, env },
  );
}

function materialize(root: string, id: "a" | "b") {
  const input = join(root, `${id}-intake.csv`);
  const intakeApproval = join(root, `${id}-intake-approval.json`);
  const candidate = join(root, `${id}-candidate.json`);
  const publicationApproval = join(root, `${id}-publication-approval.json`);
  const inputArgs = [
    "--fixture",
    id,
    "--input",
    input,
    "--intake-approvals",
    intakeApproval,
  ];
  expect(cli("materialize", ...inputArgs)).toMatchObject({ status: 0 });
  expect(
    cli(
      "prepare",
      ...inputArgs,
      "--candidate",
      candidate,
      "--publication-approval",
      publicationApproval,
      "--approved-at",
      SYNTHETIC_EVALUATED_AT,
      "--window-seconds",
      String(fixtureWindowSeconds),
    ),
  ).toMatchObject({ status: 0 });
  return { input, intakeApproval, candidate, publicationApproval, inputArgs };
}

function selectArgs(root: string, files: ReturnType<typeof materialize>) {
  return [
    "--root",
    root,
    "--candidate",
    files.candidate,
    "--publication-approval",
    files.publicationApproval,
    "--evaluated-at",
    SYNTHETIC_EVALUATED_AT,
  ];
}

describe("synthetic local catalog CLI", () => {
  it("materializes, reviews, activates, replaces and withdraws exact synthetic fixtures", async () => {
    const work = scratch();
    const root = join(work, "selection-root");
    const a = materialize(work, "a");
    const b = materialize(work, "b");
    expect(cli("init", "--root", root)).toMatchObject({ status: 0 });
    expect(cli("activate", ...selectArgs(root, a))).toMatchObject({
      status: 0,
    });
    expect(await readSelection(root, SYNTHETIC_EVALUATED_AT)).toEqual(
      expectedSnapshot("a"),
    );
    expect(cli("replace", ...selectArgs(root, b))).toMatchObject({ status: 0 });
    expect(await readSelection(root, SYNTHETIC_EVALUATED_AT)).toEqual(
      expectedSnapshot("b"),
    );
    expect(cli("withdraw", "--root", root)).toMatchObject({ status: 0 });
    await expect(
      readSelection(root, SYNTHETIC_EVALUATED_AT),
    ).rejects.toMatchObject({ code: expect.any(String) });
  }, 30_000);

  it("rejects overwrite and unrecognized bytes without echoing private content", () => {
    const work = scratch();
    const a = materialize(work, "a");
    const original = readFileSync(a.input);
    const rerun = cli("materialize", ...a.inputArgs);
    expect(rerun.error).toBeUndefined();
    expect(rerun.status).not.toBe(0);
    expect(readFileSync(a.input)).toEqual(original);
    const altered = Buffer.concat([
      original,
      Buffer.from("\nprivate-sentinel-not-for-output\n"),
    ]);
    writeFileSync(a.input, altered);
    const candidate = join(work, "unexpected-candidate.json");
    const approval = join(work, "unexpected-approval.json");
    const rejected = cli(
      "prepare",
      ...a.inputArgs,
      "--candidate",
      candidate,
      "--publication-approval",
      approval,
      "--approved-at",
      SYNTHETIC_EVALUATED_AT,
      "--window-seconds",
      String(fixtureWindowSeconds),
    );
    expect(rejected.error).toBeUndefined();
    expect(rejected.status).not.toBe(0);
    expect(rejected.stdout + rejected.stderr).not.toContain(
      "private-sentinel-not-for-output",
    );
    expect(readdirSync(work)).not.toContain("unexpected-candidate.json");
    expect(readdirSync(work)).not.toContain("unexpected-approval.json");
  }, 30_000);

  it("rejects a digest-valid snapshot that is not an exact synthetic fixture", async () => {
    const work = scratch();
    const root = join(work, "selection-root");
    const a = materialize(work, "a");
    const altered = JSON.parse(readFileSync(a.candidate, "utf8")) as {
      products: { title: string }[];
    };
    altered.products[0].title = "Nhan đề thử nghiệm không nằm trong danh sách";
    const bytes = serialize(altered);
    writeFileSync(a.candidate, bytes);
    const approval = JSON.parse(
      readFileSync(a.publicationApproval, "utf8"),
    ) as {
      snapshotSha256: string;
    };
    approval.snapshotSha256 = createHash("sha256").update(bytes).digest("hex");
    const approvalBytes = serialize(approval);
    writeFileSync(a.publicationApproval, approvalBytes);
    expect(
      validatePublicationSnapshot(bytes, approvalBytes, SYNTHETIC_EVALUATED_AT)
        .ok,
    ).toBe(true);
    expect(cli("init", "--root", root)).toMatchObject({ status: 0 });
    const run = cli("activate", ...selectArgs(root, a));
    expect(run.error).toBeUndefined();
    expect(run.status).not.toBe(0);
    await expect(
      readSelection(root, SYNTHETIC_EVALUATED_AT),
    ).rejects.toMatchObject({ code: expect.any(String) });
  }, 30_000);
});
