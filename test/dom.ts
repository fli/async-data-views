import { PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import { afterEach } from "node:test";
import { JSDOM } from "jsdom";
import {
  act,
  createElement as h,
  StrictMode,
  Suspense,
  type ReactNode,
} from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { required, tick } from "./fixtures.ts";

const dom = new JSDOM("<main></main>", { url: "https://example.test" });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  IS_REACT_ACT_ENVIRONMENT: true,
});
export const container = required(document.querySelector("main"));
let root: Root | undefined;

export async function render(
  element: ReactNode,
  onCaughtError?: (error: unknown) => void,
): Promise<void> {
  root ??= createRoot(container, onCaughtError ? { onCaughtError } : undefined);
  await act(async () => {
    required(root).render(
      h(StrictMode, null, h(Suspense, { fallback: "initial" }, element)),
    );
    await tick();
  });
}

export async function serverHTML(element: ReactNode): Promise<string> {
  const { renderToPipeableStream } = await import("react-dom/server");
  const output = new PassThrough();
  const stream = renderToPipeableStream(element, {
    onAllReady() {
      stream.pipe(output);
    },
    onError(error) {
      output.destroy(error instanceof Error ? error : new Error(String(error)));
    },
  });
  return text(output);
}

export async function hydrate(element: ReactNode): Promise<unknown[]> {
  const errors: unknown[] = [];
  await act(async () => {
    root = hydrateRoot(container, element, {
      onRecoverableError(error) {
        errors.push(error);
      },
    });
    await tick();
  });
  return errors;
}

afterEach(async () => {
  const mounted = root;
  if (mounted) {
    await act(async () => {
      mounted.unmount();
    });
  }
  root = undefined;
});
