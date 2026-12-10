/**
 * Maps workspace files to document types. Extensions claim types (e.g. by
 * file extension); a file no extension claims opens as plain text.
 */
export interface DocumentType {
  readonly id: string;
  readonly mimeType: string;
}

export interface DocumentTypeClaim {
  readonly type: DocumentType;
  readonly extensions: ReadonlySet<string>;
}

export const PLAIN_TEXT_TYPE: DocumentType = {
  id: "text",
  mimeType: "text/plain",
};

const PLAIN_TEXT_EXTENSIONS: ReadonlySet<string> = new Set(["txt", "text"]);

export class DocumentTypeRegistry {
  readonly #claims: DocumentTypeClaim[] = [];
  readonly #byExtension = new Map<string, DocumentTypeClaim>();
  readonly #displayableExtensions = new Set<string>(PLAIN_TEXT_EXTENSIONS);

  /**
   * Claims a document type. `extensions` are file extensions without a
   * leading dot (e.g. `["md", "markdown"]`), matched case-insensitively.
   */
  register(type: DocumentType, extensions: readonly string[]): void {
    const normalized = extensions.map((ext) => ext.toLowerCase());
    const claim: DocumentTypeClaim = {
      type,
      extensions: new Set(normalized),
    };
    this.#claims.push(claim);
    for (const ext of normalized) {
      if (!this.#byExtension.has(ext)) {
        this.#byExtension.set(ext, claim);
      }
      this.#displayableExtensions.add(ext);
    }
  }

  /** The claim matching the path's extension, if any. */
  claimForPath(path: string): DocumentTypeClaim | null {
    const dot = path.lastIndexOf(".");
    if (dot === -1) {
      return null;
    }
    const ext = path.slice(dot + 1).toLowerCase();
    return this.#byExtension.get(ext) ?? null;
  }

  /**
   * Extensions the explorer displays: claimed document-type extensions plus
   * plain text (which opens without a claim). The single definition shared
   * by the display filter and name normalization.
   */
  isDisplayableExtension(ext: string): boolean {
    return this.#displayableExtensions.has(ext.toLowerCase());
  }

  typeForPath(path: string): DocumentType {
    return this.claimForPath(path)?.type ?? PLAIN_TEXT_TYPE;
  }
}
