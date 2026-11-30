// Imported BEFORE the network lockdown in a worker that must still read one same-origin file kind (the Draco .wasm files).
// It captures the worker's own fetch before the lockdown replaces it. It hands out only the bytes of a same-origin GET of
// `${BASE_URL}draco/<name>.wasm`, without credentials. Any other URL is refused.
export type FetchLike = (url: string, init: { method: 'GET'; credentials: 'omit'; redirect: 'error' }) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;
interface Where { origin: string; href: string }

/** Pure check + read, so it can be tested with a stubbed fetch and location. */
export async function readDracoWasm(url: string, doFetch: FetchLike | null, where: Where, basePath: string): Promise<ArrayBuffer> {
  if (!doFetch) throw new Error('Reading the encoder is not possible here.');
  let target: URL;
  try { target = new URL(url, where.href); } catch { throw new Error('That address is not allowed.'); }
  const allowedPrefix = `${basePath.endsWith('/') ? basePath : `${basePath}/`}draco/`;
  const name = target.pathname.slice(allowedPrefix.length);
  const allowed = target.origin === where.origin && target.pathname.startsWith(allowedPrefix) && /^[A-Za-z0-9_.-]+\.wasm$/.test(name)
    && !name.includes('..') && target.search === '' && target.hash === '' && target.username === '' && target.password === '';
  if (!allowed) throw new Error('Only the bundled Draco .wasm files from the app\u2019s own origin may be read.');
  const response = await doFetch(target.href, { method: 'GET', credentials: 'omit', redirect: 'error' });
  if (!response.ok) throw new Error(`The encoder file could not be read (${response.status}).`);
  return response.arrayBuffer();
}

const captured: FetchLike | null = typeof self !== 'undefined' && typeof self.fetch === 'function' ? (self.fetch.bind(self) as unknown as FetchLike) : null;
export function sameOriginBytes(url: string): Promise<ArrayBuffer> {
  return readDracoWasm(url, captured, self.location, import.meta.env.BASE_URL);
}
