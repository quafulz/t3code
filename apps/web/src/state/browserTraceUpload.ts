import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";

const syncingViews = Atom.make(0).pipe(Atom.keepAlive, Atom.withLabel("web-syncing-primary-views"));

export function holdBrowserTraceUploads() {
  appAtomRegistry.set(syncingViews, appAtomRegistry.get(syncingViews) + 1);
  return () => appAtomRegistry.set(syncingViews, appAtomRegistry.get(syncingViews) - 1);
}
