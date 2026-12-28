import type { DocumentCorners } from '@hongbi/schema';
import type { LessonPrintModel } from './lessonModel';

const whole: DocumentCorners = [[0, 0], [1, 0], [1, 1], [0, 1]];
type Point = DocumentCorners[number];
type Evidence = LessonPrintModel['evidence'];

function canvas(width: number, height: number) {
  const element = document.createElement('canvas');
  element.width = width;
  element.height = height;
  const context = element.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('无法读取原卷');
  return context;
}

// Look for a continuous pale sheet against a darker surround. Keep the full frame
// for scans with ambiguous edges, and never search for a page inside a slice.
export function paperCorners({ data, width, height }: ImageData): DocumentCorners {
  const best = [-Infinity, -Infinity, -Infinity, -Infinity];
  const corners: DocumentCorners = [[0, 0], [0, 0], [0, 0], [0, 0]];
  let count = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const min = Math.min(data[i], data[i+1], data[i+2]);
      if (min < 156 || Math.max(data[i], data[i+1], data[i+2]) - min > 46) continue;
      count++;
      const u = x / (width - 1);
      const v = y / (height - 1);
      const scores = [-u-v, u-v, u+v, v-u];
      scores.forEach((value, index) => {
        if (value > best[index]) {
          best[index] = value;
          corners[index] = [u, v];
        }
      });
    }
  }
  if (count < width * height * 0.45) return whole;
  if (corners.some(([x, y], i) =>
    Math.abs(x - whole[i][0]) > 0.22 || Math.abs(y - whole[i][1]) > 0.22)) return whole;
  if (corners.every(([x, y], i) =>
    Math.abs(x - whole[i][0]) < 0.015 && Math.abs(y - whole[i][1]) < 0.015)) return whole;
  // Exclude the mixed edge pixels introduced by thumbnail resampling.
  return corners.map(([x,y]) => [x * 0.99 + 0.005, y * 0.99 + 0.005]) as DocumentCorners;
}

// Homography from a unit output rectangle to the photographed sheet.
// Its inverse maps confirmed teacher boxes into the same rectified space.
export function projection([[x0,y0], [x1,y1], [x2,y2], [x3,y3]]: DocumentCorners) {
  const dx = x0 - x1 + x2 - x3;
  const dy = y0 - y1 + y2 - y3;
  const det = (x1-x2)*(y3-y2) - (x3-x2)*(y1-y2);
  const g = (dx*(y3-y2) - dy*(x3-x2)) / det;
  const h = (dy*(x1-x2) - dx*(y1-y2)) / det;
  const a = x1 - x0 + g*x1;
  const b = x3 - x0 + h*x3;
  const d = y1 - y0 + g*y1;
  const e = y3 - y0 + h*y3;
  return {
    a, b, d, e, g, h, x0, y0,
    inverse(x: number, y: number): Point {
      const divisor = (a-g*x)*(e-h*y) - (b-h*x)*(d-g*y);
      return [
        ((x-x0)*(e-h*y) - (y-y0)*(b-h*x)) / divisor,
        ((y-y0)*(a-g*x) - (x-x0)*(d-g*y)) / divisor,
      ];
    },
  };
}

// Clip each edge of the projected quadrilateral to the rectified sheet. A
// tilted box can intersect a corner even when all four vertices are outside.
export function clipToSheet(points: Point[]): Point[] {
  if (points.some(point => point.some(n => !Number.isFinite(n)))) return [];
  for (const axis of [0, 1] as const) {
    for (const edge of [0, 1]) {
      if (points.length < 3) return [];
      const inside = (p: Point) => edge === 0 ? p[axis] >= 0 : p[axis] <= 1;
      const clipped: Point[] = [];
      let prev = points[points.length - 1];
      for (const curr of points) {
        if (inside(prev) !== inside(curr)) {
          const t = (edge - prev[axis]) / (curr[axis] - prev[axis]);
          const other = 1 - axis;
          const value = prev[other] + t * (curr[other] - prev[other]);
          clipped.push(axis === 0 ? [edge, value] : [value, edge]);
        }
        if (inside(curr)) clipped.push(curr);
        prev = curr;
      }
      points = clipped;
    }
  }
  const area = points.reduce((sum, [x, y], i) => {
    const [nextX, nextY] = points[(i + 1) % points.length];
    return sum + x * nextY - y * nextX;
  }, 0);
  return Number.isFinite(area) && area !== 0 ? points : [];
}

function rectify(image: HTMLImageElement, boxes: Evidence['boxes'], slice: boolean) {
  const scale = Math.min(1, 1772 / image.naturalWidth, 2598 / image.naturalHeight);
  const width = Math.max(2, Math.round(image.naturalWidth * scale));
  const height = Math.max(2, Math.round(image.naturalHeight * scale));
  const source = canvas(width, height);
  source.fillStyle = 'white';
  source.fillRect(0, 0, width, height);
  source.drawImage(image, 0, 0, width, height);
  const sample = canvas(160, 160);
  sample.drawImage(source.canvas, 0, 0, 160, 160);
  const corners = slice ? whole : paperCorners(sample.getImageData(0, 0, 160, 160));
  const { a,b,d,e,g,h,x0,y0,inverse } = projection(corners);
  const length = (i: number, j: number) => Math.hypot(
    (corners[i][0] - corners[j][0]) * width, (corners[i][1] - corners[j][1]) * height,
  );
  const w = Math.round(Math.max(length(0,1), length(3,2)));
  const hOut = Math.round(Math.max(length(0,3), length(1,2)));
  const output = canvas(w, hOut);
  const pixels = source.getImageData(0, 0, width, height).data;
  const result = output.createImageData(w, hOut);
  // Low frequency illumination map. Limit gain to preserve coloured pen strokes.
  const background = canvas(Math.ceil(width/64), Math.ceil(height/64));
  background.drawImage(source.canvas, 0, 0, background.canvas.width, background.canvas.height);
  source.drawImage(background.canvas, 0, 0, width, height);
  const light = source.getImageData(0, 0, width, height).data;
  for (let v = 0; v < hOut; v++) {
    const y = v / (hOut - 1);
    for (let u = 0; u < w; u++) {
      const x = u / (w - 1);
      const z = g*x + h*y + 1;
      const sx = Math.min(width-1.001, Math.max(0, (a*x + b*y + x0) / z * (width-1)));
      const sy = Math.min(height-1.001, Math.max(0, (d*x + e*y + y0) / z * (height-1)));
      const fx = sx - Math.floor(sx);
      const fy = sy - Math.floor(sy);
      const i = (Math.floor(sy)*width + Math.floor(sx))*4;
      const j = (v*w + u)*4;
      for (let c = 0; c < 3; c++) {
        const top = i + c;
        const bottom = top + width*4;
        const value = (pixels[top]*(1-fx) + pixels[top+4]*fx)*(1-fy)
          + (pixels[bottom]*(1-fx) + pixels[bottom+4]*fx)*fy;
        result.data[j+c] = value * 266 / Math.max(172, light[top]) - 7;
      }
      result.data[j+3] = 255;
    }
  }
  output.putImageData(result, 0, 0);
  const polygons = boxes.flatMap(([l,t,r,b]) => {
    const points = clipToSheet([[l,t],[r,t],[r,b],[l,b]].map(([x,y]) => inverse(x/1000, y/1000)));
    if (!points.length) return [];
    return [points.map(([x,y]) => [x*w, y*hOut].join(',')).join(' ')];
  });
  return { url: output.canvas.toDataURL('image/jpeg', 0.89), width: w, height: hOut, polygons, slice };
}

export type LessonScan = ReturnType<typeof rectify>;

export async function loadScan({ slice, pageUrl, boxes }: Evidence, signal: AbortSignal) {
  const urls = boxes.length ? [pageUrl, slice] : [slice, pageUrl];
  for (const url of urls) {
    if (!url || signal.aborted) continue;
    const image = new Image();
    const cancel = () => image.removeAttribute('src');
    signal.addEventListener('abort', cancel);
    try {
      image.src = url;
      await image.decode();
      if (!signal.aborted) return rectify(image, url === slice ? [] : boxes, url === slice);
    } catch {
      // The other source may still be available.
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }
  return undefined;
}
