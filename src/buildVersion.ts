// Detects a deploy while the page is open: every build has an id; the server's version.json names the deployed one. A page whose id
// is older than the server's would load worker files that no longer exist, so a run is refused with "reload" BEFORE it starts.
// In dev (no version.json) the check is off.
declare const __BUILD_ID__: string;
export const BUILD_ID: string = typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : 'dev';
export const STALE_PAGE_TEXT = 'A newer version of GLB Inspector was published while this page was open. Reload the page to run the optimizer; your file is not uploaded and needs to be opened again.';

let stale = false;
let checking: Promise<void> | null = null;
/** True once the server announced a different build than this page. */
export const pageIsStale = (): boolean => stale;

/** Asks the server which build it serves (no cache). Errors (offline, dev) leave the page as it is. */
export function checkBuild(fetcher: (url: string) => Promise<{ ok: boolean; json(): Promise<unknown> }> = (u) => fetch(u, { cache: 'no-store', credentials: 'same-origin' })): Promise<void> {
  if (BUILD_ID === 'dev') return Promise.resolve();
  checking ??= fetcher(`${import.meta.env.BASE_URL}version.json`)
    .then(async (r) => { if (!r.ok) return; const v = (await r.json()) as { build?: unknown }; if (typeof v.build === 'string' && v.build !== BUILD_ID) stale = true; })
    .catch(() => undefined)
    .finally(() => { checking = null; });
  return checking;
}

/** Checks on start, when the tab becomes visible again, and every 5 minutes. */
export function watchBuild(): void {
  if (BUILD_ID === 'dev' || typeof document === 'undefined') return;
  void checkBuild();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void checkBuild(); });
  window.setInterval(() => void checkBuild(), 5 * 60 * 1000);
}