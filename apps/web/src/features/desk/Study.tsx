import { useEffect, useRef } from 'react';

// A deformed torus, drawn in orthographic projection.
export function Study() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (typeof CanvasRenderingContext2D === 'undefined') return;
    const ctx = ref.current?.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(3, 0, 0, 3, 0, 0);
    ctx.clearRect(0, 0, 360, 240);
    ctx.translate(14, 20);
    ctx.scale(0.92, 0.92);
    ctx.strokeStyle = '#adb2b7';
    ctx.lineWidth = 0.6;
    for (const x of [48, 312])
      for (const y of [34, 206]) {
        ctx.beginPath();
        ctx.moveTo(x - 4, y);
        ctx.lineTo(x + 4, y);
        ctx.moveTo(x, y - 4);
        ctx.lineTo(x, y + 4);
        ctx.stroke();
      }
    const point = (u: number, v: number) => {
      const a = u * Math.PI * 2;
      const b = v * Math.PI * 2;
      const r = 89 + 34 * Math.cos(b) + 12 * Math.sin(3 * a);
      const x = r * Math.cos(a);
      const y = r * Math.sin(a) * 0.46 + 33 * Math.sin(b) + 31 * Math.sin(2 * a + 0.6);
      return [180 + 0.95 * x + 0.32 * y, 119 - 0.32 * x + 0.95 * y] as const;
    };
    const curve = (cross: boolean, steps: number) => {
      ctx.beginPath();
      for (let i = 0; i < steps; i++) {
        for (let j = 0; j <= 160; j++) {
          const p = cross ? point(i / steps, j / 160) : point(j / 160, i / steps);
          if (!j) ctx.moveTo(...p);
          else ctx.lineTo(...p);
        }
      }
      ctx.stroke();
    };
    ctx.strokeStyle = '#171a1e';
    ctx.lineWidth = 0.75;
    curve(true, 76);
    ctx.lineWidth = 0.42;
    curve(false, 14);
  }, []);
  return <canvas ref={ref} className="desk-study" aria-hidden width={1080} height={720} />;
}
