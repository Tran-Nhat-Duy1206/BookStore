import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CSV_HEADERS } from "@/modules/catalog-intake/validate";
import {
  activateRealSelection,
  createRealCatalogManifest,
  initializeRealSelection,
  readRealSelection,
  REAL_SELECTION_FILE,
  REAL_SELECTION_LOCK,
  replaceRealSelection,
  verifyRealCatalogBundle,
  withdrawRealSelection,
  type RealCatalogBundle,
} from "@/modules/catalog-publication/real-selection";
import {
  readRealCatalog,
  resolveStorefrontMode,
} from "@/modules/catalog-publication/real-source";

const approvedAt = "2040-06-10T09:00:00.000Z";
const readAt = "2040-06-10T09:30:00.000Z";
const validUntil = "2040-06-10T10:00:00.000Z";
const encode = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`);
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const key = generateKeyPairSync("ed25519");
const publicPem = Buffer.from(
  key.publicKey.export({ type: "spki", format: "pem" }),
);
const otherPublicPem = Buffer.from(
  generateKeyPairSync("ed25519").publicKey.export({
    type: "spki",
    format: "pem",
  }),
);
const contact = encode({
  schemaVersion: 1,
  provider: "messenger",
  url: "https://m.me/BookstoreTestIdentity",
});

function candidate(revision = 1) {
  const productId = "product-test-only";
  const editionId = "edition-test-only";
  return {
    schemaVersion: 1,
    snapshotId: `snapshot-test-only-${revision}`,
    products: [
      {
        id: productId,
        editionId,
        slug: "an-ban-kiem-thu",
        title: "Ấn bản kiểm thử",
        authors: ["Tác giả Giả lập"],
        category: { id: "van-hoc", label: "Văn học" },
        language: "Tiếng Việt",
        cover: { kind: "placeholder" },
        offers: [
          {
            id: "offer-test-only",
            productId,
            editionId,
            unit: "single_book",
            priceVnd: revision === 1 ? 120_000 : 130_000,
            condition: "new",
            sealStatus: "sealed",
            availability: "in_stock",
          },
        ],
      },
    ],
  };
}

function prepareSigned(
  revision = 1,
  bytes = encode(candidate(revision)),
  contactBytes = contact,
  deadline = validUntil,
  quantity = 2,
): RealCatalogBundle {
  const input = {
    candidate: bytes,
    approval: encode({
      schemaVersion: 1,
      decision: "approve_publication_candidate",
      snapshotId: candidate(revision).snapshotId,
      snapshotSha256: sha(bytes),
      approvedAt,
      validUntil,
      stock: [
        {
          offerId: "offer-test-only",
          quantity,
          reviewedAt: approvedAt,
          validUntil,
        },
      ],
    }),
    contact: contactBytes,
  };
  const manifest = createRealCatalogManifest(input, {
    revision,
    issuedAt: approvedAt,
    validUntil: deadline,
  });
  return {
    ...input,
    manifest,
    signature: sign(null, manifest, key.privateKey),
  };
}

async function put(dir: string, name: string, bytes: Uint8Array) {
  const path = join(dir, name);
  await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
  return path;
}

async function scratch<T>(work: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "bookstore-owner-test-"));
  const owned = await lstat(dir, { bigint: true });
  try {
    return await work(dir);
  } finally {
    const current = await lstat(dir, { bigint: true });
    if (
      !current.isDirectory() ||
      owned.dev !== current.dev ||
      owned.ino !== current.ino
    )
      throw new Error(
        "Owned test directory identity changed; refusing cleanup",
      );
    await rm(dir, { recursive: true });
  }
}

describe("owner-controlled publication proof with ephemeral test keys", () => {
  it("accepts one approved edition and keeps all private proof fields out of snapshot", () => {
    const result = verifyRealCatalogBundle(prepareSigned(), publicPem, readAt);
    expect(result.snapshot).toEqual(candidate());
    expect(result.contact).toEqual(JSON.parse(contact.toString()));
    expect(result.revision).toBe(1);
    expect(JSON.stringify(result.snapshot)).not.toMatch(
      /quantity|reviewedAt|signature|snapshotSha256/u,
    );
  });

  it.each([
    "candidate",
    "approval",
    "contact",
    "manifest",
    "signature",
  ] as const)(
    "rejects a changed %s, even when the JSON only gains whitespace",
    (field) => {
      const good = prepareSigned();
      const changed = {
        ...good,
        [field]: Buffer.concat([good[field], Buffer.from(" ")]),
      };
      expect(() =>
        verifyRealCatalogBundle(changed, publicPem, readAt),
      ).toThrow();
    },
  );

  it("rejects a wrong trusted key and unsigned proof", () => {
    const good = prepareSigned();
    expect(() =>
      verifyRealCatalogBundle(good, otherPublicPem, readAt),
    ).toThrow();
    expect(() =>
      verifyRealCatalogBundle(
        { ...good, signature: Buffer.alloc(0) },
        publicPem,
        readAt,
      ),
    ).toThrow();
  });

  it("requires both signed and reconciled validity on each read", () => {
    const signed = prepareSigned(
      1,
      encode(candidate()),
      contact,
      "2040-06-10T09:45:00.000Z",
    );
    expect(
      verifyRealCatalogBundle(signed, publicPem, readAt).snapshot.snapshotId,
    ).toBe(candidate().snapshotId);
    expect(() =>
      verifyRealCatalogBundle(signed, publicPem, "2040-06-10T09:45:00.000Z"),
    ).toThrow();
    expect(() =>
      verifyRealCatalogBundle(prepareSigned(), publicPem, validUntil),
    ).toThrow();
    expect(() =>
      verifyRealCatalogBundle(
        prepareSigned(),
        publicPem,
        "2040-06-10T08:59:00.000Z",
      ),
    ).toThrow();
    expect(() =>
      verifyRealCatalogBundle(
        prepareSigned(1, encode(candidate()), contact, validUntil, 0),
        publicPem,
        readAt,
      ),
    ).toThrow();
  });

  it.each([
    {
      schemaVersion: 1,
      provider: "messenger",
      url: "http://m.me/BookstoreTestIdentity",
    },
    {
      schemaVersion: 1,
      provider: "messenger",
      url: "https://example.invalid/bookstore-test-identity",
    },
    {
      schemaVersion: 1,
      provider: "messenger",
      url: "https://m.me/BookstoreTestIdentity?note=sent",
    },
    {
      schemaVersion: 1,
      provider: "messenger",
      url: "https://m.me/BookstoreTestIdentity",
      autoSend: true,
    },
  ])(
    "does not turn an unallowlisted signed contact into an outbound destination",
    (invalidContact) => {
      expect(() =>
        verifyRealCatalogBundle(
          prepareSigned(1, encode(candidate()), encode(invalidContact)),
          publicPem,
          readAt,
        ),
      ).toThrow();
    },
  );

  it("rejects a separately signed synthetic cover or private candidate field", () => {
    const obj = candidate();
    const product = obj.products[0];
    for (const invalid of [
      {
        ...product,
        cover: {
          kind: "approved",
          asset: "synthetic-book-cover",
          alt: "Synthetic",
        },
      },
      { ...product, inventoryCount: 2 },
    ]) {
      const bad = encode({ ...obj, products: [invalid] });
      expect(() =>
        verifyRealCatalogBundle(prepareSigned(1, bad), publicPem, readAt),
      ).toThrow();
    }
  });
});

describe("owned real selection storage", () => {
  it("fails closed while a writer lock exists and does not adopt staged bytes", async () =>
    scratch(async (dir) => {
      const root = join(dir, "selection");
      const publicKey = await put(dir, "trust.pem", publicPem);
      await initializeRealSelection(root, publicKey);
      await activateRealSelection(root, publicKey, prepareSigned(), readAt);
      const path = join(root, REAL_SELECTION_FILE);
      const before = await readFile(path);
      await mkdir(join(root, REAL_SELECTION_LOCK), { mode: 0o700 });
      const pending = await put(
        root,
        ".pending-test-only",
        Buffer.from("uncommitted"),
      );
      await expect(
        readRealSelection(root, publicKey, readAt),
      ).rejects.toMatchObject({ code: "selection_busy" });
      await expect(
        replaceRealSelection(root, publicKey, prepareSigned(2), readAt),
      ).rejects.toMatchObject({ code: "selection_busy" });
      await expect(
        withdrawRealSelection(root, publicKey),
      ).rejects.toMatchObject({ code: "selection_busy" });
      expect(await readFile(path)).toEqual(before);
      expect(await readFile(pending, "utf8")).toBe("uncommitted");
    }));
  it("activates, replaces, rechecks expiry, then withdraws with no automatic fallback", async () =>
    scratch(async (dir) => {
      const root = join(dir, "selection");
      const publicKey = await put(dir, "trust.pem", publicPem);
      const wrongKey = await put(dir, "wrong.pem", otherPublicPem);
      await initializeRealSelection(root, publicKey);
      await expect(
        readRealSelection(root, publicKey, readAt),
      ).rejects.toThrow();
      await expect(
        replaceRealSelection(root, publicKey, prepareSigned(2), readAt),
      ).rejects.toThrow();
      await activateRealSelection(root, publicKey, prepareSigned(), readAt);
      await expect(
        readRealSelection(root, publicKey, readAt),
      ).resolves.toMatchObject({ revision: 1, snapshot: candidate() });
      await expect(readRealSelection(root, wrongKey, readAt)).rejects.toThrow();
      await expect(
        activateRealSelection(root, publicKey, prepareSigned(2), readAt),
      ).rejects.toThrow();
      const bad = { ...prepareSigned(2), signature: Buffer.alloc(64) };
      await expect(
        replaceRealSelection(root, publicKey, bad, readAt),
      ).rejects.toThrow();
      await expect(
        readRealSelection(root, publicKey, readAt),
      ).resolves.toMatchObject({ revision: 1 });
      await replaceRealSelection(root, publicKey, prepareSigned(2), readAt);
      await expect(
        readRealSelection(root, publicKey, readAt),
      ).resolves.toMatchObject({ revision: 2, snapshot: candidate(2) });
      await expect(
        readRealSelection(root, publicKey, validUntil),
      ).rejects.toThrow();
      await withdrawRealSelection(root, publicKey);
      await expect(
        readRealSelection(root, publicKey, readAt),
      ).rejects.toThrow();
      await expect(
        activateRealSelection(root, publicKey, prepareSigned(), readAt),
      ).rejects.toThrow();
      await expect(
        activateRealSelection(root, publicKey, prepareSigned(2), readAt),
      ).rejects.toThrow();
      await activateRealSelection(root, publicKey, prepareSigned(3), readAt);
      await expect(
        readRealSelection(root, publicKey, readAt),
      ).resolves.toMatchObject({ revision: 3 });
    }));

  it("does not adopt an existing root or a repository-contained root", async () =>
    scratch(async (dir) => {
      const publicKey = await put(dir, "trust.pem", publicPem);
      const existing = join(dir, "existing");
      await mkdir(existing, { mode: 0o700 });
      await expect(
        initializeRealSelection(existing, publicKey),
      ).rejects.toThrow();
      // The repository root already exists; no fixture files are created in the repo.
      await expect(
        initializeRealSelection(process.cwd(), publicKey),
      ).rejects.toThrow();
    }));
});

describe("explicit real source selection", () => {
  const allowed = {
    DATA_SOURCE: "real",
    REAL_CATALOG_ENABLED: "1",
    REAL_CATALOG_SELECTION_DIR: join(tmpdir(), "never-read-fixture"),
    REAL_CATALOG_PUBLIC_KEY_PATH: join(tmpdir(), "never-read-key.pem"),
  };
  it("keeps the default and explicitly chosen fixture/PG storefronts legacy", () => {
    for (const env of [
      {},
      { DATA_SOURCE: "fixture" },
      { DATA_SOURCE: "postgres" },
    ])
      expect(resolveStorefrontMode(env)).toBe("legacy");
    expect(resolveStorefrontMode(allowed)).toBe("real");
  });
  it.each([
    { REAL_CATALOG_ENABLED: "true" },
    { REAL_CATALOG_SELECTION_DIR: "relative/selection" },
    { REAL_CATALOG_PUBLIC_KEY_PATH: undefined },
    { DATA_SOURCE: "fixture" },
    { CATALOG_SYNTHETIC_PREVIEW: "1" },
    { CATALOG_PUBLICATION_REHEARSAL: "1" },
  ])(
    "rejects an invalid or mixed real source without reading fixtures: %j",
    async (override) => {
      const env = { ...allowed, ...override };
      expect(resolveStorefrontMode(env)).toBe("invalid");
      await expect(readRealCatalog(env)).resolves.toEqual({
        ok: false,
        reason: "disabled",
      });
    },
  );
});

describe("real catalog CLI, synthetic intake only", () => {
  it(
    "prepares metadata-only publication fields but never creates approval or overwrites output",
    async () =>
      scratch(async (dir) => {
        const fields: Partial<Record<(typeof CSV_HEADERS)[number], string>> = {
          work_key: "internal-work-test",
          title_vi: "Sách kiểm thử",
          authors: "Tác giả Mẫu",
          category_key: "van-hoc",
          edition_key: "internal-edition-test",
          language: "Tiếng Việt",
          edition_label: "Bản kiểm thử",
          cover_rights: "omit_requested",
          description_rights: "omit_requested",
          offer_key: "internal-offer-test",
          condition: "new",
          seal_status: "sealed",
          selling_price_vnd: "120000",
          available_qty: "23",
          availability: "in_stock",
        };
        const bytes = Buffer.from(
          `${CSV_HEADERS.join(",")}\n${CSV_HEADERS.map((field) => fields[field] ?? "").join(",")}\n`,
        );
        const intake = await put(dir, "intake.csv", bytes);
        const approvals = await put(
          dir,
          "approvals.json",
          encode({
            schemaVersion: 2,
            intakeSha256: sha(bytes),
            products: [
              {
                editionKey: fields.edition_key,
                publicId: "product-test-cli",
                slug: "sach-kiem-thu",
                decision: "approve",
                editionConfirmed: true,
                descriptionDecision: "omit",
                coverDecision: "omit",
              },
            ],
            offers: [
              {
                offerKey: fields.offer_key,
                publicId: "offer-test-cli",
                decision: "approve",
                unit: "single_book",
                reviewedAt: approvedAt,
                priceVnd: 120000,
                quantity: 23,
                availability: "in_stock",
                stockState: "confirmed_at_review",
              },
            ],
          }),
        );
        const target = join(dir, "candidate.json");
        function cli(input: string) {
          return spawnSync(
            process.execPath,
            [
              "--import",
              "tsx",
              "scripts/manage-real-catalog.ts",
              "prepare",
              "--input",
              input,
              "--intake-approvals",
              approvals,
              "--snapshot-id",
              "snapshot-cli-test",
              "--candidate",
              target,
            ],
            {
              cwd: process.cwd(),
              encoding: "utf8",
              timeout: 10_000,
              windowsHide: true,
            },
          );
        }
        const changed = await put(
          dir,
          "changed.csv",
          Buffer.concat([bytes, Buffer.from("\n")]),
        );
        expect(cli(changed).status).not.toBe(0);
        await expect(readFile(target)).rejects.toMatchObject({
          code: "ENOENT",
        });
        const accepted = cli(intake);
        expect(accepted.status, accepted.stderr).toBe(0);
        const result = await readFile(target, "utf8");
        expect(JSON.parse(result)).toMatchObject({
          schemaVersion: 1,
          snapshotId: "snapshot-cli-test",
          products: [
            {
              id: "product-test-cli",
              cover: { kind: "placeholder" },
              offers: [{ id: "offer-test-cli", priceVnd: 120000 }],
            },
          ],
        });
        expect(result).not.toMatch(
          /internal-(?:work|edition|offer)|quantity|description|approve|signature|publicationApproval/u,
        );
        expect(cli(intake).status).not.toBe(0);
        expect(await readFile(target, "utf8")).toBe(result);
      }),
    20_000,
  );
});
