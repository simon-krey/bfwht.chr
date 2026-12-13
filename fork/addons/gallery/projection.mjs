export function galleryProjectionQuery(scope, referenceThreadId = null) {
  const projectScope = scope.kind === "project";
  const query = `
    SELECT project.project_id AS projectId, thread.thread_id AS threadId,
           message.message_id AS messageId, message.created_at AS createdAt,
           CASE WHEN json_valid(message.payload_json)
             THEN CASE WHEN json_type(message.payload_json, '$.attachments') = 'array'
               THEN json_extract(message.payload_json, '$.attachments') END
           END AS attachments
    FROM projection_projects AS project
    ${projectScope && referenceThreadId === null ? "LEFT JOIN" : "JOIN"}
      orchestration_v2_projection_threads AS thread
      ON thread.project_id = project.project_id
      AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
      ${referenceThreadId === null ? "" : "AND thread.thread_id = ?"}
    LEFT JOIN orchestration_v2_projection_messages AS message
      ON message.thread_id = thread.thread_id
    WHERE project.archived_at IS NULL AND project.deleted_at IS NULL
      AND ${projectScope ? "project.project_id" : "thread.thread_id"} = ?
  `;
  return [query, referenceThreadId === null ? [scope.id] : [referenceThreadId, scope.id]];
}

export function gallerySnapshot(rows, decodeAttachments, referenceId) {
  if (rows.length === 0) return null;
  const projects = new Map();
  const threads = new Map();
  for (const { projectId, threadId, messageId, createdAt, attachments } of rows) {
    projects.set(projectId, { projectId, archivedAt: null, deletedAt: null });
    if (threadId === null) continue;
    let entry = threads.get(threadId);
    if (entry === undefined) {
      entry = {
        thread: { id: threadId, projectId, archivedAt: null, deletedAt: null },
        messages: [],
      };
      threads.set(threadId, entry);
    }
    if (messageId === null || attachments === null) continue;
    const parsedDate = new Date(createdAt);
    if (!Number.isFinite(parsedDate.getTime())) continue;
    const timestamp = parsedDate.toISOString();
    if (timestamp.length !== 24) continue;
    const decoded = decodeAttachments(attachments, threadId);
    const selected =
      referenceId === undefined ? decoded : decoded.filter(({ id }) => id === referenceId);
    if (selected.length > 0) {
      entry.messages.push({ id: messageId, threadId, createdAt: timestamp, attachments: selected });
    }
  }
  return { projects: [...projects.values()], threads: [...threads.values()] };
}

export const GALLERY_CAPABILITIES = Object.freeze({ galleryRead: 1, galleryMedia: 1 });
export const GALLERY_ROUTE = "/api/bfwht/gallery";

export function rasterMimeType(extension) {
  switch (extension) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "avif":
      return "image/avif";
    default:
      return null;
  }
}
