import { useEffect, useRef } from 'react';

/**
 * Confetti and balloons over the whole page, for the end of the debrief: bursts of confetti from the
 * bottom corners, a shower of it from above, and a drift of balloons rising past. One canvas, drawn for a few
 * seconds and then gone; clicks pass straight through it.
 */

const COLORS = ['#bf616a', '#d08770', '#ebcb8b', '#a3be8c', '#88c0d0', '#b48ead', '#5e81ac'];
const SECONDS = 7.5;

type Piece = { x: number; y: number; vx: number; vy: number; w: number; h: number; spin: number; turn: number; color: string; round: boolean };
type Balloon = { x: number; y: number; r: number; speed: number; sway: number; phase: number; color: string };

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const pick = <T,>(list: T[]) => list[Math.floor(Math.random() * list.length)];

export function Celebration({ onDone }: { onDone?: () => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const done = useRef(onDone);
  useEffect(() => {
    done.current = onDone;
  }, [onDone]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    // people who asked for less motion get the moment without the storm
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const id = setTimeout(() => done.current?.(), 0);
      return () => clearTimeout(id);
    }
    const dpr = Math.min(2, devicePixelRatio || 1);
    let W = 0;
    let H = 0;
    const fit = () => {
      W = innerWidth;
      H = innerHeight;
      canvas.width = W * dpr;
      canvas.height = H * dpr;
    };
    fit();
    addEventListener('resize', fit);

    // two cannons in the bottom corners, firing up and inward, twice
    const pieces: Piece[] = [];
    const fire = (fromLeft: boolean, n: number) => {
      for (let i = 0; i < n; i++) {
        const angle = rand(0.9, 1.45) * (Math.PI / 2);
        const power = rand(0.6, 1.25) * Math.min(2100, H * 2.1);
        pieces.push({
          x: fromLeft ? -10 : W + 10,
          y: H * rand(0.86, 1),
          vx: Math.cos(angle) * power * (fromLeft ? 1 : -1) + rand(150, 1250) * (fromLeft ? 1 : -1),
          vy: -Math.sin(angle) * power,
          w: rand(7, 13),
          h: rand(10, 20),
          spin: rand(0, Math.PI * 2),
          turn: rand(-9, 9),
          color: pick(COLORS),
          round: Math.random() < 0.22,
        });
      }
    };
    /** and a shower from above, so the middle of the screen gets its share */
    const shower = (n: number) => {
      for (let i = 0; i < n; i++)
        pieces.push({ x: rand(0, W), y: rand(-H * 0.9, -20), vx: rand(-60, 60), vy: rand(80, 420), w: rand(7, 13), h: rand(10, 20), spin: rand(0, Math.PI * 2), turn: rand(-9, 9), color: pick(COLORS), round: Math.random() < 0.22 });
    };
    fire(true, 120);
    fire(false, 120);
    shower(110);
    const second = setTimeout(() => {
      fire(true, 80);
      fire(false, 80);
    }, 900);

    const balloons: Balloon[] = Array.from({ length: 12 }, (_, i) => ({
      x: ((i + rand(0.2, 0.8)) / 12) * W,
      y: H + rand(60, 520),
      r: rand(26, 40),
      speed: rand(120, 190),
      sway: rand(14, 34),
      phase: rand(0, Math.PI * 2),
      color: COLORS[i % COLORS.length],
    }));

    let frame = 0;
    let last = performance.now();
    const start = last;
    const draw = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const t = (now - start) / 1000;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      // everything fades out over the last second
      ctx.globalAlpha = Math.max(0, Math.min(1, SECONDS - t));

      for (const b of balloons) {
        b.y -= b.speed * dt;
        const x = b.x + Math.sin(t * 1.3 + b.phase) * b.sway;
        const lean = Math.cos(t * 1.3 + b.phase) * 0.09;
        ctx.save();
        ctx.translate(x, b.y);
        ctx.rotate(lean);
        // string
        ctx.strokeStyle = 'rgba(76,86,106,0.55)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(0, b.r * 1.22);
        ctx.bezierCurveTo(b.r * 0.35, b.r * 1.9, -b.r * 0.35, b.r * 2.5, b.r * 0.1, b.r * 3.2);
        ctx.stroke();
        // body, knot, shine
        ctx.fillStyle = b.color;
        ctx.beginPath();
        ctx.ellipse(0, 0, b.r, b.r * 1.18, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.beginPath();
        ctx.moveTo(-b.r * 0.16, b.r * 1.14);
        ctx.lineTo(b.r * 0.16, b.r * 1.14);
        ctx.lineTo(0, b.r * 1.34);
        ctx.fill();
        ctx.fillStyle = 'rgba(255,255,255,0.38)';
        ctx.beginPath();
        ctx.ellipse(-b.r * 0.36, -b.r * 0.44, b.r * 0.17, b.r * 0.3, -0.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      for (const p of pieces) {
        // thrown hard, then they flutter: air drag takes the speed off and gravity takes over
        p.vx *= 1 - 1.05 * dt;
        p.vy = p.vy * (1 - 1.05 * dt) + 560 * dt;
        p.x += p.vx * dt + Math.sin(t * 5 + p.spin) * 26 * dt;
        p.y += p.vy * dt;
        p.spin += p.turn * dt;
        if (p.y > H + 30) continue;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.spin);
        // a flat piece seen edge-on now and then
        ctx.scale(1, 0.35 + 0.65 * Math.abs(Math.cos(p.spin * 1.7)));
        ctx.fillStyle = p.color;
        if (p.round) {
          ctx.beginPath();
          ctx.arc(0, 0, p.w * 0.55, 0, Math.PI * 2);
          ctx.fill();
        } else ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
        ctx.restore();
      }

      if (t < SECONDS) frame = requestAnimationFrame(draw);
      else done.current?.();
    };
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(second);
      removeEventListener('resize', fit);
    };
  }, []);

  return <canvas ref={canvasRef} aria-hidden className="pointer-events-none fixed inset-0 z-[70] h-full w-full" />;
}
