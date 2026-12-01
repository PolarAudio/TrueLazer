import { it } from 'vitest';
import { optimizePoints } from './optimizer.js';

const makeSquare = (n = 20) => {
  const pts = new Float32Array(n * 8);
  for (let i = 0; i < n; i++) {
    const t = i / n;
    let x, y;
    if (t < 0.25) { x = -0.5 + t * 4; y = -0.5; }
    else if (t < 0.5) { x = 0.5; y = -0.5 + (t - 0.25) * 4; }
    else if (t < 0.75) { x = 0.5 - (t - 0.5) * 4; y = 0.5; }
    else { x = -0.5; y = 0.5 - (t - 0.75) * 4; }
    pts[i*8]=x; pts[i*8+1]=y; pts[i*8+3]=255; pts[i*8+4]=255; pts[i*8+5]=255;
  }
  return pts;
};

it('check bloat', () => {
  const src = makeSquare(20);
  const outDefault = optimizePoints(src, {});
  const outNoPad = optimizePoints(src, { minPadding: 0 });
  const outNoPadNoDwell = optimizePoints(src, { minPadding: 0, blankingStart:0, blankingEnd:0, anchorStart:0, anchorEnd:0, litDwellStart:0, litDwellEnd:0, cornerDwell:0, pathDwell:0 });
  console.log('src', src.length/8);
  console.log('default', outDefault.length/8);
  console.log('noPad', outNoPad.length/8);
  console.log('noPadNoDwell', outNoPadNoDwell.length/8);
});