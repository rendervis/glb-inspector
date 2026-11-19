// Web Worker entry: runs the whole analysis (Khronos validator, geometry, image decoding) off the main thread.
import './lockdownWorker'; // must stay the first import: it runs before any analysis code
import { measureGlb } from './measure';
import { runKhronosValidator } from './validatorAdapter';

interface WorkerScope {
  onmessage: ((event: MessageEvent<{ type: 'run'; buffer: ArrayBuffer }>) => void) | null;
  postMessage(message: unknown): void;
}
const scope = self as unknown as WorkerScope;

async function decodeImage(bytes: Uint8Array, mimeType: string): Promise<{ width: number; height: number }> {
  const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: mimeType }));
  const size = { width: bitmap.width, height: bitmap.height };
  bitmap.close();
  return size;
}

scope.onmessage = async (event) => {
  if (event.data.type !== 'run') return;
  try {
    const measurements = await measureGlb(event.data.buffer, {
      decodeImage: typeof createImageBitmap === 'function' ? decodeImage : undefined,
      validate: runKhronosValidator,
      onProgress: (progress) => scope.postMessage({ type: 'progress', ...progress }),
    });
    scope.postMessage({ type: 'result', measurements });
  } catch (error) {
    scope.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};