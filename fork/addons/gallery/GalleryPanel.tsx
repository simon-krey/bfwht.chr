import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useState } from "react";
import { usePreparedConnection } from "../../state/session";
import { Button } from "../ui/button";

const route = "/api/bfwht/gallery";
const item = Schema.Struct({
  attachmentId: Schema.String,
  threadId: Schema.String,
  type: Schema.Literals(["file", "image"]),
  name: Schema.String,
  createdAt: Schema.String,
  available: Schema.optionalKey(Schema.Boolean),
});
const cursor = Schema.Struct({
  scopeKind: Schema.Literals(["project", "thread"]),
  scopeId: Schema.String,
  createdAt: Schema.String,
  attachmentId: Schema.String,
  threadId: Schema.String,
});
const page = Schema.Struct({
  items: Schema.Array(item),
  total: Schema.Number,
  nextCursor: Schema.NullOr(cursor),
});
const decodePage = Schema.decodeUnknownSync(page);
const decodeCapability = Schema.decodeUnknownOption(
  Schema.Struct({
    galleryRead: Schema.Literal(1),
    galleryMedia: Schema.Literal(1),
  }),
);

async function loadCapability(origin: string | null, signal: AbortSignal) {
  if (!origin || new URL(origin).origin !== window.location.origin) return false;
  try {
    const response = await fetch(`${route}?capabilities=1`, { signal, cache: "no-store" });
    return response.ok && Option.isSome(decodeCapability(await response.json()));
  } catch {
    return false;
  }
}

async function loadGalleryPage(query: string, signal: AbortSignal) {
  try {
    const response = await fetch(`${route}?${query}`, { signal, cache: "no-store" });
    return response.ok ? decodePage(await response.json()) : null;
  } catch {
    return null;
  }
}

const capabilityAtom = Atom.family((origin: string | null) =>
  Atom.make(Effect.promise((signal) => loadCapability(origin, signal))),
);
const galleryPageAtom = Atom.family((query: string) =>
  Atom.make(Effect.promise((signal) => loadGalleryPage(query, signal))),
);

function GalleryImage({ url, name }: { url: string; name: string }) {
  const gt = useGT();
  const [unavailable, setUnavailable] = useState(false);
  return unavailable ? (
    <span className="text-muted-foreground">{gt`Preview unavailable`}</span>
  ) : (
    <img
      alt={name}
      loading="lazy"
      src={`${url}&preview=1`}
      onError={() => setUnavailable(true)}
      className="max-h-28 rounded object-contain"
    />
  );
}

function GalleryContent({ query }: { query: string }) {
  const gt = useGT();
  const [after, setAfter] = useState<typeof cursor.Type | null>(null);
  const params = new URLSearchParams(query);
  if (after) params.set("after", JSON.stringify(after));
  const current = useAtomValue(galleryPageAtom(params.toString()));
  if (!AsyncResult.isSuccess(current)) return <p role="status">{gt`Loading gallery…`}</p>;
  const result = current.value;
  if (!result) return <p role="status">{gt`Gallery unavailable.`}</p>;
  return (
    <div className="space-y-2">
      {result.total === 0 ? (
        <p>{gt`No attachments.`}</p>
      ) : (
        <p>{gt`Attachments: ${result.total}`}</p>
      )}
      <ul className="space-y-2">
        {result.items.map((entry) => {
          const params = new URLSearchParams(query);
          params.set("thread", entry.threadId);
          params.set("attachment", entry.attachmentId);
          const url = `${route}?${params}`;
          return (
            <li key={JSON.stringify([entry.threadId, entry.attachmentId])} className="space-y-1">
              {entry.available === false ? (
                <p className="truncate text-muted-foreground">{gt`Unavailable: ${entry.name}`}</p>
              ) : (
                <>
                  {entry.type === "image" && <GalleryImage url={url} name={entry.name} />}
                  <a className="block truncate underline" href={url} download>
                    {entry.name}
                  </a>
                </>
              )}
              <time className="text-muted-foreground" dateTime={entry.createdAt}>
                {new Date(entry.createdAt).toLocaleString()}
              </time>
            </li>
          );
        })}
      </ul>
      {after && (
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            setAfter(null);
          }}
        >{gt`First page`}</Button>
      )}
      {result.nextCursor && (
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            setAfter(result.nextCursor);
          }}
        >{gt`Next page`}</Button>
      )}
    </div>
  );
}

export function GalleryPanel({
  environmentId,
  kind,
  id,
}: {
  readonly environmentId: EnvironmentId;
  readonly kind: "project" | "thread";
  readonly id: string;
}) {
  const gt = useGT();
  const connection = Option.getOrNull(usePreparedConnection(environmentId));
  const origin = connection?.httpBaseUrl ?? null;
  const available = useAtomValue(capabilityAtom(origin));
  const [open, setOpen] = useState(false);
  if (!AsyncResult.isSuccess(available) || !available.value) return null;
  const query = new URLSearchParams({ kind, id }).toString();
  return (
    <div data-thread-details-block className="space-y-2 px-2 py-1 text-xs">
      <Button
        size="xs"
        variant="ghost"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >{gt`Gallery`}</Button>
      {open && <GalleryContent key={`${origin}:${query}`} query={query} />}
    </div>
  );
}

export function threadGallery(scope: {
  environmentId: EnvironmentId;
  threadId: string;
  isServerThread: boolean;
  draftId?: string | null;
}) {
  if (!scope.isServerThread || scope.draftId) return null;
  return <GalleryPanel environmentId={scope.environmentId} kind="thread" id={scope.threadId} />;
}

export function projectGalleryFor(
  projects: readonly { environmentId: EnvironmentId; id: string }[],
) {
  const project = projects[0];
  if (projects.length !== 1 || !project) return null;
  return <GalleryPanel environmentId={project.environmentId} kind="project" id={project.id} />;
}
