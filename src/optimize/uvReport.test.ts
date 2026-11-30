import { describe, expect, it } from 'vitest';
import { describeUvEdits } from './uvReport';

const t = (scale: number) => ({ scaleU: scale, scaleV: scale, rotationDeg: 90, offsetU: 0.1, offsetV: 0 });

describe('describeUvEdits', () => {
  it('says nothing without a UV edit', () => {
    expect(describeUvEdits(undefined, undefined)).toEqual([]);
    expect(describeUvEdits([], new Map())).toEqual([]);
  });
  it('names the part count and the values, once, when every part got the same mapping', () => {
    const edited = [{ mesh: 1, split: false }, { mesh: 1, split: false }, { mesh: 2, split: false }];
    expect(describeUvEdits(edited, new Map([[1, t(2)], [2, t(2)]]))).toEqual(['UV mapping changed on 2 parts (scale 2 \u00d7 2, rotation 90\u00b0, offset 0.1, 0).']);
  });
  it('lists each part when the values differ, and says when shared UV data was copied first', () => {
    const lines = describeUvEdits([{ mesh: 1, split: true }, { mesh: 2, split: false }], new Map([[1, t(2)], [2, t(3)]]));
    expect(lines[0]).toBe('UV mapping changed on 2 parts, with different values:');
    expect(lines).toContain('Part 2: scale 3 \u00d7 3, rotation 90\u00b0, offset 0.1, 0.');
    expect(lines.at(-1)).toContain('shared with other parts');
  });
});
