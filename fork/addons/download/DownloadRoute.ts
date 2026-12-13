import { AuthEnvironmentMaintainScope, AuthFilesystemReadScope } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { AssetSigner } from "../assets/AssetSigner.ts";
import { openMediaFile } from "../assets/MediaFile.ts";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "../auth/utils.ts";
import { assetFileResponse } from "../http.ts";

const route = "/api/bfwht/workspace-download";
const audience = "bfwht-workspace-download-v1:";
const id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));
const grant = Schema.fromJsonString(
  Schema.Struct({
    session: id,
    project: id,
    thread: Schema.NullOr(id),
    path: Schema.String,
    root: Schema.String,
    device: Schema.String,
    inode: Schema.String,
    expires: Schema.Number,
  }),
);
const decodeGrant = Schema.decodeUnknownOption(grant);
const encodeGrant = Schema.encodeSync(grant);
const headers = {
  "cache-control": "private, no-store",
  "cross-origin-resource-policy": "same-origin",
};
const notFound = HttpServerResponse.empty({ status: 404, headers });

function allowedRelativePath(value: string) {
  return (
    value.length > 0 &&
    value.length <= 4096 &&
    !/[\\:\p{Cc}]/u.test(value) &&
    value.split("/").every((part) => part && ![".", "..", ".git"].includes(part.toLowerCase()))
  );
}

const workspaceRoot = Effect.fnUntraced(function* (scope: {
  project: string;
  thread: string | null;
}) {
  const sql = yield* SqlClient.SqlClient;
  const rows =
    scope.thread === null
      ? yield* sql<{ root: string }>`
    SELECT workspace_root AS root FROM projection_projects
    WHERE project_id=${scope.project} AND archived_at IS NULL AND deleted_at IS NULL
  `
      : yield* sql<{ root: string }>`
    SELECT coalesce(json_extract(thread.payload_json, '$.worktreePath'), project.workspace_root) AS root
    FROM projection_projects AS project JOIN orchestration_v2_projection_threads AS thread
      ON thread.project_id = project.project_id
    WHERE project.project_id=${scope.project} AND thread.thread_id=${scope.thread}
      AND project.archived_at IS NULL AND project.deleted_at IS NULL
      AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
  `;
  return rows[0]?.root ?? null;
});

const openWorkspaceFile = Effect.fnUntraced(function* (
  scope: { project: string; thread: string | null; path: string },
  expected?: { root: string; device: string; inode: string },
) {
  if (!allowedRelativePath(scope.path)) return null;
  const configured = yield* workspaceRoot(scope);
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  if (typeof configured !== "string" || !path.isAbsolute(configured)) return null;
  const root = yield* fs.realPath(configured).pipe(Effect.orElseSucceed(() => null));
  if (!root || root === path.dirname(root) || (expected && root !== expected.root)) return null;
  const filePath = path.join(root, scope.path);
  if ((yield* fs.realPath(filePath).pipe(Effect.orElseSucceed(() => null))) !== filePath)
    return null;
  const isInternal = yield* makeIsServerInternalPath;
  if (yield* isInternal(filePath)) return null;
  const file = yield* openMediaFile(filePath, expected).pipe(Effect.orElseSucceed(() => null));
  return file ? { root, filePath, file, name: path.basename(filePath) } : null;
});

export const layerDownloadRoute = HttpRouter.add(
  "GET",
  `${route}/:action`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = new URL(request.url, "http://localhost");
    const action = url.pathname.slice(route.length + 1);
    const auth = yield* EnvironmentAuth;
    const viewer = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
    if (
      Option.isNone(viewer) ||
      viewer.value.method !== "browser-session-cookie" ||
      !viewer.value.scopes.includes(AuthFilesystemReadScope) ||
      !viewer.value.scopes.includes(AuthEnvironmentMaintainScope)
    )
      return action === "capabilities"
        ? HttpServerResponse.empty({ status: 403, headers })
        : notFound;

    const params = url.searchParams;
    if (action === "capabilities")
      return yield* HttpServerResponse.json({ workspaceDownload: 1 }, { headers });
    const signer = yield* AssetSigner;
    const now = yield* Clock.currentTimeMillis;
    if (action === "issue") {
      const project = params.get("project");
      const thread = params.get("thread");
      const path = params.get("path");
      if (
        !project ||
        project.length > 256 ||
        thread?.length === 0 ||
        (thread && thread.length > 256) ||
        !path
      )
        return notFound;
      const scope = { project, thread, path };
      const opened = yield* openWorkspaceFile(scope);
      if (!opened) return notFound;
      const claims = base64UrlEncode(
        encodeGrant({
          ...scope,
          session: viewer.value.sessionId,
          root: opened.root,
          device: String(opened.file.info.dev),
          inode: String(opened.file.info.ino),
          expires: now + 60_000,
        }),
      );
      const signature = yield* signer.sign(`${audience}${claims}`);
      return yield* HttpServerResponse.json(
        { relativeUrl: `${route}/${claims}.${signature}` },
        { headers },
      );
    }

    if (action.length > 32768 || !/^[\w-]+\.[\w-]+$/u.test(action)) return notFound;
    const [claims, signature] = action.split(".");
    if (!claims || !signature || !(yield* signer.verify(`${audience}${claims}`, signature)))
      return notFound;
    const decoded = decodeGrant(base64UrlDecodeUtf8(claims));
    if (
      Option.isNone(decoded) ||
      decoded.value.session !== viewer.value.sessionId ||
      decoded.value.expires <= now
    )
      return notFound;
    const opened = yield* openWorkspaceFile(decoded.value, decoded.value);
    if (!opened) return notFound;
    const response = yield* assetFileResponse({
      path: opened.filePath,
      file: opened.file,
      download: true,
      fileName: opened.name,
    });
    return HttpServerResponse.setHeaders(response, headers);
  }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 503, headers }))),
  { redactedParams: ["action"] },
);
