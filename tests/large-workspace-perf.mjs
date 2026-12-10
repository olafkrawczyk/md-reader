/* eslint-disable */
// Playwright stress & performance test for large workspaces (5,000 markdown files):
// - Opening a 5,000-file workspace uses a single scan_workspace_links IPC call
//   with zero read_text_file storm.
// - Sidebar virtualizes visible rows so only ~40-80 DOM rows are mounted.
// - Preview-opening files sequentially does not re-read/activate unrelated tabs.
// - Backlinks, sidebar filter, and Quick Open remain fast and accurate.
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

const PORT = 5211;
const BASE = `http://localhost:${PORT}`;
const FILE_COUNT = 5000;

const CHECKS = [];
function check(name, fn) {
  CHECKS.push({ name, fn });
}
function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

async function waitForServer() {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const response = await fetch(BASE);
      if (response.ok) return;
    } catch {
      // server not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("vite dev server did not start");
}

function startVite() {
  return spawn(
    process.execPath,
    ["node_modules/vite/bin/vite.js", "--port", String(PORT), "--strictPort"],
    { cwd: process.cwd(), stdio: ["ignore", "inherit", "inherit"] },
  );
}

function tauriStubInit({ folderPath, fileCount }) {
  // Generate 5,000 markdown files: 4,000 at root (to test immediate
  // virtualization on directory open) and 1,000 inside nested folders.
  const tree = [];
  const files = Object.create(null);
  const scannedLinks = [];

  const nestedFolder = {
    name: "notes",
    path: `${folderPath}/notes`,
    kind: "folder",
    children: [],
  };
  tree.push(nestedFolder);

  for (let i = 0; i < fileCount; i++) {
    const padded = String(i).padStart(4, "0");
    const name = `doc-${padded}.md`;
    const inNested = i >= 4000;
    const path = inNested
      ? `${folderPath}/notes/${name}`
      : `${folderPath}/${name}`;
    const entry = { name, path, kind: "file" };
    if (inNested) {
      nestedFolder.children.push(entry);
    } else {
      tree.push(entry);
    }

    if (i === 1 || i === 2 || i === 4500) {
      files[path] = `# Document ${padded}\n\nReferences [[doc-0000]] for overview.\n`;
      scannedLinks.push({
        path,
        links: [
          {
            target: "doc-0000",
            line: 3,
            snippet: "References [[doc-0000]] for overview.",
          },
        ],
      });
    } else {
      files[path] = `# Document ${padded}\n\nBody paragraph for document ${padded}.\n`;
    }
  }

  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    registerListener() {
      return { id: 0 };
    },
    unregisterListener() {},
  };
  window.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: "main" },
      currentWebview: { label: "main" },
    },
    _nextCallbackId: 0,
    _callbacks: {},
    _folder: folderPath,
    _tree: tree,
    _files: files,
    _scannedLinks: scannedLinks,
    _readCalls: [],
    _scanCalls: 0,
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
          return Promise.resolve(T._folder);
        case "activate_workspace":
          return Promise.resolve(null);
        case "read_dir_tree":
          return Promise.resolve(T._tree);
        case "scan_workspace_links":
          T._scanCalls += 1;
          return Promise.resolve(T._scannedLinks);
        case "read_text_file":
          T._readCalls.push(args.path);
          return Promise.resolve(T._files[args.path] ?? "");
        case "write_text_file":
          T._files[args.path] = args.contents;
          return Promise.resolve(null);
        case "set_workspace_menu_enabled":
        case "set_document_menu_enabled":
        case "set_ignored_directories":
          return Promise.resolve(null);
        case "recent_folders":
          return Promise.resolve([]);
        case "take_pending_cli_open":
          return Promise.resolve(null);
        case "plugin:event|listen":
        case "plugin:event|unlisten":
          return Promise.resolve(0);
        default:
          return Promise.reject(new Error(`unexpected command: ${command}`));
      }
    },
  };
}

check("opens 5,000-file workspace with virtualized sidebar and zero read_text_file storm", async (page) => {
  const start = Date.now();
  await page.locator("button.mdr-primary-button", { hasText: "Open Folder…" }).click();
  await page.locator(".mdr-explorer-row", { hasText: "doc-0000.md" }).waitFor();
  const elapsed = Date.now() - start;

  // Give link reindex microtasks a chance to settle.
  await page.waitForTimeout(150);

  const stats = await page.evaluate(() => ({
    domRows: document.querySelectorAll(".mdr-explorer-row").length,
    readCalls: window.__TAURI_INTERNALS__._readCalls.length,
    scanCalls: window.__TAURI_INTERNALS__._scanCalls,
  }));

  assert(
    stats.domRows < 120,
    `expected virtualized sidebar (< 120 DOM rows for 4,001 visible items), got ${stats.domRows}`,
  );
  assert(
    stats.scanCalls === 1,
    `expected 1 scan_workspace_links IPC call, got ${stats.scanCalls}`,
  );
  assert(
    stats.readCalls === 0,
    `expected 0 read_text_file calls during folder open, got ${stats.readCalls}`,
  );
  assert(
    elapsed < 3000,
    `opening 5,000-file folder took too long: ${elapsed}ms`,
  );
});

check("opening and preview-switching files stays fast and computes backlinks accurately", async (page) => {
  // Open doc-0000.md permanently (double-click), then preview doc-0001.md and doc-0002.md.
  await page.locator(".mdr-explorer-row", { hasText: "doc-0000.md" }).dblclick();
  await page.locator(".mdr-reader h1", { hasText: "Document 0000" }).waitFor();

  // Check backlinks on doc-0000.md (referenced by doc-0001, doc-0002, notes/doc-4500).
  await page.locator(".mdr-backlinks-toolbar-wrapper .mdr-quiet-button").click();
  await page.locator(".mdr-backlinks-popover").waitFor();
  const backlinkCount = await page.locator(".mdr-backlinks-item").count();
  assert(backlinkCount === 3, `expected 3 backlinks for doc-0000.md, got ${backlinkCount}`);
  await page.keyboard.press("Escape");

  const startSwitch = Date.now();
  await page.locator(".mdr-explorer-row", { hasText: "doc-0001.md" }).click();
  await page.locator(".mdr-reader h1", { hasText: "Document 0001" }).waitFor();
  await page.locator(".mdr-explorer-row", { hasText: "doc-0002.md" }).click();
  await page.locator(".mdr-reader h1", { hasText: "Document 0002" }).waitFor();
  const switchMs = Date.now() - startSwitch;

  const readCount = await page.evaluate(() => window.__TAURI_INTERNALS__._readCalls.length);
  assert(readCount === 3, `expected exactly 3 read_text_file calls, got ${readCount}`);
  assert(switchMs < 1500, `preview switching took too long: ${switchMs}ms`);
});

check("sidebar filter stays virtualized on broad match and narrows to deep nested file", async (page) => {
  const input = page.locator(".mdr-explorer-search");
  await input.fill("doc-");
  await page.waitForTimeout(150);

  const broadDomRows = await page.locator(".mdr-explorer-row").count();
  assert(
    broadDomRows < 120,
    `expected virtualized filtered tree (< 120 DOM rows for 5,000 matches), got ${broadDomRows}`,
  );

  await input.fill("doc-4500");
  await page.locator(".mdr-explorer-row", { hasText: "doc-4500.md" }).waitFor();
  await input.fill("");
});

check("Quick Open filters 5,000 files quickly and opens target file", async (page) => {
  const start = Date.now();
  await page.keyboard.press("Meta+p");
  const input = page.locator(".mdr-quickopen-input");
  await input.waitFor({ state: "visible" });
  await input.fill("doc-4500");
  await page.locator(".mdr-quickopen-item", { hasText: "doc-4500" }).waitFor();
  await page.keyboard.press("Enter");
  await page.locator(".mdr-reader h1", { hasText: "Document 4500" }).waitFor();
  const elapsed = Date.now() - start;
  assert(elapsed < 2000, `Quick Open across 5,000 files took too long: ${elapsed}ms`);
});

async function main() {
  const workspaceDir = await mkdtemp(join(tmpdir(), "mdr-perf-test-"));
  const vite = startVite();
  const pageErrors = [];
  let failed = false;
  try {
    await waitForServer();
    const browser = await chromium.launch();
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    await context.addInitScript(tauriStubInit, {
      folderPath: workspaceDir,
      fileCount: FILE_COUNT,
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(BASE, { waitUntil: "networkidle" });
    await page.locator(".mdr-welcome").waitFor();

    for (const { name, fn } of CHECKS) {
      process.stdout.write(`- ${name} ... `);
      await fn(page);
      process.stdout.write("OK\n");
    }
    assert(pageErrors.length === 0, `page errors: ${pageErrors.join("; ")}`);

    await browser.close();
  } catch (error) {
    failed = true;
    process.stderr.write(`\nFAILED: ${error.message}\n`);
    process.exitCode = 1;
  } finally {
    vite.kill("SIGTERM");
    await rm(workspaceDir, { recursive: true, force: true });
  }
  if (!failed) {
    process.stdout.write(`\nAll ${CHECKS.length} checks passed.\n`);
  }
  process.exit(failed ? 1 : 0);
}

main();
