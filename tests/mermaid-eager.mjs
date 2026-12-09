/* eslint-disable */
// Playwright harness for eager mermaid rendering + settle (export prerequisite).
// The PDF export flow needs every diagram of a long document rendered before
// printing, and a promise that tells it when the last one has landed.
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

const PORT = 5241;
const BASE = `http://localhost:${PORT}`;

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

/** Installs a Tauri bridge stub backed by an in-memory folder before app code runs. */
function tauriStubInit({ folderPath, files }) {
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
    _tree: Object.keys(files).map((name) => ({
      name,
      path: `${folderPath}/${name}`,
      kind: "file",
    })),
    _files: Object.fromEntries(
      Object.entries(files).map(([name, contents]) => [`${folderPath}/${name}`, contents]),
    ),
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
        case "read_text_file":
          return Promise.resolve(T._files[args.path] ?? "");
        case "write_text_file":
          T._files[args.path] = args.contents;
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

const fence = (body) => ["```mermaid", body, "```", ""].join("\n");
const filler = (tag) =>
  Array.from({ length: 300 }, (_, i) => `${tag} filler line ${i} lorem ipsum dolor sit amet.`).join("\n\n");

const longDoc = (tag) => {
  const lines = ["# Long", ""];
  for (let i = 0; i < 6; i++) {
    lines.push(fence(`flowchart TD\n  ${tag}${i}-->Z${tag}${i}`), "", filler(`${tag}${i}`), "");
  }
  return lines.join("\n");
};

const DOCS = {
  "long.md": longDoc("A"),
  // Fresh sources: cached renders are re-applied regardless of the viewport,
  // so the lazy check needs diagrams the service has never seen.
  "long2.md": longDoc("L"),
  "long3.md": longDoc("R"),
  "long4.md": longDoc("F"),
  "plain.md": ["# Plain", "", "No diagrams here."].join("\n"),
  "error.md": ["# Error", "", fence("flowchart TD\n  OK-->FINE"), "", fence("graph TD; A--")].join("\n"),
};

const READER = ".mdr-reader";

const openDoc = async (page, name) => {
  await page.locator(".mdr-explorer-row", { hasText: name }).click();
  await page.locator(READER).waitFor();
};

const counts = (page) =>
  page.evaluate(() => ({
    figures: document.querySelectorAll(".mdr-reader figure.mdr-mermaid svg").length,
    pending: document.querySelectorAll(".mdr-reader pre code.language-mermaid").length,
  }));

check("eager renders every diagram and settle waits for it", async (page) => {
  await page.locator("button.mdr-primary-button", { hasText: "Open Folder…" }).click();
  await openDoc(page, "long.md");
  await page.evaluate(async () => {
    window.__mdrTest.setEagerDiagrams(true);
    await window.__mdrTest.diagramsSettled();
  });
  const { figures, pending } = await counts(page);
  assert(figures === 6, `expected 6 rendered diagrams, got ${figures}`);
  assert(pending === 0, `expected no unrendered mermaid blocks, got ${pending}`);
});

// The export flow flips appearance and eager, then immediately awaits settle:
// React has not flushed its effects yet, so a zero in-flight count at that
// moment must not count as settled.
check("settle survives a flag flip in the same task", async (page) => {
  await openDoc(page, "long3.md");
  // Heavy CPU throttling: React's re-render and effect flush take far longer
  // than a few animation frames, so a settle that only waits for idle frames
  // resolves before any diagram has been queued. The handshake does not.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 20 });
  let ok;
  try {
    ok = await page.evaluate(async () => {
      window.__mdrTest.setEagerDiagrams(true);
      await window.__mdrTest.diagramsSettled();
      return {
        figures: document.querySelectorAll(".mdr-reader figure.mdr-mermaid svg").length,
        pending: document.querySelectorAll(".mdr-reader pre code.language-mermaid").length,
      };
    });
  } finally {
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    await cdp.detach();
  }
  assert(ok.figures === 6 && ok.pending === 0, `after flag flip: ${JSON.stringify(ok)}`);

  // Same race through the appearance switch the export does before printing.
  const dark = await page.evaluate(async () => {
    const theme = await import("/src/core/theme/appearance.ts");
    theme.setAppearanceMode("dark");
    await window.__mdrTest.diagramsSettled();
    return {
      figures: document.querySelectorAll(".mdr-reader figure.mdr-mermaid svg").length,
      pending: document.querySelectorAll(".mdr-reader pre code.language-mermaid").length,
    };
  });
  assert(dark.figures === 6 && dark.pending === 0, `after appearance flip: ${JSON.stringify(dark)}`);
  await page.evaluate(async () => {
    const theme = await import("/src/core/theme/appearance.ts");
    theme.setAppearanceMode("auto");
    await window.__mdrTest.diagramsSettled();
  });
});

// Pins the contract itself: settle must be a handshake with the readers, not a
// wait for N quiet animation frames. With `requestAnimationFrame` stubbed out
// (the browser does this for real whenever the window is occluded, hidden, or
// in a background space — exactly where a long export can end up), a
// frame-counting implementation never resolves at all.
check("settle does not depend on animation frames", async (page) => {
  await openDoc(page, "long4.md");
  const ok = await page.evaluate(async () => {
    const realRaf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = () => 0;
    try {
      window.__mdrTest.setEagerDiagrams(true);
      const settled = window.__mdrTest.diagramsSettled().then(() => "settled");
      const timeout = new Promise((r) => setTimeout(() => r("timeout"), 20000));
      const outcome = await Promise.race([settled, timeout]);
      return {
        outcome,
        figures: document.querySelectorAll(".mdr-reader figure.mdr-mermaid svg").length,
        pending: document.querySelectorAll(".mdr-reader pre code.language-mermaid").length,
      };
    } finally {
      window.requestAnimationFrame = realRaf;
    }
  });
  assert(ok.outcome === "settled", `diagramsSettled never resolved without frames: ${JSON.stringify(ok)}`);
  assert(ok.figures === 6 && ok.pending === 0, `settled too early: ${JSON.stringify(ok)}`);
  await page.evaluate(() => window.__mdrTest.setEagerDiagrams(false));
});

check("settles with zero diagrams", async (page) => {
  await openDoc(page, "plain.md");
  const ms = await page.evaluate(async () => {
    const t = performance.now();
    await window.__mdrTest.diagramsSettled();
    return performance.now() - t;
  });
  assert(ms < 200, `diagramsSettled took ${ms}ms with no diagrams`);
});

check("settles on error diagram", async (page) => {
  await openDoc(page, "error.md");
  await page.evaluate(() => window.__mdrTest.diagramsSettled());
  const captions = await page.locator(`${READER} .mdr-mermaid-error`).count();
  assert(captions === 1, `expected 1 error caption, got ${captions}`);
  const figures = await page.locator(`${READER} figure.mdr-mermaid svg`).count();
  assert(figures >= 1, `valid diagram next to the broken one did not render: ${figures}`);
});

check("setEagerDiagrams(false) restores lazy rendering", async (page) => {
  await page.evaluate(() => window.__mdrTest.setEagerDiagrams(false));
  await openDoc(page, "plain.md");
  await openDoc(page, "long2.md");
  await page.waitForFunction(
    () => document.querySelectorAll(".mdr-reader figure.mdr-mermaid svg").length >= 1,
    undefined,
    { timeout: 15000 },
  );
  await page.waitForTimeout(2000);
  const { figures } = await counts(page);
  assert(figures > 0 && figures < 6, `lazy mode rendered ${figures} of 6 diagrams (expected a few)`);
});

async function main() {
  const workspaceDir = await mkdtemp(join(tmpdir(), "mdr-test-"));
  const vite = startVite();
  const pageErrors = [];
  let failed = false;
  try {
    await waitForServer();
    const browser = await chromium.launch();
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    await context.addInitScript(tauriStubInit, { folderPath: workspaceDir, files: DOCS });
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
    process.stdout.write("FAIL\n");
    console.error(error);
  } finally {
    vite.kill();
    await rm(workspaceDir, { recursive: true, force: true });
  }
  process.exit(failed ? 1 : 0);
}

main();
