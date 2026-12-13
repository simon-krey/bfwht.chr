import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  PackagingError,
  packCliRelease,
  selectRuntimeExternals,
} from "./pack-release.mjs";

const MANIFEST = {
  product: "bfwht.chr",
  version: "9.9.9",
  upstream: {
    tag: "v0.1.16",
    commit: "64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff",
  },
  addons: {
    core: { enabled: true },
    download: { enabled: false },
    gallery: { enabled: false },
  },
};

/**
 * @param {string} path
 * @param {string} contents
 */
async function write(path, contents) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, contents);
}

/**
 * @param {string} nodeModules
 * @param {string} name
 * @param {{ version?: string, dependencies?: Record<string, string>, optionalDependencies?: Record<string, string> }} [options]
 */
async function addPackage(nodeModules, name, options = {}) {
  const directory = join(nodeModules, ...name.split("/"));
  await write(
    join(directory, "package.json"),
    `${JSON.stringify({
      name,
      version: options.version ?? "1.0.0",
      dependencies: options.dependencies ?? {},
      optionalDependencies: options.optionalDependencies ?? {},
    })}\n`,
  );
  await write(join(directory, "index.js"), `module.exports = ${JSON.stringify(name)};\n`);
  return directory;
}

/**
 * @param {import("node:test").TestContext} t
 * @param {{ natives?: boolean }} [options]
 */
async function makeCandidate(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "bfwht-pack-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const candidate = join(root, "candidate");
  await mkdir(candidate, { recursive: true });

  await writeFile(
    join(candidate, "bfwht"),
    await readFile(new URL("./launcher.mjs", import.meta.url)),
  );
  for (const file of ["import-profile.mjs", "profile.mjs"]) {
    await write(join(candidate, "fork", file), await readFile(new URL(file, import.meta.url), "utf8"));
  }
  await write(join(candidate, "fork/manifest.json"), JSON.stringify(MANIFEST));
  await mkdir(join(candidate, "apps/server/dist"), { recursive: true });
  await writeFile(
    join(candidate, "apps/server/dist/bin.mjs"),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("bfwht v9.9.9");
  process.exit(0);
}
console.log(\`fake server \${args.join(" ")}\`);
`,
  );
  await write(join(candidate, "apps/server/dist/client/index.html"), "<title>bfwht.chr</title>\n");
  await write(
    join(candidate, "apps/server/dist/chunk.mjs"),
    'export const internal = "@t3tools/shared";\n',
  );
  await write(join(candidate, "apps/server/dist/chunk.mjs.map"), "{}\n");

  const nodeModules = join(candidate, "apps/server/node_modules");
  await addPackage(nodeModules, "undici", {
    version: "8.12.4",
    dependencies: { dep: "1.0.0" },
  });
  await addPackage(nodeModules, "dep");
  await addPackage(nodeModules, "zod", { version: "4.6.7" });
  await addPackage(nodeModules, "@t3tools/shared");
  if (options.natives === true) {
    await addPackage(nodeModules, "onnxruntime-node");
    await addPackage(nodeModules, "node-pty");
    for (const os of ["linux", "darwin", "win32"]) {
      for (const arch of ["x64", "arm64"]) {
        await write(
          join(nodeModules, "onnxruntime-node/bin/napi-v6", os, arch, `${os}-${arch}.bin`),
          "native\n",
        );
      }
    }
    for (const key of [
      "linux-x64",
      "linux-arm64",
      "darwin-x64",
      "darwin-arm64",
      "win32-x64",
      "win32-arm64",
    ]) {
      await write(join(nodeModules, "node-pty/prebuilds", key, "pty.node"), "native\n");
    }
  }

  const dependencies = {
    undici: "8.12.4",
    zod: "4.6.7",
    "@t3tools/shared": "workspace:*",
  };
  if (options.natives === true) {
    dependencies["onnxruntime-node"] = "1.31.1";
    dependencies["node-pty"] = "^1.2.0-beta.15";
  }
  await write(
    join(candidate, "apps/server/package.json"),
    `${JSON.stringify({
      name: "t3",
      version: "0.1.15",
      license: "MIT",
      engines: { node: "^22.16 || ^23.11 || >=24.10" },
      dependencies,
    })}\n`,
  );
  await write(join(candidate, "NOTICE.md"), "bfwht.chr ist ein inoffizieller Fork von T3 Code.\n");
  await write(join(candidate, "LICENSE"), "MIT\n");

  return { root, candidate, manifest: MANIFEST };
}

/**
 * @param {string} tarball
 * @returns {string[]}
 */
function tarEntries(tarball) {
  return execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
    .trim()
    .split("\n")
    .sort();
}

test("selects only the runtime externals the bundle loads from disk", () => {
  assert.deepEqual(
    Object.keys(
      selectRuntimeExternals({
        undici: "8.12.4",
        zod: "4.6.7",
        "@cursor/sdk": "1.5.5",
        "@t3tools/shared": "workspace:*",
        effect: "4.2.0",
      }),
    ).sort(),
    ["@cursor/sdk", "undici", "zod"],
  );
});

test("stages an offline @bfwht/cli tarball from upstream bundle outputs", async (t) => {
  const { root, candidate, manifest } = await makeCandidate(t);
  const before = await stat(join(candidate, "apps/server/dist/bin.mjs"));
  const outputDir = join(root, "out");

  const result = await packCliRelease({ candidate, outputDir, manifest });

  assert.equal(result.version, "9.9.9");
  assert.deepEqual(result.runtimeExternals, ["undici", "zod"]);
  assert.equal(result.pruned.length, 0);

  const packageJson = JSON.parse(await readFile(join(result.packageDir, "package.json"), "utf8"));
  assert.equal(packageJson.name, "@bfwht/cli");
  assert.equal(packageJson.version, "9.9.9");
  assert.equal(packageJson.private, true);
  assert.deepEqual(packageJson.bin, { bfwht: "./bfwht" });
  assert.equal(packageJson.dependencies, undefined);
  assert.deepEqual(packageJson.bfwht.runtimeExternals, ["undici", "zod"]);
  assert.equal(packageJson.bfwht.upstream.tag, "v0.1.16");

  assert.ok((await stat(join(result.packageDir, "bfwht"))).mode & 0o111);
  assert.equal(
    await readFile(join(result.packageDir, "apps/server/dist/chunk.mjs"), "utf8"),
    'export const internal = "@t3tools/shared";\n',
  );
  await assert.rejects(stat(join(result.packageDir, "apps/server/dist/chunk.mjs.map")), {
    code: "ENOENT",
  });
  await stat(join(result.packageDir, "node_modules/undici/index.js"));
  await stat(join(result.packageDir, "node_modules/dep/index.js"));
  await assert.rejects(stat(join(result.packageDir, "node_modules/@t3tools/shared")), {
    code: "ENOENT",
  });

  const entries = tarEntries(result.tarball);
  assert.ok(entries.includes("package/bfwht"));
  assert.ok(entries.includes("package/apps/server/dist/bin.mjs"));
  assert.ok(entries.includes("package/apps/server/dist/client/index.html"));
  assert.ok(entries.includes("package/node_modules/undici/index.js"));
  assert.ok(!entries.some((entry) => entry.endsWith(".map")));
  assert.ok(!entries.some((entry) => entry.includes("@t3tools")));

  const sums = await readFile(join(outputDir, "SHA256SUMS"), "utf8");
  assert.match(sums, /^[0-9a-f]{64}  bfwht-cli-9\.9\.9\.tgz\n$/u);
  assert.equal(sums.split(" ")[0], result.checksum);

  const after = await stat(join(candidate, "apps/server/dist/bin.mjs"));
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.size, before.size);
});

test("installs the tarball offline and runs the launcher", async (t) => {
  const { root, candidate } = await makeCandidate(t);
  const outputDir = join(root, "out");
  const result = await packCliRelease({ candidate, outputDir });

  const installDir = join(root, "install");
  await mkdir(installDir, { recursive: true });
  await write(join(installDir, "package.json"), '{"name":"consumer","private":true}\n');
  execFileSync(
    "npm",
    ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", result.tarball],
    {
      cwd: installDir,
      env: { ...process.env, npm_config_cache: join(root, "npm-cache") },
      stdio: "pipe",
    },
  );

  const installedPackage = join(installDir, "node_modules/@bfwht/cli");
  const stagedManifest = JSON.parse(await readFile(join(installedPackage, "fork/manifest.json"), "utf8"));
  assert.deepEqual(stagedManifest.addons, MANIFEST.addons);
  await stat(join(installedPackage, "node_modules/undici/index.js"));
  await assert.rejects(stat(join(installedPackage, "node_modules/@t3tools/shared")), {
    code: "ENOENT",
  });

  const version = execFileSync(
    process.execPath,
    [join(installedPackage, "bfwht"), "--version"],
    { encoding: "utf8" },
  );
  assert.equal(version.trim(), "bfwht v9.9.9");
  const importHelp = execFileSync(
    process.execPath,
    [join(installedPackage, "bfwht"), "import", "--help"],
    { encoding: "utf8" },
  );
  assert.match(importHelp, /Usage: bfwht import --source/u);
});

test("refuses to write into the candidate checkout", async (t) => {
  const { candidate, manifest } = await makeCandidate(t);
  await assert.rejects(
    packCliRelease({ candidate, outputDir: join(candidate, "release"), manifest }),
    (error) => error instanceof PackagingError && error.code === "output-inside-candidate",
  );
});

test("fails closed when the built bundle is missing", async (t) => {
  const { root, candidate, manifest } = await makeCandidate(t);
  await rm(join(candidate, "apps/server/dist/bin.mjs"));
  await assert.rejects(
    packCliRelease({ candidate, outputDir: join(root, "out"), manifest }),
    (error) => error instanceof PackagingError && error.code === "missing-bundle",
  );
});

test("fails closed when a declared runtime external is not installed", async (t) => {
  const { root, candidate, manifest } = await makeCandidate(t);
  await rm(join(candidate, "apps/server/node_modules/undici"), { recursive: true });
  await assert.rejects(
    packCliRelease({ candidate, outputDir: join(root, "out"), manifest }),
    (error) => error instanceof PackagingError && error.code === "missing-runtime-external",
  );
});

test("refuses a runtime external that resolves outside the candidate", async (t) => {
  const { root, candidate, manifest } = await makeCandidate(t);
  const outside = join(root, "outside/undici");
  await addPackage(join(root, "outside"), "undici");
  await rm(join(candidate, "apps/server/node_modules/undici"), { recursive: true });
  await symlink(outside, join(candidate, "apps/server/node_modules/undici"), "dir");
  await assert.rejects(
    packCliRelease({ candidate, outputDir: join(root, "out"), manifest }),
    (error) => error instanceof PackagingError && error.code === "runtime-external-outside-candidate",
  );
});

test("refuses a bundle symlink that escapes the candidate", async (t) => {
  const { root, candidate, manifest } = await makeCandidate(t);
  const outside = join(root, "outside.txt");
  await write(outside, "outside\n");
  await symlink(outside, join(candidate, "apps/server/dist/outside.txt"));
  await assert.rejects(
    packCliRelease({ candidate, outputDir: join(root, "out"), manifest }),
    (error) => error instanceof PackagingError && error.code === "bundle-symlink-outside-candidate",
  );
});

test("keeps only native prebuilds for the packaging host", async (t) => {
  const { root, candidate, manifest } = await makeCandidate(t, { natives: true });
  const outputDir = join(root, "out");
  const result = await packCliRelease({ candidate, outputDir, manifest });
  const nodeModules = join(result.packageDir, "node_modules");

  const hostOnnx = join(
    nodeModules,
    "onnxruntime-node/bin/napi-v6",
    process.platform,
    process.arch,
  );
  await stat(join(hostOnnx, `${process.platform}-${process.arch}.bin`));
  for (const os of ["linux", "darwin", "win32"]) {
    if (os === process.platform) continue;
    await assert.rejects(stat(join(nodeModules, "onnxruntime-node/bin/napi-v6", os)), {
      code: "ENOENT",
    });
  }
  await stat(join(nodeModules, "node-pty/prebuilds", `${process.platform}-${process.arch}`, "pty.node"));
  assert.ok(result.pruned.length > 0);
  assert.ok(result.pruned.every((entry) => !entry.includes(`${process.platform}-${process.arch}`)));
});
