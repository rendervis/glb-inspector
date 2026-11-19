export function formatLength(metres: number): string {
  return `${Number(metres.toFixed(3))} m`;
}

export function formatCount(n: number): string {
  return n.toLocaleString('en-US');
}

export function formatMegabytes(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(bytes >= 10_485_760 ? 1 : 2)} MiB`;
}