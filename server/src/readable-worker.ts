// Extracts readable text off the main thread; see extract() in web-fetch.ts.
import { readable } from "./readable.ts";

declare const self: Worker;

self.onmessage = (event: MessageEvent<{ body: string; html: boolean }>) => {
  self.postMessage(readable(event.data.body, event.data.html));
};
