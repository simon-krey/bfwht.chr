import assert from "node:assert/strict";
import { link, lstat, mkdir, mkdtemp, readdir, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";

import { ProfileIsolationError, resolveProfileHome } from "./profile.mjs";

/** @param {import("node:test").TestContext} t */
async function tempHome(t) {
  const home = await mkdtemp(join(tmpdir(), "bfwht-profile-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

/**
 * @param {Promise<string>} promise
 * @param {string} code
 */
async function assertIsolation(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof ProfileIsolationError, `expected ProfileIsolationError, got ${error}`);
    assert.equal(error.code, code);
    assert.equal(typeof error.path, "string");
    assert.ok(error.message.length > 0);
    return true;
  });
}

/** @param {string} root */
async function snapshot(root) {
  /** @type {Array<Record<string, string>>} */
  const entries = [];

  /** @param {string} directory */
  async function walk(directory) {
    const children = await readdir(directory, { withFileTypes: true });
    children.sort((left, right) => left.name.localeCompare(right.name));
    for (const child of children) {
      const path = join(directory, child.name);
      const info = await lstat(path, { bigint: true });
      entries.push({
        path: relative(root, path),
        type: child.isSymbolicLink() ? "symlink" : child.isDirectory() ? "directory" : "file",
        size: String(info.size),
        mtimeNs: String(info.mtimeNs),
        ino: String(info.ino),
        dev: String(info.dev),
        target: child.isSymbolicLink() ? await readlink(path) : "",
      });
      if (child.isDirectory()) await walk(path);
    }
  }

  await walk(root);
  return entries;
}

/** @param {import("node:test").TestContext} t */
function preserveEnv(t) {
  const previous = process.env.BFWHT_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.BFWHT_HOME;
    else process.env.BFWHT_HOME = previous;
  });
}

test("defaults to <user home>/.bfwht.chr", async (t) => {
  const home = await tempHome(t);
  preserveEnv(t);
  delete process.env.BFWHT_HOME;

  const result = await resolveProfileHome(undefined, home);

  assert.equal(result, join(await realpath(home), ".bfwht.chr"));
});

test("uses BFWHT_HOME", async (t) => {
  const home = await tempHome(t);
  preserveEnv(t);
  const requested = join(home, "env-profile");
  process.env.BFWHT_HOME = requested;

  assert.equal(await resolveProfileHome(undefined, home), join(await realpath(home), "env-profile"));
});

test("treats a blank BFWHT_HOME as unset", async (t) => {
  const home = await tempHome(t);
  preserveEnv(t);
  process.env.BFWHT_HOME = "   ";

  assert.equal(
    await resolveProfileHome(undefined, home),
    join(await realpath(home), ".bfwht.chr"),
  );
});

test("expands a leading tilde", async (t) => {
  const home = await tempHome(t);

  assert.equal(
    await resolveProfileHome("~/custom-profile", home),
    join(await realpath(home), "custom-profile"),
  );
});

test("resolves a symlinked fork profile to its real directory", async (t) => {
  const home = await tempHome(t);
  const realProfile = join(home, "real-profile");
  const alias = join(home, "alias-profile");
  await mkdir(realProfile);
  await symlink(realProfile, alias, "dir");

  assert.equal(await resolveProfileHome(alias, home), await realpath(realProfile));
});

test("refuses the upstream profile itself", async (t) => {
  const home = await tempHome(t);
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });

  await assertIsolation(resolveProfileHome(join(home, ".t3"), home), "upstream-profile");
});

test("refuses a directory inside the upstream profile", async (t) => {
  const home = await tempHome(t);
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });

  await assertIsolation(
    resolveProfileHome(join(home, ".t3", "nested", "profile"), home),
    "upstream-profile",
  );
});

test("refuses a profile home that contains the upstream profile", async (t) => {
  const home = await tempHome(t);
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });

  await assertIsolation(resolveProfileHome(home, home), "upstream-profile");
});

test("refuses a symlink to the upstream profile", async (t) => {
  const home = await tempHome(t);
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  const alias = join(home, "profile-link");
  await symlink(join(home, ".t3"), alias, "dir");

  await assertIsolation(resolveProfileHome(alias, home), "upstream-profile");
});

test("refuses a missing child below a symlink to the upstream profile", async (t) => {
  const home = await tempHome(t);
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  const alias = join(home, "upstream-link");
  await symlink(join(home, ".t3"), alias, "dir");

  await assertIsolation(resolveProfileHome(join(alias, "new-profile"), home), "upstream-profile");
});

test("refuses a state directory symlinked into the upstream profile", async (t) => {
  const home = await tempHome(t);
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  const profile = join(home, "fork");
  await mkdir(profile);
  await symlink(join(home, ".t3", "userdata"), join(profile, "userdata"), "dir");

  await assertIsolation(resolveProfileHome(profile, home), "upstream-state");
});

test("refuses a hardlinked upstream database", async (t) => {
  const home = await tempHome(t);
  const upstreamDatabase = join(home, ".t3", "userdata", "statev2.sqlite");
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await writeFile(upstreamDatabase, "upstream database");

  const profile = join(home, "fork");
  await mkdir(join(profile, "userdata"), { recursive: true });
  await link(upstreamDatabase, join(profile, "userdata", "statev2.sqlite"));

  await assertIsolation(resolveProfileHome(profile, home), "upstream-database");
});

test("refuses a hardlinked upstream database sidecar", async (t) => {
  const home = await tempHome(t);
  const upstreamWal = join(home, ".t3", "userdata", "statev2.sqlite-wal");
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await writeFile(upstreamWal, "upstream wal");

  const profile = join(home, "fork");
  await mkdir(join(profile, "userdata"), { recursive: true });
  await link(upstreamWal, join(profile, "userdata", "statev2.sqlite-wal"));

  await assertIsolation(resolveProfileHome(profile, home), "upstream-database");
});

test("refuses a hardlinked legacy database in the dev state directory", async (t) => {
  const home = await tempHome(t);
  const upstreamDatabase = join(home, ".t3", "dev", "state.sqlite");
  await mkdir(join(home, ".t3", "dev"), { recursive: true });
  await writeFile(upstreamDatabase, "legacy upstream database");

  const profile = join(home, "fork");
  await mkdir(join(profile, "dev"), { recursive: true });
  await link(upstreamDatabase, join(profile, "dev", "state.sqlite"));

  await assertIsolation(resolveProfileHome(profile, home), "upstream-database");
});

test("refuses a hardlinked database reached through a state directory symlink", async (t) => {
  const home = await tempHome(t);
  const upstreamDatabase = join(home, ".t3", "userdata", "statev2.sqlite");
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await writeFile(upstreamDatabase, "upstream database");

  const outsideState = join(home, "outside-state");
  await mkdir(outsideState);
  await link(upstreamDatabase, join(outsideState, "statev2.sqlite"));

  const profile = join(home, "fork");
  await mkdir(profile);
  await symlink(outsideState, join(profile, "userdata"), "dir");

  await assertIsolation(resolveProfileHome(profile, home), "upstream-database");
});

test("refuses a nested runtime database hardlinked to upstream", async (t) => {
  const home = await tempHome(t);
  const upstreamDatabase = join(home, ".t3", "userdata", "statev2.sqlite");
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await writeFile(upstreamDatabase, "upstream database");

  const nested = join(home, "fork", "runtime", "versions", "0.1.16", "userdata");
  await mkdir(nested, { recursive: true });
  await link(upstreamDatabase, join(nested, "statev2.sqlite"));

  await assertIsolation(resolveProfileHome(join(home, "fork"), home), "upstream-database");
});

test("refuses a database symlinked to an upstream database", async (t) => {
  const home = await tempHome(t);
  const upstreamDatabase = join(home, ".t3", "userdata", "statev2.sqlite");
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await writeFile(upstreamDatabase, "upstream database");

  const profile = join(home, "fork");
  await mkdir(join(profile, "userdata"), { recursive: true });
  await symlink(upstreamDatabase, join(profile, "userdata", "statev2.sqlite"));

  await assertIsolation(resolveProfileHome(profile, home), "upstream-alias");
});

test("refuses any nested symlink into the upstream profile", async (t) => {
  const home = await tempHome(t);
  await mkdir(join(home, ".t3", "runtime"), { recursive: true });
  const profile = join(home, "fork");
  await mkdir(profile);
  await symlink(join(home, ".t3", "runtime"), join(profile, "runtime"), "dir");

  await assertIsolation(resolveProfileHome(profile, home), "upstream-alias");
});

test("accepts an independent database", async (t) => {
  const home = await tempHome(t);
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  const profile = join(home, "fork");
  await mkdir(join(profile, "userdata"), { recursive: true });
  await writeFile(join(profile, "userdata", "statev2.sqlite"), "fork database");

  assert.equal(await resolveProfileHome(profile, home), await realpath(profile));
});

test("accepts a hardlink to a database outside the upstream profile", async (t) => {
  const home = await tempHome(t);
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  const external = join(home, "external.sqlite");
  await writeFile(external, "external database");

  const profile = join(home, "fork");
  await mkdir(join(profile, "userdata"), { recursive: true });
  await link(external, join(profile, "userdata", "statev2.sqlite"));

  assert.equal(await resolveProfileHome(profile, home), await realpath(profile));
});

test("refuses a profile home that is a file", async (t) => {
  const home = await tempHome(t);
  const file = join(home, "profile-file");
  await writeFile(file, "not a directory");

  await assertIsolation(resolveProfileHome(file, home), "not-directory");
});

test("refuses a symlink loop", async (t) => {
  const home = await tempHome(t);
  const first = join(home, "loop-a");
  const second = join(home, "loop-b");
  await symlink(second, first);
  await symlink(first, second);

  await assertIsolation(resolveProfileHome(first, home), "symlink-loop");
});

test("does not create a missing profile home", async (t) => {
  const home = await tempHome(t);
  const requested = join(home, "missing-profile");

  assert.equal(await resolveProfileHome(requested, home), join(await realpath(home), "missing-profile"));
  await assert.rejects(lstat(requested), { code: "ENOENT" });
});

test("does not mutate the profile or the upstream profile", async (t) => {
  const home = await tempHome(t);
  const upstreamDatabase = join(home, ".t3", "userdata", "statev2.sqlite");
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await writeFile(upstreamDatabase, "upstream database");

  const profile = join(home, "fork");
  await mkdir(join(profile, "userdata"), { recursive: true });
  await mkdir(join(profile, "runtime", "versions", "0.1.16"), { recursive: true });
  await writeFile(join(profile, "userdata", "statev2.sqlite"), "fork database");

  const profileBefore = await snapshot(profile);
  const upstreamBefore = await snapshot(join(home, ".t3"));

  await resolveProfileHome(profile, home);

  assert.deepEqual(await snapshot(profile), profileBefore);
  assert.deepEqual(await snapshot(join(home, ".t3")), upstreamBefore);
  assert.deepEqual(await readdir(join(profile, "userdata")), ["statev2.sqlite"]);
});
