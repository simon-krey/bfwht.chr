#!/usr/bin/env node
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const importing = args[0] === "import";
const entry = fileURLToPath(new URL(importing ? "./fork/import-profile.mjs" : "./apps/server/dist/bin.mjs", import.meta.url));
const child = spawn(process.execPath, [entry, ...(importing ? args.slice(1) : args)], { stdio: "inherit" });
const forward = (signal) => child.kill(signal);
process.on("SIGINT", forward);
process.on("SIGTERM", forward);
child.once("close", (code, signal) => {
  process.off("SIGINT", forward);
  process.off("SIGTERM", forward);
  process.exitCode = signal ? 128 + constants.signals[signal] : (code ?? 1);
});
child.once("error", (error) => {
  console.error(`bfwht: ${error.message}`);
});
