import type { Finding } from './types';

export const BYTES_PER_MIB = 1_048_576;

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < BYTES_PER_MIB) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / BYTES_PER_MIB).toFixed(2)} MiB`;
}

/** Compare the file size in bytes against the limit in MiB. Equal to the limit passes. */
export function checkFileSize(fileSizeBytes: number, thresholdMiB: number): Finding {
  if (!Number.isFinite(thresholdMiB) || thresholdMiB <= 0) {
    throw new RangeError('The size limit must be a finite number greater than 0.');
  }
  const limitBytes = thresholdMiB * BYTES_PER_MIB;
  const size = formatBytes(fileSizeBytes);
  if (fileSizeBytes > limitBytes) {
    return {
      id: 'file-size',
      title: 'File size',
      status: 'warning',
      message: `File size is ${size}, which exceeds the limit of ${thresholdMiB} MiB.`,
      details: [`${fileSizeBytes} bytes`],
    };
  }
  return {
    id: 'file-size',
    title: 'File size',
    status: 'pass',
    message: `File size is ${size}, within the limit of ${thresholdMiB} MiB.`,
    details: [`${fileSizeBytes} bytes`],
  };
}
