// @vitest-environment node
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

declare const process: { cwd(): string };
const dir = `${process.cwd()}/public/assets`;

describe('header artwork delivery files', () => {
  for (const scale of [1, 2]) {
    it(`${scale}x WebP is small and keeps real transparency`, async () => {
      const file = `${dir}/haunted-lab-header-${scale}x.webp`;
      const meta = await sharp(file).metadata();
      expect(meta.format).toBe('webp');
      expect(meta.hasAlpha).toBe(true);
      const stats = await sharp(file).stats();
      expect(stats.channels[3]!.min).toBeLessThan(255);
      expect(meta.height).toBe(48 * scale);
      const fs = (await import(/* @vite-ignore */ ['node', 'fs'].join(':'))) as { statSync(p: string): { size: number } };
      expect(fs.statSync(file).size).toBeLessThan(150 * 1024);
    });
  }
});