/* eslint-disable */
// Export as PDF / Print flow: panel defaults, the export_pdf invoke, silent
// cancel, and that appearance + preset are restored on every path.
import { spawn } from "node:child_process";
import { chromium } from "playwright";

const PORT = 5242;
const BASE = `http://localhost:${PORT}`;
const FOLDER = "/tmp/mdr-pdf-export";

const CHECKS = [];
function check(name, fn) {
  CHECKS.push({ name, fn });
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitForServer() {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const response = await fetch(BASE);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("vite dev server did not start");
}

/** Tauri bridge stub: in-memory folder, recorded invokes, menu-action emitter. */
function tauriStubInit({ folderPath, files }) {
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    registerListener() {
      return { id: 0 };
    },
    unregisterListener() {},
  };
  const snapshot = () => ({
    reader: document.querySelector(".mdr-reader") !== null,
    appearance: document.documentElement.getAttribute("data-appearance"),
    figures: document.querySelectorAll(".mdr-reader figure.mdr-mermaid svg").length,
    pending: document.querySelectorAll(".mdr-reader pre code.language-mermaid").length,
    eager: window.__mdrTest.eagerDiagrams(),
    shiki: document.querySelectorAll(".mdr-reader pre.shiki").length,
    unhighlighted: document.querySelectorAll(".mdr-reader pre:not(.shiki) > code[class*='language-']:not(.language-mermaid)").length,
    images: document.querySelectorAll(".mdr-reader img").length,
    imagesComplete: [...document.querySelectorAll(".mdr-reader img")].every((img) => img.complete),
  });
  // A held command stays pending until the test calls `__release(command)`.
  const held = (command, value) =>
    new Promise((resolve, reject) => {
      window.__TAURI_INTERNALS__._held[command] = () =>
        value === null ? resolve(null) : reject(value);
    });
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    _nextCallbackId: 0,
    _callbacks: {},
    _handlers: {},
    _calls: [],
    // Test knobs: what the save dialog returns, and whether export_pdf fails.
    _savePath: `${folderPath}/Notes.pdf`,
    _exportError: null,
    _hold: {},
    _held: {},
    transformCallback(callback) {
      const T = window.__TAURI_INTERNALS__;
      const id = T._nextCallbackId++;
      T._callbacks[id] = callback;
      return id;
    },
    invoke(command, args) {
      const T = window.__TAURI_INTERNALS__;
      switch (command) {
        case "plugin:dialog|open":
          return Promise.resolve(folderPath);
        case "plugin:dialog|save":
          T._calls.push({ command, args });
          return Promise.resolve(T._savePath);
        case "export_pdf":
        case "print_document":
          T._calls.push({ command, args, seen: snapshot() });
          if (T._hold[command]) return held(command, command === "export_pdf" ? T._exportError : null);
          return command === "export_pdf" && T._exportError !== null
            ? Promise.reject(T._exportError)
            : Promise.resolve(null);
        case "set_document_menu_enabled":
          T._calls.push({ command, args });
          return Promise.resolve(null);
        case "recent_folders":
          return Promise.resolve([]);
        case "activate_workspace":
          return Promise.resolve(null);
        case "read_dir_tree":
          return Promise.resolve(
            Object.keys(files).map((name) => ({ name, path: `${folderPath}/${name}`, kind: "file" })),
          );
        case "read_text_file":
          return Promise.resolve(files[args.path.slice(folderPath.length + 1)] ?? "");
        case "plugin:event|listen":
          T._handlers[args.event] = args.handler;
          return Promise.resolve(0);
        case "plugin:event|unlisten":
          return Promise.resolve(0);
        default:
          return Promise.resolve(null);
      }
    },
  };
  window.__release = (command) => {
    const T = window.__TAURI_INTERNALS__;
    T._held[command]();
    delete T._held[command];
  };
  window.__emitMenu = (id) => {
    const T = window.__TAURI_INTERNALS__;
    T._callbacks[T._handlers["menu-action"]]({ event: "menu-action", id: 0, payload: id });
  };
}

const filler = (tag) =>
  Array.from({ length: 200 }, (_, i) => `${tag} filler paragraph ${i} lorem ipsum.`).join("\n\n");
const diagramDoc = (tag) =>
  [0, 1, 2]
    .map((i) => ["```mermaid", `flowchart TD\n  ${tag}${i}-->Z${tag}${i}`, "```", "", filler(`${tag}${i}`), ""].join("\n"))
    .join("\n");

// The image is served slowly (see the route in main), so a capture that does
// not wait for it sees `complete === false`.
const SLOW_IMAGE = `${BASE}/slow-image.svg`;
const codeBlocks = Array.from(
  { length: 40 },
  (_, i) => `\`\`\`python\ndef paper_${i}(x):\n    return [x * ${i} for _ in range(${i})]\n\`\`\``,
).join("\n\n");

const DOCS = {
  "Notes.md": `# Notes\n\n\`\`\`js\nconst a = 1;\n\`\`\`\n\n${diagramDoc("N")}`,
  "Print.md": `# Print\n\n${diagramDoc("P")}`,
  "Paper.md": `# Paper\n\n![slow](${SLOW_IMAGE})\n\n${codeBlocks}\n`,
};

const calls = (page, command) =>
  page.evaluate((c) => window.__TAURI_INTERNALS__._calls.filter((x) => x.command === c), command);
const resetCalls = (page) => page.evaluate(() => (window.__TAURI_INTERNALS__._calls = []));
const mainPanes = (page) =>
  page.$$eval(".mdr-main-region .mdr-pane", (els) => els.map((el) => el.dataset.paneId).join(","));
const appearance = (page) =>
  page.evaluate(() => document.documentElement.getAttribute("data-appearance"));
const setMode = (page, mode) =>
  page.evaluate(async (m) => (await import("/src/core/theme/appearance.ts")).setAppearanceMode(m), mode);
const checked = (page, group) =>
  page.locator(`[role=radiogroup][aria-label="${group}"] [aria-checked=true]`).textContent();
const panel = (page) => page.getByRole("dialog", { name: "Export as PDF" });

async function openPanel(page) {
  await page.evaluate(() => window.__emitMenu("export-pdf"));
  await panel(page).waitFor();
}

async function exportWith(page, { landscape = false, numbers = true } = {}) {
  await openPanel(page);
  if (landscape) await panel(page).getByRole("radio", { name: "Landscape" }).click();
  if (!numbers) await panel(page).getByRole("switch", { name: "Page numbers" }).click();
  await panel(page).getByRole("button", { name: "Export" }).click();
}

async function openDoc(page, name) {
  await page.locator(".mdr-explorer-row", { hasText: name }).click();
  await page.locator(".mdr-reader").waitFor();
}

check("defaults", async (page) => {
  const got = await page.evaluate(async () => {
    const m = await import("/src/core/export/exportFlow.ts");
    return [
      m.defaultPaper("en-US"),
      m.defaultPaper("pl-PL"),
      m.defaultPaper("en"),
      m.defaultPaper("en-GB-u-ca-gregory"),
      m.pdfFileName("/a/b/Notes.md"),
    ];
  });
  assert(JSON.stringify(got) === JSON.stringify(["letter", "a4", "a4", "a4", "Notes.pdf"]), `got ${got}`);
});

check("menu enabled once a document is open", async (page) => {
  await openDoc(page, "Notes.md");
  await page.waitForFunction(() =>
    window.__TAURI_INTERNALS__._calls.some((c) => c.command === "set_document_menu_enabled" && c.args.enabled),
  );
});

check("panel opens from menu with defaults", async (page) => {
  await openPanel(page);
  const defaults = async () => [
    await checked(page, "Orientation"),
    await checked(page, "Paper"),
    await panel(page).getByRole("switch", { name: "Page numbers" }).getAttribute("aria-checked"),
  ];
  let got = await defaults();
  assert(JSON.stringify(got) === JSON.stringify(["Portrait", "Letter", "true"]), `defaults: ${got}`);
  await panel(page).getByRole("radio", { name: "Landscape" }).click();
  await panel(page).getByRole("radio", { name: "A4" }).click();
  await panel(page).getByRole("switch", { name: "Page numbers" }).click();
  await page.keyboard.press("Escape");
  await panel(page).waitFor({ state: "detached" });
  await openPanel(page);
  got = await defaults();
  assert(JSON.stringify(got) === JSON.stringify(["Portrait", "Letter", "true"]), `after reopen: ${got}`);
  await page.keyboard.press("Escape");
});

check("export invokes command", async (page) => {
  await resetCalls(page);
  await exportWith(page, { landscape: true, numbers: false });
  await page.locator(".mdr-status", { hasText: "Exported Notes.pdf" }).waitFor();
  const [dialog] = await calls(page, "plugin:dialog|save");
  assert(dialog.args.options.defaultPath === `${FOLDER}/Notes.pdf`, `defaultPath ${dialog.args.options.defaultPath}`);
  const [exp] = await calls(page, "export_pdf");
  const { path, landscape, paper, pageNumbers } = exp.args;
  assert(
    JSON.stringify({ path, landscape, paper, pageNumbers }) ===
      JSON.stringify({ path: `${FOLDER}/Notes.pdf`, landscape: true, paper: "letter", pageNumbers: false }),
    `export_pdf args ${JSON.stringify(exp.args)}`,
  );
  assert(exp.seen.appearance === "light", `export ran in ${exp.seen.appearance} appearance`);
  assert(exp.seen.figures === 3 && exp.seen.pending === 0, `diagrams at export: ${JSON.stringify(exp.seen)}`);
});

check("cancel is silent", async (page) => {
  await page.locator(".mdr-status").waitFor({ state: "detached" });
  await setMode(page, "dark");
  await resetCalls(page);
  await page.evaluate(() => (window.__TAURI_INTERNALS__._savePath = null));
  await exportWith(page);
  await page.waitForFunction(() => window.__TAURI_INTERNALS__._calls.some((c) => c.command === "plugin:dialog|save"));
  await page.waitForTimeout(300);
  assert((await calls(page, "export_pdf")).length === 0, "export_pdf invoked after cancel");
  assert((await page.locator(".mdr-status").count()) === 0, "status shown after cancel");
  assert((await appearance(page)) === "dark", `appearance ${await appearance(page)}`);
  assert((await mainPanes(page)) === "reader", `preset panes ${await mainPanes(page)}`);
  await page.evaluate(() => (window.__TAURI_INTERNALS__._savePath = "/tmp/mdr-pdf-export/Notes.pdf"));
});

check("failure restores appearance and preset", async (page) => {
  await page.getByRole("button", { name: "Split View (⌘⌥E)" }).click();
  assert((await mainPanes(page)) === "editor,reader", `split panes ${await mainPanes(page)}`);
  await page.evaluate(() => (window.__TAURI_INTERNALS__._exportError = "boom"));
  await exportWith(page);
  await page.locator(".mdr-status[data-tone=error]", { hasText: "boom" }).waitFor();
  assert((await appearance(page)) === "dark", `appearance ${await appearance(page)}`);
  const mode = await page.evaluate(async () => (await import("/src/core/theme/appearance.ts")).appearanceMode());
  assert(mode === "dark", `mode ${mode}`);
  assert((await mainPanes(page)) === "editor,reader", `preset panes ${await mainPanes(page)}`);
  await page.evaluate(() => (window.__TAURI_INTERNALS__._exportError = null));
  await page.getByRole("button", { name: "Close Split View (⌘⌥E)" }).click();
});

check("export from edit preset switches to read and restores", async (page) => {
  await page.getByRole("button", { name: "Switch to Writing (⌘E)" }).click();
  assert((await mainPanes(page)) === "editor", `edit panes ${await mainPanes(page)}`);
  await resetCalls(page);
  await exportWith(page);
  await page.locator(".mdr-status", { hasText: "Exported Notes.pdf" }).waitFor();
  const [exp] = await calls(page, "export_pdf");
  assert(exp.seen.reader, "no .mdr-reader mounted while export_pdf ran");
  assert(exp.seen.figures === 3 && exp.seen.pending === 0, `diagrams at export: ${JSON.stringify(exp.seen)}`);
  assert((await mainPanes(page)) === "editor", `preset panes after ${await mainPanes(page)}`);
  await page.getByRole("button", { name: "Switch to Reading (⌘E)" }).click();
});

check("export from edit preset waits for highlighting and images", async (page) => {
  // Opened while editing, so the reader has never highlighted or loaded it.
  await page.getByRole("button", { name: "Switch to Writing (⌘E)" }).click();
  await page.locator(".mdr-explorer-row", { hasText: "Paper.md" }).click();
  await page.waitForFunction(() => document.querySelector(".mdr-editor")?.textContent?.includes("def paper_0"));
  await resetCalls(page);
  await exportWith(page);
  await page.locator(".mdr-status", { hasText: "Exported Paper.pdf" }).waitFor({ timeout: 15000 });
  const [exp] = await calls(page, "export_pdf");
  const { shiki, unhighlighted, images, imagesComplete } = exp.seen;
  assert(shiki === 40 && unhighlighted === 0, `code at export: ${JSON.stringify(exp.seen)}`);
  assert(images === 1 && imagesComplete, `images at export: ${JSON.stringify(exp.seen)}`);
  assert((await mainPanes(page)) === "editor", `preset panes after ${await mainPanes(page)}`);
  await page.getByRole("button", { name: "Switch to Reading (⌘E)" }).click();
});

check("a hung prepare times out and restores the screen", async (page) => {
  await setMode(page, "dark");
  const got = await page.evaluate(async () => {
    const reader = document.querySelector(".mdr-reader");
    // A highlighting pass that never finishes.
    reader.setAttribute("data-highlighting", "");
    const { withPaperView } = await import("/src/core/export/exportFlow.ts");
    let ran = false;
    let error = null;
    try {
      await withPaperView({}, async () => (ran = true), 300);
    } catch (err) {
      error = err.message;
    }
    reader.removeAttribute("data-highlighting");
    return {
      ran,
      error,
      appearance: document.documentElement.getAttribute("data-appearance"),
      eager: window.__mdrTest.eagerDiagrams(),
    };
  });
  assert(
    JSON.stringify(got) ===
      JSON.stringify({ ran: false, error: "Timed out preparing document for export", appearance: "dark", eager: false }),
    `after timeout: ${JSON.stringify(got)}`,
  );
});

// Print resolves only when the system panel closes: the paper view must hold
// until then, then come back.
async function printHeld(page) {
  await resetCalls(page);
  await page.evaluate(() => (window.__TAURI_INTERNALS__._hold.print_document = true));
  await page.evaluate(() => window.__emitMenu("print"));
  await page.waitForFunction(() => window.__TAURI_INTERNALS__._held.print_document !== undefined);
  const [print] = await calls(page, "print_document");
  await page.waitForTimeout(300);
  const during = await page.evaluate(() => ({
    reader: document.querySelector(".mdr-reader") !== null,
    appearance: document.documentElement.getAttribute("data-appearance"),
    eager: window.__mdrTest.eagerDiagrams(),
  }));
  assert(
    during.reader && during.appearance === "light" && during.eager,
    `paper view dropped while print pending: ${JSON.stringify(during)}`,
  );
  await page.evaluate(() => {
    window.__TAURI_INTERNALS__._hold.print_document = false;
    window.__release("print_document");
  });
  await page.waitForFunction(() => document.documentElement.getAttribute("data-appearance") === "dark");
  assert(!(await page.evaluate(() => window.__mdrTest.eagerDiagrams())), "eager still on after print");
  return print;
}

check("print", async (page) => {
  // Fresh diagrams (nothing cached) in dark mode: print must wait for all three.
  await openDoc(page, "Print.md");
  const print = await printHeld(page);
  assert(print.seen.appearance === "light", `print ran in ${print.seen.appearance}`);
  assert(print.seen.figures === 3 && print.seen.pending === 0, `diagrams at print: ${JSON.stringify(print.seen)}`);
});

check("print from edit preset", async (page) => {
  await page.getByRole("button", { name: "Switch to Writing (⌘E)" }).click();
  const print = await printHeld(page);
  assert(print.seen.reader, "no .mdr-reader mounted while print_document ran");
  assert((await mainPanes(page)) === "editor", `preset panes after ${await mainPanes(page)}`);
  await page.getByRole("button", { name: "Switch to Reading (⌘E)" }).click();
});

check("print during an export is ignored", async (page) => {
  await resetCalls(page);
  await page.evaluate(() => (window.__TAURI_INTERNALS__._hold.export_pdf = true));
  await exportWith(page);
  await page.waitForFunction(() => window.__TAURI_INTERNALS__._held.export_pdf !== undefined);
  await page.evaluate(() => window.__emitMenu("print"));
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    window.__TAURI_INTERNALS__._hold.export_pdf = false;
    window.__release("export_pdf");
  });
  await page.locator(".mdr-status", { hasText: "Exported Print.pdf" }).waitFor();
  assert((await calls(page, "print_document")).length === 0, "print_document invoked during export");
  assert((await calls(page, "plugin:dialog|save")).length === 1, "more than one save dialog");
  assert((await appearance(page)) === "dark", `appearance after ${await appearance(page)}`);
  await setMode(page, "auto");
});

async function main() {
  const vite = spawn(
    process.execPath,
    ["node_modules/vite/bin/vite.js", "--port", String(PORT), "--strictPort"],
    { cwd: process.cwd(), stdio: ["ignore", "inherit", "inherit"] },
  );
  const pageErrors = [];
  let failed = false;
  try {
    await waitForServer();
    const browser = await chromium.launch();
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1400, height: 900 } });
    await context.addInitScript(tauriStubInit, { folderPath: FOLDER, files: DOCS });
    await context.route(SLOW_IMAGE, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.fulfill({
        contentType: "image/svg+xml",
        headers: { "Cache-Control": "no-store" },
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
      });
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(BASE, { waitUntil: "networkidle" });
    await page.locator("button.mdr-primary-button", { hasText: "Open Folder…" }).click();
    await page.waitForFunction(() => window.__TAURI_INTERNALS__._handlers["menu-action"] !== undefined);

    for (const { name, fn } of CHECKS) {
      process.stdout.write(`- ${name} ... `);
      await fn(page);
      process.stdout.write("OK\n");
    }
    assert(pageErrors.length === 0, `page errors: ${pageErrors.join("; ")}`);
    await browser.close();
  } catch (error) {
    failed = true;
    process.stdout.write("FAIL\n");
    console.error(error);
  } finally {
    vite.kill();
  }
  process.exit(failed ? 1 : 0);
}

main();
