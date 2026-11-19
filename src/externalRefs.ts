// Detects buffer/image URIs that point outside the GLB. These are inspected from the JSON chunk
// BEFORE any glTF loader runs, so no request to them is ever made.
// Only a strictly valid base64 data: URI counts as embedded; everything else is reported.

export type ReferenceKind = 'buffer' | 'image';
export type ReferenceCategory =
  | 'http'
  | 'https'
  | 'protocol-relative'
  | 'relative-path'
  | 'other-scheme'
  | 'malformed-data-uri'
  | 'invalid';

export interface ExternalReference {
  kind: ReferenceKind;
  index: number;
  /** The URI as written in the file, shortened for display. */
  uri: string;
  category: ReferenceCategory;
}

const MAX_DISPLAY_LENGTH = 200;
const DATA_URI = /^data:(?:[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*)?(?:;[a-z0-9-]+=[^;,]*)*;base64,([A-Za-z0-9+/]*={0,2})$/i;

/** True only for a well-formed base64 data URI (the only embedded form glTF 2.0 allows). */
export function isEmbeddedDataUri(uri: string): boolean {
  const match = DATA_URI.exec(uri);
  return match !== null && match[1]!.length % 4 === 0;
}

export function classifyUri(uri: string): ReferenceCategory {
  if (uri.length === 0) return 'invalid';
  // Browsers ignore leading control characters/spaces when resolving, so classify the way they would.
  const trimmed = uri.replace(/^[\u0000-\u0020]+/, '');
  if (/^data:/i.test(trimmed)) return 'malformed-data-uri';
  if (/^[/\\]{2}/.test(trimmed)) return 'protocol-relative';
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed);
  if (scheme) {
    const name = scheme[1]!.toLowerCase();
    if (name === 'http') return 'http';
    if (name === 'https') return 'https';
    return 'other-scheme';
  }
  return 'relative-path';
}

function shorten(uri: string): string {
  return uri.length > MAX_DISPLAY_LENGTH ? `${uri.slice(0, MAX_DISPLAY_LENGTH)}… (${uri.length} characters)` : uri;
}

function collect(json: Record<string, unknown>, key: 'buffers' | 'images', kind: ReferenceKind, out: ExternalReference[]): void {
  const list = json[key];
  if (!Array.isArray(list)) return;
  list.forEach((entry: unknown, index) => {
    if (typeof entry !== 'object' || entry === null) return;
    const uri = (entry as Record<string, unknown>).uri;
    if (uri === undefined) return; // GLB BIN chunk or bufferView-backed image: embedded
    if (typeof uri !== 'string') {
      out.push({ kind, index, uri: `(not a string: ${typeof uri})`, category: 'invalid' });
      return;
    }
    if (isEmbeddedDataUri(uri)) return;
    out.push({ kind, index, uri: shorten(uri), category: classifyUri(uri) });
  });
}

export function findExternalReferences(json: Record<string, unknown>): ExternalReference[] {
  const refs: ExternalReference[] = [];
  collect(json, 'buffers', 'buffer', refs);
  collect(json, 'images', 'image', refs);
  return refs;
}

export function describeCategory(category: ReferenceCategory): string {
  switch (category) {
    case 'http': return 'HTTP URL';
    case 'https': return 'HTTPS URL';
    case 'protocol-relative': return 'protocol-relative URL';
    case 'relative-path': return 'relative file path';
    case 'other-scheme': return 'non-embedded URI scheme';
    case 'malformed-data-uri': return 'data URI that is not valid base64';
    case 'invalid': return 'invalid or empty URI';
  }
}
