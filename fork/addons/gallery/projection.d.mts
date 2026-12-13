import type { ChatAttachment } from "@t3tools/contracts";

export type GalleryScope = { readonly kind: "project" | "thread"; readonly id: string };
export type GalleryRow = {
  readonly projectId: string;
  readonly threadId: string | null;
  readonly messageId: string | null;
  readonly createdAt: string | null;
  readonly attachments: string | null;
};
export type GallerySnapshot = {
  readonly projects: ReadonlyArray<{ projectId: string; archivedAt: null; deletedAt: null }>;
  readonly threads: ReadonlyArray<{
    thread: { id: string; projectId: string; archivedAt: null; deletedAt: null };
    messages: ReadonlyArray<{
      id: string;
      threadId: string;
      createdAt: string;
      attachments: readonly ChatAttachment[];
    }>;
  }>;
};
export function galleryProjectionQuery(
  scope: GalleryScope,
  referenceThreadId?: string | null,
): [string, string[]];
export function gallerySnapshot(
  rows: readonly GalleryRow[],
  decodeAttachments: (json: string, threadId: string) => readonly ChatAttachment[],
  referenceId?: string,
): GallerySnapshot | null;
export const GALLERY_CAPABILITIES: Readonly<{ galleryRead: 1; galleryMedia: 1 }>;
export const GALLERY_ROUTE: "/api/bfwht/gallery";
export function rasterMimeType(extension: string): string | null;
