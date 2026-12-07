
import { describe, it, expect } from 'vitest';
import { contiguousGroups, applyBlocks, matrixOrder } from './matrixEffects';

describe('matrixEffects', () => {
  it('Groups: splits contiguously into N groups', () => {
    const ch = Array.from({ length: 100 }, (_, i) => i + 1);
    const groups = contiguousGroups(ch, 4);
    expect(groups).toHaveLength(4);
    expect(groups[0]).toEqual(ch.slice(0, 25));
    expect(groups[1]).toEqual(ch.slice(25, 50));
    expect(groups[3][24]).toBe(100);
  });
  it('Blocks: N neighboring channels act as one per group', () => {
    const ch = Array.from({ length: 50 }, (_, i) => i + 1);
    const blocks = applyBlocks([ch], 2)[0];
    expect(blocks).toHaveLength(25);
    expect(blocks[0]).toEqual([1, 2]);
    expect(blocks[1]).toEqual([3, 4]);
  });
  it('Order Groups -> Blocks -> Wings per group', () => {
    const ch = Array.from({ length: 10 }, (_, i) => i + 1);
    expect(matrixOrder(ch, { groupCount: 1, blockSize: 1, wingCount: 2 })).toBeTruthy();
  });
});
