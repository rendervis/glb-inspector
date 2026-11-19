// A registry of everything that must be released when an optimization ends (workers, buffers, URLs, bitmaps).
// Release happens exactly once, in reverse order of creation, and an item that throws does not stop the others.
export class ResourceScope {
  private items: Array<{ label: string; release: () => void }> = [];

  /** Register a release action. Returns a function that releases just this item early (idempotent). */
  track(release: () => void, label = 'resource'): () => void {
    let done = false;
    const item = {
      label,
      release: () => {
        if (done) return;
        done = true;
        try { release(); } catch { /* releasing must never throw into the caller */ }
      },
    };
    this.items.push(item);
    return () => {
      item.release();
      this.items = this.items.filter((i) => i !== item);
    };
  }

  get liveCount(): number {
    return this.items.length;
  }

  releaseAll(): void {
    const items = this.items;
    this.items = [];
    for (const item of items.reverse()) item.release();
  }
}