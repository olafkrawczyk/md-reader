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
  return /-(US|CA)(-|$)/i.test(language) ? "letter" : "a4";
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

/**
 * Runs `run` against a paper-ready reader: reader visible, light appearance,
 * every diagram rendered. The screen state comes back afterwards, whatever
 * `run` does.
 */
export async function withPaperView<T>(api: ExtensionApi, run: () => Promise<T>): Promise<T> {
  const restorePreset =
    document.querySelector(".mdr-reader") === null ? api.layout.activePresetId : null;
  const mode = appearanceMode();
  try {
    if (restorePreset !== null) {
      api.layout.setPreset("read");
      await readerMounted();
    }
    setAppearanceMode("light");
    setEagerDiagrams(true);
    await diagramsSettled();
    await nextFrame();
    await nextFrame();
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

/** Asks for a destination first, so a cancel leaves the screen untouched. */
export async function exportPdf(
  api: ExtensionApi,
  opts: ExportOptions,
): Promise<"saved" | "cancelled"> {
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
}

export function printDocument(api: ExtensionApi): Promise<void> {
  return withPaperView(api, () => invoke<void>("print_document"));
}
