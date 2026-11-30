import { describe, expect, it } from 'vitest';
import { silentWorkerFailure } from './runner';

describe('a worker that fails without a message gets a real explanation', () => {
  it('the page is older than the app on the server (its entry script is gone): reload', async () => {
    const m = await silentWorkerFailure('https://app.example/assets/index-OLD.js', async () => ({ ok: false, status: 404 }));
    expect(m).toMatch(/could not be loaded from the server \(404\).*updated while this page was open: reload the page/);
  });
  it('no connection', async () => {
    const m = await silentWorkerFailure('https://app.example/assets/index.js', async () => { throw new TypeError('Failed to fetch'); });
    expect(m).toMatch(/no connection/);
  });
  it('the files are there: the worker itself stopped (memory)', async () => {
    const m = await silentWorkerFailure('https://app.example/assets/index.js', async () => ({ ok: true, status: 200 }));
    expect(m).toMatch(/without giving a reason .*memory/);
  });
});