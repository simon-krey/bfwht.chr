import { createClerkBridge } from "@clerk/electron";
import { forkActive } from "../../../../fork/runtime.mjs";

export function createForkClerkBridge({
  renderer,
  ...options
}: Parameters<typeof createClerkBridge>[0]) {
  // The SDK claims the renderer's protocol as the system default when renderer is supplied.
  return createClerkBridge(
    forkActive() || renderer === undefined ? options : { ...options, renderer },
  );
}
