import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildInventory,
  parsePackageArgs,
  sha256File,
  stageBuild,
  validateArchiveEntries,
  verifyRuntimeTree,
} from "../../scripts/package-staging-demo.mjs";

async function withOwnedRoot<T>(callback: (root: string) => Promise<T>) {
  const root = await mkdtemp(join(tmpdir(), "bookstore-release-package-test-"));
  try {
    return await callback(root);
  } finally {
    // Remove only this invocation's mkdtemp root, never a caller-supplied path.
    await rm(root, { recursive: true, force: true });
  }
}

async function writeFiles(root: string, files: Record<string, string>) {
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
  }
}

function linkedDirectory(target: string, path: string) {
  // Windows junctions need no symlink privilege; Node sees the link entry.
  return symlink(
    target,
    path,
    process.platform === "win32" ? "junction" : "dir",
  );
}

const sentinel = "SYNTHETIC_PRIVATE_VALUE_DO_NOT_ECHO";
const buildFiles = {
  ".next/BUILD_ID": "inert-build-01\n",
  ".next/build-manifest.json": '{"pages":{},"rootMainFiles":[]}',
  ".next/package.json": '{"type":"commonjs"}',
  ".next/routes-manifest.json":
    '{"version":3,"staticRoutes":[],"dynamicRoutes":[]}',
  ".next/prerender-manifest.json":
    '{"version":4,"routes":{},"dynamicRoutes":{}}',
  ".next/required-server-files.json":
    '{"version":1,"config":{"distDir":".next"},"files":[".next/BUILD_ID"]}',
  ".next/server/app-paths-manifest.json":
    '{"/catalog/page":"app/catalog/page.js"}',
  ".next/server/app/catalog/page.js": "// Inert catalog runtime chunk\n",
  ".next/static/chunks/fixture.js": "/* inert JS asset */\n",
  ".next/static/chunks/fixture.css": "/* inert CSS asset */\n",
  ".next/static/media/fixture.woff2": "inert font bytes",
};
const runtimeFiles = {
  ...buildFiles,
  "package.json": '{"name":"bookstore","type":"module","private":true}',
  "next.config.mjs": "export default {};\n",
  "scripts/start-release.js": "// inert emitted launcher\n",
  "src/server/release-config.js": "// inert emitted release policy\n",
  "node_modules/next/dist/bin/next": "// inert Next CLI, never executed\n",
  "node_modules/next/package.json": '{"name":"next","version":"16.4.5"}',
};

async function expectMissing(path: string) {
  await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
}

describe("release package arguments", () => {
  it("accepts the exact output-directory argument, including spaces", async () => {
    await withOwnedRoot(async (root) => {
      const path = join(root, "owned package output");
      expect(parsePackageArgs(["--output-dir", path])).toEqual({
        outputDir: path,
      });
    });
  });

  it.each(
    [
      [],
      ["--output-dir"],
      ["--output-dir", ""],
      ["--output-dir", "  "],
      ["--unknown", sentinel],
      ["--output-dir", "owned", sentinel],
      ["--output-dir", "owned", "--output-dir", sentinel],
    ].map((args) => ({ args })),
  )(
    "rejects unsupported arguments $args with a fixed diagnostic",
    ({ args }) => {
      expect(() => parsePackageArgs(args)).toThrow(/^[^\r\n]+$/);
      try {
        parsePackageArgs(args);
      } catch (error) {
        expect(String(error)).not.toContain(sentinel);
      }
    },
  );
});

describe("release build staging", () => {
  it("stages the allowlisted server and static build from one owned output", async () => {
    await withOwnedRoot(async (root) => {
      const source = join(root, "source");
      const target = join(root, "runtime");
      await mkdir(target);
      const excluded = {
        ".env.local": sentinel,
        ".git/HEAD": sentinel,
        "scripts/private-source.ts": sentinel,
        "node_modules/.bin/tsx": sentinel,
        ".next/cache/fixture.txt": sentinel,
        ".next/dev/BUILD_ID": sentinel,
        ".next/trace": sentinel,
        ".next/static/chunks/fixture.js.map": sentinel,
      };
      await writeFiles(source, { ...buildFiles, ...excluded });
      await stageBuild(source, target);
      for (const [path, bytes] of Object.entries(buildFiles)) {
        expect(await readFile(join(target, path), "utf8")).toBe(bytes);
      }
      for (const path of Object.keys(excluded)) {
        await expectMissing(join(target, path));
        expect(await readFile(join(source, path), "utf8")).toBe(sentinel);
      }
    });
  });

  it("rejects a log injected into the copied server tree", async () => {
    await withOwnedRoot(async (root) => {
      const source = join(root, "source");
      const target = join(root, "runtime");
      await mkdir(target);
      const poisoned = ".next/server/fixture.log";
      await writeFiles(source, { ...buildFiles, [poisoned]: sentinel });
      await expect(stageBuild(source, target)).rejects.toThrow(
        "Unsafe build or public asset name.",
      );
      await expectMissing(join(target, poisoned));
      expect(await readFile(join(source, poisoned), "utf8")).toBe(sentinel);
    });
  });

  it("refuses an incomplete build with only developer output", async () => {
    await withOwnedRoot(async (root) => {
      const source = join(root, "source");
      const target = join(root, "runtime");
      await mkdir(target);
      await writeFiles(source, { ".next/dev/BUILD_ID": "inert-dev-build\n" });
      await expect(stageBuild(source, target)).rejects.toThrow();
      await expectMissing(join(target, ".next/BUILD_ID"));
    });
  });

  it.each([
    ".next/server/app/catalog/page.js",
    ".next/static/media/fixture.woff2",
    ".next/static/chunks/fixture.js",
    ".next/static/chunks/fixture.css",
  ])("does not stage a build missing %s", async (missing) => {
    await withOwnedRoot(async (root) => {
      const source = join(root, "source");
      const target = join(root, "runtime");
      await mkdir(target);
      await writeFiles(
        source,
        Object.fromEntries(
          Object.entries(buildFiles).filter(([path]) => path !== missing),
        ),
      );
      await expect(stageBuild(source, target)).rejects.toThrow();
    });
  });
});

describe("relocatable runtime tree verification", () => {
  it("verifies the actual manifest and inventory of an inert runtime", async () => {
    await withOwnedRoot(async (root) => {
      await writeFiles(root, runtimeFiles);
      const checked = await verifyRuntimeTree(root);
      expect(checked.entries).toEqual(await buildInventory(root));
      expect(checked.totalBytes).toBe(
        Object.values(runtimeFiles).reduce(
          (sum, value) => sum + Buffer.byteLength(value),
          0,
        ),
      );
    });
  });

  it.each([
    ".env",
    ".env.production.local",
    "node_modules/next/credentials.pem",
    "node_modules/.bin/tsx",
    "node_modules/.bin/TSX.cmd",
    "node_modules/.bin/tsx.ps1",
    ".next/cache/sentinel.log",
  ])("rejects forbidden runtime content at %s", async (path) => {
    await withOwnedRoot(async (root) => {
      await writeFiles(root, { ...runtimeFiles, [path]: sentinel });
      await expect(verifyRuntimeTree(root)).rejects.toThrow();
    });
  });

  it("rejects links to another owned directory outside the package", async () => {
    await withOwnedRoot(async (root) => {
      const runtime = join(root, "runtime");
      const outside = join(root, "other-owned-dir");
      await writeFiles(runtime, runtimeFiles);
      await writeFiles(outside, { "synthetic.txt": sentinel });
      await linkedDirectory(outside, join(runtime, "node_modules", "external"));
      await expect(verifyRuntimeTree(runtime)).rejects.toThrow();
      expect(await readFile(join(outside, "synthetic.txt"), "utf8")).toBe(
        sentinel,
      );
    });
  });

  it.each([
    "scripts/start-release.js",
    "src/server/release-config.js",
    "node_modules/next/dist/bin/next",
    "next.config.mjs",
  ])("rejects a runtime missing %s", async (missing) => {
    await withOwnedRoot(async (root) => {
      await writeFiles(
        root,
        Object.fromEntries(
          Object.entries(runtimeFiles).filter(([path]) => path !== missing),
        ),
      );
      await expect(verifyRuntimeTree(root)).rejects.toThrow();
    });
  });

  it("rejects a broken dependency link rather than relying on the build checkout", async () => {
    await withOwnedRoot(async (root) => {
      await writeFiles(root, runtimeFiles);
      await linkedDirectory(
        join(root, "missing-owned-directory"),
        join(root, "node_modules", "broken"),
      );
      await expect(verifyRuntimeTree(root)).rejects.toThrow();
    });
  });
});

describe("release package path and integrity helpers", () => {
  it("accepts unique relocatable entry names and a conventional tar prefix", () => {
    expect(() =>
      validateArchiveEntries([
        "./",
        "./.next/",
        "./.next/BUILD_ID",
        "./scripts/start-release.js",
        "./node_modules/next/package.json",
      ]),
    ).not.toThrow();
  });

  it.each([
    "/tmp/absolute",
    "C:/absolute",
    "C:drive-relative",
    "\\\\server\\share",
    "../parent",
    "scripts/../../parent",
    "scripts\\..\\parent",
    "x\0y",
  ])("rejects unsafe archive entry %j", (entry) => {
    expect(() => validateArchiveEntries([entry])).toThrow();
  });

  it("rejects equivalent names rather than allowing duplicate writes", () => {
    expect(() => validateArchiveEntries(["x", "./x"])).toThrow();
  });

  it("produces relative inventory paths and detects byte changes", async () => {
    await withOwnedRoot(async (root) => {
      await writeFiles(root, {
        "assets/same.js": "one",
        "README.txt": "fixture",
      });
      const first = await buildInventory(root);
      const firstItem = first.find((entry) => entry.path === "assets/same.js");
      expect(firstItem).toEqual({
        path: "assets/same.js",
        type: "file",
        size: 3,
        sha256: createHash("sha256").update("one").digest("hex"),
      });
      expect(JSON.stringify(first)).not.toContain(
        JSON.stringify(root).slice(1, -1),
      );
      expect(await buildInventory(root)).toEqual(first);
      await writeFile(join(root, "assets", "same.js"), "two");
      const second = await buildInventory(root);
      expect(
        second.find((entry) => entry.path === "assets/same.js"),
      ).not.toEqual(firstItem);
      expect(second.find((entry) => entry.path === "README.txt")).toEqual(
        first.find((entry) => entry.path === "README.txt"),
      );
    });
  });

  it("hashes exact binary bytes, including NUL and escaped bytes", async () => {
    await withOwnedRoot(async (root) => {
      const sample = Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0x20, 0x01]);
      const path = join(root, "fixture.bin");
      await writeFile(path, sample);
      expect(await sha256File(path)).toBe(
        createHash("sha256").update(sample).digest("hex"),
      );
    });
  });
});
