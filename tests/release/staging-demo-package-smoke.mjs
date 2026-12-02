import { spawn } from "node:child_process";
import {
  access,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

// Linux-only test driver. Never use package/source paths or examiner tools as
// part of the runtime environment; Playwright is required by this driver alone.
const [, , extracted, evidenceFile, toolsArgument] = process.argv;
const HOST = "127.0.0.1";
const NODE = process.execPath;
const CATALOG = "/catalog?q=Lam+Kh%C3%AA&category=light-novel&sort=title";
const TITLES = ["Người giữ những vì sao", "Tiệm trà cuối chân trời"];
const PRODUCT = "/products/nguoi-giu-nhung-vi-sao";
const SENTINEL = "PACKAGE_SMOKE_OPAQUE_CONFIG_SENTINEL";
const cases = {};
const cleanup = [];
const groups = new Set();
const report = { schemaVersion: 1, result: "FAIL", cases, cleanup };
let runtime, scratch, evidence, childEnvironment, browserTooling;
let interrupted = false;
const onSignal = () => {
  interrupted = true;
};
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

class SmokeError extends Error {}
function check(condition, code) {
  if (!condition) throw new SmokeError(code);
}
function failureCode(error) {
  if (error instanceof SmokeError) return error.message;
  if (error?.name === "TimeoutError") return "operation-timed-out";
  return "unexpected-smoke-error";
}
function bounded(work, ms, code) {
  let timer;
  return Promise.race([
    work,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new SmokeError(code)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
async function poll(test, ms, code, ignoreInterrupt = false) {
  const until = Date.now() + ms;
  while (Date.now() < until && (!interrupted || ignoreInterrupt)) {
    const result = await test();
    if (result) return result;
    await pause(80);
  }
  throw new SmokeError(
    interrupted && !ignoreInterrupt ? "smoke-interrupted" : code,
  );
}
function nested(parent, target) {
  const difference = relative(parent, target);
  return (
    difference === "" ||
    (!isAbsolute(difference) &&
      difference !== ".." &&
      !difference.startsWith(`..${sep}`))
  );
}
async function identity(pid) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const fields = stat
      .slice(stat.lastIndexOf(")") + 2)
      .trim()
      .split(/\s+/);
    if (fields[0] === "Z") return null;
    return {
      pid: Number(pid),
      ppid: Number(fields[1]),
      group: Number(fields[2]),
      startTicks: fields[19],
    };
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return null;
    throw error;
  }
}
function sameIdentity(a, b) {
  return Boolean(a && b && a.pid === b.pid && a.startTicks === b.startTicks);
}
async function groupMembers(group) {
  const pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
  return (await Promise.all(pids.map(identity))).filter(
    (item) => item?.group === group,
  );
}
function launch(args, overrides = {}, root = runtime) {
  check(!interrupted, "smoke-interrupted");
  const child = spawn(NODE, args, {
    cwd: root,
    detached: true,
    env: { ...childEnvironment, ...overrides },
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const captured = {
    stdout: "",
    stderr: "",
    clipped: false,
    spawnFailed: false,
  };
  for (const channel of ["stdout", "stderr"]) {
    child[channel].on("data", (chunk) => {
      if (captured[channel].length + chunk.length <= 65536)
        captured[channel] += chunk.toString("utf8");
      else captured.clipped = true;
    });
  }
  child.once("error", () => {
    captured.spawnFailed = true;
  });
  const done = new Promise((resolveDone) =>
    child.once("close", (code, signal) =>
      resolveDone({ ...captured, code, signal }),
    ),
  );
  const owned = {
    child,
    done,
    root: child.pid ? identity(child.pid) : Promise.resolve(null),
    known: [],
  };
  // Prevent a rejected /proc read from becoming unhandled before the ownership check.
  void owned.root.catch(() => {});
  groups.add(owned);
  return owned;
}
async function stopOwned(owned) {
  const pid = owned.child.pid;
  if (pid) {
    const root = await owned.root;
    let previous = [root, ...owned.known];
    for (const [signal, grace] of [
      ["SIGTERM", 5000],
      ["SIGKILL", 3000],
    ]) {
      const members = await groupMembers(pid);
      if (!members.length) break;
      check(
        members.some((member) =>
          previous.some((item) => sameIdentity(item, member)),
        ),
        "refused-unproved-process-group-cleanup",
      );
      previous = members;
      try {
        process.kill(-pid, signal);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
      const until = Date.now() + grace;
      while (Date.now() < until && (await groupMembers(pid)).length)
        await pause(100);
    }
    check(!(await groupMembers(pid)).length, "owned-process-group-remains");
  }
  await bounded(owned.done, 3000, "owned-process-close-timeout");
  groups.delete(owned);
}
async function listening(port) {
  const sockets = [];
  for (const family of ["tcp", "tcp6"]) {
    const lines = (await readFile(`/proc/net/${family}`, "utf8"))
      .trim()
      .split("\n")
      .slice(1);
    for (const line of lines) {
      const row = line.trim().split(/\s+/);
      const [ip, portHex] = row[1].split(":");
      if (parseInt(portHex, 16) === port && row[3] === "0A")
        sockets.push({ family, ip, inode: row[9] });
    }
  }
  return sockets;
}
async function free(port) {
  if ((await listening(port)).length) return false;
  return new Promise((finish) => {
    const probe = createServer();
    probe.once("error", () => finish(false));
    probe.listen({ host: HOST, port, exclusive: true }, () =>
      probe.close((error) => finish(!error)),
    );
  });
}
async function choosePort() {
  for (const port of [3001, 3002, 3102, 3103])
    if (await free(port)) return port;
  throw new SmokeError("no-allowed-loopback-port-free");
}
async function ownsInode(pid, inode) {
  const path = `/proc/${pid}/fd`;
  try {
    const links = await Promise.all(
      (await readdir(path)).map((fd) =>
        readlink(join(path, fd)).catch(() => ""),
      ),
    );
    return links.includes(`socket:[${inode}]`);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}
async function proveBinding(owned, port) {
  const root = await owned.root;
  check(
    root?.pid === owned.child.pid &&
      root.ppid === process.pid &&
      root.group === root.pid,
    "launcher-root-unproved",
  );
  return poll(
    async () => {
      check(
        sameIdentity(root, await identity(root.pid)),
        "launcher-exited-before-readiness",
      );
      const members = await groupMembers(root.group);
      owned.known = members;
      const sockets = await listening(port);
      if (!sockets.length) return null;
      check(
        sockets.length === 1 &&
          sockets[0].family === "tcp" &&
          sockets[0].ip === "0100007F",
        "not-exclusively-loopback",
      );
      const owners = (
        await Promise.all(
          members.map(async (member) =>
            (await ownsInode(member.pid, sockets[0].inode)) ? member : null,
          ),
        )
      ).filter(Boolean);
      check(
        owners.length === 1 && owners[0].ppid === root.pid,
        "listener-not-owned-by-next-child",
      );
      return { address: HOST, port, launcher: root, next: owners[0], members };
    },
    16000,
    "listener-not-ready",
  );
}
async function document(origin, path) {
  const response = await fetch(origin + path, {
    redirect: "manual",
    signal: AbortSignal.timeout(4500),
  });
  return { status: response.status, body: await response.text() };
}
async function proveCatalog(port, item) {
  const origin = `http://${HOST}:${port}`;
  const catalog = await poll(
    async () => {
      try {
        return await document(origin, CATALOG);
      } catch {
        return null;
      }
    },
    10000,
    "catalog-not-ready",
  );
  item.catalog = { path: CATALOG, status: catalog.status };
  check(
    catalog.status === 200 &&
      catalog.body.includes("Cá Tỏ BookStore") &&
      /hư cấu/i.test(catalog.body) &&
      /Chưa mở bán/i.test(catalog.body) &&
      TITLES.every((title) => catalog.body.includes(title)),
    "catalog-fixture-identity",
  );
  item.catalog.fixtureTitles = TITLES;
  item.unknownRoutes = [];
  for (const path of [
    "/products/unknown-package-smoke-product",
    "/series/unknown-package-smoke-series",
  ]) {
    const response = await document(origin, path);
    item.unknownRoutes.push({ path, status: response.status });
    check(response.status === 404, "unknown-document-not-found-status");
  }
  return origin;
}
async function browserCase(origin, item) {
  const browser = await browserTooling.chromium.launch({
    headless: true,
    timeout: 10000,
  });
  try {
    const context = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 1280, height: 850 },
    });
    try {
      let external = 0;
      await context.route("**/*", (route) => {
        if (new URL(route.request().url()).origin !== origin) {
          external++;
          return route.abort();
        }
        return route.continue();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(6000);
      page.setDefaultNavigationTimeout(8500);
      const assets = new Map();
      const failed = new Set();
      page.on("requestfailed", (request) => {
        if (new URL(request.url()).pathname.startsWith("/_next/static/"))
          failed.add(new URL(request.url()).pathname);
      });
      page.on("response", (response) => {
        const url = new URL(response.url());
        if (
          url.origin === origin &&
          url.pathname.startsWith("/_next/static/")
        ) {
          assets.set(url.pathname, {
            status: response.status(),
            mime: response.headers()["content-type"]?.split(";", 1)[0],
          });
        }
      });
      const response = await page.goto(origin + CATALOG, { waitUntil: "load" });
      check(response?.status() === 200, "browser-catalog-document-status");
      const headers = await response.allHeaders();
      item.headerParity = {
        xFrameOptions: headers["x-frame-options"] === "DENY",
        xContentTypeOptions: headers["x-content-type-options"] === "nosniff",
        referrerPolicy:
          headers["referrer-policy"] === "strict-origin-when-cross-origin",
      };
      check(
        Object.values(item.headerParity).every(Boolean),
        "packaged-response-headers-mismatch",
      );
      const titles = page.locator(".book-card h3");
      await titles.last().waitFor({ state: "visible" });
      check(
        JSON.stringify(await titles.allTextContents()) ===
          JSON.stringify(TITLES),
        "browser-filtered-book-identities-or-order",
      );
      await bounded(
        page.evaluate(() => document.fonts.ready.then(() => true)),
        5000,
        "packaged-fonts-not-ready",
      );
      const first = page
        .getByRole("link", { name: TITLES[0], exact: true })
        .last();
      const query = CATALOG.slice(CATALOG.indexOf("?"));
      check(
        (await first.getAttribute("href")) === PRODUCT + query,
        "packaged-product-link-mismatch",
      );
      await first.click();
      await page.waitForURL(origin + PRODUCT + query);
      await page
        .getByRole("heading", { name: TITLES[0], level: 1 })
        .waitFor({ state: "visible" });
      const back = page.getByRole("link", {
        name: "Trở lại kết quả",
        exact: true,
      });
      check(
        (await back.getAttribute("href")) === CATALOG,
        "packaged-return-link-mismatch",
      );
      await back.click();
      await page.waitForURL(origin + CATALOG);
      await titles.last().waitFor({ state: "visible" });
      check(
        JSON.stringify(await titles.allTextContents()) ===
          JSON.stringify(TITLES),
        "packaged-return-content-mismatch",
      );
      item.assetLoads = {};
      for (const [kind, extension, mime] of [
        ["javascript", /\.js$/, /javascript/],
        ["stylesheet", /\.css$/, /^text\/css$/],
        ["font", /\.woff2?$/, /font|octet-stream/],
      ]) {
        item.assetLoads[kind] = [...assets].filter(
          ([path, asset]) =>
            extension.test(path) &&
            mime.test(asset.mime ?? "") &&
            asset.status === 200,
        ).length;
      }
      check(
        Object.values(item.assetLoads).every((count) => count > 0),
        "packaged-runtime-asset-class-missing",
      );
      check(
        !failed.size &&
          [...assets.values()].every(({ status }) => status < 400) &&
          !external,
        "packaged-asset-request-failed-or-external",
      );
      item.browser = {
        engine: "chromium",
        version: browser.version(),
        exactFilteredReturn: true,
        externalRequests: external,
        failedStaticRequests: failed.size,
      };
    } finally {
      await bounded(context.close(), 5000, "browser-context-cleanup");
    }
  } finally {
    await bounded(browser.close(), 5000, "browser-cleanup");
  }
  item.browserClosed = true;
}
async function signalCase(item, signal, checkBrowser) {
  const port = await choosePort();
  const owned = launch([
    join(runtime, "scripts/start-release.js"),
    "staging-demo",
    `--port=${port}`,
  ]);
  try {
    item.binding = await proveBinding(owned, port);
    const origin = await proveCatalog(port, item);
    if (checkBrowser) await browserCase(origin, item);
    const members = await groupMembers(item.binding.launcher.group);
    owned.known = members;
    check(
      sameIdentity(
        item.binding.launcher,
        await identity(item.binding.launcher.pid),
      ),
      "launcher-identity-changed-before-signal",
    );
    process.kill(item.binding.launcher.pid, signal);
    const receipt = await bounded(owned.done, 10000, "signal-exit-timeout");
    item.exit = {
      signalSent: signal,
      code: receipt.code,
      signalReceivedByLauncher: receipt.signal,
    };
    check(
      receipt.code === (signal === "SIGINT" ? 130 : 143) &&
        receipt.signal === null,
      "unexpected-signal-exit-status",
    );
    await poll(
      async () =>
        !(await groupMembers(item.binding.launcher.group)).length &&
        !(
          await Promise.all(
            members.map(async (member) =>
              sameIdentity(member, await identity(member.pid)),
            ),
          )
        ).some(Boolean),
      4000,
      "recorded-descendants-remain",
    );
    item.ownedProcessesTerminated = true;
  } finally {
    await stopOwned(owned);
    check(await free(port), "signal-test-port-not-released");
    item.portReleased = true;
  }
}
async function negativeCases() {
  const hook = join(scratch, "no-spawn.mjs");
  await writeFile(
    hook,
    `import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';import {appendFileSync} from 'node:fs';appendFileSync(process.env.PROBE_RECEIPT,'active\\n');cp.spawn=function(){appendFileSync(process.env.PROBE_RECEIPT,'spawn-attempt\\n');throw new Error('Smoke denied unexpected process creation.');};syncBuiltinESMExports();`,
    { flag: "wx" },
  );
  const intent = "Supply the exact positional release intent staging-demo.";
  const source =
    "Set inherited DATA_SOURCE explicitly to fixture for staging-demo.";
  const real =
    "Real-content staging and production releases are not authorized.";
  const port = await choosePort();
  for (const [label, args, overrides, diagnostic] of [
    ["missing-intent", [], {}, intent],
    ["unknown-intent", [SENTINEL], {}, intent],
    ["missing-source", ["staging-demo"], { DATA_SOURCE: undefined }, source],
    ["wrong-source", ["staging-demo"], { DATA_SOURCE: SENTINEL }, source],
    [
      "database-setting",
      ["staging-demo"],
      { DATABASE_URL: SENTINEL },
      "DATABASE_URL must be absent or empty for staging-demo.",
    ],
    [
      "staging-real",
      ["staging-real"],
      { DATABASE_URL: SENTINEL, DATA_SOURCE: "database" },
      real,
    ],
    [
      "production-real",
      ["production-real"],
      { DATABASE_URL: SENTINEL, DATA_SOURCE: "database" },
      real,
    ],
    [
      "excluded-port",
      ["staging-demo", "--port=3000"],
      {},
      "Choose a decimal port from 1024 to 65535, excluding 3000.",
    ],
    [
      "host-override",
      ["staging-demo", "--hostname=0.0.0.0"],
      {},
      "Only the optional --port=<number> argument is supported.",
    ],
  ]) {
    await runCase(label, async (item) => {
      const receiptFile = join(scratch, `${label}.receipt`);
      const selectedArgs =
        args[0] === "staging-demo" && args.length === 1
          ? [...args, `--port=${port}`]
          : args;
      const owned = launch(
        [
          "--import",
          pathToFileURL(hook).href,
          join(runtime, "scripts/start-release.js"),
          ...selectedArgs,
        ],
        { ...overrides, PROBE_RECEIPT: receiptFile },
      );
      try {
        const receipt = await bounded(
          owned.done,
          8000,
          "rejected-launch-did-not-exit",
        );
        item.exit = receipt.code;
        item.preloadConfirmedNoSpawn =
          (await readFile(receiptFile, "utf8")) === "active\n";
        item.diagnosticMatched =
          receipt.stderr.trim() === diagnostic && receipt.stdout === "";
        item.redacted =
          !receipt.clipped &&
          !`${receipt.stdout}${receipt.stderr}`.includes(SENTINEL);
        check(
          receipt.code === 1 &&
            receipt.signal === null &&
            !receipt.spawnFailed &&
            item.preloadConfirmedNoSpawn &&
            item.diagnosticMatched &&
            item.redacted,
          "negative-launch-not-proved",
        );
        check(await free(port), "negative-control-port-not-free");
      } finally {
        await stopOwned(owned);
      }
    });
  }
}
async function instrumentedFailure(item) {
  const port = await choosePort();
  const isolated = join(scratch, "instrumented-runtime-copy");
  await cp(runtime, isolated, {
    recursive: true,
    verbatimSymlinks: true,
    force: false,
    errorOnExist: true,
  });
  const id = join(isolated, ".next/BUILD_ID");
  const original = await readFile(id);
  const receiptFile = join(scratch, "next-startup-failure.json");
  const wrapper = join(scratch, "real-next-startup-failure.mjs");
  const entry = pathToFileURL(join(isolated, "scripts/start-release.js")).href;
  await writeFile(
    wrapper,
    `import { spawn } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { runRelease } from ${JSON.stringify(entry)};
const buildId = ${JSON.stringify(id)}, held = buildId + '.held';
const receipt = {};
let moved = false;
try {
  const original = readFileSync(buildId);
  receipt.launcherExit = await runRelease(['staging-demo','--port=${port}'], process.env, {
    report: () => {},
    spawnChild(command, args, options) {
      receipt.preflightPassed = true;
      renameSync(buildId, held);
      moved = true;
      receipt.buildIdRemoved = !existsSync(buildId);
      receipt.nextCommandMatched = command === process.execPath && args[0] === ${JSON.stringify(join(isolated, "node_modules/next/dist/bin/next"))};
      const next = spawn(command, args, { ...options, stdio: ['ignore','ignore','pipe'] });
      receipt.childPid = next.pid;
      next.once('spawn', () => { receipt.childSpawned = true; });
      let diagnostic = '';
      next.stderr.on('data', (chunk) => {
        diagnostic = (diagnostic + chunk.toString('utf8')).slice(-65536);
        receipt.missingBuildDiagnostic ||= /could not find a production build/i.test(diagnostic);
      });
      next.once('close', (code, signal) => { receipt.childExit = code; receipt.childSignal = signal; });
      return next;
    },
  });
  if (moved) { renameSync(held, buildId); moved = false; }
  receipt.buildCopyRestored = readFileSync(buildId).equals(original);
} finally {
  if (moved) renameSync(held, buildId);
  writeFileSync(${JSON.stringify(receiptFile)}, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
}
process.exitCode = receipt.launcherExit ?? 1;
`,
    { flag: "wx" },
  );
  const owned = launch([wrapper], {}, isolated);
  try {
    const result = await bounded(
      owned.done,
      17000,
      "instrumented-launch-timeout",
    );
    const receipt = JSON.parse(await readFile(receiptFile, "utf8"));
    for (const name of [
      "preflightPassed",
      "buildIdRemoved",
      "nextCommandMatched",
      "childSpawned",
      "missingBuildDiagnostic",
      "buildCopyRestored",
    ])
      item[name] = receipt[name] === true;
    item.childPid = Number.isSafeInteger(receipt.childPid)
      ? receipt.childPid
      : null;
    item.childExit = Number.isInteger(receipt.childExit)
      ? receipt.childExit
      : null;
    item.launcherExit = result.code;
    check(
      item.preflightPassed &&
        item.buildIdRemoved &&
        item.nextCommandMatched &&
        item.childSpawned &&
        item.missingBuildDiagnostic &&
        item.buildCopyRestored &&
        item.childPid > 0 &&
        item.childExit === 1 &&
        receipt.childSignal === null &&
        receipt.launcherExit === 1 &&
        result.code === 1 &&
        result.signal === null,
      "real-next-startup-failure-not-proved",
    );
    check(
      (await readFile(id)).equals(original) &&
        (await readFile(join(runtime, ".next/BUILD_ID"))).equals(original),
      "build-id-not-restored",
    );
    check(
      !(await groupMembers(owned.child.pid)).length && (await free(port)),
      "instrumented-failure-left-process-or-listener",
    );
    item.ownedProcessesTerminated = true;
  } finally {
    await stopOwned(owned);
    check(await free(port), "instrumented-port-not-released");
    item.portReleased = true;
  }
}
async function runCase(name, action) {
  const item = (cases[name] = { status: "FAIL" });
  try {
    await action(item);
    item.status = "PASS";
  } catch (error) {
    item.code = failureCode(error);
  }
}
async function absent(path) {
  try {
    await access(path);
    return false;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return true;
    throw error;
  }
}
async function verifyRuntimeLinks(root, directory = root) {
  let links = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      const target = await readlink(path);
      check(
        !isAbsolute(target) && nested(root, await realpath(path)),
        "runtime-link-not-relocatable",
      );
      links++;
    } else if (entry.isDirectory()) {
      links += await verifyRuntimeLinks(root, path);
    } else {
      check(entry.isFile(), "unexpected-runtime-file-type");
    }
  }
  return links;
}
async function preflight() {
  check(
    process.platform === "linux" && isAbsolute(NODE),
    "linux-and-absolute-node-required",
  );
  check(
    process.argv.length >= 4 &&
      process.argv.length <= 5 &&
      isAbsolute(extracted) &&
      isAbsolute(evidenceFile),
    "expected-absolute-runtime-and-evidence-paths",
  );
  const original = resolve(extracted);
  runtime = await realpath(original);
  check(runtime === original, "runtime-root-is-symlinked");
  const tools =
    toolsArgument ?? process.env.PACKAGE_TEST_REQUIRE_ROOT ?? process.cwd();
  check(isAbsolute(tools), "tooling-root-must-be-absolute");
  const toolsPath = await realpath(tools);
  const toolManifest = (await lstat(toolsPath)).isDirectory()
    ? join(toolsPath, "package.json")
    : toolsPath;
  check(
    !nested(runtime, toolManifest) &&
      !nested(dirname(toolManifest), runtime) &&
      !nested(runtime, await realpath(fileURLToPath(import.meta.url))),
    "runtime-not-separated-from-source-or-tools",
  );
  const evidenceParent = await realpath(dirname(evidenceFile));
  check(
    evidenceParent === dirname(evidenceFile) &&
      !nested(runtime, evidenceFile) &&
      (await absent(evidenceFile)),
    "evidence-must-be-new-external-file",
  );
  evidence = evidenceFile;
  const relativeRuntimeLinks = await verifyRuntimeLinks(runtime);
  const buildId = (
    await readFile(join(runtime, ".next/BUILD_ID"), "utf8")
  ).trim();
  check(/^[\w-]{1,128}$/.test(buildId), "invalid-packaged-build-id");
  check(
    (await absent(join(runtime, ".git"))) &&
      (await absent(join(runtime, "scripts/start-release.ts"))) &&
      (await absent(join(runtime, "node_modules/tsx"))) &&
      (await absent(join(runtime, "node_modules/typescript"))),
    "checkout-or-dev-tool-shipped",
  );
  check(
    !(await readdir(runtime)).some(
      (name) => name === ".env" || name.startsWith(".env."),
    ),
    "dotenv-shipped",
  );
  const tmp = await realpath(process.env.RUNNER_TEMP ?? "/tmp");
  check(!nested(runtime, tmp), "scratch-root-inside-runtime");
  scratch = await mkdtemp(join(tmp, "bookstore-standalone-smoke-"));
  const home = join(scratch, "home"),
    emptyPath = join(scratch, "empty-path");
  await mkdir(home, { mode: 0o700 });
  await mkdir(emptyPath, { mode: 0o700 });
  childEnvironment = {
    PATH: emptyPath,
    HOME: home,
    LANG: "C.UTF-8",
    TZ: "UTC",
    TMPDIR: scratch,
    NODE_ENV: "production",
    DATA_SOURCE: "fixture",
    DATABASE_URL: "",
    TEST_DATABASE_URL: "",
    BOOKSTORE_LOCAL_DB_READS: "",
    NEXT_TELEMETRY_DISABLED: "1",
  };
  const tooling = createRequire(toolManifest);
  browserTooling = tooling("@playwright/test");
  report.preflight = {
    buildId,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    next: createRequire(join(runtime, "package.json"))("next/package.json")
      .version,
    playwright: tooling("@playwright/test/package.json").version,
    separatedRuntime: true,
    relativeRuntimeLinks,
    runtimePathContainsNoTools: true,
    runtimeLaunchUsesAbsoluteNode: isAbsolute(NODE),
  };
}

try {
  await preflight();
  await negativeCases();
  await runCase("sigint-with-browser", (item) =>
    signalCase(item, "SIGINT", true),
  );
  await runCase("sigterm", (item) => signalCase(item, "SIGTERM", false));
  await runCase("real-instrumented-next-failure", instrumentedFailure);
} catch (error) {
  report.failure = failureCode(error);
} finally {
  for (const owned of groups) {
    try {
      await stopOwned(owned);
      cleanup.push({ resource: "owned-process-group", status: "PASS" });
    } catch (error) {
      cleanup.push({
        resource: "owned-process-group",
        status: "FAIL",
        code: failureCode(error),
      });
    }
  }
  if (scratch) {
    try {
      check(
        (await realpath(scratch)) === scratch &&
          (await lstat(scratch)).isDirectory(),
        "scratch-identity-lost",
      );
      await rm(scratch, { recursive: true, force: false });
      cleanup.push({ resource: "owned-scratch", status: "PASS" });
    } catch (error) {
      cleanup.push({
        resource: "owned-scratch",
        status: "FAIL",
        code: failureCode(error),
      });
    }
  }
  if (
    !interrupted &&
    !report.failure &&
    Object.keys(cases).length === 12 &&
    Object.values(cases).every((item) => item.status === "PASS") &&
    cleanup.every((item) => item.status === "PASS")
  )
    report.result = "PASS";
  if (interrupted) report.interrupted = true;
  try {
    if (evidence)
      await writeFile(evidence, JSON.stringify(report, null, 2) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
  } catch {
    report.result = "FAIL";
  }
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  console.log(`Relocated fixture package smoke: ${report.result}`);
  process.exitCode = report.result === "PASS" ? 0 : 1;
}
