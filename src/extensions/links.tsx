import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { JSX } from "react";
import { autocompletion } from "@codemirror/autocomplete";
import type { CompletionContext, CompletionResult, CompletionSource } from "@codemirror/autocomplete";
import type { ExtensionApi, ExtensionDescriptor } from "../core/extension";
import { serviceKey, usePaneHost } from "../core/extension";
import { useService, useStoreValue } from "../core/state/storeHooks";
import { storeSource } from "../core/state/store";
import type { StoreSource } from "../core/state/store";
import type { FileEntry } from "../core/workspace/types";
import { tabs } from "../core/tabs/tabStore";
import { BacklinksIcon } from "../core/ui/icons";
import { QuietButton } from "../core/ui/controls";
import type { MarkdownPayload, DocumentHeading, MdOutlineCache } from "./markdownContract";
import { slugify } from "./markdownContract";
import { outlineNavigationKey } from "./outline";
import type { OutlineNavigationService } from "./outline";
import { workspace } from "../core/workspace/workspace";
import { readTextFile, scanWorkspaceLinks } from "../core/workspace/bridge";

export interface BacklinkItem {
  readonly sourcePath: string;
  readonly sourceName: string;
  readonly target: string;
  readonly alias?: string | undefined;
  readonly line: number;
  readonly snippet: string;
}

export interface TargetCompletion {
  readonly label: string;
  readonly detail?: string | undefined;
}

export interface LinkIndexService {
  resolveTarget(target: string, fromPath?: string): string | null;
  getBacklinks(path: string): readonly BacklinkItem[];
  backlinksSource(path: string): StoreSource<readonly BacklinkItem[]>;
  getTargetCompletions(): readonly TargetCompletion[];
  indexFile(path: string, text: string): void;
  removeFile(path: string): void;
  retargetFile(from: string, to: string): void;
  reindexAll(): Promise<void>;
  reindexPaths(paths: readonly string[]): Promise<void>;
}

export const linkIndexKey = serviceKey<LinkIndexService>("mdr.links.index");

const EMPTY_BACKLINKS: readonly BacklinkItem[] = [];
const emptyBacklinksSource: StoreSource<readonly BacklinkItem[]> = storeSource(
  () => EMPTY_BACKLINKS,
  () => () => {},
);

// ---------------------------------------------------------------------------
// Wikilink AST Transformer (Task 2.1)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const WIKILINK_REGEX = /\[\[([^\]|\n]+?)(?:\|([^\]|\n]+?))?\]\]/g;

/**
 * Splits `Note#Heading` / `Note#L42` into the file part and its fragment.
 * The fragment addresses a place inside the document; everything that
 * resolves a target to a file works on the file part alone.
 */
export function splitTarget(target: string): { file: string; fragment: string } {
  const hash = target.indexOf("#");
  if (hash === -1) {
    return { file: target, fragment: "" };
  }
  return { file: target.slice(0, hash).trim(), fragment: target.slice(hash + 1).trim() };
}

/**
 * Where a link fragment points inside the target document: `#L42` is an
 * explicit line, anything else is a heading matched against the document's
 * outline by slug (the same slugs the reader stamps as element ids). Null
 * when there is no fragment or the heading does not exist — a bad anchor
 * still opens the document, at the top, rather than failing the click.
 */
export function resolveFragment(
  fragment: string,
  headings: readonly DocumentHeading[],
): { id: string; line: number } | null {
  if (fragment === "") {
    return null;
  }
  const explicitLine = /^L(\d+)$/i.exec(fragment);
  if (explicitLine?.[1] !== undefined) {
    return { id: "", line: Math.max(1, Number(explicitLine[1])) };
  }
  const slug = slugify(fragment);
  const heading =
    headings.find((candidate) => candidate.id === slug) ??
    headings.find((candidate) => candidate.title.toLowerCase() === fragment.toLowerCase());
  return heading === undefined ? null : { id: heading.id, line: heading.line };
}

/**
 * Opens a document and scrolls to the place its link fragment names. The tab
 * is opened first so the document is loaded and routed; the jump is then
 * published through the outline navigation service, which parks it until a
 * pane showing that document can perform it. An empty or unresolvable
 * fragment opens the document normally, at the top.
 */
export async function openAtFragment(
  path: string,
  fragment: string,
  outlineCache: MdOutlineCache | null,
  outlineNav: OutlineNavigationService | null,
): Promise<void> {
  await tabs.open(path);
  if (fragment === "" || outlineNav === null) {
    return;
  }
  const document = workspace.getDocument(path);
  const headings =
    document !== undefined && outlineCache !== null ? outlineCache.get(document) : [];
  const place = resolveFragment(fragment, headings);
  if (place !== null) {
    outlineNav.jumpToHeading(place.id, place.line, path);
  }
}

/** Opens a document and scrolls to one of its source lines. */
export async function openAtLine(
  path: string,
  line: number,
  outlineNav: OutlineNavigationService | null,
): Promise<void> {
  await tabs.open(path);
  outlineNav?.jumpToHeading(`line:${line}`, line, path);
}

function transformWikilinksInAst(node: unknown): void {
  if (!isRecord(node)) {
    return;
  }
  if (node.type === "code" || node.type === "inlineCode") {
    return;
  }
  if (Array.isArray(node.children)) {
    const nextChildren: unknown[] = [];
    for (const child of node.children) {
      if (isRecord(child) && child.type === "text" && typeof child.value === "string") {
        let lastIndex = 0;
        let match: RegExpExecArray | null;
        WIKILINK_REGEX.lastIndex = 0;
        while ((match = WIKILINK_REGEX.exec(child.value)) !== null) {
          if (match.index > lastIndex) {
            nextChildren.push({ type: "text", value: child.value.slice(lastIndex, match.index) });
          }
          const target = match[1]?.trim() ?? "";
          const alias = match[2]?.trim() || target;
          nextChildren.push({
            type: "wikiLink",
            data: {
              hName: "a",
              hProperties: {
                className: ["mdr-wikilink"],
                href: `#wikilink:${encodeURIComponent(target)}`,
                "data-wikilink-target": target,
                title: target,
              },
              hChildren: [{ type: "text", value: alias }],
            },
            children: [{ type: "text", value: alias }],
          });
          lastIndex = match.index + match[0].length;
        }
        if (lastIndex < child.value.length) {
          nextChildren.push({ type: "text", value: child.value.slice(lastIndex) });
        }
      } else {
        transformWikilinksInAst(child);
        nextChildren.push(child);
      }
    }
    node.children = nextChildren;
  }
}

// ---------------------------------------------------------------------------
// Link Parsing & In-Memory Index (Tasks 2.2 & 2.3)
// ---------------------------------------------------------------------------

export interface ParsedLink {
  readonly target: string;
  readonly alias?: string | undefined;
  readonly line: number;
  readonly snippet: string;
}

const EMPTY_PARSED_LINKS: readonly ParsedLink[] = [];
const FALLBACK_READ_CONCURRENCY = 16;

export function parseLinksFromText(text: string): readonly ParsedLink[] {
  if (!text.includes("[[")) {
    return EMPTY_PARSED_LINKS;
  }
  const links: ParsedLink[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] ?? "";
    if (!lineText.includes("[[")) {
      continue;
    }
    WIKILINK_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = WIKILINK_REGEX.exec(lineText)) !== null) {
      const target = match[1]?.trim() ?? "";
      if (target.length > 0) {
        const alias = match[2]?.trim();
        links.push({
          target,
          alias,
          line: i + 1,
          snippet: lineText.trim(),
        });
      }
    }
  }
  return links.length === 0 ? EMPTY_PARSED_LINKS : links;
}

function linksEqual(
  a: readonly ParsedLink[] | undefined,
  b: readonly ParsedLink[],
): boolean {
  const left = a ?? EMPTY_PARSED_LINKS;
  if (left.length !== b.length) {
    return false;
  }
  for (let i = 0; i < left.length; i++) {
    const x = left[i];
    const y = b[i];
    if (
      x === undefined ||
      y === undefined ||
      x.target !== y.target ||
      x.alias !== y.alias ||
      x.line !== y.line ||
      x.snippet !== y.snippet
    ) {
      return false;
    }
  }
  return true;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      const item = items[idx];
      if (item !== undefined) {
        await worker(item);
      }
    }
  });
  await Promise.all(workers);
}

function dirname(path: string): string {
  const clean = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  if (idx === -1) return "";
  if (idx === 0) return "/";
  return clean.slice(0, idx);
}

function normalizePath(path: string): string {
  const clean = path.replace(/\\/g, "/");
  const isAbsolute = clean.startsWith("/");
  const segments = clean.split("/");
  const resolved: string[] = [];
  for (const seg of segments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (resolved.length > 0 && resolved[resolved.length - 1] !== "..") {
        resolved.pop();
      } else if (!isAbsolute) {
        resolved.push("..");
      }
    } else {
      resolved.push(seg);
    }
  }
  const result = resolved.join("/");
  return isAbsolute ? `/${result}` : result;
}

function joinPath(base: string, rel: string): string {
  if (!base) return normalizePath(rel);
  return normalizePath(`${base}/${rel}`);
}

function fileNameOf(path: string): string {
  return path.split("/").pop() ?? path;
}

function stemOf(path: string): string {
  const name = fileNameOf(path);
  const dot = name.lastIndexOf(".");
  return dot === -1 ? name : name.slice(0, dot);
}

function collectTreeFiles(
  entries: readonly FileEntry[],
  mdFiles: string[],
  nameCounts: Map<string, number>,
): void {
  for (const entry of entries) {
    if (entry.kind === "file") {
      const name = fileNameOf(entry.path).toLowerCase();
      nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
      if (entry.path.endsWith(".md") || entry.path.endsWith(".markdown")) {
        mdFiles.push(entry.path);
      }
    } else if (entry.children !== undefined) {
      collectTreeFiles(entry.children, mdFiles, nameCounts);
    }
  }
}

function stripMdExtension(lowerPath: string): string {
  if (lowerPath.endsWith(".md")) {
    return lowerPath.slice(0, -3);
  }
  if (lowerPath.endsWith(".markdown")) {
    return lowerPath.slice(0, -9);
  }
  return lowerPath;
}

export class LinkIndexServiceImpl implements LinkIndexService {
  readonly #api: ExtensionApi;
  readonly #listeners = new Set<() => void>();
  // Map of sourcePath -> non-empty links parsed from that file. Files with
  // zero links are tracked in #indexedFiles so incremental rescans skip them
  // while backlink indexing only iterates files that actually contain links.
  readonly #fileLinks = new Map<string, readonly ParsedLink[]>();
  readonly #indexedFiles = new Set<string>();
  // Lazily built reverse backlinks map: targetPath -> incoming BacklinkItems.
  // Invalidated whenever links or workspace tree change; makes getBacklinks()
  // O(1) across file opens and tab switches.
  #backlinksByTarget: Map<string, readonly BacklinkItem[]> | null = null;
  // Derived workspace tree indices, recomputed once per tree identity change.
  #fileListTree: readonly FileEntry[] | null = null;
  #mdFiles: readonly string[] = [];
  #byCandidate = new Map<string, string>();
  #byStem = new Map<string, string[]>();
  #bySuffix = new Map<string, string>();
  #nameCounts = new Map<string, number>();
  // Cached target completions per (tree, root) so QuickOpen and autocomplete
  // never re-scan all markdown files on open or per keystroke.
  #targetCompletions: readonly TargetCompletion[] | null = null;
  #targetCompletionsRoot: string | null = null;
  #reindexGeneration = 0;

  constructor(api: ExtensionApi) {
    this.#api = api;
  }

  /** Syncs all tree-derived indices in a single pass when the tree identity changes. */
  #syncTreeIndex(): readonly string[] {
    const tree = this.#api.workspace.tree;
    if (tree !== this.#fileListTree) {
      this.#fileListTree = tree;
      const mdFiles: string[] = [];
      const nameCounts = new Map<string, number>();
      collectTreeFiles(tree, mdFiles, nameCounts);
      this.#mdFiles = mdFiles;
      this.#nameCounts = nameCounts;

      const byCandidate = new Map<string, string>();
      const byStem = new Map<string, string[]>();
      const bySuffix = new Map<string, string>();

      for (const file of mdFiles) {
        const norm = normalizePath(file).toLowerCase();
        const normNoExt = stripMdExtension(norm);
        // matchesCandidate accepts the path as written and with the markdown
        // extension stripped; first file wins.
        if (!byCandidate.has(norm)) {
          byCandidate.set(norm, file);
        }
        if (normNoExt !== norm && !byCandidate.has(normNoExt)) {
          byCandidate.set(normNoExt, file);
        }

        // Index path suffixes for O(1) slash-target fallback resolution.
        if (!bySuffix.has(norm)) {
          bySuffix.set(norm, file);
        }
        if (normNoExt !== norm && !bySuffix.has(normNoExt)) {
          bySuffix.set(normNoExt, file);
        }
        let slash = norm.indexOf("/");
        while (slash !== -1) {
          const suffix = norm.slice(slash + 1);
          if (suffix.length > 0) {
            if (!bySuffix.has(suffix)) {
              bySuffix.set(suffix, file);
            }
            const suffixNoExt = stripMdExtension(suffix);
            if (suffixNoExt !== suffix && !bySuffix.has(suffixNoExt)) {
              bySuffix.set(suffixNoExt, file);
            }
          }
          slash = norm.indexOf("/", slash + 1);
        }

        const stem = stemOf(file).toLowerCase();
        const bucket = byStem.get(stem);
        if (bucket === undefined) {
          byStem.set(stem, [file]);
        } else {
          bucket.push(file);
        }
      }

      this.#byCandidate = byCandidate;
      this.#byStem = byStem;
      this.#bySuffix = bySuffix;
      this.#targetCompletions = null;
      this.#backlinksByTarget = null;
    }
    return this.#mdFiles;
  }

  /** The file a candidate path names, or null. */
  #lookupCandidate(candidate: string): string | null {
    this.#syncTreeIndex();
    return this.#byCandidate.get(normalizePath(candidate).toLowerCase()) ?? null;
  }

  resolveTarget(target: string, fromPath?: string): string | null {
    // A `#fragment` addresses a place inside the file; resolution is about
    // which file, so it is dropped here and applied by the navigator.
    const normalizedTarget = splitTarget(target).file.trim().replace(/\\/g, "/");
    if (!normalizedTarget) return null;

    this.#syncTreeIndex();

    const hasSlash = normalizedTarget.includes("/");
    const sourceDir = fromPath ? dirname(fromPath) : undefined;

    // 1. Source directory relative
    if (sourceDir !== undefined) {
      if (!hasSlash) {
        // Bare target: check if sibling exists in source directory
        const sibling = this.#lookupCandidate(joinPath(sourceDir, normalizedTarget));
        if (sibling) {
          return sibling;
        }
      } else if (normalizedTarget.startsWith("./") || normalizedTarget.startsWith("../")) {
        // Explicit relative path with ./ or ../
        return this.#lookupCandidate(joinPath(sourceDir, normalizedTarget));
      }
    } else if (normalizedTarget.startsWith("./") || normalizedTarget.startsWith("../")) {
      return null;
    }

    // 2. Path with slashes (e.g. A/readme or sub/doc)
    if (hasSlash) {
      // 2a. Check relative to source directory (if sourceDir exists and target doesn't start with /)
      if (sourceDir !== undefined && !normalizedTarget.startsWith("/")) {
        const relMatch = this.#lookupCandidate(joinPath(sourceDir, normalizedTarget));
        if (relMatch) {
          return relMatch;
        }
      }

      // 2b. Check relative to workspace root
      const root = this.#api.workspace.root;
      const cleanTarget = normalizedTarget.startsWith("/") ? normalizedTarget.slice(1) : normalizedTarget;
      if (root) {
        const rootMatch = this.#lookupCandidate(joinPath(root, cleanTarget));
        if (rootMatch) {
          return rootMatch;
        }
      }

      // Fallback: O(1) lookup by workspace-relative suffix
      const targetLower = cleanTarget.toLowerCase();
      const suffixMatch = this.#bySuffix.get(targetLower);
      if (suffixMatch !== undefined) {
        return suffixMatch;
      }

      return null;
    }

    // 3. Unique global stem match (bare target without slashes)
    const matches = this.#byStem.get(stemOf(normalizedTarget).toLowerCase()) ?? [];
    if (matches.length === 1) {
      return matches[0] ?? null;
    }

    // 4. Ambiguous bare target (> 1 match) or not found (0 matches)
    return null;
  }

  #ensureBacklinksIndex(): Map<string, readonly BacklinkItem[]> {
    this.#syncTreeIndex();
    if (this.#backlinksByTarget !== null) {
      return this.#backlinksByTarget;
    }

    const nameCounts = this.#nameCounts;
    const root = this.#api.workspace.root;
    const rootNorm = root ? normalizePath(root) : "";
    const byTarget = new Map<string, BacklinkItem[]>();

    for (const [sourcePath, links] of this.#fileLinks) {
      if (links.length === 0) {
        continue;
      }
      const name = fileNameOf(sourcePath);
      const isDuplicate = (nameCounts.get(name.toLowerCase()) ?? 0) > 1;
      let sourceName = name;
      if (isDuplicate) {
        const normSource = normalizePath(sourcePath);
        const relative =
          rootNorm && normSource.startsWith(`${rootNorm}/`)
            ? normSource.slice(rootNorm.length + 1)
            : normSource;
        if (relative !== name) {
          sourceName = relative;
        }
      }

      for (const link of links) {
        const resolved = this.resolveTarget(link.target, sourcePath);
        if (resolved === null || resolved === sourcePath) {
          continue;
        }
        let bucket = byTarget.get(resolved);
        if (bucket === undefined) {
          bucket = [];
          byTarget.set(resolved, bucket);
        }
        bucket.push({
          sourcePath,
          sourceName,
          target: link.target,
          alias: link.alias,
          line: link.line,
          snippet: link.snippet,
        });
      }
    }

    this.#backlinksByTarget = byTarget;
    return byTarget;
  }

  getBacklinks(path: string): readonly BacklinkItem[] {
    return this.#ensureBacklinksIndex().get(path) ?? EMPTY_BACKLINKS;
  }

  backlinksSource(path: string): StoreSource<readonly BacklinkItem[]> {
    return storeSource(
      () => this.getBacklinks(path),
      (listener) => {
        const onUpdate = () => listener(this.getBacklinks(path));
        this.#listeners.add(onUpdate);
        return () => {
          this.#listeners.delete(onUpdate);
        };
      },
    );
  }

  getTargetCompletions(): readonly TargetCompletion[] {
    const mdFiles = this.#syncTreeIndex();
    const root = this.#api.workspace.root;
    if (this.#targetCompletions !== null && this.#targetCompletionsRoot === root) {
      return this.#targetCompletions;
    }
    const rootNorm = root ? normalizePath(root) : "";
    const completions = mdFiles.map((file) => {
      const stem = stemOf(file);
      const stemKey = stem.toLowerCase();
      const isDuplicate = (this.#byStem.get(stemKey)?.length ?? 0) > 1;
      const normFile = normalizePath(file);
      const relative =
        rootNorm && normFile.startsWith(`${rootNorm}/`)
          ? normFile.slice(rootNorm.length + 1)
          : normFile;
      const relWithoutExt = relative.endsWith(".md")
        ? relative.slice(0, -3)
        : relative.endsWith(".markdown")
          ? relative.slice(0, -9)
          : relative;

      const label = isDuplicate ? relWithoutExt : stem;
      return {
        label,
        detail: relative !== label ? relative : undefined,
      };
    });
    this.#targetCompletions = completions;
    this.#targetCompletionsRoot = root;
    return completions;
  }

  indexFile(path: string, text: string): void {
    const links = parseLinksFromText(text);
    this.#indexedFiles.add(path);
    const previous = this.#fileLinks.get(path);
    if (linksEqual(previous, links)) {
      return;
    }
    if (links.length === 0) {
      this.#fileLinks.delete(path);
    } else {
      this.#fileLinks.set(path, links);
    }
    this.#notify();
  }

  removeFile(path: string): void {
    this.#indexedFiles.delete(path);
    if (this.#fileLinks.delete(path)) {
      this.#notify();
    }
  }

  retargetFile(from: string, to: string): void {
    const wasIndexed = this.#indexedFiles.delete(from);
    if (wasIndexed) {
      this.#indexedFiles.add(to);
    }
    const existing = this.#fileLinks.get(from);
    if (existing !== undefined) {
      this.#fileLinks.delete(from);
      this.#fileLinks.set(to, existing);
      this.#notify();
    }
  }

  async reindexAll(): Promise<void> {
    const generation = ++this.#reindexGeneration;
    const mdFiles = this.#syncTreeIndex();
    const currentFiles = new Set(mdFiles);

    // Drop removed files from the link index.
    let changed = false;
    for (const path of this.#indexedFiles) {
      if (!currentFiles.has(path)) {
        this.#indexedFiles.delete(path);
      }
    }
    for (const path of this.#fileLinks.keys()) {
      if (!currentFiles.has(path)) {
        this.#fileLinks.delete(path);
        changed = true;
      }
    }

    // Incremental: only scan files not already indexed.
    const isInitialFullScan = this.#indexedFiles.size === 0;
    const missing = mdFiles.filter((path) => !this.#indexedFiles.has(path));

    if (missing.length > 0) {
      const scanned = await this.#scanFiles(
        missing,
        isInitialFullScan && missing.length === mdFiles.length,
      );
      if (generation !== this.#reindexGeneration) {
        return;
      }
      for (const path of missing) {
        this.#indexedFiles.add(path);
      }
      for (const [path, links] of scanned) {
        if (!currentFiles.has(path)) {
          continue;
        }
        // Keep in-memory dirty edits authoritative over disk scans.
        const openDoc = this.#api.workspace.getDocument(path);
        if (openDoc?.dirty) {
          continue;
        }
        if (!linksEqual(this.#fileLinks.get(path), links)) {
          if (links.length === 0) {
            this.#fileLinks.delete(path);
          } else {
            this.#fileLinks.set(path, links);
          }
          changed = true;
        }
      }
    }

    if (changed || this.#backlinksByTarget === null) {
      this.#notify();
    }
  }

  /** Re-reads externally modified files that are not already held open in memory. */
  async reindexPaths(paths: readonly string[]): Promise<void> {
    const mdPaths = paths.filter(
      (p) =>
        (p.endsWith(".md") || p.endsWith(".markdown")) &&
        this.#api.workspace.getDocument(p) === undefined,
    );
    if (mdPaths.length === 0) {
      return;
    }
    const scanned = await this.#scanFiles(mdPaths, false);
    let changed = false;
    for (const path of mdPaths) {
      this.#indexedFiles.add(path);
      const links = scanned.get(path) ?? EMPTY_PARSED_LINKS;
      if (!linksEqual(this.#fileLinks.get(path), links)) {
        if (links.length === 0) {
          this.#fileLinks.delete(path);
        } else {
          this.#fileLinks.set(path, links);
        }
        changed = true;
      }
    }
    if (changed) {
      this.#notify();
    }
  }

  /**
   * Scans markdown files for wikilinks using the parallel native Rust command,
   * falling back to bounded-concurrency `readTextFile` calls when running
   * against test stubs that do not implement `scan_workspace_links`.
   */
  async #scanFiles(
    paths: readonly string[],
    fullWorkspaceScan: boolean,
  ): Promise<Map<string, readonly ParsedLink[]>> {
    const result = new Map<string, readonly ParsedLink[]>();
    try {
      const nativeScanned = await scanWorkspaceLinks(
        fullWorkspaceScan ? undefined : paths,
      );
      for (const entry of nativeScanned) {
        result.set(entry.path, entry.links);
      }
      return result;
    } catch {
      // Fallback for stubbed IPC environments without scan_workspace_links.
    }
    await runWithConcurrency(paths, FALLBACK_READ_CONCURRENCY, async (path) => {
      try {
        const content = await readTextFile(path);
        const links = parseLinksFromText(content);
        if (links.length > 0) {
          result.set(path, links);
        }
      } catch {
        // Skip unreadable files
      }
    });
    return result;
  }

  #notify(): void {
    this.#backlinksByTarget = null;
    for (const listener of this.#listeners) {
      listener();
    }
  }
}

// ---------------------------------------------------------------------------
// CodeMirror 6 Completion Extension (Task 2.7)
// ---------------------------------------------------------------------------

export function createWikilinkCompletion(
  getLinkIndex: () => LinkIndexService | null,
  extraSources: readonly CompletionSource[] = [],
) {
  return autocompletion({
    override: [
      ...extraSources,
      (context: CompletionContext): CompletionResult | null => {
        const word = context.matchBefore(/\[\[([^\]]*)/);
        if (!word) {
          return null;
        }
        const query = word.text.slice(2).toLowerCase();
        const linkIndex = getLinkIndex();
        const completions = linkIndex?.getTargetCompletions() ?? [];
        const options = completions
          .filter((c) => c.label.toLowerCase().includes(query))
          .map((c) => {
            const option: { label: string; detail?: string; type: string; apply: string } = {
              label: c.label,
              type: "text",
              apply: `${c.label}]]`,
            };
            if (c.detail !== undefined) {
              option.detail = c.detail;
            }
            return option;
          });
        return {
          from: word.from + 2,
          options,
        };
      },
    ],
  });
}

// ---------------------------------------------------------------------------
// Backlinks Pane Component (Tasks 2.5 & 2.6)
// ---------------------------------------------------------------------------

function BacklinksPane(api: ExtensionApi) {
  return function BacklinksPane(): JSX.Element {
    // Sidebar-hosted panes are always routed `document: null` (App.tsx), so
    // this falls back to the router's active document; main-pane usage gets
    // the routed document directly.
    const routedDoc = usePaneHost().document;
    const activeDocFromRouter = useStoreValue(api.router.activeSource);
    const activeDoc = routedDoc ?? activeDocFromRouter;
    const linkIndex = useService(api.services, linkIndexKey);
    const outlineNav = useService(api.services, outlineNavigationKey);

    const backlinks = useStoreValue(
      useMemo(() => {
        if (!linkIndex || !activeDoc) {
          return emptyBacklinksSource;
        }
        return linkIndex.backlinksSource(activeDoc.path);
      }, [linkIndex, activeDoc]),
    );

    const handleJump = useCallback(
      (item: BacklinkItem) => {
        openAtLine(item.sourcePath, item.line, outlineNav).catch((err: unknown) => {
          console.error("failed to open backlink source", item.sourcePath, err);
        });
      },
      [outlineNav],
    );

    if (!activeDoc) {
      return <div className="mdr-empty">No document open.</div>;
    }

    return (
      <nav className="mdr-backlinks" aria-label="Incoming Links">
        <div className="mdr-backlinks-header">
          <span className="mdr-backlinks-header-title">Backlinks</span>
          <span className="mdr-backlinks-count">{backlinks.length}</span>
        </div>
        <div className="mdr-backlinks-body">
          {backlinks.length === 0 ? (
            <div className="mdr-empty">No incoming links found.</div>
          ) : (
            <ul className="mdr-backlinks-list">
              {backlinks.map((item, index) => (
                <li key={`${item.sourcePath}-${item.line}-${index}`} className="mdr-backlinks-item">
                  <button
                    type="button"
                    className="mdr-backlinks-link"
                    onClick={() => handleJump(item)}
                  >
                    <div className="mdr-backlinks-item-header">
                      <span className="mdr-backlinks-source-name">{item.sourceName}</span>
                      <span className="mdr-backlinks-line">line {item.line}</span>
                    </div>
                    <div className="mdr-backlinks-snippet">{item.snippet}</div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </nav>
    );
  };
}

function BacklinksToolbarControl(api: ExtensionApi) {
  return function BacklinksToolbarControl(): JSX.Element | null {
    const [open, setOpen] = useState(false);
    const activeDoc = useStoreValue(api.router.activeSource);
    const linkIndex = useService(api.services, linkIndexKey);
    const outlineNav = useService(api.services, outlineNavigationKey);
    const wrapperRef = useRef<HTMLDivElement | null>(null);

    const backlinks = useStoreValue(
      useMemo(() => {
        if (!linkIndex || !activeDoc) {
          return emptyBacklinksSource;
        }
        return linkIndex.backlinksSource(activeDoc.path);
      }, [linkIndex, activeDoc]),
    );

    const handleToggle = useCallback(() => {
      setOpen((prev) => !prev);
    }, []);

    const handleJump = useCallback(
      (item: BacklinkItem) => {
        openAtLine(item.sourcePath, item.line, outlineNav).catch((err: unknown) => {
          console.error("failed to open backlink source", item.sourcePath, err);
        });
        setOpen(false);
      },
      [outlineNav],
    );

    useEffect(() => {
      if (!open) return;
      function handlePointerDown(event: PointerEvent) {
        const element = wrapperRef.current;
        if (
          element !== null &&
          event.target instanceof Node &&
          !element.contains(event.target)
        ) {
          setOpen(false);
        }
      }
      function handleKeyDown(event: KeyboardEvent) {
        if (event.key === "Escape") {
          setOpen(false);
        }
      }
      document.addEventListener("pointerdown", handlePointerDown);
      document.addEventListener("keydown", handleKeyDown);
      return () => {
        document.removeEventListener("pointerdown", handlePointerDown);
        document.removeEventListener("keydown", handleKeyDown);
      };
    }, [open]);

    if (!activeDoc) {
      return null;
    }

    return (
      <div ref={wrapperRef} className="mdr-backlinks-toolbar-wrapper">
        <QuietButton
          onClick={handleToggle}
          title={`Backlinks (${backlinks.length})`}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
            <BacklinksIcon />
            {backlinks.length > 0 && (
              <span className="mdr-toolbar-badge">{backlinks.length}</span>
            )}
          </span>
        </QuietButton>
        {open && (
          <div className="mdr-backlinks-popover" role="dialog" aria-label="Backlinks">
            <div className="mdr-backlinks-popover-title">
              Incoming Links ({backlinks.length})
            </div>
            <div className="mdr-backlinks-popover-content">
              {backlinks.length === 0 ? (
                <div className="mdr-empty">No incoming links found.</div>
              ) : (
                <ul className="mdr-backlinks-list">
                  {backlinks.map((item, index) => (
                    <li key={`${item.sourcePath}-${item.line}-${index}`} className="mdr-backlinks-item">
                      <button
                        type="button"
                        className="mdr-backlinks-link"
                        onClick={() => handleJump(item)}
                      >
                        <div className="mdr-backlinks-item-header">
                          <span className="mdr-backlinks-source-name">{item.sourceName}</span>
                          <span className="mdr-backlinks-line">line {item.line}</span>
                        </div>
                        <div className="mdr-backlinks-snippet">{item.snippet}</div>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </div>
    );
  };
}

// ---------------------------------------------------------------------------
// Extension Activation
// ---------------------------------------------------------------------------

function activate(api: ExtensionApi): void {
  const linkIndex = new LinkIndexServiceImpl(api);
  api.services.register(linkIndexKey, linkIndex);

  // Markdown AST transformer for wikilinks (Priority 2: runs right after GFM)
  api.transformers.attach("markdown", {
    id: "@mdr/wikilinks",
    priority: 2,
    transform(payload: MarkdownPayload): void {
      transformWikilinksInAst(payload.ast);
    },
  });

  // Register Backlinks pane
  api.panes.register({
    id: "backlinks",
    documentTypes: ["markdown"],
    component: BacklinksPane(api),
  });

  // Register toolbar button
  api.ui.register({
    id: "backlinks-toggle",
    slot: "toolbar",
    component: BacklinksToolbarControl(api),
  });

  // Wire workspace tree and document events to keep index updated
  api.workspace.onTreeChanged(() => {
    linkIndex.reindexAll().catch((err: unknown) => {
      console.error("failed to reindex workspace links", err);
    });
  });

  api.workspace.onPathsModified((paths) => {
    linkIndex.reindexPaths(paths).catch((err: unknown) => {
      console.error("failed to reindex modified paths", err);
    });
  });

  api.workspace.onDocumentOpened((doc) => {
    linkIndex.indexFile(doc.path, doc.text);
    doc.subscribe(() => {
      linkIndex.indexFile(doc.path, doc.text);
    });
  });

  api.workspace.onDocumentsRetargeted((moves) => {
    for (const move of moves) {
      linkIndex.retargetFile(move.from, move.to);
    }
  });

  api.workspace.onDocumentDeleted((doc) => {
    linkIndex.removeFile(doc.path);
  });
}

export const linksExtension: ExtensionDescriptor = {
  manifest: {
    id: "@mdr/links",
    displayName: "Bidirectional Links",
    version: "0.1.0",
  },
  load: () => Promise.resolve({ activate }),
};
