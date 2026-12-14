import * as ClientTracer from "./clientTracer";

export function configureClientTracing(): Promise<void> {
  ClientTracer.setDelegate(null);
  return Promise.resolve();
}
