import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { resolveProfileHomeSync } from "./profile.mjs";

export function initializeFork() {
  const activeHome = resolveProfileHomeSync();
  process.env.BFWHT_RUNTIME_HOME = activeHome;
  process.env.BFWHT_HOME = activeHome;
  process.env.T3CODE_HOME = activeHome;
  process.env.T3CODE_DESKTOP_APP_USER_MODEL_ID = "dev.bfwht.chr";
  if (process.env.BFWHT_PORT !== undefined) process.env.T3CODE_PORT = process.env.BFWHT_PORT;
  process.env.T3CODE_DISABLE_AUTO_UPDATE = "true";
  return activeHome;
}

export function forkActive() {
  return process.env.BFWHT_RUNTIME_HOME !== undefined;
}

export function cliName() {
  return forkActive() ? "bfwht" : "t3";
}

export function cliInteractive() {
  return (
    !forkActive() &&
    Boolean(process.stdin.isTTY && process.stdout.isTTY) &&
    process.send === undefined
  );
}

/** @param {string} version @param {boolean} color */
export function formatCliVersion(version, color) {
  const name = cliName();
  return color
    ? `\x1b[1m${name}\x1b[0m \x1b[2mv\x1b[0m\x1b[1m${version}\x1b[0m\n`
    : `${name} v${version}\n`;
}

/** @param {string} baseDir */
export function assertForkBaseDir(baseDir) {
  const activeHome = process.env.BFWHT_RUNTIME_HOME;
  if (activeHome === undefined) return;
  if (
    NodePath.resolve(baseDir) !== activeHome ||
    resolveProfileHomeSync(activeHome) !== activeHome
  ) {
    throw new Error("The bfwht.chr database must use the isolated BFWHT_HOME.");
  }
}

export function forkElectronData() {
  const activeHome = process.env.BFWHT_RUNTIME_HOME;
  if (activeHome === undefined) return null;
  assertForkBaseDir(activeHome);
  const directory = NodePath.join(activeHome, "electron");
  const existing = NodeFS.lstatSync(directory, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory())
    throw new Error("Electron user data must be a dedicated fork directory.");
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}
