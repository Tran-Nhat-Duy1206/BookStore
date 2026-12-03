import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  assertEphemeralFileCustody,
  assertOwned,
  assertReady,
  ephemeralEvidenceLabels,
  inspectTar,
  parseHostPathDiagnosticArgs,
  parseRehearsalArgs,
  rehearse,
  trustedPath,
  validateEphemeralTrust,
  validateReceipt,
  validateTrust,
} from "../../scripts/rehearse-fixture-staging.mjs";

const source = "cf4effd47a50c94b7c03845ce3765eee8ce1fddf";
const tree = "5cdf19629fe743ae495465b88f3d194a3cebafbe";
const digest = "a".repeat(64);
const syntheticPrivate = "PRIVATE_REHEARSAL_SENTINEL_DO_NOT_EMIT";
const payload = Buffer.from("inert fixture bytes\n");
const sha256 = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

const inventory = {
  entries: [
    { path: "fixture", type: "directory" },
    {
      path: "fixture/catalog.txt",
      type: "file",
      size: payload.length,
      sha256: sha256(payload),
    },
    {
      path: "fixture/catalog-link",
      type: "symlink",
      target: "catalog.txt",
    },
  ],
  totalBytes: payload.length,
};

function receipt() {
  return {
    schemaVersion: 1,
    artifact: "staging-demo.tar.gz",
    sha256: digest,
    provenance: {
      sourceSha: source,
      sourceTree: tree,
      buildId: "inert-build-01",
      node: "v24.19.0",
      pnpm: "11.7.0",
      next: "16.4.5",
      typescript: "6.0.3",
      platform: "linux",
      arch: "x64",
      dependencyInputs: {
        "package.json": "b".repeat(64),
        "pnpm-lock.yaml": "c".repeat(64),
        "pnpm-workspace.yaml": "d".repeat(64),
      },
      buildSourceBinding:
        "Existing fixture build from this isolated checkout; build ID does not independently attest provenance.",
    },
    shimOmission: {
      schemaVersion: 1,
      count: 5,
      entries: [
        {
          scope: "package-local",
          tool: "playwright",
          owner: { name: "@playwright/test", version: "1.65.0" },
          provider: { name: "playwright", version: "1.65.0" },
          bin: "playwright-cli",
        },
        {
          scope: "package-local",
          tool: "playwright",
          owner: { name: "next", version: "16.4.5" },
          provider: { name: "@playwright/test", version: "1.65.0" },
          bin: "playwright-test-cli",
        },
        {
          scope: "package-local",
          tool: "prisma",
          owner: { name: "@prisma/client", version: "7.10.1" },
          provider: { name: "prisma", version: "7.10.1" },
          bin: "prisma-cli",
        },
        {
          scope: "shared-virtual-store",
          tool: "playwright",
          owner: null,
          provider: { name: "playwright", version: "1.65.0" },
          bin: "playwright-cli",
        },
        {
          scope: "shared-virtual-store",
          tool: "prisma",
          owner: null,
          provider: { name: "prisma", version: "7.10.1" },
          bin: "prisma-cli",
        },
      ],
    },
    inventory: structuredClone(inventory),
  };
}

type TarInput = {
  name: string;
  type?: string;
  data?: Buffer;
  link?: string;
  mode?: number;
  gnu?: boolean;
};

// Build small independent USTAR/GNU fixtures. No tar executable, extraction, live
// server or network is needed to exercise the archive verifier.
function tarEntry({
  name,
  type = "0",
  data = Buffer.alloc(0),
  link = "",
  mode = 0o644,
  gnu = false,
}: TarInput) {
  const header = Buffer.alloc(512);
  const octal = (offset: number, length: number, value: number) => {
    header.write(
      `${value.toString(8).padStart(length - 1, "0")}\0`,
      offset,
      length,
      "ascii",
    );
  };
  header.write(name, 0, 100, "utf8");
  octal(100, 8, mode);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, data.length);
  octal(136, 12, 0);
  header.fill(32, 148, 156);
  header.write(type, 156, 1, "ascii");
  header.write(link, 157, 100, "utf8");
  header.write(gnu ? "ustar  \0" : "ustar\x0000", 257, 8, "ascii");
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return Buffer.concat([
    header,
    data,
    Buffer.alloc((512 - (data.length % 512)) % 512),
  ]);
}

const cleanEntries: TarInput[] = [
  { name: "./", type: "5", mode: 0o755 },
  { name: "./fixture/", type: "5", mode: 0o755 },
  { name: "./fixture/catalog.txt", data: payload },
  { name: "./fixture/catalog-link", type: "2", link: "catalog.txt" },
];
const archive = (entries: TarInput[]) =>
  Buffer.concat([...entries.map(tarEntry), Buffer.alloc(1024)]);

const fixtureBody =
  "<main><h1>Cá Tỏ BookStore</h1><p>Người giữ những vì sao</p><p>Tiệm trà cuối chân trời</p><p>Nội dung hư cấu. Chưa mở bán.</p></main>";

describe("fixture artifact trust preflight", () => {
  it("accepts a complete receipt pinned to the requested exact source", () => {
    expect(() => validateReceipt(receipt(), source)).not.toThrow();
  });

  it.each([
    [
      "another source",
      (value: ReturnType<typeof receipt>) => {
        value.provenance.sourceSha = "1".repeat(40);
      },
    ],
    [
      "an invalid tree",
      (value: ReturnType<typeof receipt>) => {
        value.provenance.sourceTree = syntheticPrivate;
      },
    ],
    [
      "an invalid digest",
      (value: ReturnType<typeof receipt>) => {
        value.sha256 = syntheticPrivate;
      },
    ],
    [
      "a path in the archive name",
      (value: ReturnType<typeof receipt>) => {
        value.artifact = `../${syntheticPrivate}`;
      },
    ],
    [
      "an unapproved platform",
      (value: ReturnType<typeof receipt>) => {
        value.provenance.platform = "win32";
      },
    ],
    [
      "a missing dependency digest",
      (value: ReturnType<typeof receipt>) => {
        value.provenance.dependencyInputs["pnpm-lock.yaml"] = "";
      },
    ],
    [
      "an incomplete shim receipt",
      (value: ReturnType<typeof receipt>) => {
        value.shimOmission.count = 4;
      },
    ],
  ] as const)("rejects %s without exposing received data", (_name, mutate) => {
    const value = receipt();
    mutate(value);
    expect(() => validateReceipt(value, source)).toThrow();
    try {
      validateReceipt(value, source);
    } catch (error) {
      expect(String(error)).not.toContain(syntheticPrivate);
    }
  });
});

describe("pinned private acceptance", () => {
  const trustedReceipt = receipt();
  const receiptBytes = Buffer.from(JSON.stringify(trustedReceipt));
  const acceptance = {
    schemaVersion: 1,
    sourceSha: source,
    sourceTree: tree,
    archiveSha256: digest,
    receiptSha256: sha256(receiptBytes),
    relocatedAcceptance: "PASS",
    custody: "private",
    custodyApproval: "approved",
    custodian: "fixture-lab",
    archiveSizeBytes: 4096,
    retentionExpiresUtc: "2099-01-01T00:00:00.000Z",
  };
  const encode = (value: object) => Buffer.from(JSON.stringify(value));
  const record = encode(acceptance);
  const pin = sha256(record);

  it("binds an independently pinned acceptance to the exact private receipt", () => {
    expect(validateTrust(record, receiptBytes, pin)).toEqual(trustedReceipt);
  });

  it("rejects record replacement even when the replacement receipt and record agree", () => {
    const changed = receipt();
    changed.sha256 = "f".repeat(64);
    const changedReceipt = encode(changed);
    const changedRecord = encode({
      ...acceptance,
      archiveSha256: changed.sha256,
      receiptSha256: sha256(changedReceipt),
    });
    expect(() => validateTrust(changedRecord, changedReceipt, pin)).toThrow(
      "Trusted acceptance digest mismatch.",
    );
  });

  it("rejects different receipt bytes even when the parsed fields are identical", () => {
    const changedReceipt = Buffer.concat([receiptBytes, Buffer.from("\n")]);
    expect(() => validateTrust(record, changedReceipt, pin)).toThrow();
  });

  it.each([
    ["non-passing relocation", { relocatedAcceptance: "FAIL" }],
    ["public custody", { custody: "public" }],
    ["missing custody approval", { custodyApproval: "pending" }],
    ["invalid custodian", { custodian: syntheticPrivate }],
    ["excessive archive size", { archiveSizeBytes: 321 * 1024 * 1024 }],
    ["expired retention", { retentionExpiresUtc: "2000-01-01T00:00:00.000Z" }],
    ["incorrect archive digest", { archiveSha256: "e".repeat(64) }],
    ["incorrect source tree", { sourceTree: "1".repeat(40) }],
    ["unknown record field", { unsupportedField: syntheticPrivate }],
  ] as const)(
    "fails closed for %s even with a matching record pin",
    (_label, change) => {
      const changedRecord = encode({ ...acceptance, ...change });
      const check = () =>
        validateTrust(changedRecord, receiptBytes, sha256(changedRecord));
      expect(check).toThrow();
      try {
        check();
      } catch (error) {
        expect(String(error)).not.toContain(syntheticPrivate);
      }
    },
  );
});

describe("archive verification before extraction", () => {
  it("accepts a regular in-tree relative link and inventory-matched payload", () => {
    expect(() => inspectTar(archive(cleanEntries), inventory)).not.toThrow();
  });

  it("handles the GNU long name and long link fields used by the builder", () => {
    const basename = "long-runtime-chunk-".repeat(8) + "catalog.js";
    const path = `fixture/${basename}`;
    const claimed = {
      ...inventory,
      entries: inventory.entries.map((entry) =>
        entry.type === "file"
          ? { ...entry, path }
          : entry.type === "symlink"
            ? { ...entry, target: basename }
            : entry,
      ),
    };
    const members = [
      ...cleanEntries.slice(0, 2),
      {
        name: "././@LongLink",
        type: "L",
        gnu: true,
        data: Buffer.from(`./${path}\0`),
      },
      { name: "truncated-placeholder", gnu: true, data: payload },
      {
        name: "././@LongLink",
        type: "K",
        gnu: true,
        data: Buffer.from(`${basename}\0`),
      },
      {
        name: "./fixture/catalog-link",
        type: "2",
        gnu: true,
        link: "truncated-placeholder",
      },
    ];
    expect(inspectTar(archive(members), claimed)).toBe(3);
  });

  it.each([
    ["absolute entry", { name: "/fixture/catalog.txt", data: payload }],
    ["parent traversal", { name: "./fixture/../../outside", data: payload }],
    ["Windows-style separator", { name: "./fixture\\outside", data: payload }],
    [
      "escaping symlink",
      { name: "./fixture/catalog-link", type: "2", link: "../../outside" },
    ],
    [
      "absolute symlink",
      { name: "./fixture/catalog-link", type: "2", link: "/outside" },
    ],
    [
      "hard link",
      {
        name: "./fixture/catalog-link",
        type: "1",
        link: "./fixture/catalog.txt",
      },
    ],
    ["FIFO", { name: "./fixture/catalog-link", type: "6" }],
  ] as const)("rejects %s", (_name, bad) => {
    expect(() =>
      inspectTar(archive([...cleanEntries.slice(0, 3), bad]), inventory),
    ).toThrow();
  });

  it.each(["../../synthetic-outside", "/synthetic-outside"])(
    "rejects an escaping symlink even when both the archive and claimed inventory agree (%s)",
    (target) => {
      const claimed = {
        ...inventory,
        entries: inventory.entries.map((entry) =>
          entry.type === "symlink" ? { ...entry, target } : entry,
        ),
      };
      const members = cleanEntries.map((entry) =>
        entry.type === "2" ? { ...entry, link: target } : entry,
      );
      expect(() => inspectTar(archive(members), claimed)).toThrow();
    },
  );

  it("rejects duplicate normalized archive paths", () => {
    expect(() =>
      inspectTar(
        archive([
          ...cleanEntries,
          { name: "fixture/catalog.txt", data: payload },
        ]),
        inventory,
      ),
    ).toThrow();
  });

  it("rejects a missing inventory member", () => {
    expect(() =>
      inspectTar(archive(cleanEntries.slice(0, 3)), inventory),
    ).toThrow();
  });

  it("rejects same-length altered payload bytes before extraction", () => {
    const tampered = Buffer.from(payload);
    tampered[0] ^= 1;
    const members = cleanEntries.map((entry) =>
      entry.name === "./fixture/catalog.txt"
        ? { ...entry, data: tampered }
        : entry,
    );
    expect(() => inspectTar(archive(members), inventory)).toThrow();
  });

  it("rejects corrupted metadata checksums", () => {
    const corrupted = archive(cleanEntries);
    corrupted[0] ^= 1;
    expect(() => inspectTar(corrupted, inventory)).toThrow();
  });
});

describe("explicit ephemeral rehearsal mode", () => {
  const absolute = (name: string) => resolve(name);
  const archiveArgs = [
    "--archive",
    absolute("synthetic-archive.tar.gz"),
    "--receipt",
    absolute("synthetic-package.json"),
  ];
  const durableArgs = [
    ...archiveArgs,
    "--acceptance",
    absolute("synthetic-independent-acceptance.json"),
    "--acceptance-sha256",
    digest,
  ];
  const runnerArgs = [
    ...archiveArgs,
    "--attestation",
    absolute("synthetic-attestation.json"),
    "--attestation-sha256",
    digest,
  ];
  const optIn = ["--mode", "ephemeral-runner"];

  it("retains the existing durable command and accepts an explicitly opted-in runner command", () => {
    expect(parseRehearsalArgs(durableArgs)).toMatchObject({
      mode: "private-retention",
      acceptance: durableArgs[5],
    });
    expect(parseRehearsalArgs([...optIn, ...runnerArgs])).toMatchObject({
      mode: "ephemeral-runner",
      acceptance: runnerArgs[5],
    });
  });

  it.each([
    ["runner flags without opt-in", runnerArgs],
    ["durable flags in ephemeral mode", [...optIn, ...durableArgs]],
    ["runner flags after durable acceptance", [...durableArgs, ...runnerArgs]],
    ["mode supplied after runner flags", [...runnerArgs, ...optIn]],
    ["unknown mode", ["--mode", "arbitrary", ...runnerArgs]],
    [
      "relative archive",
      [...optIn, "--archive", "relative.tar.gz", ...runnerArgs.slice(2)],
    ],
  ])("rejects %s", (_name, args) => {
    expect(() => parseRehearsalArgs(args as string[])).toThrow();
  });
});

const fixedNow = Date.parse("2026-12-03T01:00:00.000Z");
const runnerIdentity = {
  repository: "Tran-Nhat-Duy1206/BookStore",
  ref: "refs/heads/experiment/fixture-systemd-recovery",
  runId: "123456789",
  attempt: "1",
  bootId: "bcd30c48-3b24-4e1f-871d-b99d91511315",
};
const jsonBytes = (value: unknown) => Buffer.from(JSON.stringify(value));

function runnerFixture(packageReceipt = receipt()) {
  const receiptBytes = jsonBytes(packageReceipt);
  const record = {
    schemaVersion: 1,
    mode: "ephemeral-runner",
    sourceSha: packageReceipt.provenance.sourceSha,
    sourceTree: packageReceipt.provenance.sourceTree,
    archiveSha256: packageReceipt.sha256,
    receiptSha256: sha256(receiptBytes),
    archiveSizeBytes: 4096,
    relocatedAcceptance: "PASS",
    custody: "runner-local-temporary",
    runner: { ...runnerIdentity },
    expiresUtc: "2026-12-03T01:15:00.000Z",
  };
  return { record, receiptBytes };
}

function verifyRunner(
  record: unknown,
  receiptBytes: Buffer,
  identity = runnerIdentity,
  independentlySuppliedPin?: string,
) {
  const encoded = jsonBytes(record);
  return validateEphemeralTrust(
    encoded,
    receiptBytes,
    independentlySuppliedPin ?? sha256(encoded),
    identity,
    fixedNow,
  );
}

function expectFixedRejection(action: () => unknown) {
  let error: unknown;
  try {
    action();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).not.toContain(syntheticPrivate);
  expect(String(error)).not.toContain(runnerIdentity.bootId);
}

describe("runner-local ephemeral attestation (no service or filesystem mutations)", () => {
  const { record, receiptBytes } = runnerFixture();
  const pin = sha256(jsonBytes(record));

  it("binds a short-lived runner attestation to the same exact builder receipt bytes", () => {
    expect(verifyRunner(record, receiptBytes)).toEqual(receipt());
  });

  it("does not accept runner-local evidence under the unchanged independent-custody validator", () => {
    expectFixedRejection(() =>
      validateTrust(jsonBytes(record), receiptBytes, pin),
    );
  });

  it("does not fall back to durable acceptance rules when ephemeral validation fails", () => {
    const builderReceipt = receipt();
    const independent = {
      schemaVersion: 1,
      sourceSha: source,
      sourceTree: tree,
      archiveSha256: builderReceipt.sha256,
      receiptSha256: sha256(receiptBytes),
      relocatedAcceptance: "PASS",
      custody: "private",
      custodyApproval: "approved",
      custodian: "fixture-lab",
      archiveSizeBytes: 4096,
      retentionExpiresUtc: "2099-01-01T00:00:00.000Z",
    };
    const encoded = jsonBytes(independent);
    expect(validateTrust(encoded, receiptBytes, sha256(encoded))).toEqual(
      builderReceipt,
    );
    expectFixedRejection(() => verifyRunner(independent, receiptBytes));
  });

  it("rejects a modified attestation, even if replacement package metadata agrees, when the original pin is still supplied", () => {
    const changed = receipt();
    changed.sha256 = "f".repeat(64);
    const replacement = runnerFixture(changed);
    expectFixedRejection(() =>
      verifyRunner(
        replacement.record,
        replacement.receiptBytes,
        runnerIdentity,
        pin,
      ),
    );
  });

  it("rejects semantically identical but byte-different builder-receipt contents", () => {
    expectFixedRejection(() =>
      verifyRunner(record, Buffer.concat([receiptBytes, Buffer.from("\n")])),
    );
  });

  it.each([
    ["wrong source", { sourceSha: "1".repeat(40) }],
    ["wrong tree", { sourceTree: "2".repeat(40) }],
  ])(
    "rejects %s even when the attacker supplies a matched attestation and receipt",
    (_label, delta) => {
      const changed = receipt();
      Object.assign(changed.provenance, delta);
      const replacement = runnerFixture(changed);
      expectFixedRejection(() =>
        verifyRunner(replacement.record, replacement.receiptBytes),
      );
    },
  );

  it("still enforces inventory validation on digest-bound metadata", () => {
    const changed = receipt();
    changed.inventory.entries[0].path = "../synthetic-outside";
    const replacement = runnerFixture(changed);
    expectFixedRejection(() =>
      verifyRunner(replacement.record, replacement.receiptBytes),
    );
  });

  it.each([
    ["implied independent custody", { custody: "private" }],
    ["added durable-only assertion", { custodyApproval: "approved" }],
    ["nonpassing relocated checks", { relocatedAcceptance: "FAIL" }],
    ["archive hash mismatch", { archiveSha256: "f".repeat(64) }],
    ["oversize archive declaration", { archiveSizeBytes: 321 * 1024 * 1024 }],
    ["expired evidence", { expiresUtc: "2026-12-03T01:00:00.000Z" }],
    ["expiry beyond run budget", { expiresUtc: "2026-12-03T01:30:00.001Z" }],
    ["noncanonical expiry", { expiresUtc: "2026-12-03T01:15:00Z" }],
    ["untrusted extra evidence", { unsafeField: syntheticPrivate }],
  ])("rejects %s even if the record pin matches", (_label, change) => {
    expectFixedRejection(() =>
      verifyRunner({ ...record, ...change }, receiptBytes),
    );
  });

  it.each([
    { repository: "synthetic/another-repo" },
    { ref: "refs/heads/main" },
    { runId: "123456790" },
    { attempt: "2" },
    { bootId: "411cc2c3-71dc-404c-aea3-999fab33e39c" },
    { extra: syntheticPrivate },
  ])(
    "rejects a different runtime identity without echoing identity fields",
    (change) => {
      expectFixedRejection(() =>
        verifyRunner(record, receiptBytes, { ...runnerIdentity, ...change }),
      );
    },
  );

  it("rejects matching candidate and reported identities for an unapproved attempt", () => {
    const identity = { ...runnerIdentity, attempt: "2" };
    expectFixedRejection(() =>
      verifyRunner({ ...record, runner: identity }, receiptBytes, identity),
    );
  });
});

describe("ephemeral custody and evidence boundary", () => {
  const privateStat = {
    uid: 0,
    mode: 0o100600,
    nlink: 1,
    size: 4096,
    isFile: () => true,
  };

  it("accepts only a bounded root-owned private regular input", () => {
    expect(() => assertEphemeralFileCustody(privateStat, 4096)).not.toThrow();
  });

  it.each([
    ["runtime-account ownership", { uid: 1001 }],
    ["group write access", { mode: 0o100620 }],
    ["other read access", { mode: 0o100604 }],
    ["another hard link", { nlink: 2 }],
    ["non-regular input", { isFile: () => false }],
    ["empty input", { size: 0 }],
    ["input above the declared budget", { size: 4097 }],
  ])("rejects %s", (_name, change) => {
    expectFixedRejection(() =>
      assertEphemeralFileCustody({ ...privateStat, ...change }, 4096),
    );
  });

  it("labels the result as runner-local and makes no claim to external acceptance, retention, or deployment", () => {
    expect(ephemeralEvidenceLabels()).toEqual({
      mode: "ephemeral-runner",
      custody: "runner-local-temporary",
      attestation: "runner-local-not-independent",
      independentAcceptance: false,
      durableRetention: false,
      deployment: false,
      productionReadiness: false,
    });
  });
});

describe("fixture readiness", () => {
  it("accepts exact fixture labels, disclosures, and HTTP 200", () => {
    expect(() => assertReady(200, fixtureBody)).not.toThrow();
  });

  it.each([
    [500, fixtureBody],
    [404, fixtureBody],
    [200, fixtureBody.replace("Cá Tỏ BookStore", "Another Store")],
    [200, fixtureBody.replace("Người giữ những vì sao", "Another Book")],
    [200, fixtureBody.replace("Tiệm trà cuối chân trời", "Another Book")],
    [200, fixtureBody.replace("hư cấu", "ordinary")],
    [200, fixtureBody.replace("Chưa mở bán", "Đang mở bán")],
  ])(
    "rejects an unexpected HTTP %s response without echoing body",
    (status, body) => {
      expect(() => assertReady(status, `${body}${syntheticPrivate}`)).toThrow();
      try {
        assertReady(status, `${body}${syntheticPrivate}`);
      } catch (error) {
        expect(String(error)).not.toContain(syntheticPrivate);
      }
    },
  );
});

const custody = { dev: 41, ino: 314, isDirectory: () => true };

describe("ownership gate", () => {
  it("accepts the same directory identity", () => {
    expect(() => assertOwned({ ...custody }, custody)).not.toThrow();
  });

  it.each([
    { ...custody, dev: 42 },
    { ...custody, ino: 315 },
    { ...custody, isDirectory: () => false },
  ])("rejects a replaced or non-directory identity", (current) => {
    expect(() => assertOwned(current, custody)).toThrow();
  });
});

function mockService() {
  const actions: string[] = [];
  let selected = "";
  let started = false;
  const select = vi.fn(async (path: string) => {
    expect(started).toBe(false);
    selected = path;
    actions.push(`select:${selected}`);
  });
  const start = vi.fn(async () => {
    expect(started).toBe(false);
    started = true;
    actions.push(`start:${selected}`);
  });
  const ready = vi.fn(async () => {
    expect(started).toBe(true);
    actions.push(`ready:${selected}`);
  });
  const stop = vi.fn(async () => {
    actions.push(`stop:${selected}`);
    started = false;
  });
  let collider = false;
  const closeCollider = vi.fn(async () => {
    expect(collider).toBe(true);
    actions.push("collider-close");
    collider = false;
  });
  const conflict = vi.fn(async () => {
    expect(started).toBe(false);
    expect(collider).toBe(false);
    actions.push("collider-open");
    collider = true;
    return closeCollider;
  });
  const reject = vi.fn(async () => {
    expect(started).toBe(false);
    expect(collider).toBe(true);
    expect(selected).toBe(release.healthy);
    actions.push("collision-rejected");
    expect(collider).toBe(true);
  });
  return {
    actions,
    select,
    start,
    ready,
    stop,
    conflict,
    reject,
    closeCollider,
  };
}

const release = { healthy: "owned-verified-release" };

describe("service rehearsal orchestration (no live activation)", () => {
  it("keeps the same selection, never probes the collider as readiness, and cleans up in order", async () => {
    const fixture = mockService();
    await rehearse(fixture, release);

    expect(fixture.actions).toEqual([
      `select:${release.healthy}`,
      `start:${release.healthy}`,
      `ready:${release.healthy}`,
      `stop:${release.healthy}`,
      "collider-open",
      "collision-rejected",
      "collider-close",
      `start:${release.healthy}`,
      `ready:${release.healthy}`,
      `stop:${release.healthy}`,
    ]);
    expect(fixture.select).toHaveBeenCalledOnce();
    expect(fixture.start).toHaveBeenCalledTimes(2);
    expect(fixture.ready).toHaveBeenCalledTimes(2);
    expect(fixture.closeCollider).toHaveBeenCalledOnce();
  });

  it("stops after initial launch rejection without opening a collider or restarting", async () => {
    const fixture = mockService();
    fixture.start.mockRejectedValueOnce(new Error("preflight-rejected"));
    await expect(rehearse(fixture, release)).rejects.toThrow();
    expect(fixture.select).toHaveBeenCalledOnce();
    expect(fixture.ready).not.toHaveBeenCalled();
    expect(fixture.conflict).not.toHaveBeenCalled();
    expect(fixture.start).toHaveBeenCalledOnce();
    expect(fixture.stop).toHaveBeenCalledOnce();
  });

  it("stops after a synthetic startup-readiness timeout without retrying", async () => {
    const fixture = mockService();
    fixture.ready.mockRejectedValueOnce(new Error("startup-timeout"));
    await expect(rehearse(fixture, release)).rejects.toThrow();
    expect(fixture.start).toHaveBeenCalledOnce();
    expect(fixture.stop).toHaveBeenCalledOnce();
    expect(fixture.conflict).not.toHaveBeenCalled();
  });

  it("closes the owned collider and stops when collision rejection cannot be verified", async () => {
    const fixture = mockService();
    fixture.reject.mockRejectedValueOnce(new Error("collision-unverified"));
    await expect(rehearse(fixture, release)).rejects.toThrow();
    expect(fixture.closeCollider).toHaveBeenCalledOnce();
    expect(fixture.stop).toHaveBeenCalledTimes(2);
    expect(fixture.start).toHaveBeenCalledOnce();
    expect(fixture.ready).toHaveBeenCalledOnce();
  });
});

const diagnosticArgs = [
  "--diagnose-host-paths",
  "--archive",
  "/fixture/one",
  "--receipt",
  "/fixture/two",
  "--attestation",
  "/fixture/three",
];
const diagnosticInvocation = "host-path-diagnostic";
const diagnosticRole = "runtime-archive";
const ancestorPath = `/${syntheticPrivate}`;
const archivePath = `${ancestorPath}/archive`;

function pathEntry(
  type: "dir" | "file" | "link" | "other",
  uid = 0,
  mode = 0o755,
) {
  return {
    uid,
    mode,
    isDirectory: () => type === "dir",
    isFile: () => type === "file",
    isSymbolicLink: () => type === "link",
  };
}

function simulatedPathIO(
  ancestor = pathEntry("dir"),
  target = pathEntry("file", 0, 0o400),
) {
  return {
    lstat: vi.fn(async (path: string) =>
      path === "/"
        ? pathEntry("dir")
        : path === ancestorPath
          ? ancestor
          : target,
    ),
    realpath: vi.fn(async (path: string) => path),
  };
}

describe("diagnostic-only host path invocation", () => {
  it("accepts only the separate read-only flag and not the main rehearsal parser", () => {
    expect(parseHostPathDiagnosticArgs(diagnosticArgs)).toEqual({
      archive: "/fixture/one",
      receipt: "/fixture/two",
      attestation: "/fixture/three",
    });
    expect(() => parseRehearsalArgs(diagnosticArgs)).toThrow();
  });

  it.each([
    ["activation mode", ["--mode", "ephemeral-runner", ...diagnosticArgs]],
    ["trailing argument", [...diagnosticArgs, "--activate"]],
    ["missing attestation", diagnosticArgs.slice(0, -2)],
    ["relative input", [...diagnosticArgs.slice(0, -1), "relative-dummy"]],
  ])("rejects %s", (_label, args) => {
    expect(() => parseHostPathDiagnosticArgs(args)).toThrow(
      "Invalid host path diagnostic arguments.",
    );
  });
});

describe("trusted path guard diagnostics", () => {
  it("accepts only root-owned safe components and checks final canonical identity", async () => {
    const io = simulatedPathIO();
    await expect(
      trustedPath(archivePath, false, diagnosticRole, diagnosticInvocation, io),
    ).resolves.toBeUndefined();
    expect(io.lstat.mock.calls).toEqual([["/"], [ancestorPath], [archivePath]]);
    expect(io.realpath).toHaveBeenCalledWith(archivePath);
    await expect(
      trustedPath(
        ancestorPath,
        true,
        "release-parent",
        diagnosticInvocation,
        io,
      ),
    ).resolves.toBeUndefined();
  });

  it.each([
    [
      "non-root owner",
      pathEntry("dir", 9821),
      "root-owned",
      "non-root",
      "directory",
      "not-group-or-other-writable",
    ],
    [
      "group write",
      pathEntry("dir", 0, 0o775),
      "no-group-or-other-write",
      "root",
      "directory",
      "group-writable",
    ],
    [
      "other write",
      pathEntry("dir", 0, 0o757),
      "no-group-or-other-write",
      "root",
      "directory",
      "other-writable",
    ],
    [
      "group and other write",
      pathEntry("dir", 0, 0o777),
      "no-group-or-other-write",
      "root",
      "directory",
      "group-and-other-writable",
    ],
    [
      "wrong ancestor type",
      pathEntry("file"),
      "directory",
      "root",
      "regular-file",
      "not-group-or-other-writable",
    ],
    [
      "symbolic-link ancestor",
      pathEntry("link", 0, 0o777),
      "no-symbolic-link",
      "root",
      "symbolic-link",
      "group-and-other-writable",
    ],
  ])(
    "classifies %s without inspecting descendants or emitting raw values",
    async (_label, stat, predicate, ownership, type, mode) => {
      const io = simulatedPathIO(stat);
      const failure = await trustedPath(
        archivePath,
        false,
        diagnosticRole,
        diagnosticInvocation,
        io,
      ).catch((error: unknown) => error);
      expect(failure).toMatchObject({
        pathDiagnostic: {
          invocation: diagnosticInvocation,
          role: diagnosticRole,
          component: "ancestor",
          depth: 1,
          ownership,
          expectedOwnership: "root",
          type,
          expectedType: "directory",
          mode,
          expectedMode: "not-group-or-other-writable",
          predicate,
          failureCode: `trusted-path-${predicate}-failed`,
        },
      });
      expect(JSON.stringify(failure)).not.toContain(syntheticPrivate);
      expect(String(failure)).not.toContain(syntheticPrivate);
      expect(io.lstat.mock.calls).toEqual([["/"], [ancestorPath]]);
      expect(io.realpath).not.toHaveBeenCalled();
    },
  );

  it("classifies invalid target type at depth zero", async () => {
    const io = simulatedPathIO(pathEntry("dir"), pathEntry("other"));
    await expect(
      trustedPath(
        archivePath,
        false,
        "attestation-record",
        "ephemeral-rehearsal",
        io,
      ),
    ).rejects.toMatchObject({
      pathDiagnostic: {
        invocation: "ephemeral-rehearsal",
        role: "attestation-record",
        component: "target",
        depth: 0,
        type: "other",
        expectedType: "regular-file",
        predicate: "regular-file",
      },
    });
  });

  it("rejects noncanonical absolute forms without resolving links or reading path metadata", async () => {
    const io = simulatedPathIO();
    await expect(
      trustedPath(
        `${ancestorPath}/../archive`,
        false,
        diagnosticRole,
        diagnosticInvocation,
        io,
      ),
    ).rejects.toMatchObject({
      pathDiagnostic: {
        component: "target",
        depth: 0,
        predicate: "realpath-equals-input",
      },
    });
    expect(io.lstat).not.toHaveBeenCalled();
    expect(io.realpath).not.toHaveBeenCalled();
  });

  it("does not serialize the filesystem error or its path and code", async () => {
    const io = simulatedPathIO();
    io.lstat.mockRejectedValueOnce(
      Object.assign(new Error(syntheticPrivate), {
        path: archivePath,
        code: syntheticPrivate,
      }),
    );
    const failure = await trustedPath(
      archivePath,
      false,
      diagnosticRole,
      diagnosticInvocation,
      io,
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      pathDiagnostic: {
        component: "ancestor",
        depth: 2,
        type: "unknown",
        mode: "unknown",
        ownership: "unknown",
        predicate: "lstat-available",
      },
    });
    expect(JSON.stringify(failure)).not.toContain(syntheticPrivate);
    expect(String(failure)).not.toContain(syntheticPrivate);
  });
});

it("binds follow-up runner attestation to its one additional exact ref", () => {
  const { record, receiptBytes } = runnerFixture();
  const ref = "refs/heads/experiment/fixture-systemd-recovery-followup";
  const followup = { ...runnerIdentity, ref };
  expect(
    verifyRunner({ ...record, runner: followup }, receiptBytes, followup),
  ).toEqual(receipt());
  expect(() =>
    verifyRunner({ ...record, runner: followup }, receiptBytes, runnerIdentity),
  ).toThrow();
  const other = { ...runnerIdentity, ref: `${ref}-other` };
  expect(() =>
    verifyRunner({ ...record, runner: other }, receiptBytes, other),
  ).toThrow();
});
