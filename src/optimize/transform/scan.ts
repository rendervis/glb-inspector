// The refusal scan. It reads ONLY the container and the JSON chunk (no library document is created), so refusing is
// guaranteed to happen before anything is rewritten.
import { readGlbJson, type Json } from './glbIO';
import { KNOWN_UNSUPPORTED_REASONS, SUPPORTED_EXTENSIONS, SUPPORTED_IMAGE_MIME_TYPES } from './supported';
import type { ScanResult, UnsupportedItem } from './types';

const MAX_LISTED = 20;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const supported = new Set(SUPPORTED_EXTENSIONS);
const reasonFor = (name: string) => KNOWN_UNSUPPORTED_REASONS[name] ?? 'This extension is not in the list the optimizer can preserve, and the library would silently drop it.';

export function scanGlb(input: Uint8Array): ScanResult {
  const read = readGlbJson(input);
  if (!read.ok) return { ok: false, error: { kind: 'invalid-glb', message: read.message } };
  const json = read.json;
  const items: UnsupportedItem[] = [];

  for (const [list, kind] of [['extensionsRequired', 'required-extension'], ['extensionsUsed', 'extension']] as const) {
    const names = json[list];
    if (Array.isArray(names)) names.forEach((name, i) => {
      if (typeof name === 'string' && !supported.has(name)) items.push({ kind, name, where: `/${list}/${i}`, reason: reasonFor(name) });
    });
  }

  // Any key under any "extensions" object, at any depth, even if it was never declared in extensionsUsed.
  const walk = (value: unknown, pointer: string, depth: number): void => {
    if (depth > 32 || items.length > 500) return;
    if (Array.isArray(value)) { value.forEach((v, i) => walk(v, `${pointer}/${i}`, depth + 1)); return; }
    if (!isRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'extensions' && isRecord(child)) {
        for (const name of Object.keys(child)) {
          if (!supported.has(name)) items.push({ kind: 'extension', name, where: `${pointer}/extensions`, reason: reasonFor(name) });
        }
      }
      walk(child, `${pointer}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, depth + 1);
    }
  };
  walk(json, '', 0);

  const images = json.images;
  if (Array.isArray(images)) images.forEach((raw, i) => {
    if (!isRecord(raw)) return;
    const mime = raw.mimeType;
    if (typeof mime === 'string' && !SUPPORTED_IMAGE_MIME_TYPES.includes(mime)) items.push({ kind: 'image-mime', name: mime, where: `/images/${i}/mimeType`, reason: 'Only PNG, JPEG and WebP images can be preserved.' });
    if (typeof raw.uri === 'string' && !raw.uri.startsWith('data:')) items.push({ kind: 'external-uri', name: raw.uri, where: `/images/${i}/uri`, reason: 'Images must be embedded in the file; a separate file would not be included in the copy.' });
  });
  const buffers = json.buffers;
  if (Array.isArray(buffers)) buffers.forEach((raw, i) => {
    if (isRecord(raw) && typeof raw.uri === 'string' && !raw.uri.startsWith('data:')) items.push({ kind: 'external-uri', name: raw.uri, where: `/buffers/${i}/uri`, reason: 'Buffers must be embedded in the file; a separate file would not be included in the copy.' });
  });

  if (items.length === 0) return { ok: true };
  // The same extension named in several places is listed once per place, but the message groups by name.
  const names = [...new Set(items.map((i) => i.name))];
  const shown = names.slice(0, MAX_LISTED).join(', ') + (names.length > MAX_LISTED ? ` and ${names.length - MAX_LISTED} more` : '');
  return {
    ok: false,
    error: {
      kind: 'unsupported-content',
      message: `This file contains content the optimizer cannot preserve (${shown}). Nothing was rewritten, so no data was lost. ${items[0]!.reason}`,
      items: items.slice(0, 200),
    },
  };
}