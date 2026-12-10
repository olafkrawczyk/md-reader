/* eslint-disable */
// Print stylesheet test: with print media emulated and the dark appearance
// active, only the reader pane is visible and it renders as paper (white page,
// dark text, unclipped, page-break hints, reading font carried over).
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

const PORT = 5240;
const BASE = `http://localhost:${PORT}`;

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

function startVite() {
  return spawn(
    process.execPath,
    ["node_modules/vite/bin/vite.js", "--port", String(PORT), "--strictPort"],
    { cwd: process.cwd(), stdio: ["ignore", "inherit", "inherit"] },
  );
}

function tauriStubInit({ folderPath, files }) {
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    registerListener() {
      return { id: 0 };
    },
    unregisterListener() {},
  };
  const tree = files.map((f) => ({ name: f.name, path: `${folderPath}/${f.name}`, kind: "file" }));
  const fileMap = {};
  for (const f of files) {
    fileMap[`${folderPath}/${f.name}`] = f.contents;
  }
  window.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: "main" },
      currentWebview: { label: "main" },
    },
    _nextCallbackId: 0,
    _callbacks: {},
    _folder: folderPath,
    _tree: tree,
    _files: fileMap,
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

const DOC = [
  "# Printable Document",
  "",
  "A paragraph of body text for the print check.",
  "",
  "```javascript",
  "const greeting = \"hello\"; // comment",
  "console.log(greeting);",
  `const long = "${"x".repeat(400)}";`,
  "```",
  "",
  "| Column A | Column B |",
  "| --- | --- |",
  "| one | two |",
  `| ${"wide".repeat(150)} | ${"cell".repeat(150)} |`,
  "",
  "```mermaid",
  "flowchart LR",
  `  ${Array.from({ length: 40 }, (_, i) => `N${i}`).join("-->")}`,
  "```",
  "",
  // A 3000px-wide image: wider than any printed page box.
  `![wide](data:image/svg+xml;utf8,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="3000" height="200"><rect width="3000" height="200" fill="#ccc"/></svg>',
  )})`,
  "",
  Array.from({ length: 60 }, (_, i) => `Filler paragraph ${i + 1} to overflow the viewport.`).join(
    "\n\n",
  ),
  "",
].join("\n");

function displayOf(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    return el === null ? null : getComputedStyle(el).display;
  }, selector);
}

function luminance(color) {
  const [r, g, b] = color
    .match(/\d+(\.\d+)?/g)
    .slice(0, 3)
    .map((v) => {
      const c = Number(v) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

check("chrome is hidden in print media", async (page) => {
  for (const selector of [
    ".mdr-toolbar",
    '.mdr-pane[data-pane-id="sidebar"]',
    ".mdr-sidebar-region",
    ".mdr-tabstrip",
  ]) {
    const display = await displayOf(page, selector);
    assert(display !== null, `expected ${selector} to exist in the DOM`);
    assert(display === "none", `expected ${selector} display none in print, got ${display}`);
  }
  const readerDisplay = await displayOf(page, '.mdr-pane[data-pane-id="reader"]');
  assert(readerDisplay !== "none", "expected the reader pane to stay visible in print");
});

check("reader is paper: white background, dark text", async (page) => {
  const style = await page.evaluate(() => {
    const el = document.querySelector(".mdr-reader");
    const computed = getComputedStyle(el);
    return { background: computed.backgroundColor, color: computed.color };
  });
  assert(
    style.background === "rgb(255, 255, 255)",
    `expected reader background rgb(255, 255, 255), got ${style.background}`,
  );
  const lum = luminance(style.color);
  assert(lum < 0.3, `expected reader text luminance < 0.3, got ${lum} (${style.color})`);
});

check("reader pane is not clipped or scrolling", async (page) => {
  const pane = await page.evaluate(() => {
    const el = document.querySelector('.mdr-pane[data-pane-id="reader"]');
    const computed = getComputedStyle(el);
    return {
      overflow: computed.overflow,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    };
  });
  assert(pane.overflow === "visible", `expected pane overflow visible, got ${pane.overflow}`);
  assert(
    pane.scrollHeight === pane.clientHeight,
    `expected pane height not clipped, got scrollHeight ${pane.scrollHeight} vs clientHeight ${pane.clientHeight}`,
  );
});

check("code, tables and figures avoid page breaks", async (page) => {
  const breaks = await page.evaluate(() => {
    const figure = document.createElement("figure");
    document.querySelector(".mdr-reader").append(figure);
    const read = (sel) => {
      const el = document.querySelector(`.mdr-reader ${sel}`);
      return el === null ? null : getComputedStyle(el).breakInside;
    };
    const result = { pre: read("pre"), table: read("table"), figure: read("figure") };
    figure.remove();
    return result;
  });
  for (const [tag, value] of Object.entries(breaks)) {
    assert(value !== null, `expected a ${tag} in the printed document`);
    assert(value === "avoid", `expected ${tag} break-inside avoid, got ${value}`);
  }
});

check("long code lines and wide tables wrap inside the page", async (page) => {
  const got = await page.evaluate(() => {
    const reader = document.querySelector(".mdr-reader");
    const pre = reader.querySelector("pre.shiki");
    const table = reader.querySelector("table");
    return {
      pre: getComputedStyle(pre).whiteSpace,
      code: getComputedStyle(pre.querySelector("code")).whiteSpace,
      preOverflow: pre.scrollWidth - pre.clientWidth,
      tableWidth: table.getBoundingClientRect().width,
      reader: reader.clientWidth,
    };
  });
  assert(got.pre === "pre-wrap", `expected pre white-space pre-wrap, got ${got.pre}`);
  assert(got.code === "pre-wrap", `expected pre code white-space pre-wrap, got ${got.code}`);
  assert(got.preOverflow <= 0, `expected no horizontal overflow in pre, got ${got.preOverflow}px`);
  assert(got.tableWidth <= got.reader, `expected table width <= ${got.reader}, got ${got.tableWidth}`);
});

check("code tokens use the light shiki colours", async (page) => {
  const color = await page.evaluate(() => {
    const span = document.querySelector(".mdr-reader .shiki span[style]");
    return span === null ? null : getComputedStyle(span).color;
  });
  assert(color !== null, "expected a highlighted shiki token in the printed document");
  const lum = luminance(color);
  assert(lum < 0.6, `expected light-theme (dark) token colour, got ${color} (luminance ${lum})`);
});

check("focus-mode dimming is dropped, including the state classes", async (page) => {
  await page.evaluate(() => {
    const reader = document.querySelector(".mdr-reader");
    reader.setAttribute("data-focus-mode", "true");
    const units = [...reader.querySelectorAll("[data-focus-unit]")].slice(0, 3);
    units[1].classList.add("is-ancestor");
    units[2].classList.add("is-focused");
  });
  // The screen rules transition opacity over 180ms; read the settled value.
  await page.waitForTimeout(400);
  const opacities = await page.evaluate(() => {
    const reader = document.querySelector(".mdr-reader");
    const units = [...reader.querySelectorAll("[data-focus-unit]")].slice(0, 3);
    const result = {
      plain: getComputedStyle(units[0]).opacity,
      "is-ancestor": getComputedStyle(units[1]).opacity,
      "is-focused": getComputedStyle(units[2]).opacity,
    };
    units[1].classList.remove("is-ancestor");
    units[2].classList.remove("is-focused");
    reader.removeAttribute("data-focus-mode");
    return result;
  });
  for (const [variant, opacity] of Object.entries(opacities)) {
    assert(
      opacity === "1",
      `expected focus unit (${variant}) opacity 1 in print, got ${opacity}`,
    );
  }
});

check("wide diagrams and images fit the printed measure", async (page) => {
  const widths = await page.evaluate(() => {
    const reader = document.querySelector(".mdr-reader");
    const svg = document.querySelector(".mdr-reader .mdr-mermaid svg");
    const img = document.querySelector(".mdr-reader img");
    return {
      reader: reader.clientWidth,
      svg: svg === null ? null : svg.getBoundingClientRect().width,
      img: img === null ? null : img.getBoundingClientRect().width,
    };
  });
  for (const key of ["svg", "img"]) {
    assert(widths[key] !== null, `expected a printed ${key} in the document`);
    assert(
      widths[key] <= widths.reader,
      `expected ${key} width <= reader width ${widths.reader}, got ${widths[key]}`,
    );
  }
});

check("dark-only fills do not leak into print", async (page) => {
  const fills = await page.evaluate(() =>
    ["--mdr-fill-hover", "--mdr-fill-active", "--mdr-fill-selected", "--mdr-focus-ring"].map(
      (name) => [name, getComputedStyle(document.documentElement).getPropertyValue(name).trim()],
    ),
  );
  for (const [name, value] of fills) {
    assert(
      !value.includes("255, 255, 255") && !value.includes("108, 178, 255"),
      `expected ${name} to use the light value in print, got ${value}`,
    );
  }
});

check("screen media still uses the dark shiki colours in dark appearance", async (page) => {
  const tokenColor = () =>
    page.evaluate(() => {
      const span = document.querySelector(".mdr-reader .shiki span[style]");
      return span === null ? null : getComputedStyle(span).color;
    });
  const printColor = await tokenColor();
  await page.emulateMedia({ media: "screen" });
  const screenColor = await tokenColor();
  await page.emulateMedia({ media: "print" });
  assert(
    screenColor !== printColor,
    `expected dark appearance on screen to differ from the printed light token, both ${screenColor}`,
  );
  assert(
    luminance(screenColor) > luminance(printColor),
    `expected the screen (dark-theme) token to be lighter, got ${screenColor} vs ${printColor}`,
  );
});

check("reading font carries over from screen media", async (page) => {
  const fontOf = () =>
    page.evaluate(() => getComputedStyle(document.querySelector(".mdr-reader")).fontFamily);
  const printFont = await fontOf();
  await page.emulateMedia({ media: "screen" });
  const screenFont = await fontOf();
  await page.emulateMedia({ media: "print" });
  assert(
    printFont === screenFont,
    `expected print font-family to equal screen's, got "${printFont}" vs "${screenFont}"`,
  );
});

async function main() {
  const workspaceDir = await mkdtemp(join(tmpdir(), "mdr-print-"));
  const files = [{ name: "doc.md", contents: DOC }];

  const vite = startVite();
  const pageErrors = [];
  let failed = false;
  try {
    await waitForServer();
    const browser = await chromium.launch();
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    await context.addInitScript(tauriStubInit, { folderPath: workspaceDir, files });
    const page = await context.newPage();
    page.on("pageerror", (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(BASE, { waitUntil: "networkidle" });
    await page.locator(".mdr-welcome").waitFor();
    await page.locator("button.mdr-primary-button", { hasText: "Open Folder…" }).click();
    await page.locator(".mdr-explorer-row", { hasText: "doc.md" }).click();
    await page.locator(".mdr-reader").waitFor();
    await page.locator(".mdr-reader .shiki").waitFor();
    await page.locator(".mdr-reader .mdr-mermaid svg").waitFor({ timeout: 15000 });
    await page.locator(".mdr-reader img").waitFor();
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-appearance", "dark");
    });
    await page.emulateMedia({ media: "print" });

    for (const { name, fn } of CHECKS) {
      process.stdout.write(`- ${name} ... `);
      await fn(page);
      process.stdout.write("OK\n");
    }
    assert(pageErrors.length === 0, `page errors: ${pageErrors.join("; ")}`);

    await browser.close();
  } catch (error) {
    failed = true;
    process.stderr.write(`\nFAILED: ${error.message}\n${error.stack}\n`);
    process.exitCode = 1;
  } finally {
    vite.kill("SIGTERM");
    await rm(workspaceDir, { recursive: true, force: true });
  }
  if (!failed) {
    process.stdout.write("\nprint-css: all checks passed\n");
  }
  process.exit(failed ? 1 : 0);
}

main();
