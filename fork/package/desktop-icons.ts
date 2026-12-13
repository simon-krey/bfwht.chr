import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const forkIcons = {
  macIconPng: "assets/bfwht.png",
  linuxIconPng: "assets/bfwht.png",
  windowsIconIco: "assets/bfwht.ico",
};

const legalFiles = ["LICENSE", "NOTICE.md"] as const;
export const forkLegalResources = legalFiles.map((name) => ({ from: name, to: name }));

export function omitUpstreamProtocolHandlers(config: Record<string, unknown>) {
  for (const platform of ["linux", "mac"]) {
    const settings = config[platform];
    if (typeof settings === "object" && settings !== null) {
      Reflect.deleteProperty(settings, "protocols");
    }
  }
  return config;
}

export const stageForkLegalFiles = Effect.fn("stageForkLegalFiles")(function* (
  repoRoot: string,
  stageAppDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const name of legalFiles) {
    yield* fs.copyFile(path.join(repoRoot, name), path.join(stageAppDir, name));
  }
});
