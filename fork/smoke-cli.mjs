import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { smokeAssets } from "./smoke-assets.mjs";

const candidate = process.argv[2];
if (!candidate) throw new Error("Usage: node fork/smoke-cli.mjs <built candidate>");
const { version, upstream } = JSON.parse(await readFile(new URL("./manifest.json", import.meta.url), "utf8"));
const { addons } = JSON.parse(await readFile(resolve(candidate, "fork/manifest.json"), "utf8"));
const launcher = resolve(candidate, "bfwht");
const scratch = await mkdtemp(join(tmpdir(), "bfwht-smoke-"));
const original = join(scratch, ".t3");
const runners = [];

function profileEnvironment(profile) {
  return {
    ...process.env,
    HOME: scratch,
    USERPROFILE: scratch,
    T3CODE_HOME: original,
    BFWHT_HOME: profile,
    NO_COLOR: "1",
    T3CODE_TELEMETRY_ENABLED: "false",
  };
}

async function availablePort() {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((done, reject) => listener.close((error) => error ? reject(error) : done()));
  return port;
}

async function startServer(profile, port) {
  const child = spawn(process.execPath, [launcher, "serve", "--host", "127.0.0.1", "--no-browser"], {
    cwd: scratch,
    env: { ...profileEnvironment(profile), BFWHT_PORT: String(port) },
    stdio: "ignore",
  });
  const closed = once(child, "close");
  const runner = { child, closed };
  runners.push(runner);
  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline && child.exitCode === null) {
    const ready = await fetch(`${origin}/`, { signal: AbortSignal.timeout(2000) })
      .then(async (response) => response.ok && (await response.text()).includes("bfwht.chr"))
      .catch(() => false);
    if (ready) {
      const database = await stat(join(profile, "userdata", "statev2.sqlite"), { bigint: true });
      return { runner, origin, database };
    }
    await sleep(200);
  }
  throw new Error(`Fork server did not start on ${port} (exit: ${child.exitCode})`);
}

async function stopServer({ child, closed }) {
  child.kill("SIGTERM");
  const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
  try { await closed; } finally { clearTimeout(kill); }
}

try {
  await mkdir(original);
  const firstProfile = join(scratch, "fork-one");
  const secondProfile = join(scratch, "fork-two");
  const versionOutput = execFileSync(process.execPath, [launcher, "--version"], {
    env: profileEnvironment(firstProfile), encoding: "utf8", timeout: 15_000,
  });
  assert.equal(versionOutput.trim(), `bfwht v${version}`);
  assert.throws(() => execFileSync(process.execPath, [launcher, "--version"], {
    env: profileEnvironment(original), stdio: "pipe", timeout: 15_000,
  }), /upstream T3 profile/);
  assert.throws(() => execFileSync(process.execPath, [launcher, "__service-launcher"], {
    env: profileEnvironment(firstProfile), stdio: "pipe", timeout: 15_000,
  }), /upstream service launcher is not supported/);
  assert.throws(() => execFileSync(process.execPath, [launcher, "serve", "--base-dir", original], {
    env: profileEnvironment(firstProfile), stdio: "pipe", timeout: 15_000,
  }), /database must use the isolated BFWHT_HOME/);
  const firstPort = await availablePort();
  let secondPort = await availablePort();
  while (secondPort === firstPort) secondPort = await availablePort();
  const [first, second] = await Promise.all([
    startServer(firstProfile, firstPort), startServer(secondProfile, secondPort),
  ]);
  const [firstDb, secondDb] = [first.database, second.database];
  assert.notEqual(`${firstDb.dev}:${firstDb.ino}`, `${secondDb.dev}:${secondDb.ino}`);
  await assert.rejects(stat(join(original, "userdata")), { code: "ENOENT" });
  console.log("Fork CLI smoke passed: branded version, original profile refusal, two isolated databases.");
  if (process.platform === "linux") {
    const restoredProfile = join(scratch, "fork-restored");
    const importArgs = [launcher, "import", "--source", secondProfile, "--target", restoredProfile, "--json"];
    const options = { env: profileEnvironment(restoredProfile), encoding: "utf8", timeout: 15_000, stdio: "pipe" };
    assert.throws(() => execFileSync(process.execPath, importArgs, options), /still owns the source profile/u);
    await assert.rejects(stat(restoredProfile), { code: "ENOENT" });
    await stopServer(second.runner);
    const receipt = JSON.parse(execFileSync(process.execPath, importArgs, options));
    assert.equal(receipt.target.home, restoredProfile);
    const evidence = JSON.parse(await readFile(receipt.target.evidence, "utf8"));
    assert.equal(evidence.importerVersion, version);
    assert.equal(evidence.upstream.commit, upstream.commit);
    const restored = await startServer(restoredProfile, secondPort);
    assert.notEqual(`${restored.database.dev}:${restored.database.ino}`, `${secondDb.dev}:${secondDb.ino}`);
    console.log("Profile import smoke passed: refused a running source, then started the restored copy.");
  }
  const output = execFileSync(process.execPath, [launcher, "pair", "--base-dir", firstProfile], {
    env: profileEnvironment(firstProfile), encoding: "utf8", timeout: 15_000, stdio: "pipe",
  });
  const pairingUrl = output.match(/Pairing URL: (https?:\/\/[^\s]+)/u)?.[1];
  assert.ok(pairingUrl, "pairing CLI returns a URL");
  const credential = new URLSearchParams(new URL(pairingUrl).hash.slice(1)).get("token");
  assert.ok(credential, "pairing CLI returns a credential");
  await smokeAssets({ ...first, candidate, credential, profile: firstProfile, scratch, addons });
} finally {
  await Promise.all(runners.map(stopServer));
  await rm(scratch, { recursive: true, force: true });
}
