import type { GalleryScope, GallerySnapshot } from "./projection.mjs";

export type GalleryItem = {
  readonly attachmentId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly createdAt: string;
  readonly type: "file" | "image";
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
};
export type GalleryCursor = Pick<GalleryItem, "createdAt" | "attachmentId" | "threadId"> & {
  readonly scopeKind: GalleryScope["kind"];
  readonly scopeId: string;
};
export function projectGallery(
  snapshot: GallerySnapshot,
  request: {
    readonly scope: GalleryScope;
    readonly limit: number;
    readonly after?: GalleryCursor | null;
  },
): { items: GalleryItem[]; total: number; nextCursor: GalleryCursor | null };
