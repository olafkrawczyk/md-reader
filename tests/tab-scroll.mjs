/* eslint-disable */
// Playwright harness for per-tab view positions: drives the real UI against a
// stubbed Tauri IPC and asserts every tab returns to its own scroll offset
// (reader) and scroll, cursor and undo history (editor). Each check runs in a
// fresh page so positions cannot leak between checks.
import { spawn } from "node:child_process";
import { chromium } from "playwright";

const PORT = 5243;
const BASE = `http://localhost:${PORT}`;
const DIR = "/workspace";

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

/** Installs a Tauri bridge stub backed by an in-memory folder before app code runs. */
function tauriStubInit({ dir, files }) {
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    registerListener: () => ({ id: 0 }),
    unregisterListener() {},
  };
  const T = (window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    _next: 0,
    _callbacks: {},
    _listeners: {},
    _files: Object.fromEntries(Object.entries(files).map(([n, t]) => [`${dir}/${n}`, t])),
    transformCallback(callback) {
      const id = T._next++;
      T._callbacks[id] = callback;
      return id;
    },
    emitFsEvent(payload) {
      for (const handler of T._listeners["workspace-fs-changed"] ?? []) {
        handler({ event: "workspace-fs-changed", id: 0, payload });
      }
    },
    invoke(command, args) {
      switch (command) {
        case "plugin:dialog|open":
          return Promise.resolve(dir);
        case "activate_workspace":
          return Promise.resolve(null);
        case "read_dir_tree":
          return Promise.resolve(
            Object.keys(files).map((name) => ({ name, path: `${dir}/${name}`, kind: "file" })),
          );
        case "read_text_file":
          return Promise.resolve(T._files[args.path] ?? "");
        case "write_text_file":
          T._files[args.path] = args.contents;
          return Promise.resolve(null);
        case "plugin:event|listen":
          (T._listeners[args.event] ??= []).push(T._callbacks[args.handler]);
          return Promise.resolve(0);
        case "plugin:event|unlisten":
          return Promise.resolve(0);
        default:
          return Promise.reject(new Error(`unexpected command: ${command}`));
      }
    },
  });
}

// Uneven lengths so wrapped line heights differ: estimates must not pass.
function longDoc(name, eol = "\n") {
  const out = [];
  for (let i = 1; i <= 200; i++) {
    if (name === "a" && i === 190) out.push("## Target", "");
    out.push(`${name} paragraph ${i} ${"lorem ipsum dolor ".repeat((i * 7) % 23)}end`, "");
  }
  return out.join(eol);
}

const FILES = {
  "a.md": longDoc("a"),
  "b.md": longDoc("b"),
  "c.md": longDoc("c"),
  "crlf.md": longDoc("crlf", "\r\n"),
  "heading.md": "Go to [[a#Target]] now\n",
  "short.md": "just one line\n",
};

const frames = (page) =>
  page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
  );

const tab = (page, name) =>
  page.locator(".mdr-tab").filter({ has: page.getByText(name, { exact: true }) });

async function waitActive(page, name) {
  const needle = FILES[name].split(/\s/).slice(0, 2).join(" ").replace(/\[\[.*/, "");
  await page.waitForFunction((text) => {
    const pane = document.querySelector(".mdr-reader") ?? document.querySelector(".mdr-editor");
    // The editor virtualizes, so only the document's own word is checked there.
    return pane?.textContent.includes(pane.matches(".mdr-reader") ? text : text.split(" ")[0]);
  }, needle);
  await frames(page);
}

async function open(page, name) {
  await page.locator(".mdr-explorer-row", { hasText: name }).dblclick();
  await tab(page, name).waitFor();
  await waitActive(page, name);
}

async function go(page, name) {
  await tab(page, name).click();
  await waitActive(page, name);
}

async function close(page, name) {
  await tab(page, name).locator(".mdr-tab-close").click();
  await tab(page, name).waitFor({ state: "detached" });
  await frames(page);
}

const READER_PANE = '.mdr-pane[data-pane-id="reader"]';
const paneTop = (page) => page.locator(READER_PANE).evaluate((el) => el.scrollTop);
async function setPaneTop(page, top) {
  await page.locator(READER_PANE).evaluate((el, value) => {
    el.scrollTop = value;
  }, top);
  await frames(page);
}
async function expectTop(page, want, label) {
  const got = await paneTop(page);
  assert(got === want, `${label}: expected scrollTop ${want}, got ${got}`);
}

// ---- reader ----

check("reader keeps exact offset across tabs", async (page) => {
  const tops = { "a.md": 1200, "b.md": 300, "c.md": 2500 };
  for (const [name, top] of Object.entries(tops)) {
    await open(page, name);
    await setPaneTop(page, top);
  }
  for (const name of ["a.md", "b.md", "c.md", "a.md", "c.md", "b.md", "a.md"]) {
    await go(page, name);
    await expectTop(page, tops[name], name);
  }
});

check("new file starts at top", async (page) => {
  await open(page, "a.md");
  await setPaneTop(page, 1200);
  await open(page, "b.md");
  await expectTop(page, 0, "b.md");
});

check("short document does not clobber", async (page) => {
  await open(page, "a.md");
  await setPaneTop(page, 1200);
  await open(page, "short.md");
  await go(page, "a.md");
  await expectTop(page, 1200, "a.md");
});

check("closed tab forgets", async (page) => {
  await open(page, "b.md");
  await open(page, "a.md");
  await setPaneTop(page, 1200);
  await close(page, "a.md");
  await open(page, "a.md");
  await expectTop(page, 0, "a.md");
});

/** Leaves a.md active, saved at 1200 but still too short to reach it. */
async function returnToUnfinishedA(page) {
  await open(page, "a.md");
  await setPaneTop(page, 1200);
  await open(page, "b.md");
  await setPaneTop(page, 300);
  await page.evaluate(() => {
    const style = document.createElement("style");
    style.id = "unfinished";
    style.textContent = ".mdr-reader > p:nth-of-type(n+4) { display: none; }";
    document.head.append(style);
  });
  await go(page, "a.md");
  assert((await paneTop(page)) < 1200, "setup: page should still be too short");
}
async function finishLoading(page) {
  await page.evaluate(() => document.getElementById("unfinished").remove());
  await frames(page);
  await frames(page);
}

check("late growth keeps offset", async (page) => {
  await returnToUnfinishedA(page);
  await finishLoading(page);
  await expectTop(page, 1200, "a.md after growth");
});

check("user scroll wins over late growth", async (page) => {
  await returnToUnfinishedA(page);
  await page.locator(READER_PANE).hover();
  await page.mouse.wheel(0, -50);
  await frames(page);
  await finishLoading(page);
  assert((await paneTop(page)) < 1200, "page snapped back after the user scrolled");
});

check("double-clicking a tab still restores after late growth", async (page) => {
  await returnToUnfinishedA(page);
  await tab(page, "a.md").dblclick();
  await frames(page);
  await finishLoading(page);
  await expectTop(page, 1200, "a.md after double-click and growth");
});

check("open find bar does not move a restored tab", async (page) => {
  await open(page, "a.md");
  await open(page, "b.md");
  await page.keyboard.press("Meta+f");
  await page.keyboard.type("paragraph 150");
  await page.waitForFunction(
    (selector) => document.querySelector(selector).scrollTop > 0,
    READER_PANE,
  );
  await setPaneTop(page, 300);
  await go(page, "a.md");
  await expectTop(page, 0, "a.md");
  await go(page, "b.md");
  await expectTop(page, 300, "b.md");
});

check("jump beats saved offset", async (page) => {
  await open(page, "a.md");
  await setPaneTop(page, 1200);
  await open(page, "heading.md");
  await page.locator(".mdr-reader a").click();
  await waitActive(page, "a.md");
  await page.waitForFunction((selector) => {
    const pane = document.querySelector(selector).getBoundingClientRect();
    const target = document.querySelector(".mdr-reader h2").getBoundingClientRect();
    return target.top >= pane.top - 1 && target.top < pane.bottom;
  }, READER_PANE, { timeout: 5000 });
});

// ---- editor ----

const fileText = (page, name) =>
  page.evaluate((path) => window.__TAURI_INTERNALS__._files[path], `${DIR}/${name}`);

async function toggleEdit(page) {
  await page.keyboard.press("Meta+e");
  await frames(page);
}

/** First line whose top is inside the editor viewport, with its offset. */
const topLine = (page) =>
  page.evaluate(() => {
    const top = document.querySelector(".cm-scroller").getBoundingClientRect().top;
    for (const line of document.querySelectorAll(".cm-line")) {
      const offset = line.getBoundingClientRect().top - top;
      if (offset >= 0 && line.textContent !== "") return { text: line.textContent, offset };
    }
    return null;
  });

function assertSameLine(got, want, label) {
  assert(
    got !== null && got.text === want.text && Math.abs(got.offset - want.offset) <= 1,
    `${label}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`,
  );
}

/** Scrolls the virtualized editor until the paragraph exists, then centers it. */
async function editorScrollTo(page, name, paragraph) {
  const text = `${name} paragraph ${paragraph} `;
  for (let i = 0; i < 200; i++) {
    const found = await page.evaluate((needle) => {
      const line = [...document.querySelectorAll(".cm-line")].find((l) =>
        l.textContent.startsWith(needle),
      );
      if (line) line.scrollIntoView({ block: "center" });
      else document.querySelector(".cm-scroller").scrollTop += 500;
      return line !== undefined;
    }, text);
    await frames(page);
    if (found) return page.locator(".cm-line", { hasText: text });
  }
  throw new Error(`never reached ${text}`);
}

/** Puts the cursor right after "<name> par" in the given paragraph. */
async function placeCursor(page, name, paragraph) {
  const line = await editorScrollTo(page, name, paragraph);
  await line.click({ position: { x: 4, y: 8 } });
  await page.keyboard.press("Home");
  for (let i = 0; i < name.length + 4; i++) await page.keyboard.press("ArrowRight");
  await frames(page);
}

/** Saves through the app and returns what reached the stubbed disk. */
async function savedText(page, name, marker) {
  await page.waitForFunction(
    ({ path, marker }) => window.__TAURI_INTERNALS__._files[path].includes(marker),
    { path: `${DIR}/${name}`, marker },
  );
  return fileText(page, name);
}

async function editTabs(page) {
  await open(page, "a.md");
  await open(page, "b.md");
  await open(page, "c.md");
  await go(page, "a.md");
  await toggleEdit(page);
  await page.locator(".cm-content").waitFor();
}

check("editor keeps scroll and cursor", async (page) => {
  await editTabs(page);
  await placeCursor(page, "a", 100);
  const before = await topLine(page);
  await go(page, "b.md");
  await editorScrollTo(page, "b", 40);
  await go(page, "c.md");
  await go(page, "a.md");
  assertSameLine(await topLine(page), before, "after switching");
  await page.keyboard.type("MARK");
  await frames(page);
  assertSameLine(await topLine(page), before, "after typing");
  const text = await savedText(page, "a.md", "MARK");
  assert(text.includes("a parMARKagraph 100 "), "typing did not land at the old cursor");
});

check("undo survives a switch", async (page) => {
  await editTabs(page);
  await placeCursor(page, "a", 100);
  await page.keyboard.type("XYZ");
  await savedText(page, "a.md", "XYZ");
  await go(page, "b.md");
  await go(page, "a.md");
  await page.keyboard.press("Meta+z");
  await page.waitForFunction(
    (path) => !window.__TAURI_INTERNALS__._files[path].includes("XYZ"),
    `${DIR}/a.md`,
  );
  assert((await fileText(page, "a.md")) === FILES["a.md"], "undo did not restore the text");
});

check("editor position survives reading mode", async (page) => {
  await editTabs(page);
  await placeCursor(page, "a", 100);
  const before = await topLine(page);
  await toggleEdit(page);
  await page.locator(".mdr-reader").waitFor();
  await toggleEdit(page);
  await page.locator(".cm-content").waitFor();
  assertSameLine(await topLine(page), before, "after reading mode");
  await page.keyboard.type("Q");
  const text = await savedText(page, "a.md", "Q");
  assert(
    text === FILES["a.md"].replace("a paragraph 100 ", "a parQagraph 100 "),
    "typing after reading mode did not insert exactly one character at the cursor",
  );
});

check("background change keeps cursor", async (page) => {
  await editTabs(page);
  await placeCursor(page, "a", 100);
  const before = await topLine(page);
  await go(page, "b.md");
  await page.evaluate((path) => {
    const T = window.__TAURI_INTERNALS__;
    T._files[path] = `prepended line\n${T._files[path]}`;
    T.emitFsEvent({ changed: [], modified: [path] });
  }, `${DIR}/a.md`);
  await page.waitForTimeout(500);
  await go(page, "a.md");
  assertSameLine(await topLine(page), before, "after background change");
  await page.keyboard.type("MARK");
  const text = await savedText(page, "a.md", "MARK");
  assert(text.includes("a parMARKagraph 100 "), "cursor lost its text");
  await page.keyboard.press("Meta+z");
  await page.keyboard.press("Meta+z");
  await page.waitForFunction(
    (path) => !window.__TAURI_INTERNALS__._files[path].includes("MARK"),
    `${DIR}/a.md`,
  );
  assert(
    (await fileText(page, "a.md")).startsWith("prepended line\n"),
    "undo reverted the background change",
  );
});

check("scattered background changes keep cursor and undo in place", async (page) => {
  await editTabs(page);
  await placeCursor(page, "a", 100);
  await page.keyboard.press("Delete");
  await savedText(page, "a.md", "a pargraph 100 ");
  const before = await topLine(page);
  await go(page, "b.md");
  await page.evaluate((path) => {
    const T = window.__TAURI_INTERNALS__;
    T._files[path] = T._files[path]
      .replace("a paragraph 2 ", "a changed paragraph 2 ")
      .replace("a paragraph 190 ", "a changed paragraph 190 ");
    T.emitFsEvent({ changed: [], modified: [path] });
  }, `${DIR}/a.md`);
  await page.waitForTimeout(500);
  await go(page, "a.md");
  assertSameLine(await topLine(page), before, "after scattered changes");
  await page.keyboard.press("Meta+z");
  const text = await savedText(page, "a.md", "a paragraph 100 ");
  const want = FILES["a.md"]
    .replace("a paragraph 2 ", "a changed paragraph 2 ")
    .replace("a paragraph 190 ", "a changed paragraph 190 ");
  assert(text === want, "undo misplaced text or reverted a background change");
});

check("CRLF file stays clean", async (page) => {
  await open(page, "crlf.md");
  await open(page, "b.md");
  await go(page, "crlf.md");
  await toggleEdit(page);
  await editorScrollTo(page, "crlf", 100);
  const before = await topLine(page);
  await go(page, "b.md");
  await go(page, "crlf.md");
  assertSameLine(await topLine(page), before, "crlf.md");
  assert((await page.locator(".mdr-tab-dirty").count()) === 0, "switching dirtied the file");
  assert((await fileText(page, "crlf.md")) === FILES["crlf.md"], "switching rewrote the file");
});

check("closed tab forgets editor position", async (page) => {
  await editTabs(page);
  await placeCursor(page, "a", 100);
  await close(page, "a.md");
  await open(page, "a.md");
  const top = await page.locator(".cm-scroller").evaluate((el) => el.scrollTop);
  assert(top === 0, `reopened editor scrollTop ${top}`);
});

check("split view restores both", async (page) => {
  await open(page, "a.md");
  await open(page, "b.md");
  await go(page, "a.md");
  await page.keyboard.press("Alt+Meta+e");
  await page.locator(".cm-content").waitFor();
  await editorScrollTo(page, "a", 60);
  await setPaneTop(page, 700);
  const before = await topLine(page);
  await go(page, "b.md");
  await go(page, "a.md");
  assertSameLine(await topLine(page), before, "split editor");
  await expectTop(page, 700, "split reader");
});

async function main() {
  const vite = spawn(
    process.execPath,
    ["node_modules/vite/bin/vite.js", "--port", String(PORT), "--strictPort"],
    { cwd: process.cwd(), stdio: ["ignore", "ignore", "inherit"] },
  );
  let failures = 0;
  let browser;
  try {
    await waitForServer();
    browser = await chromium.launch();
    const queue = CHECKS.map((entry, index) => ({ ...entry, index }));
    const results = [];
    const runCheck = async ({ name, fn, index }) => {
      const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
      await context.addInitScript(tauriStubInit, { dir: DIR, files: FILES });
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      const pageErrors = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      try {
        await page.goto(BASE, { waitUntil: "networkidle" });
        await page.locator("button.mdr-primary-button", { hasText: "Open Folder…" }).click();
        await page.locator(".mdr-explorer-row", { hasText: "a.md" }).waitFor();
        await fn(page);
        assert(pageErrors.length === 0, `page errors: ${pageErrors.join("; ")}`);
        results[index] = `- ${name} ... OK`;
      } catch (error) {
        failures++;
        results[index] = `- ${name} ... FAILED: ${error.message}`;
      }
      await context.close();
    };
    // Contexts are isolated, so checks run three at a time.
    await Promise.all(
      Array.from({ length: 3 }, async () => {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
          await runCheck(next);
        }
      }),
    );
    console.log(results.join("\n"));
  } finally {
    await browser?.close();
    vite.kill("SIGTERM");
  }
  console.log(failures === 0 ? `All ${CHECKS.length} checks passed.` : `${failures} of ${CHECKS.length} checks failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
