import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import type { ExtensionApi } from "../extension";
import { appearanceMode, setAppearanceMode } from "../theme/appearance";
import { diagramsSettled, setEagerDiagrams } from "../../extensions/readerMermaid";

export type Paper = "a4" | "letter";

export interface ExportOptions {
  readonly landscape: boolean;
  readonly paper: Paper;
  readonly pageNumbers: boolean;
}

/** Letter in the US and Canada, A4 everywhere else (and when no region is given). */
export function defaultPaper(language: string): Paper {
  // Region subtags sit before the first singleton (`-u-`, `-x-`); extensions
  // after it (`-u-ca-gregory`) are not regions.
  const subtags = language.split("-");
  const singleton = subtags.findIndex((tag) => tag.length === 1);
  const regions = subtags.slice(1, singleton === -1 ? undefined : singleton);
  return regions.some((tag) => /^(US|CA)$/i.test(tag)) ? "letter" : "a4";
}

export function pdfFileName(docPath: string): string {
  const name = docPath.split("/").pop() ?? docPath;
  return `${name.replace(/\.(md|markdown)$/i, "")}.pdf`;
}

const nextFrame = (): Promise<void> =>
  new Promise((resolve) => requestAnimationFrame(() => resolve()));

// The reader registers with the Mermaid settle registry on its first commit,
// which has no html yet, so a mounted `.mdr-reader` implies it is registered.
async function readerMounted(): Promise<void> {
  for (let waited = 0; document.querySelector(".mdr-reader") === null; waited += 50) {
    if (waited >= 5000) {
      throw new Error("The reader did not render the document.");
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// A settle that never resolves must not strand the app in the paper view.
const PREPARE_TIMEOUT_MS = 30_000;

/** No code block waiting on the reader's idle highlighting pass, every image loaded. */
function contentReady(): boolean {
  const reader = document.querySelector(".mdr-reader");
  return (
    reader !== null &&
    !reader.hasAttribute("data-highlighting") &&
    Array.from(reader.querySelectorAll("img")).every((img) => img.complete)
  );
}

/**
 * Runs `run` against a paper-ready reader: reader visible, light appearance,
 * every diagram rendered, code highlighted, images loaded. The screen state
 * comes back afterwards, whatever `run` does. `timeoutMs` is for tests.
 */
export async function withPaperView<T>(
  api: ExtensionApi,
  run: () => Promise<T>,
  timeoutMs = PREPARE_TIMEOUT_MS,
): Promise<T> {
  const restorePreset =
    document.querySelector(".mdr-reader") === null ? api.layout.activePresetId : null;
  const mode = appearanceMode();
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new Error("Timed out preparing document for export"));
    }, timeoutMs);
  });
  const prepare = async (): Promise<void> => {
    if (restorePreset !== null) {
      api.layout.setPreset("read");
      await readerMounted();
      // Past the cap, `finally` has already restored the screen state.
      if (expired) return;
    }
    setAppearanceMode("light");
    setEagerDiagrams(true);
    await diagramsSettled();
    await nextFrame();
    await nextFrame();
    while (!contentReady() && !expired) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  try {
    try {
      await Promise.race([prepare(), timeout]);
    } finally {
      clearTimeout(timer);
    }
    return await run();
  } finally {
    // ponytail: eager is only ever on inside this function, so off is the prior state.
    setEagerDiagrams(false);
    setAppearanceMode(mode);
    if (restorePreset !== null) {
      api.layout.setPreset(restorePreset);
    }
  }
}

// One export or print at a time: a second paper-view run would capture the
// first one's light appearance as the state to restore.
let busy = false;

async function exclusive<T>(ignored: T, task: () => Promise<T>): Promise<T> {
  if (busy) {
    return ignored;
  }
  busy = true;
  try {
    return await task();
  } finally {
    busy = false;
  }
}

/** Asks for a destination first, so a cancel leaves the screen untouched. */
export function exportPdf(
  api: ExtensionApi,
  opts: ExportOptions,
): Promise<"saved" | "cancelled"> {
  return exclusive<"saved" | "cancelled">("cancelled", async () => {
    const doc = api.router.active;
    if (doc === null) {
      throw new Error("No document is open.");
    }
    const folder = doc.path.slice(0, doc.path.lastIndexOf("/"));
    const path = await save({
      defaultPath: `${folder}/${pdfFileName(doc.path)}`,
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
    if (path === null) {
      return "cancelled";
    }
    await withPaperView(api, () => invoke("export_pdf", { path, ...opts }));
    return "saved";
  });
}

/** Resolves once the system print panel is done (printed or cancelled). */
export function printDocument(api: ExtensionApi): Promise<void> {
  return exclusive(undefined, () => withPaperView(api, () => invoke<void>("print_document")));
}
