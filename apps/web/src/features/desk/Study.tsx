import { useEffect, useRef } from 'react';

interface StudyProps {
  step?: number;
  hasPending?: boolean;
}

type Vec3 = readonly [number, number, number];
type Projected = readonly [number, number, number];

// 3D deformed trefoil-torus manifold with depth-sorted editorial ink & red-pen geodesic locus.
export function Study({ step = 0, hasPending = true }: StudyProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const impulseRef = useRef(0);
  const prevStepRef = useRef(step);
  const hasPendingRef = useRef(hasPending);
  hasPendingRef.current = hasPending;

  useEffect(() => {
    if (prevStepRef.current !== step) {
      const delta = step - prevStepRef.current;
      prevStepRef.current = step;
      const dir = delta >= 0 ? 1 : -1;
      impulseRef.current = Math.max(-1.6, Math.min(1.6, impulseRef.current + dir * 0.68));
    }
  }, [step]);

  useEffect(() => {
    if (typeof CanvasRenderingContext2D === 'undefined') return;
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;

    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let phase = 0.22;
    let tiltX = 0;
    let tiltY = 0;
    let targetTiltX = 0;
    let targetTiltY = 0;
    let reveal = reducedMotion ? 1 : 0;
    let inView = true;
    let rafId = 0;
    let lastTs = 0;

    const host = canvas.parentElement;
    const onPointerMove = (event: PointerEvent) => {
      if (reducedMotion || !host) return;
      const rect = host.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const nx = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      const ny = ((event.clientY - rect.top) / rect.height) * 2 - 1;
      targetTiltX = Math.max(-1, Math.min(1, nx)) * 0.16;
      targetTiltY = Math.max(-1, Math.min(1, ny)) * 0.13;
    };
    const onPointerLeave = () => {
      targetTiltX = 0;
      targetTiltY = 0;
    };

    host?.addEventListener('pointermove', onPointerMove, { passive: true });
    host?.addEventListener('pointerleave', onPointerLeave, { passive: true });

    const surfacePoint = (u: number, v: number, yaw: number): Vec3 => {
      const a = u * Math.PI * 2;
      const b = v * Math.PI * 2;
      const spineR = 86 + 13 * Math.sin(3 * a);
      const tubeR = 30 + 3.5 * Math.cos(3 * a);
      const radial = spineR + tubeR * Math.cos(b);
      const lx = radial * Math.cos(a);
      const ly = radial * Math.sin(a);
      const lz = 31 * Math.sin(2 * a + 0.58) + tubeR * Math.sin(b) * 1.05;
      const cy = Math.cos(yaw);
      const sy = Math.sin(yaw);
      return [lx * cy - ly * sy, lx * sy + ly * cy, lz];
    };

    const project = (pt: Vec3, pitch: number, roll: number): Projected => {
      const [x, y, z] = pt;
      const cp = Math.cos(pitch);
      const sp = Math.sin(pitch);
      const y1 = y * cp - z * sp;
      const z1 = y * sp + z * cp;
      const cr = Math.cos(roll);
      const sr = Math.sin(roll);
      const sx = x * cr + y1 * sr;
      const sy = -x * sr + y1 * cr;
      return [186 + sx * 0.92, 121 + sy * 0.92, z1];
    };

    const drawFrame = (elapsedSec: number) => {
      ctx.setTransform(3, 0, 0, 3, 0, 0);
      ctx.clearRect(0, 0, 360, 240);
      ctx.save();
      ctx.translate(10, 14);
      const scale = 0.9 * (0.965 + 0.035 * reveal);
      ctx.translate(180 * (1 - scale), 120 * (1 - scale));
      ctx.scale(scale, scale);

      // Architectural drafting registration reticles
      const breath = 0.42 + 0.14 * Math.sin(elapsedSec * 1.2);
      ctx.strokeStyle = `rgba(155, 160, 166, ${(breath * reveal).toFixed(3)})`;
      ctx.lineWidth = 0.55;
      for (const x of [44, 322]) {
        for (const y of [28, 212]) {
          ctx.beginPath();
          ctx.moveTo(x - 4.5, y);
          ctx.lineTo(x + 4.5, y);
          ctx.moveTo(x, y - 4.5);
          ctx.lineTo(x, y + 4.5);
          ctx.stroke();
        }
      }

      const pitch = -1.04 + tiltY;
      const roll = -0.3 + tiltX;

      // 1. Longitudinal streamlines (segmented by depth for crisp foreground/background hierarchy)
      const meridians = 12;
      const meridianSteps = 132;
      for (let m = 0; m < meridians; m++) {
        const v = m / meridians;
        let prev = project(surfacePoint(0, v, phase), pitch, roll);
        for (let s = 1; s <= meridianSteps; s++) {
          const curr = project(surfacePoint(s / meridianSteps, v, phase), pitch, roll);
          const depthNorm = Math.max(0, Math.min(1, ((prev[2] + curr[2]) * 0.5 + 115) / 230));
          if (s % 4 === 1) {
            ctx.beginPath();
            ctx.moveTo(prev[0], prev[1]);
          }
          ctx.lineTo(curr[0], curr[1]);
          if (s % 4 === 0 || s === meridianSteps) {
            const alpha = (0.08 + 0.26 * depthNorm) * reveal;
            ctx.strokeStyle = `rgba(24, 24, 23, ${alpha.toFixed(3)})`;
            ctx.lineWidth = 0.34 + 0.22 * depthNorm;
            ctx.stroke();
          }
          prev = curr;
        }
      }

      // 2. Cross-sectional rings sorted back-to-front by centroid Z
      const ringCount = 72;
      const ringSegs = 40;
      const rings: { z: number; pts: Projected[] }[] = [];
      for (let i = 0; i < ringCount; i++) {
        const u = i / ringCount;
        const pts: Projected[] = [];
        let zSum = 0;
        for (let j = 0; j <= ringSegs; j++) {
          const p = project(surfacePoint(u, j / ringSegs, phase), pitch, roll);
          pts.push(p);
          zSum += p[2];
        }
        rings.push({ z: zSum / (ringSegs + 1), pts });
      }
      rings.sort((a, b) => a.z - b.z);

      for (const ring of rings) {
        const depth = Math.max(0, Math.min(1, (ring.z + 110) / 220));
        const eased = depth * depth;
        ctx.beginPath();
        for (let j = 0; j < ring.pts.length; j++) {
          const [px, py] = ring.pts[j];
          if (j === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        const alpha = (0.12 + 0.68 * eased) * reveal;
        ctx.strokeStyle = `rgba(24, 24, 23, ${alpha.toFixed(3)})`;
        ctx.lineWidth = 0.42 + 0.46 * eased;
        ctx.stroke();
      }

      // 3. Signature Red-Pen (or Emerald when all clear) (1,2)-geodesic trace + orbiting Vernier node
      const accentRgb = hasPendingRef.current ? '185, 50, 38' : '22, 121, 75';
      const geoSteps = 160;
      const twistOffset = elapsedSec * 0.055;
      let prevGeo = project(surfacePoint(0, twistOffset, phase), pitch, roll);
      for (let s = 1; s <= geoSteps; s++) {
        const u = s / geoSteps;
        const v = 2 * u + twistOffset;
        const curr = project(surfacePoint(u, v, phase), pitch, roll);
        const depth = Math.max(0, Math.min(1, ((prevGeo[2] + curr[2]) * 0.5 + 110) / 220));
        ctx.beginPath();
        ctx.moveTo(prevGeo[0], prevGeo[1]);
        ctx.lineTo(curr[0], curr[1]);
        const alpha = (0.14 + 0.72 * depth * depth) * reveal;
        ctx.strokeStyle = `rgba(${accentRgb}, ${alpha.toFixed(3)})`;
        ctx.lineWidth = 0.55 + 0.55 * depth;
        ctx.stroke();
        prevGeo = curr;
      }

      const markerU = (elapsedSec * 0.048) % 1;
      const markerPos = project(surfacePoint(markerU, 2 * markerU + twistOffset, phase), pitch, roll);
      const markerDepth = Math.max(0.25, Math.min(1, (markerPos[2] + 110) / 220));
      ctx.beginPath();
      ctx.arc(markerPos[0], markerPos[1], 4.2, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(${accentRgb}, ${(0.26 * markerDepth * reveal).toFixed(3)})`;
      ctx.lineWidth = 0.7;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(markerPos[0], markerPos[1], 1.9, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(${accentRgb}, ${(0.92 * markerDepth * reveal).toFixed(3)})`;
      ctx.fill();

      ctx.restore();
    };

    if (reducedMotion) {
      drawFrame(0);
      return () => {
        host?.removeEventListener('pointermove', onPointerMove);
        host?.removeEventListener('pointerleave', onPointerLeave);
      };
    }

    const tick = (ts: number) => {
      if (!lastTs) lastTs = ts;
      const dt = Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000));
      lastTs = ts;

      reveal = Math.min(1, reveal + dt * 2.4);
      const baseSpeed = hasPendingRef.current ? 0.145 : 0.085;
      phase += (baseSpeed + impulseRef.current) * dt;
      impulseRef.current *= Math.exp(-dt * 3.6);
      if (Math.abs(impulseRef.current) < 0.001) impulseRef.current = 0;

      const smooth = 1 - Math.exp(-dt * 6.5);
      tiltX += (targetTiltX - tiltX) * smooth;
      tiltY += (targetTiltY - tiltY) * smooth;

      drawFrame(ts / 1000);
      if (inView && !document.hidden) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        rafId = 0;
      }
    };

    const resume = () => {
      if (!rafId && inView && !document.hidden) {
        lastTs = 0;
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const observer =
      typeof IntersectionObserver !== 'undefined'
        ? new IntersectionObserver(
            (entries) => {
              inView = entries[0]?.isIntersecting ?? true;
              if (inView) resume();
            },
            { threshold: 0.05 },
          )
        : null;
    observer?.observe(canvas);
    document.addEventListener('visibilitychange', resume);
    rafId = window.requestAnimationFrame(tick);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      document.removeEventListener('visibilitychange', resume);
      host?.removeEventListener('pointermove', onPointerMove);
      host?.removeEventListener('pointerleave', onPointerLeave);
    };
  }, []);

  return <canvas ref={ref} className="desk-study" aria-hidden width={1080} height={720} />;
}
