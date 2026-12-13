import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationReadScope,
  ChatAttachment,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { openMediaFile } from "../assets/MediaFile.ts";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { ServerConfig } from "../config.ts";
import { assetFileResponse } from "../http.ts";
import { projectGallery } from "./gallery.mjs";
import {
  GALLERY_CAPABILITIES,
  GALLERY_ROUTE,
  galleryProjectionQuery,
  gallerySnapshot,
  rasterMimeType,
  type GalleryRow,
} from "./projection.mjs";

const decodeAttachments = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ChatAttachment)),
);
const id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));
const decodeCursor = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      scopeKind: Schema.Literals(["project", "thread"]),
      scopeId: id,
      createdAt: Schema.String,
      attachmentId: id,
      threadId: id,
    }),
  ),
);
const privateHeaders = {
  "cache-control": "private, no-store",
  "cross-origin-resource-policy": "same-origin",
};
const notFound = HttpServerResponse.empty({ status: 404, headers: privateHeaders });
const badRequest = HttpServerResponse.empty({ status: 400, headers: privateHeaders });

function attachmentForThread(attachmentId: string, threadId: string): boolean {
  const segment = toSafeThreadAttachmentSegment(threadId);
  return segment !== null && parseThreadSegmentFromAttachmentId(attachmentId) === segment;
}

export const layerGalleryRoute = HttpRouter.add(
  "GET",
  GALLERY_ROUTE,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const auth = yield* EnvironmentAuth;
    const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
    if (
      Option.isNone(session) ||
      session.value.method !== "browser-session-cookie" ||
      !session.value.scopes.includes(AuthOrchestrationReadScope) ||
      !session.value.scopes.includes(AuthEnvironmentMaintainScope)
    )
      return notFound;

    const params = new URL(request.url, "http://localhost").searchParams;
    if (params.get("capabilities") === "1") {
      return yield* HttpServerResponse.json(GALLERY_CAPABILITIES, { headers: privateHeaders });
    }
    const kind = params.get("kind");
    const scopeId = params.get("id");
    const referenceThread = params.get("thread");
    const referenceId = params.get("attachment");
    if (
      (kind !== "project" && kind !== "thread") ||
      !scopeId ||
      scopeId.length > 256 ||
      (referenceThread === null) !== (referenceId === null) ||
      (referenceId !== null &&
        (!referenceId ||
          referenceId.length > 256 ||
          !referenceThread ||
          referenceThread.length > 256))
    ) {
      return badRequest;
    }
    const cursorParam = params.get("after");
    if (cursorParam !== null && cursorParam.length > 2048) return badRequest;
    const cursor = cursorParam === null ? null : decodeCursor(cursorParam);
    if (cursor && Option.isNone(cursor)) return badRequest;
    const scope = { kind, id: scopeId };
    const [query, args] = galleryProjectionQuery(scope, referenceThread);
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<GalleryRow>(query, args);
    const snapshot = gallerySnapshot(
      rows,
      (json, threadId) =>
        Option.getOrElse(decodeAttachments(json), () => []).filter((item) =>
          attachmentForThread(item.id, threadId),
        ),
      referenceId ?? undefined,
    );
    if (!snapshot) return notFound;
    const page = yield* Effect.try({
      try: () =>
        projectGallery(snapshot, {
          scope,
          limit: 24,
          after: cursor ? Option.getOrNull(cursor) : null,
        }),
      catch: () => "invalid-gallery-cursor" as const,
    }).pipe(Effect.option);
    if (Option.isNone(page)) return badRequest;
    const { attachmentsDir } = yield* ServerConfig;
    const openAttachment = Effect.fnUntraced(function* (attachmentId: string) {
      const path = resolveAttachmentPathById({ attachmentsDir, attachmentId });
      if (!path) return null;
      const file = yield* openMediaFile(path).pipe(Effect.orElseSucceed(() => null));
      return file ? { path, file } : null;
    });
    if (referenceId === null) {
      const items = yield* Effect.forEach(
        page.value.items,
        (item) =>
          Effect.scoped(openAttachment(item.attachmentId)).pipe(
            Effect.map((attachment) => ({ ...item, available: attachment !== null })),
          ),
        { concurrency: 4 },
      );
      return yield* HttpServerResponse.json({ ...page.value, items }, { headers: privateHeaders });
    }

    const item = page.value.items[0];
    if (!item) return notFound;
    const attachment = yield* openAttachment(item.attachmentId);
    if (!attachment) return notFound;
    const { path, file } = attachment;
    const mimeType =
      item.type === "image" && params.get("preview") === "1"
        ? rasterMimeType(path.split(".").at(-1)?.toLowerCase() ?? "")
        : null;
    const response = yield* assetFileResponse({
      path,
      file,
      download: mimeType === null,
      fileName: item.name,
      mimeType: mimeType ?? "application/octet-stream",
    });
    return HttpServerResponse.setHeaders(response, privateHeaders);
  }).pipe(
    Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 503, headers: privateHeaders })),
  ),
);
