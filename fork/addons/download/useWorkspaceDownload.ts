import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { usePreparedConnection } from "../../state/session";
import { useFileDownload } from "../files/useFileDownload";
import { toastManager } from "../ui/toast";

export type DownloadScope = { readonly project: ProjectId; readonly thread: ThreadId | null };
const route = "/api/bfwht/workspace-download";
async function loadCapability(origin: string | null, signal: AbortSignal): Promise<boolean | null> {
  if (!origin || new URL(origin).origin !== window.location.origin) return false;
  try {
    const response = await fetch(`${route}/capabilities`, { signal, cache: "no-store" });
    if (response.status === 404) return false;
    if (!response.ok) return null;
    if (!response.headers.get("content-type")?.includes("application/json")) return false;
    const body: unknown = await response.json();
    return (
      typeof body === "object" &&
      body !== null &&
      "workspaceDownload" in body &&
      body.workspaceDownload === 1
    );
  } catch {
    return null;
  }
}

const capabilityAtom = Atom.family((origin: string | null) =>
  Atom.make(Effect.promise((signal) => loadCapability(origin, signal))),
);

export function workspaceScope(
  project: ProjectId | null | undefined,
  thread: ThreadId | null,
): DownloadScope | undefined {
  return project ? { project, thread } : undefined;
}

export function useWorkspaceDownload(
  environmentId: EnvironmentId,
  scope: DownloadScope | undefined,
) {
  const gt = useGT();
  const legacy = useFileDownload(environmentId);
  const connection = Option.getOrNull(usePreparedConnection(environmentId));
  const origin = connection?.httpBaseUrl ?? null;
  const capability = useAtomValue(capabilityAtom(origin));
  if (!AsyncResult.isSuccess(capability) || capability.value === null) return null;
  if (!capability.value) return legacy;
  if (!scope || !legacy) return null;
  return (_cwd: string, filePath: string | Promise<string>) =>
    void (async () => {
      const path = await filePath;
      const params = new URLSearchParams({ project: scope.project, path });
      if (scope.thread) params.set("thread", scope.thread);
      const response = await fetch(`${route}/issue?${params}`, {
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error("Download was not authorized");
      const body: unknown = await response.json();
      if (
        typeof body !== "object" ||
        body === null ||
        !("relativeUrl" in body) ||
        typeof body.relativeUrl !== "string" ||
        !/^\/api\/bfwht\/workspace-download\/[\w-]+\.[\w-]+$/u.test(body.relativeUrl)
      )
        throw new Error("Invalid download grant");
      const anchor = document.createElement("a");
      anchor.href = body.relativeUrl;
      anchor.download = "";
      anchor.rel = "noreferrer";
      anchor.click();
    })().catch(() => {
      toastManager.add({ type: "error", title: gt`Could not download file` });
    });
}
