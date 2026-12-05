import { spawn, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const enabled = process.env.BOOKSTORE_REAL_CATALOG_E2E === "1";
const require = createRequire(import.meta.url);
const detailPath = "/products/an-ban-kiem-thu";
const privateStrings = [
  "quantity",
  "reviewedAt",
  "snapshotSha256",
  "PRIVATE KEY",
];
const encode = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`);
const sha = (value: Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

function isolatedEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (
      /^(?:BOOKSTORE_|CATALOG_|REAL_CATALOG_|.*DATABASE_URL$|PG[A-Z_]|NODE_ENV$)/i.test(
        name,
      )
    ) {
      delete env[name];
    }
  }
  return { ...env, NEXT_TELEMETRY_DISABLED: "1", DATA_SOURCE: "fixture" };
}

async function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      const address = probe.address();
      probe.close((error) => {
        if (error) reject(error);
        else if (
          !address ||
          typeof address === "string" ||
          address.port === 3000
        )
          reject(new Error("No eligible exclusive loopback port"));
        else resolve(address.port);
      });
    });
  });
}

function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Owned subprocess did not shut down in time"));
    }, 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

async function cli(args: readonly string[]) {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "scripts/manage-real-catalog.ts", ...args],
    {
      cwd: process.cwd(),
      env: isolatedEnv(),
      stdio: "pipe",
      windowsHide: true,
    },
  );
  child.stdout.resume();
  child.stderr.resume();
  try {
    return await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timed out in CLI operation ${args[0]}`)),
        15_000,
      );
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  } finally {
    await stop(child);
  }
}

async function start(env: NodeJS.ProcessEnv) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(
    process.execPath,
    [
      require.resolve("next/dist/bin/next"),
      "start",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(port),
    ],
    {
      cwd: process.cwd(),
      env,
      stdio: "pipe",
      windowsHide: true,
    },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Owned Next process not ready")),
        35_000,
      );
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => {
        output = (output + chunk.toString("utf8")).slice(-4096);
        if (/Ready in/u.test(output)) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.stderr.resume();
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Owned Next process exited: ${code}`));
      });
    });
    return { origin, stop: () => stop(child) };
  } catch (error) {
    await stop(child);
    throw error;
  }
}

function example(now: number, ttl: number, second = false) {
  const snapshotId = second ? "snapshot-browser-two" : "snapshot-browser-one";
  const title = second ? "Ấn bản thay thế" : "Ấn bản kiểm thử";
  const productId = "product-browser";
  const editionId = "edition-browser";
  const offers = [
    {
      id: "offer-browser-new",
      productId,
      editionId,
      unit: "single_book",
      priceVnd: second ? 145000 : 120000,
      condition: "new",
      sealStatus: "sealed",
      availability: "in_stock",
    },
    {
      id: "offer-browser-used",
      productId,
      editionId,
      unit: "single_book",
      priceVnd: 85000,
      condition: "used",
      sealStatus: "unsealed",
      availability: "sold_out",
      conditionNote: "Góc bìa hơi cong",
    },
  ];
  const candidate = encode({
    schemaVersion: 1,
    snapshotId,
    products: [
      {
        id: productId,
        editionId,
        slug: "an-ban-kiem-thu",
        title,
        authors: ["Nguyễn Mẫu"],
        category: { id: "van-hoc", label: "Văn học" },
        language: "Tiếng Việt",
        editionLabel: "Bản in lần hai",
        cover: { kind: "placeholder" },
        description: "Mô tả kiểm thử đã duyệt.",
        offers,
      },
    ],
  });
  const approvedAt = new Date(now - 1_000).toISOString();
  const validUntil = new Date(now + ttl).toISOString();
  const approval = encode({
    schemaVersion: 1,
    decision: "approve_publication_candidate",
    snapshotId,
    snapshotSha256: sha(candidate),
    approvedAt,
    validUntil,
    stock: offers.map(({ id }, index) => ({
      offerId: id,
      quantity: index === 0 ? 7 : 0,
      reviewedAt: approvedAt,
      validUntil,
    })),
  });
  return { candidate, approval, title, approvedAt, validUntil };
}

async function put(dir: string, name: string, value: string | Uint8Array) {
  const path = join(dir, name);
  await writeFile(path, value, { flag: "wx", mode: 0o600 });
  return path;
}

// Existing configured fixture/PG CI is unchanged. For isolated manual use, run
// this file with a no-webServer Playwright config, one project, and the flag.
// The exact production build under test must already exist (`pnpm build`).
if (enabled) {
  test.use({
    launchOptions: {
      args: [
        "--no-proxy-server",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
      ],
    },
  });
  test("shows signed data only and invalidates checkout-free inquiries on fresh reads", async ({
    page,
    request,
  }) => {
    test.setTimeout(150_000);
    const scratch = await mkdtemp(join(tmpdir(), "bookstore-real-browser-"));
    const identity = await lstat(scratch, { bigint: true });
    const servers: Awaited<ReturnType<typeof start>>[] = [];
    try {
      const selectionRoot = join(scratch, "selection");
      const keyRoot = join(scratch, "keys");
      await mkdir(keyRoot, { mode: 0o700 });
      const keys = generateKeyPairSync("ed25519");
      const other = generateKeyPairSync("ed25519");
      const privateKey = await put(
        keyRoot,
        "private.pem",
        keys.privateKey.export({ type: "pkcs8", format: "pem" }),
      );
      const publicKey = await put(
        keyRoot,
        "public.pem",
        keys.publicKey.export({ type: "spki", format: "pem" }),
      );
      const wrongKey = await put(
        keyRoot,
        "other.pem",
        other.publicKey.export({ type: "spki", format: "pem" }),
      );
      const contact = await put(
        scratch,
        "contact.json",
        encode({
          schemaVersion: 1,
          provider: "messenger",
          url: "https://m.me/BookstoreTestOnly",
        }),
      );
      const realEnv = {
        ...isolatedEnv(),
        DATA_SOURCE: "real",
        REAL_CATALOG_ENABLED: "1",
        REAL_CATALOG_SELECTION_DIR: selectionRoot,
        REAL_CATALOG_PUBLIC_KEY_PATH: publicKey,
      };
      const real = await start(realEnv);
      servers.push(real);
      const fixture = await start(isolatedEnv());
      servers.push(fixture);
      const fetchHtml = (path: string) =>
        request.get(real.origin + path, { maxRedirects: 0 });
      const clickHeaders = {
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      };
      const fetchInquiry = (path: string) =>
        request.get(real.origin + path, {
          maxRedirects: 0,
          headers: clickHeaders,
        });
      const navigation = (path: string) =>
        page.goto(real.origin + path, { waitUntil: "domcontentloaded" });
      const readRsc = async (path: string) => {
        const get = (url: string) =>
          request.get(url, { headers: { RSC: "1" }, maxRedirects: 0 });
        const first = await get(real.origin + path + "?_rsc=bookstore-test");
        if (first.status() !== 307) return first;
        // Next may canonicalize its RSC cache key. Never follow an outbound redirect.
        const canonical = new URL(first.headers().location, real.origin);
        expect(canonical.origin).toBe(real.origin);
        expect(canonical.pathname).toBe(path);
        expect(canonical.searchParams.has("_rsc")).toBe(true);
        return get(canonical.href);
      };
      const external: string[] = [];
      await page.context().route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin === real.origin) await route.continue();
        else {
          external.push(url.origin);
          await route.abort();
        }
      });
      const shell = page.locator("[data-real-catalog]");
      const inquiry = page.getByText(
        "Hỏi mua — tiệm sẽ xác nhận giá và tình trạng",
        { exact: true },
      );
      const redirected = await fetchHtml("/");
      expect([307, 308]).toContain(redirected.status());
      expect(new URL(redirected.headers().location, real.origin).pathname).toBe(
        "/catalog",
      );
      for (const path of [
        "/cart",
        "/wishlist",
        "/compare",
        "/news",
        "/catalog-preview",
        "/catalog-rehearsal",
        detailPath,
      ])
        expect((await fetchHtml(path)).status(), path).toBe(404);
      expect((await readRsc("/cart")).status()).toBe(404);
      const demo = await request.get(fixture.origin + "/catalog");
      expect(demo.status()).toBe(200);
      expect(await demo.text()).toContain("hư cấu");
      expect((await request.get(fixture.origin + "/cart")).status()).toBe(200);
      expect((await navigation("/catalog"))?.status()).toBe(200);
      await expect(shell).toBeVisible();
      await expect(inquiry).toHaveCount(0);

      const activation = ["--root", selectionRoot, "--public-key", publicKey];
      expect(await cli(["init", ...activation])).toBe(0);
      async function signed(label: string, ttl: number, revision: number) {
        const second = revision > 1;
        const item = example(Date.now(), ttl, second);
        const candidate = await put(
          scratch,
          `${label}-candidate.json`,
          item.candidate,
        );
        const approval = await put(
          scratch,
          `${label}-approval.json`,
          item.approval,
        );
        const signature = join(scratch, `${label}-signature.sig`);
        const manifest = join(scratch, `${label}-manifest.json`);
        const common = [
          "--candidate",
          candidate,
          "--publication-approval",
          approval,
          "--contact",
          contact,
          "--manifest",
          manifest,
          "--signature",
          signature,
        ];
        expect(
          await cli([
            "sign",
            ...common,
            "--private-key",
            privateKey,
            "--revision",
            String(revision),
            "--issued-at",
            item.approvedAt,
            "--valid-until",
            item.validUntil,
          ]),
        ).toBe(0);
        return { ...item, common };
      }
      const active = await signed("active", 120_000, 1);
      expect(await cli(["activate", ...active.common, ...activation])).toBe(0);
      expect(
        (await navigation("/catalog?q=nguyen&category=van-hoc"))?.status(),
      ).toBe(200);
      await expect(
        shell.getByRole("link", { name: /Ấn bản kiểm thử/u }),
      ).toBeVisible();
      await shell.getByRole("link", { name: /Ấn bản kiểm thử/u }).click();
      await expect(page).toHaveURL(real.origin + detailPath);
      await expect(
        shell.getByRole("heading", { name: active.title }),
      ).toBeVisible();
      await expect(shell).toContainText("Nguyễn Mẫu");
      await expect(shell).toContainText("Bản in lần hai");
      await expect(shell).toContainText(/120[.\s]000/u);
      await expect(shell).toContainText("Hết hàng");
      await expect(shell).toContainText("Mô tả kiểm thử đã duyệt.");
      await expect(inquiry).toHaveCount(1);
      await inquiry.focus();
      await expect(inquiry).toBeFocused();
      await page.keyboard.press("Enter");
      const message = page.getByRole("textbox", { name: "Nội dung hỏi mua" });
      await expect(message).toBeEditable();
      await expect(message).toHaveValue(/product-browser.*offer-browser-new/su);
      await message.fill("Nội dung đã chỉnh sửa tại trình duyệt");
      const outbound = page.getByRole("link", { name: "Mở kênh liên hệ" });
      const inquiryPath = `${detailPath}?inquire=offer-browser-new`;
      await expect(outbound).toHaveAttribute("href", inquiryPath);
      expect((await fetchHtml(inquiryPath)).status()).toBe(404);
      const contactResponse = await fetchInquiry(inquiryPath);
      expect(contactResponse.status()).toBe(303);
      expect(contactResponse.headers().location).toBe(
        "https://m.me/BookstoreTestOnly",
      );
      expect(contactResponse.headers()["cache-control"]).toMatch(/no-store/u);
      const soldOutInquiry = await fetchInquiry(
        `${detailPath}?inquire=offer-browser-used`,
      );
      expect(soldOutInquiry.status()).toBe(404);
      expect(soldOutInquiry.headers().location).toBeUndefined();
      expect(external).toEqual([]);
      const stylesheet = await page
        .locator('link[rel="stylesheet"][href^="/_next/static/"]')
        .first()
        .getAttribute("href");
      expect(stylesheet).toBeTruthy();
      const css = await fetchHtml(stylesheet!);
      expect(css.status()).toBe(200);
      expect(css.headers()["content-type"]).toContain("text/css");
      for (const width of [320, 375]) {
        await page.setViewportSize({ width, height: 800 });
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
          `${width}px viewport`,
        ).toBe(true);
      }
      expect(
        (await new AxeBuilder({ page }).analyze()).violations.map(
          ({ id }) => id,
        ),
      ).toEqual([]);
      for (const response of [
        await fetchHtml(detailPath),
        await readRsc(detailPath),
      ]) {
        expect(response.status()).toBe(200);
        expect(response.headers()["cache-control"]).toMatch(/no-store/u);
        const body = await response.text();
        for (const secret of privateStrings) expect(body).not.toContain(secret);
      }

      // Use a separate tab so Chromium's blocked navigation error page cannot
      // race the rest of the storefront lifecycle.
      const handoffPage = await page.context().newPage();
      try {
        await handoffPage.goto(real.origin + detailPath);
        await handoffPage
          .getByText("Hỏi mua — tiệm sẽ xác nhận giá và tình trạng", {
            exact: true,
          })
          .click();
        const handoff = handoffPage.waitForResponse(
          (response) => response.url() === real.origin + inquiryPath,
        );
        const blocked = handoffPage.waitForEvent("requestfailed", {
          predicate: (outgoing) =>
            outgoing.url() === "https://m.me/BookstoreTestOnly",
        });
        // The browser fails all non-loopback DNS resolution, but the app still
        // receives the real navigation request and emits its actual response.
        await handoffPage
          .getByRole("link", { name: "Mở kênh liên hệ" })
          .click({ noWaitAfter: true });
        const browserHandoff = await handoff;
        expect(browserHandoff.status()).toBe(303);
        expect(browserHandoff.headers().location).toBe(
          "https://m.me/BookstoreTestOnly",
        );
        expect(browserHandoff.request().isNavigationRequest()).toBe(true);
        expect(browserHandoff.request().method()).toBe("GET");
        expect(browserHandoff.request().postData()).toBeNull();
        expect((await blocked).failure()?.errorText).toMatch(
          /ERR_(?:NAME_NOT_RESOLVED|ABORTED)/u,
        );
      } finally {
        await handoffPage.close();
      }

      const tampered = await put(
        scratch,
        "tampered-contact.json",
        encode({
          schemaVersion: 1,
          provider: "messenger",
          url: "https://m.me/BookstoreOtherTestOnly",
        }),
      );
      const changedContact = [...active.common];
      changedContact[changedContact.indexOf("--contact") + 1] = tampered;
      expect(await cli(["replace", ...changedContact, ...activation])).not.toBe(
        0,
      );
      const wrong = await start({
        ...realEnv,
        REAL_CATALOG_PUBLIC_KEY_PATH: wrongKey,
      });
      servers.push(wrong);
      expect((await request.get(wrong.origin + detailPath)).status()).toBe(404);
      await expect(
        shell.getByRole("heading", { name: active.title }),
      ).toBeVisible();

      const replacement = await signed("replacement", 15_000, 2);
      expect(await cli(["replace", ...replacement.common, ...activation])).toBe(
        0,
      );
      expect((await navigation(detailPath))?.status()).toBe(200);
      await expect(
        shell.getByRole("heading", { name: replacement.title }),
      ).toBeVisible();
      await expect(shell).toContainText(/145[.\s]000/u);
      await expect
        .poll(async () => (await fetchHtml(detailPath)).status(), {
          timeout: 25_000,
        })
        .toBe(404);
      expect(Date.now()).toBeGreaterThanOrEqual(
        Date.parse(replacement.validUntil),
      );
      expect((await navigation("/catalog"))?.status()).toBe(200);
      await expect(shell.getByRole("link", { name: /Ấn bản/u })).toHaveCount(0);
      await expect(inquiry).toHaveCount(0);

      expect((await fetchInquiry(inquiryPath)).status()).toBe(404);
      const fresh = await signed("fresh-after-expiry", 60_000, 3);
      expect(await cli(["replace", ...fresh.common, ...activation])).toBe(0);
      expect((await fetchHtml(detailPath)).status()).toBe(200);
      expect(await cli(["withdraw", ...activation])).toBe(0);
      const withdrawnInquiry = await fetchInquiry(inquiryPath);
      expect(withdrawnInquiry.status()).toBe(404);
      expect(withdrawnInquiry.headers().location).toBeUndefined();
      expect((await fetchHtml(detailPath)).status()).toBe(404);
      expect((await readRsc(detailPath)).status()).toBe(404);
      expect((await navigation("/catalog"))?.status()).toBe(200);
      await expect(shell.getByRole("link", { name: /Ấn bản/u })).toHaveCount(0);
      expect(external).toEqual([]);
    } finally {
      await Promise.all(servers.reverse().map((server) => server.stop()));
      const current = await lstat(scratch, { bigint: true });
      if (
        !current.isDirectory() ||
        current.dev !== identity.dev ||
        current.ino !== identity.ino
      )
        throw new Error(
          "Owned browser scratch identity changed; refusing cleanup",
        );
      await rm(scratch, { recursive: true });
    }
  });
}
