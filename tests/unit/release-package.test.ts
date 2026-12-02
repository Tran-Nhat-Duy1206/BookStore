import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildInventory,
  omitVerifiedRuntimeShims,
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

const virtualStore = "node_modules/.pnpm";
const playwrightProvider = `${virtualStore}/playwright@1.65.0/node_modules/playwright`;
const testProvider = `${virtualStore}/@playwright+test@1.65.0/node_modules/@playwright/test`;
const prismaProvider = `${virtualStore}/prisma@7.10.1/node_modules/prisma`;
const nextOwner = `${virtualStore}/next@16.4.5/node_modules/next`;
const clientOwner = `${virtualStore}/@prisma+client@7.10.1/node_modules/@prisma/client`;
const testedShims = [
  {
    path: `${testProvider}/node_modules/.bin/playwright`,
    target: `${playwrightProvider}/cli.js`,
  },
  {
    path: `${virtualStore}/next@16.4.5/node_modules/.bin/playwright`,
    target: `${testProvider}/cli.js`,
  },
  {
    path: `${clientOwner}/node_modules/.bin/prisma`,
    target: `${prismaProvider}/build/index.js`,
  },
  {
    path: `${virtualStore}/node_modules/.bin/playwright`,
    target: `${playwrightProvider}/cli.js`,
  },
  {
    path: `${virtualStore}/node_modules/.bin/prisma`,
    target: `${prismaProvider}/build/index.js`,
  },
] as const;
const shimTestSentinels = {
  [`${playwrightProvider}/cli.js`]: "// inert Playwright CLI\n",
  [`${testProvider}/cli.js`]: "// inert Playwright test CLI\n",
  [`${prismaProvider}/build/index.js`]: "// inert Prisma CLI\n",
  [`${clientOwner}/runtime/client.js`]: "// inert Prisma runtime\n",
  ".next/server/chunks/generated-prisma-client.js": "// inert emitted client\n",
  "node_modules/.bin/next": "#!/bin/sh\nexit 1\n",
};

function slash(path: string) {
  return path.replaceAll("\\", "/");
}

// An inert stand-in for pnpm 11.7's five-branch POSIX Node shim. Only file
// bytes are inspected, never executed; the synthetic provider CLIs are inert.
function fixtureNodeShim(relativeTarget: string, marker: string) {
  return [
    "#!/bin/sh",
    'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
    'basedir_win="$basedir"',
    'exe=""',
    'msys=""',
    "",
    "case `uname -a` in",
    "  *CYGWIN*|*MINGW*|*MSYS*)",
    "    if command -v cygpath > /dev/null 2>&1; then",
    '      basedir_win=`cygpath -w "$basedir"`',
    "    fi",
    '    exe=".exe"',
    '    msys="true"',
    "  ;;",
    "  *WSL2*)",
    "    if command -v wslpath > /dev/null 2>&1; then",
    '      basedir_win="$(wslpath -w "$basedir" 2> /dev/null)"',
    '      if [ $? -ne 0 ] || [ -z "$basedir_win" ]; then',
    '        basedir_win="$basedir"',
    "      else",
    '        exe=".exe"',
    "      fi",
    "    fi",
    "  ;;",
    "esac",
    "",
    'if [ -n "$exe" ] && [ -x "$basedir/node.exe" ]; then',
    `  exec "$basedir/node.exe" "$basedir_win/${relativeTarget}" "$@"`,
    'elif [ -x "$basedir/node" ]; then',
    `  exec "$basedir/node" "$basedir/${relativeTarget}" "$@"`,
    "elif command -v node >/dev/null 2>&1; then",
    `  exec node "$basedir/${relativeTarget}" "$@"`,
    'elif [ -n "$exe" ] && command -v node.exe >/dev/null 2>&1; then',
    `  exec node.exe "$basedir_win/${relativeTarget}" "$@"`,
    "else",
    `  exec node "$basedir/${relativeTarget}" "$@"`,
    "fi",
    `# cmd-shim-target=${marker}`,
    "",
  ].join("\n");
}

async function makeVerifiedShimStage(root: string) {
  const owner = join(root, "owner");
  const stage = join(owner, "runtime");
  const installRoot = join(owner, "install");
  const outside = join(root, "untouched");
  await mkdir(installRoot, { recursive: true });
  const marker = (target: string) => slash(join(installRoot, target));
  const shimText = (path: string, target: string) =>
    fixtureNodeShim(
      slash(relative(dirname(join(stage, path)), join(stage, target))),
      marker(target),
    );
  await writeFiles(outside, {
    "outside-sentinel.txt": sentinel,
    prisma: fixtureNodeShim(
      "../unused/index.js",
      marker(testedShims[4].target),
    ),
  });
  await writeFiles(stage, {
    ...runtimeFiles,
    ...shimTestSentinels,
    [`${playwrightProvider}/package.json`]:
      '{"name":"playwright","version":"1.65.0","bin":{"playwright":"cli.js"}}',
    [`${testProvider}/package.json`]:
      '{"name":"@playwright/test","version":"1.65.0","bin":{"playwright":"cli.js"},"dependencies":{"playwright":"1.65.0"}}',
    [`${prismaProvider}/package.json`]:
      '{"name":"prisma","version":"7.10.1","bin":{"prisma":"build/index.js"}}',
    [`${nextOwner}/package.json`]:
      '{"name":"next","version":"16.4.5","peerDependencies":{"@playwright/test":"^1.65.0"}}',
    [`${clientOwner}/package.json`]:
      '{"name":"@prisma/client","version":"7.10.1","peerDependencies":{"prisma":"*"}}',
    ...Object.fromEntries(
      testedShims.map(({ path, target }) => [path, shimText(path, target)]),
    ),
  });
  for (const path of testedShims.map((entry) => entry.path)) {
    await chmod(join(stage, path), 0o755);
  }
  return {
    stage,
    outside,
    installRoot,
    marker,
    shimText,
    options: {
      stage,
      installRoot,
      ownedRoot: owner,
      ownedIdentity: await lstat(owner),
    },
  };
}

type ShimFixture = Awaited<ReturnType<typeof makeVerifiedShimStage>>;

async function expectShimStageRejection(fixture: ShimFixture) {
  const before = await buildInventory(fixture.stage);
  const outsideBefore = await buildInventory(fixture.outside);
  await expect(omitVerifiedRuntimeShims(fixture.options)).rejects.toThrow(
    /^Runtime shim staging verification failed\.$/,
  );
  expect(await buildInventory(fixture.stage)).toEqual(before);
  expect(await buildInventory(fixture.outside)).toEqual(outsideBefore);
}

describe("verified fixture-only CLI shim staging", () => {
  it("omits exactly the five witnessed wrappers, preserving providers, generated artifacts, and unrelated bins", async () => {
    await withOwnedRoot(async (root) => {
      const fixture = await makeVerifiedShimStage(root);
      const before = await buildInventory(fixture.stage);
      const outsideBefore = await buildInventory(fixture.outside);
      await expect(verifyRuntimeTree(fixture.stage)).rejects.toThrow(
        "Development tooling present",
      );
      expect(await omitVerifiedRuntimeShims(fixture.options)).toMatchObject({
        schemaVersion: 1,
        count: 5,
        entries: expect.arrayContaining([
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
        ]),
      });
      const omitted = new Set<string>(testedShims.map(({ path }) => path));
      const after = await buildInventory(fixture.stage);
      expect(after).toEqual(before.filter(({ path }) => !omitted.has(path)));
      expect((await verifyRuntimeTree(fixture.stage)).entries).toEqual(after);
      expect(await buildInventory(fixture.outside)).toEqual(outsideBefore);
      for (const { path } of testedShims) {
        await expectMissing(join(fixture.stage, path));
      }
      await expectShimStageRejection(fixture);
    });
  });

  it.each(testedShims)(
    "still rejects the witnessed wrapper at $path in the unchanged verifier",
    async ({ path, target }) => {
      await withOwnedRoot(async (root) => {
        await writeFiles(root, {
          ...runtimeFiles,
          [path]: fixtureNodeShim("../inert.js", slash(join(root, target))),
        });
        await expect(verifyRuntimeTree(root)).rejects.toThrow(
          "Development tooling present",
        );
      });
    },
  );

  it.each([
    {
      name: "an unexpected sixth shim",
      mutate: async ({ stage }: ShimFixture) =>
        writeFiles(stage, {
          [`${virtualStore}/node_modules/.bin/TSX.cmd`]: sentinel,
        }),
    },
    {
      name: "a prohibited dependency-root package",
      mutate: async ({ stage }: ShimFixture) =>
        writeFiles(stage, {
          "node_modules/prisma/package.json":
            '{"name":"prisma","version":"7.10.1"}',
        }),
    },
    {
      name: "a missing witnessed wrapper",
      mutate: async ({ stage }: ShimFixture) =>
        rm(join(stage, testedShims[4].path)),
    },
    {
      name: "a changed package-local owner",
      mutate: async ({ stage }: ShimFixture) =>
        writeFiles(stage, {
          [`${clientOwner}/package.json`]:
            '{"name":"@prisma/client","version":"7.10.2"}',
        }),
    },
    {
      name: "an ambiguous package-local owner",
      mutate: async ({ stage }: ShimFixture) =>
        writeFiles(stage, {
          [`${virtualStore}/next@16.4.5/node_modules/other/package.json`]:
            '{"name":"other","version":"1.0.0"}',
        }),
    },
    {
      name: "an internally resolving but different executable provider",
      mutate: async ({ stage, shimText }: ShimFixture) =>
        writeFile(
          join(stage, testedShims[3].path),
          shimText(testedShims[3].path, testedShims[1].target),
        ),
    },
    {
      name: "a changed executable provider version",
      mutate: async ({ stage }: ShimFixture) =>
        writeFiles(stage, {
          [`${prismaProvider}/package.json`]:
            '{"name":"prisma","version":"7.10.2","bin":{"prisma":"build/index.js"}}',
        }),
    },
    {
      name: "a directory in place of a witnessed regular wrapper",
      mutate: async ({ stage }: ShimFixture) => {
        const shim = join(stage, testedShims[4].path);
        await rm(shim);
        await writeFiles(shim, { "untouched.txt": sentinel });
      },
    },
    {
      name: "a changed declared bin",
      mutate: async ({ stage }: ShimFixture) =>
        writeFiles(stage, {
          [`${prismaProvider}/package.json`]:
            '{"name":"prisma","version":"7.10.1","bin":{"prisma":"other.js"}}',
          [`${prismaProvider}/other.js`]: sentinel,
        }),
    },
    {
      name: "a divergent Windows-compatibility branch",
      mutate: async ({ stage, shimText }: ShimFixture) =>
        writeFile(
          join(stage, testedShims[4].path),
          shimText(testedShims[4].path, testedShims[4].target).replace(
            /(\$basedir_win\/[^\n]+?)index\.js/,
            `$1${sentinel}.js`,
          ),
        ),
    },
    {
      name: "unevidenced Node arguments in every wrapper branch",
      mutate: async ({ stage, shimText }: ShimFixture) =>
        writeFile(
          join(stage, testedShims[4].path),
          shimText(testedShims[4].path, testedShims[4].target).replace(
            /(^  exec (?:"\$basedir\/node(?:\.exe)?"|node(?:\.exe)?)) /gm,
            `$1 --require=${sentinel} `,
          ),
        ),
    },
    {
      name: "a forged install marker",
      mutate: async ({ stage, marker, shimText }: ShimFixture) =>
        writeFile(
          join(stage, testedShims[4].path),
          shimText(testedShims[4].path, testedShims[4].target).replace(
            marker(testedShims[4].target),
            `${marker(testedShims[4].target)}-${sentinel}`,
          ),
        ),
    },
    {
      name: "an executable target escaping the owned tree",
      mutate: async ({ stage, outside, shimText }: ShimFixture) =>
        writeFile(
          join(stage, testedShims[4].path),
          shimText(
            testedShims[4].path,
            relative(stage, join(outside, "prisma")),
          ),
        ),
    },
  ])(
    "rejects $name during complete preflight without removing any wrapper",
    async ({ mutate }) => {
      await withOwnedRoot(async (root) => {
        const fixture = await makeVerifiedShimStage(root);
        await mutate(fixture);
        await expectShimStageRejection(fixture);
      });
    },
  );

  it("rejects changed ownership and never mutates an unrelated directory", async () => {
    await withOwnedRoot(async (root) => {
      const fixture = await makeVerifiedShimStage(root);
      fixture.options.ownedIdentity = await lstat(fixture.outside);
      await expectShimStageRejection(fixture);
    });
  });

  it.each(["external", "broken"])(
    "rejects a %s dependency link without mutating staged or outside files",
    async (kind) => {
      await withOwnedRoot(async (root) => {
        const fixture = await makeVerifiedShimStage(root);
        const wrapperBytes = await Promise.all(
          testedShims.map(({ path }) => readFile(join(fixture.stage, path))),
        );
        const outsideBefore = await buildInventory(fixture.outside);
        const link = join(fixture.stage, "node_modules", "other");
        await linkedDirectory(
          kind === "external" ? fixture.outside : join(root, "missing"),
          link,
        );
        await expect(
          omitVerifiedRuntimeShims(fixture.options),
        ).rejects.toThrow();
        await expect(verifyRuntimeTree(fixture.stage)).rejects.toThrow();
        expect(
          await Promise.all(
            testedShims.map(({ path }) => readFile(join(fixture.stage, path))),
          ),
        ).toEqual(wrapperBytes);
        expect(await buildInventory(fixture.outside)).toEqual(outsideBefore);
        expect((await lstat(link)).isSymbolicLink()).toBe(true);
      });
    },
  );
});
