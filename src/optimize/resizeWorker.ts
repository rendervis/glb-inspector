// Worker: resizes images with the browser's canvas for decoding and encoding only. The arithmetic is resampleRgba.
import '../analysis/lockdownWorker'; // first import: disables the worker's own network primitives
import type { ImageMime, ResizeReply, ResizeRequest } from './protocol';
import { resizeImage, type DecodedPixels, type PixelCodec } from './resizeCore';
import { TOLERANCE } from './resizeTolerances';

interface WorkerScope {
  onmessage: ((event: MessageEvent<ResizeRequest>) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}
const scope = self as unknown as WorkerScope;
const reply = (message: ResizeReply, transfer?: Transferable[]) => scope.postMessage(message, transfer);

/** Decode WITHOUT premultiplying or colour-space conversion, so normal and packed maps keep their values. */
const canvasCodec: PixelCodec = {
  async decode(bytes: Uint8Array, mimeType: ImageMime): Promise<DecodedPixels> {
    const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: mimeType }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    try {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('A 2D canvas is not available in this worker.');
      ctx.drawImage(bitmap, 0, 0);
      const data = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
      return { width: bitmap.width, height: bitmap.height, rgba: data.data };
    } finally {
      bitmap.close(); // always: a bitmap holds decoded pixels outside the JS heap
    }
  },
  async encode(rgba: Uint8ClampedArray, width: number, height: number, mimeType: ImageMime): Promise<Uint8Array> {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('A 2D canvas is not available in this worker.');
    ctx.putImageData(new ImageData(rgba as unknown as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0);
    const blob = await canvas.convertToBlob(mimeType === 'image/jpeg' ? { type: mimeType, quality: TOLERANCE.jpegQuality } : { type: mimeType });
    return new Uint8Array(await blob.arrayBuffer());
  },
};

/** One-time self-test: can this browser decode and encode through canvas in a worker, exactly, for opaque PNG? */
async function probe(): Promise<ResizeReply> {
  if (typeof OffscreenCanvas === 'undefined') return { type: 'probe-result', ok: false, reason: 'OffscreenCanvas is not available in workers in this browser.' };
  if (typeof createImageBitmap !== 'function') return { type: 'probe-result', ok: false, reason: 'createImageBitmap is not available in workers in this browser.' };
  try {
    const pixels = Uint8ClampedArray.of(10, 20, 30, 255, 200, 100, 50, 255, 0, 255, 128, 255, 77, 66, 55, 255);
    const png = await canvasCodec.encode(pixels, 2, 2, 'image/png');
    const back = await canvasCodec.decode(png, 'image/png');
    if (back.width !== 2 || back.height !== 2 || back.rgba.some((v, i) => v !== pixels[i])) return { type: 'probe-result', ok: false, reason: 'The canvas did not return the same pixels it was given.' };
    return { type: 'probe-result', ok: true };
  } catch (error) {
    return { type: 'probe-result', ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

scope.onmessage = async (event) => {
  const m = event.data;
  if (m.type === 'probe') { reply(await probe()); return; }
  if (m.type !== 'resize') return;
  try {
    const outcome = await resizeImage(
      canvasCodec,
      { bytes: new Uint8Array(m.bytes), mimeType: m.mimeType, maxDimension: m.maxDimension, mode: m.mode, declared: m.declared, maxPixels: m.maxPixels },
      { onDecoded: (width, height) => reply({ type: 'decoded', id: m.id, width, height }) },
    );
    if (outcome.kind === 'unchanged') reply({ type: 'unchanged', id: m.id, imageIndex: m.imageIndex, reason: outcome.reason });
    else {
      const copy = outcome.bytes.slice().buffer;
      reply({ type: 'result', id: m.id, imageIndex: m.imageIndex, bytes: copy, mimeType: outcome.mimeType, width: outcome.width, height: outcome.height, fromBytes: outcome.fromBytes, toBytes: outcome.toBytes }, [copy]);
    }
  } catch (error) {
    reply({ type: 'error', id: m.id, message: error instanceof Error ? error.message : String(error) });
  }
};