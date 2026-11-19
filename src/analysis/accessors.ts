// Reads glTF accessor data from the GLB's own buffers. Anything it cannot read safely (sparse accessors,
// compressed data, external buffers) is reported with a reason so the calling check becomes "not checked".
import { isEmbeddedDataUri } from '../externalRefs';

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const whole = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

export interface Buffers {
  chunks: Array<Uint8Array | null>;
}

function decodeBase64(payload: string): Uint8Array | null {
  try {
    const binary = atob(payload);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** Buffer 0 without a uri is the GLB BIN chunk; embedded data URIs are decoded; external buffers are never loaded. */
export function resolveBuffers(json: Json, bin: Uint8Array | null): Buffers {
  const chunks = list(json.buffers).map((raw, i) => {
    const uri = isRecord(raw) ? raw.uri : undefined;
    if (uri === undefined) return i === 0 ? bin : null;
    if (typeof uri === 'string' && isEmbeddedDataUri(uri)) return decodeBase64(uri.slice(uri.indexOf(';base64,') + 8));
    return null;
  });
  return { chunks };
}

export type ReadResult<T> = { ok: true; data: T; count: number; components: number } | { ok: false; reason: string };

const COMPONENT: Record<number, { size: number; max: number; signed: boolean; read: (v: DataView, o: number) => number }> = {
  5120: { size: 1, max: 127, signed: true, read: (v, o) => v.getInt8(o) },
  5121: { size: 1, max: 255, signed: false, read: (v, o) => v.getUint8(o) },
  5122: { size: 2, max: 32767, signed: true, read: (v, o) => v.getInt16(o, true) },
  5123: { size: 2, max: 65535, signed: false, read: (v, o) => v.getUint16(o, true) },
  5125: { size: 4, max: 4294967295, signed: false, read: (v, o) => v.getUint32(o, true) },
  5126: { size: 4, max: 1, signed: true, read: (v, o) => v.getFloat32(o, true) },
};
// MAT4 columns are 4 components, so every component type is naturally 4-byte aligned and there is no column padding:
// the element is 16 consecutive components (column-major), exactly like a VEC16. MAT2 and MAT3 can carry per-column
// padding for 1- and 2-byte components; they are not used by any core glTF property and are reported as unsupported.
const TYPE_COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

interface Located {
  count: number;
  components: number;
  componentType: number;
  normalized: boolean;
  bytes: Uint8Array | null;
  offset: number;
  stride: number;
}

function locate(json: Json, buffers: Buffers, accessorIndex: number): Located | string {
  const accessor = list(json.accessors)[accessorIndex];
  if (!isRecord(accessor)) return `accessor ${accessorIndex} does not exist`;
  if (accessor.sparse !== undefined) return 'sparse accessors are not analysed';
  const component = COMPONENT[accessor.componentType as number];
  const components = TYPE_COMPONENTS[accessor.type as string];
  const count = whole(accessor.count);
  if ((accessor.type === 'MAT2' || accessor.type === 'MAT3') && component) return `accessor ${accessorIndex} is a ${accessor.type} matrix, which this reader does not decode`;
  if (!component || !components || count === null) return `accessor ${accessorIndex} has an unsupported type`;
  const elementSize = component.size * components;
  const viewIndex = whole(accessor.bufferView);
  if (viewIndex === null) return `accessor ${accessorIndex} has no bufferView (its data is implicitly zero)`;
  const view = list(json.bufferViews)[viewIndex];
  if (!isRecord(view)) return `bufferView ${viewIndex} does not exist`;
  if (isRecord(view.extensions) && 'EXT_meshopt_compression' in view.extensions) return 'meshopt-compressed data is not analysed';
  const bufferIndex = whole(view.buffer);
  const bytes = bufferIndex === null ? null : (buffers.chunks[bufferIndex] ?? null);
  if (!bytes) return `buffer ${bufferIndex} is not embedded in the file`;
  const offset = (whole(view.byteOffset) ?? 0) + (whole(accessor.byteOffset) ?? 0);
  const stride = whole(view.byteStride) || elementSize;
  const needed = count === 0 ? 0 : offset + stride * (count - 1) + elementSize;
  if (needed > bytes.length) return `accessor ${accessorIndex} reads past the end of its buffer`;
  return { count, components, componentType: accessor.componentType as number, normalized: accessor.normalized === true, bytes, offset, stride };
}

export function readFloatAccessor(json: Json, buffers: Buffers, accessorIndex: number): ReadResult<Float32Array> {
  const found = locate(json, buffers, accessorIndex);
  if (typeof found === 'string') return { ok: false, reason: found };
  const { count, components, componentType, normalized, bytes, offset, stride } = found;
  const info = COMPONENT[componentType]!;
  const out = new Float32Array(count * components);
  const view = new DataView(bytes!.buffer, bytes!.byteOffset, bytes!.byteLength);
  for (let i = 0; i < count; i++) {
    for (let c = 0; c < components; c++) {
      const raw = info.read(view, offset + i * stride + c * info.size);
      out[i * components + c] = componentType === 5126 ? raw : normalized ? (info.signed ? Math.max(raw / info.max, -1) : raw / info.max) : raw;
    }
  }
  return { ok: true, data: out, count, components };
}

export function readIndexAccessor(json: Json, buffers: Buffers, accessorIndex: number): ReadResult<Uint32Array> {
  const found = locate(json, buffers, accessorIndex);
  if (typeof found === 'string') return { ok: false, reason: found };
  if (found.components !== 1 || ![5121, 5123, 5125].includes(found.componentType)) return { ok: false, reason: `accessor ${accessorIndex} is not a valid index accessor` };
  const { count, componentType, bytes, offset, stride } = found;
  const info = COMPONENT[componentType]!;
  const out = new Uint32Array(count);
  const view = new DataView(bytes!.buffer, bytes!.byteOffset, bytes!.byteLength);
  for (let i = 0; i < count; i++) out[i] = info.read(view, offset + i * stride);
  return { ok: true, data: out, count, components: 1 };
}

/** Element count straight from the JSON, available even when the data itself cannot be read. */
export function accessorCount(json: Json, accessorIndex: number | null | undefined): number | null {
  if (accessorIndex === null || accessorIndex === undefined) return null;
  const accessor = list(json.accessors)[accessorIndex];
  return isRecord(accessor) ? whole(accessor.count) : null;
}

/** POSITION min/max from the JSON, when both are present and finite. */
export function accessorBounds(json: Json, accessorIndex: number | undefined): { min: number[]; max: number[] } | null {
  if (accessorIndex === undefined) return null;
  const accessor = list(json.accessors)[accessorIndex];
  if (!isRecord(accessor)) return null;
  const ok = (v: unknown): v is number[] => Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === 'number' && Number.isFinite(x));
  return ok(accessor.min) && ok(accessor.max) ? { min: accessor.min, max: accessor.max } : null;
}
