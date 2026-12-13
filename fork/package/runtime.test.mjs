import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("startup binds the server and Electron identities to the isolated profile", (context) => {
  const home = mkdtempSync(join(tmpdir(), "bfwht-runtime-"));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  const profile = join(home, "fork");
  const runtime = new URL("./runtime.mjs", import.meta.url).href;
  const result = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { initializeFork, assertForkBaseDir, forkElectronData } from ${JSON.stringify(runtime)};
    const active = initializeFork();
    assertForkBaseDir(active);
    let rejectsOriginal = false;
    try { assertForkBaseDir(process.env.HOME + '/.t3'); } catch { rejectsOriginal = true; }
    console.log(JSON.stringify({ active, rejectsOriginal, electron: forkElectronData(),
      server: process.env.T3CODE_HOME, port: process.env.T3CODE_PORT,
      appId: process.env.T3CODE_DESKTOP_APP_USER_MODEL_ID,
    }));
  `], {
    env: { ...process.env, HOME: home, USERPROFILE: home, BFWHT_HOME: profile,
      BFWHT_PORT: "4783", T3CODE_HOME: join(home, ".t3"), T3CODE_PORT: "3773",
      T3CODE_DESKTOP_APP_USER_MODEL_ID: "com.t3tools.t3code" },
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(result), {
    active: profile, rejectsOriginal: true, electron: join(profile, "electron"),
    server: profile, port: "4783", appId: "dev.bfwht.chr",
  });
});
