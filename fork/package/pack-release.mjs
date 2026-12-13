#!/usr/bin/env node
/**
 * Build a local, offline npm tarball for the `@bfwht/cli` package.
 *
 * This script never publishes, never contacts a registry, and never writes to
 * the candidate checkout. It stages the already-built upstream bundle
 * (`apps/server/dist`, including `dist/client`) plus the runtime externals that
 * the bundle loads from disk. Internal `@t3tools/*` packages stay bundled under
 * their upstream names; they are never copied as node_modules packages or
 * renamed.
 *
 * The tarball is npm-installable (`npm install --offline <tarball>`) because it
 * contains `package/node_modules` for the runtime externals and declares no
 * registry dependencies. `npm pack` cannot include node_modules, so the archive
 * is written with `tar` exactly like upstream `scripts/build-npm-launcher.ts`.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/**
 * Keep this list aligned with upstream `scripts/lib/cli-external-packages.ts`.
 * Those packages are loaded from disk at runtime, so the bundle cannot inline
 * them. Everything else is part of the upstream bundle.
 */
const CLI_RUNTIME_EXTERNAL_PREFIXES = [
  // Cursor ships computed Webpack imports and platform helper packages.
  "@cursor/sdk",
  // Playwright reads package.json and browsers.json beside its runtime modules.
  "playwright-core",
  "node-pty",
  "ffi-rs",
  "@yuuang/",
  "@ff-labs/",
  "transcribe-cpp",
  "@transcribe-cpp/",
  "koffi",
  "@koromix/",
  // The dictation cleanup worker requires it from disk and it loads per-platform binaries.
  "onnxruntime-node",
  "onnxruntime-common",
  // The local speech worker imports it from disk to encode MP3 off the server's thread.
  "@breezystack/lamejs",
  // Speech Rule Engine reads its rule files from beside its module, and requires these.
  "speech-rule-engine",
  "@xmldom/xmldom",
  "commander",
  "wicked-good-xpath",
  "@napi-rs/keyring",
  "@clerk/electron-passkeys",
  "node-gyp-build",
  "node-addon-api",
  "bufferutil",
  "utf-8-validate",
];

// Match Cursor dependency boundaries so zod does not externalize zod-to-json-schema.
const CURSOR_RUNTIME_DEPENDENCIES = [
  "@bufbuild/protobuf",
  "@connectrpc/connect",
  "@connectrpc/connect-node",
  "@connectrpc/connect-web",
  "@statsig/js-client",
  "@statsig/client-core",
  "zod",
  "undici",
  "@fastify/busboy",
];

export class PackagingError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   * @param {string} [path]
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, code, path, options = {}) {
    super(message, options);
    this.name = "PackagingError";
    this.code = code;
    this.path = path;
  }
}

/** @param {string} name */
export function isRuntimeExternalDependency(name) {
  return (
    CLI_RUNTIME_EXTERNAL_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
    CURSOR_RUNTIME_DEPENDENCIES.some(
      (dependency) => name === dependency || name.startsWith(`${dependency}/`),
    )
  );
}

/**
 * @param {Record<string, string>} dependencies
 * @returns {Record<string, string>}
 */
export function selectRuntimeExternals(dependencies) {
  return Object.fromEntries(
    Object.entries(dependencies).filter(([name]) => isRuntimeExternalDependency(name)),
  );
}

/**
 * Stage and tar the local `@bfwht/cli` package.
 *
 * @param {{
 *   candidate: string,
 *   outputDir?: string,
 *   version?: string,
 *   manifest?: Record<string, any>,
 *   manifestPath?: string,
 *   platform?: string,
 *   arch?: string,
 * }} input
 * @returns {Promise<{
 *   packageDir: string,
 *   tarball: string,
 *   checksum: string,
 *   version: string,
 *   runtimeExternals: string[],
 *   pruned: string[],
 * }>}
 */
export async function packCliRelease(input) {
  if (typeof input?.candidate !== "string" || input.candidate.trim() === "") {
    throw new PackagingError("A candidate directory is required.", "missing-candidate");
  }
  const candidate = resolve(input.candidate);
  const outputDir = resolve(input.outputDir ?? join(tmpdir(), "bfwht-cli-release"));
  await requireDirectory(candidate, "missing-candidate");
  const manifest =
    input.manifest ??
    JSON.parse(await readFile(input.manifestPath ?? join(candidate, "fork/manifest.json"), "utf8"));
  const version = String(input.version ?? manifest.version ?? "");
  if (!/^\d+\.\d+\.\d+(?:[-+].*)?$/u.test(version)) {
    throw new PackagingError(`Invalid package version ${JSON.stringify(version)}.`, "invalid-version");
  }

  if (isInside(candidate, outputDir)) {
    throw new PackagingError(
      `Refusing to write the release into the candidate checkout: ${outputDir}`,
      "output-inside-candidate",
      outputDir,
    );
  }

  const candidateReal = await realpath(candidate);
  const dist = join(candidate, "apps/server/dist");
  await requireFile(join(dist, "bin.mjs"), "missing-bundle", "The candidate has no built server bundle.");
  await requireFile(
    join(dist, "client", "index.html"),
    "missing-bundle-client",
    "The candidate has no built web client in apps/server/dist/client.",
  );
  await requireFile(join(candidate, "bfwht"), "missing-launcher", "The candidate has no bfwht launcher.");
  await requireFile(join(candidate, "NOTICE.md"), "missing-notice", "The candidate has no NOTICE.md.");
  await requireFile(join(candidate, "LICENSE"), "missing-license", "The candidate has no LICENSE.");
  await requireFile(
    join(candidate, "apps/server/package.json"),
    "missing-server-package",
    "The candidate has no apps/server/package.json.",
  );
  const serverPackage = JSON.parse(
    await readFile(join(candidate, "apps/server/package.json"), "utf8"),
  );
  const runtimeExternals = selectRuntimeExternals(serverPackage.dependencies ?? {});

  await mkdir(outputDir, { recursive: true });
  const stageRoot = await mkdtemp(join(outputDir, ".bfwht-cli-"));
  const packageDir = join(stageRoot, "package");
  try {
    await mkdir(packageDir, { recursive: true });
    await writePackageManifest({
      packageDir,
      version,
      manifest,
      serverPackage,
      runtimeExternals,
    });
    await copyFile(join(candidate, "bfwht"), join(packageDir, "bfwht"));
    await chmod(join(packageDir, "bfwht"), 0o755);
    const forkDir = join(packageDir, "fork");
    await mkdir(forkDir);
    for (const file of ["import-profile.mjs", "profile.mjs"]) {
      const source = join(candidate, "fork", file);
      await requireFile(source, "missing-importer", `The candidate is missing fork/${file}.`);
      if (!isInside(candidateReal, await realpath(source))) {
        throw new PackagingError(`Importer source escapes the candidate: ${file}`, "escaping-symlink");
      }
      await copyFile(source, join(forkDir, file));
    }
    await writeFile(join(forkDir, "manifest.json"), `${JSON.stringify({ ...manifest, version })}\n`);
    await copyFile(join(candidate, "NOTICE.md"), join(packageDir, "NOTICE.md"));
    await copyFile(join(candidate, "LICENSE"), join(packageDir, "LICENSE"));
    await copyBundle(candidateReal, dist, join(packageDir, "apps/server/dist"));
    await stageRuntimeExternals({
      candidate,
      candidateReal,
      packageDir,
      runtimeExternals,
    });
    const pruned = await pruneNativeArtifacts(
      packageDir,
      input.platform ?? process.platform,
      input.arch ?? process.arch,
    );

    const tarball = join(outputDir, `bfwht-cli-${version}.tgz`);
    await rm(tarball, { force: true });
    execFileSync("tar", ["-czf", tarball, "-C", stageRoot, "package"], {
      stdio: ["ignore", "ignore", "inherit"],
    });
    const checksum = await sha256(tarball);
    await writeFile(join(outputDir, "SHA256SUMS"), `${checksum}  ${basename(tarball)}\n`);

    const finalPackageDir = join(outputDir, "@bfwht", "cli");
    await rm(finalPackageDir, { recursive: true, force: true });
    await mkdir(dirname(finalPackageDir), { recursive: true });
    await rename(packageDir, finalPackageDir);
    await rm(stageRoot, { recursive: true, force: true });

    return {
      packageDir: finalPackageDir,
      tarball,
      checksum,
      version,
      runtimeExternals: Object.keys(runtimeExternals).sort(),
      pruned,
    };
  } catch (error) {
    await rm(stageRoot, { recursive: true, force: true });
    throw error;
  }
}

/**
 * @param {{
 *   packageDir: string,
 *   version: string,
 *   manifest: Record<string, any>,
 *   serverPackage: Record<string, any>,
 *   runtimeExternals: Record<string, string>,
 * }} input
 */
async function writePackageManifest(input) {
  const upstream = input.manifest.upstream ?? {};
  const manifest = {
    name: "@bfwht/cli",
    version: input.version,
    private: true,
    description: "bfwht.chr CLI. Local, offline staging package; not published.",
    license: input.serverPackage.license ?? "MIT",
    bin: { bfwht: "./bfwht" },
    files: ["bfwht", "fork", "apps/server/dist", "node_modules", "NOTICE.md", "LICENSE"],
    engines: input.serverPackage.engines ?? { node: "^22.16 || ^23.11 || >=24.10" },
    type: "module",
    bfwht: {
      product: input.manifest.product ?? "bfwht.chr",
      upstream: {
        tag: upstream.tag ?? null,
        commit: upstream.commit ?? null,
      },
      runtimeExternals: Object.keys(input.runtimeExternals).sort(),
    },
  };
  await writeFile(
    join(input.packageDir, "package.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
}

/**
 * Copy the built bundle, stripping source maps and refusing symlinks that
 * escape the candidate.
 *
 * @param {string} candidateReal
 * @param {string} source
 * @param {string} destination
 */
async function copyBundle(candidateReal, source, destination) {
  const info = await lstat(source);
  if (!info.isDirectory()) {
    throw new PackagingError(`Bundle path is not a directory: ${source}`, "invalid-bundle", source);
  }
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(source)) {
    const from = join(source, entry);
    const to = join(destination, entry);
    const entryInfo = await lstat(from);
    if (entryInfo.isSymbolicLink()) {
      const target = await realpath(from);
      if (!isInside(candidateReal, target)) {
        throw new PackagingError(
          `Bundle symlink escapes the candidate: ${from}`,
          "bundle-symlink-outside-candidate",
          from,
        );
      }
      const targetInfo = await stat(target);
      if (!targetInfo.isFile()) {
        throw new PackagingError(
          `Bundle symlink must point to a file: ${from}`,
          "unsupported-bundle-symlink",
          from,
        );
      }
      await copyFile(target, to);
      await chmod(to, targetInfo.mode & 0o777);
      continue;
    }
    if (entryInfo.isDirectory()) {
      await copyBundle(candidateReal, from, to);
      continue;
    }
    if (entryInfo.isFile()) {
      if (entry.endsWith(".map")) continue;
      await copyFile(from, to);
      await chmod(to, entryInfo.mode & 0o777);
      continue;
    }
    throw new PackagingError(`Unsupported bundle entry: ${from}`, "unsupported-bundle-entry", from);
  }
}

/**
 * @param {{
 *   candidate: string,
 *   candidateReal: string,
 *   packageDir: string,
 *   runtimeExternals: Record<string, string>,
 * }} input
 */
async function stageRuntimeExternals(input) {
  const nodeModules = join(input.packageDir, "node_modules");
  await mkdir(nodeModules, { recursive: true });
  /** @type {Map<string, string>} */
  const copied = new Map();
  for (const name of Object.keys(input.runtimeExternals).sort()) {
    const source = join(input.candidate, "apps/server/node_modules", ...name.split("/"));
    let real;
    try {
      real = await realpath(source);
    } catch (error) {
      throw new PackagingError(
        `Runtime external ${name} is not installed in the candidate.`,
        "missing-runtime-external",
        source,
        { cause: error },
      );
    }
    if (!isInside(input.candidateReal, real)) {
      throw new PackagingError(
        `Runtime external ${name} resolves outside the candidate.`,
        "runtime-external-outside-candidate",
        source,
      );
    }
    await addPackage({
      candidateReal: input.candidateReal,
      nodeModules,
      copied,
      real,
    });
  }
}

/**
 * Copy one package and its installed dependency closure into a flat
 * node_modules. This mirrors pnpm's hoisted layout without requiring pnpm or a
 * registry at pack time.
 *
 * @param {{
 *   candidateReal: string,
 *   nodeModules: string,
 *   copied: Map<string, string>,
 *   real: string,
 * }} input
 */
async function addPackage(input) {
  const name = packageNameFromReal(input.real);
  if (input.copied.has(name)) return;
  input.copied.set(name, input.real);

  const packageJsonPath = join(input.real, "package.json");
  let packageJson;
  try {
    packageJson = JSON.parse(await readFile(packageJsonPath, "utf8"));
  } catch (error) {
    throw new PackagingError(
      `Runtime external ${name} has no readable package.json.`,
      "invalid-runtime-external",
      packageJsonPath,
      { cause: error },
    );
  }
  const destination = join(input.nodeModules, ...name.split("/"));
  await copyPackageFiles(input.candidateReal, input.real, destination);

  const dependencyRoot = nearestNodeModules(input.real);
  if (dependencyRoot === undefined) return;
  const dependencies = new Set([
    ...Object.keys(packageJson.dependencies ?? {}),
    ...Object.keys(packageJson.optionalDependencies ?? {}),
    ...Object.keys(packageJson.peerDependencies ?? {}),
  ]);
  for (const dependency of dependencies) {
    const source = join(dependencyRoot, ...dependency.split("/"));
    let real;
    try {
      real = await realpath(source);
    } catch {
      // Optional, peer, and bundled dependencies may legitimately be absent.
      continue;
    }
    if (!isInside(input.candidateReal, real)) {
      throw new PackagingError(
        `Runtime dependency ${dependency} resolves outside the candidate.`,
        "runtime-external-outside-candidate",
        source,
      );
    }
    await addPackage({ ...input, real });
  }
}

/**
 * @param {string} candidateReal
 * @param {string} source
 * @param {string} destination
 */
async function copyPackageFiles(candidateReal, source, destination) {
  const info = await lstat(source);
  if (!info.isDirectory()) {
    throw new PackagingError(`Package path is not a directory: ${source}`, "invalid-runtime-external", source);
  }
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(source)) {
    if (entry === "node_modules" || entry === ".bin") continue;
    const from = join(source, entry);
    const to = join(destination, entry);
    const entryInfo = await lstat(from);
    if (entryInfo.isSymbolicLink()) {
      const target = await realpath(from);
      if (!isInside(candidateReal, target)) {
        throw new PackagingError(
          `Package symlink escapes the candidate: ${from}`,
          "runtime-external-symlink-outside-candidate",
          from,
        );
      }
      const targetInfo = await stat(target);
      if (targetInfo.isFile()) {
        await copyFile(target, to);
        await chmod(to, targetInfo.mode & 0o777);
      }
      continue;
    }
    if (entryInfo.isDirectory()) {
      await copyPackageFiles(candidateReal, from, to);
      continue;
    }
    if (entryInfo.isFile()) {
      await copyFile(from, to);
      await chmod(to, entryInfo.mode & 0o777);
      continue;
    }
    throw new PackagingError(
      `Unsupported package entry: ${from}`,
      "unsupported-runtime-external-entry",
      from,
    );
  }
}

/**
 * Keep only native prebuilds for the packaging host. A local tarball is
 * host-specific; cross-platform release packaging is a separate gate.
 *
 * @param {string} packageDir
 * @param {string} [platform]
 * @param {string} [arch]
 * @returns {Promise<string[]>}
 */
export async function pruneNativeArtifacts(
  packageDir,
  platform = process.platform,
  arch = process.arch,
) {
  const nodeModules = join(packageDir, "node_modules");
  /** @type {string[]} */
  const removed = [];

  const onnxBin = join(nodeModules, "onnxruntime-node", "bin");
  if (await isDirectory(onnxBin)) {
    for (const napi of await readdir(onnxBin)) {
      const napiDir = join(onnxBin, napi);
      if (!(await isDirectory(napiDir))) continue;
      for (const osName of await readdir(napiDir)) {
        const osDir = join(napiDir, osName);
        if (!(await isDirectory(osDir))) continue;
        if (osName !== platform) {
          await rm(osDir, { recursive: true, force: true });
          removed.push(relative(packageDir, osDir));
          continue;
        }
        for (const archName of await readdir(osDir)) {
          const archDir = join(osDir, archName);
          if (!(await isDirectory(archDir))) continue;
          if (archName !== arch) {
            await rm(archDir, { recursive: true, force: true });
            removed.push(relative(packageDir, archDir));
          }
        }
      }
    }
  }

  const nodePtyPrebuilds = join(nodeModules, "node-pty", "prebuilds");
  if (await isDirectory(nodePtyPrebuilds)) {
    const keep = `${platform}-${arch}`;
    for (const entry of await readdir(nodePtyPrebuilds)) {
      if (entry === keep) continue;
      const target = join(nodePtyPrebuilds, entry);
      await rm(target, { recursive: true, force: true });
      removed.push(relative(packageDir, target));
    }
  }

  return removed.sort();
}

/**
 * @param {string} path
 * @returns {Promise<string>}
 */
function sha256(path) {
  return new Promise((resolveHash, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolveHash(hash.digest("hex")));
  });
}

/**
 * @param {string} path
 * @returns {string}
 */
function packageNameFromReal(path) {
  const marker = `${sep}node_modules${sep}`;
  const index = path.lastIndexOf(marker);
  if (index === -1) {
    throw new PackagingError(
      `Package path is not inside node_modules: ${path}`,
      "invalid-runtime-external",
      path,
    );
  }
  return path.slice(index + marker.length).split(sep).join("/");
}

/**
 * @param {string} path
 * @returns {string | undefined}
 */
function nearestNodeModules(path) {
  let current = dirname(path);
  while (true) {
    if (basename(current) === "node_modules") return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/**
 * @param {string} parent
 * @param {string} child
 */
function isInside(parent, child) {
  const rest = relative(resolve(parent), resolve(child));
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
}

/** @param {string} path */
async function isDirectory(path) {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * @param {string} path
 * @param {string} code
 * @param {string} [message]
 */
async function requireDirectory(path, code, message) {
  try {
    const info = await lstat(path);
    if (info.isDirectory()) return;
  } catch {
    // Fall through to the structured error.
  }
  throw new PackagingError(message ?? `Not a directory: ${path}`, code, path);
}

/**
 * @param {string} path
 * @param {string} code
 * @param {string} [message]
 */
async function requireFile(path, code, message) {
  try {
    const info = await lstat(path);
    if (info.isFile()) return;
  } catch {
    // Fall through to the structured error.
  }
  throw new PackagingError(message ?? `Not a file: ${path}`, code, path);
}

const usage = `Usage: node fork/package/pack-release.mjs --candidate <built candidate> [--output-dir <dir>] [--version <version>]

Stages a local, offline @bfwht/cli tarball. It never publishes and never writes
to the candidate checkout.`;

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      candidate: { type: "string" },
      "output-dir": { type: "string" },
      version: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: false,
  });
  if (values.help === true || values.candidate === undefined) {
    console.log(usage);
    if (values.help !== true) process.exitCode = 1;
  } else {
    try {
      const result = await packCliRelease({
        candidate: values.candidate,
        outputDir: values["output-dir"],
        version: values.version,
      });
      console.log(`[pack-release] Staged @bfwht/cli ${result.version}`);
      console.log(`  package:  ${result.packageDir}`);
      console.log(`  tarball:  ${result.tarball}`);
      console.log(`  sha256:   ${result.checksum}`);
      console.log(`  externals: ${result.runtimeExternals.join(", ")}`);
      if (result.pruned.length > 0) {
        console.log(`  pruned host-foreign prebuilds: ${result.pruned.length}`);
      }
    } catch (error) {
      if (error instanceof PackagingError) {
        console.error(`pack-release: ${error.message}`);
        process.exitCode = 1;
      } else {
        throw error;
      }
    }
  }
}
