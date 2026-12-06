import { useId } from 'react';
import { Body, Eye, clamp, finder, glance, hold, pick, play, stroll, toward, type Character, type Move } from './parts';
import { MELISSA_LINES } from './melissa';

// Child: Melissa as a giddy little bunny in a propeller cap, with buck teeth, pink cheeks and a
// rainbow lollipop as big as her head. Drawn in ink outlines like the doodle she comes from.
// The propeller idles, whirs when she's pleased, and can lift her right off the floor; the
// lollipop gets licked, twirled, waved about and used as a pointer.
const INK = { className: 'stroke-ink', strokeWidth: 3.6, strokeLinejoin: 'round', strokeLinecap: 'round' } as const;
const RED = '#e0474c';
const YELLOW = '#f6c443';
const SKY = '#9fd6f5';
const PINK = '#f6a5b6';
const CAP = 'M-35 -58 C-35 -84 -18 -97 0 -97 C18 -97 35 -84 35 -58 Q0 -49 -35 -58Z';
const SHOULDER = { x: 19, y: 38 };
const STICK = 78; // hand to the middle of the lollipop
const CANDY = 30;
const RAINBOW = [RED, '#f7941d', '#f9d648', '#4cb963', '#3d8fe0', '#fff6df'];

/** The lollipop's swirl: wedges whose edges curl as they run out from the middle. */
const SWIRL = Array.from({ length: 12 }, (_, k) => {
  const arm = (k: number) =>
    Array.from({ length: 9 }, (_, i) => {
      const r = (i / 8) * CANDY;
      const a = (k / 12) * Math.PI * 2 + (r / CANDY) * 1.7;
      return `${(Math.cos(a) * r).toFixed(1)} ${(Math.sin(a) * r).toFixed(1)}`;
    });
  const out = arm(k);
  const back = arm(k + 1).reverse();
  return `M${out.join(' L')} A${CANDY} ${CANDY} 0 0 1 ${back[0]} L${back.slice(1).join(' L')}Z`;
});

function Art() {
  const clip = useId();
  return (
    <Body
      shadow={46}
      loose={
        <>
          <path data-av="arm-l" fill="none" {...INK} strokeWidth={4.5} />
          <path data-av="arm-r" fill="none" {...INK} strokeWidth={4.5} />
          <g data-av="lolli">
            <path d={`M0 8 L0 ${-STICK + CANDY}`} fill="none" className="stroke-ink" strokeWidth={8} strokeLinecap="round" />
            <path d={`M0 8 L0 ${-STICK + CANDY}`} fill="none" stroke="white" strokeWidth={3} strokeLinecap="round" />
            <g transform={`translate(0 ${-STICK})`}>
              <g data-av="swirl">
                {SWIRL.map((d, k) => (
                  <path key={k} d={d} fill={RAINBOW[k % RAINBOW.length]} />
                ))}
              </g>
              <circle r={CANDY} fill="none" {...INK} />
            </g>
          </g>
          <Hand side="l" />
          <Hand side="r" />
        </>
      }
    >
      <g data-av="feet" fill="white" {...INK}>
        <ellipse cx={-15} cy={83} rx={12} ry={6.5} />
        <ellipse cx={15} cy={83} rx={12} ry={6.5} />
      </g>
      <ellipse cx={0} cy={50} rx={25} ry={30} fill="white" {...INK} />
      <g data-av="head">
        <ellipse cx={0} cy={-28} rx={50} ry={42} fill="white" {...INK} />
        {/* propeller cap */}
        <clipPath id={clip}>
          <path d={CAP} />
        </clipPath>
        <g clipPath={`url(#${clip})`}>
          {[-40, -24, -8, 8, 24].map((x, i) => (
            <path key={x} d={`M0 -101 L${x} -44 L${x + 16} -44Z`} fill={i % 2 ? YELLOW : RED} />
          ))}
        </g>
        <path d={CAP} fill="none" {...INK} />
        <path d="M0 -97 L0 -107" fill="none" {...INK} />
        <ellipse data-av="whir" cx={0} cy={-109} rx={27} ry={5.5} fill={SKY} opacity={0} />
        <g data-av="prop" fill={SKY} {...INK} strokeWidth={3}>
          <ellipse cx={-13.5} cy={0} rx={13} ry={5} />
          <ellipse cx={13.5} cy={0} rx={13} ry={5} />
          <circle r={3} className="fill-ink" />
        </g>
        <g data-av="face">
          <BunnyEye x={-19} />
          <BunnyEye x={19} />
          <g data-av="blush" fill={PINK}>
            <ellipse cx={-36} cy={-11} rx={8.5} ry={5.5} />
            <ellipse cx={36} cy={-11} rx={8.5} ry={5.5} />
          </g>
          <path data-av="smile" d="M-8 -9 Q0 -3 8 -9" fill="none" {...INK} strokeWidth={3} />
          <ellipse data-av="open" cx={0} cy={-5} rx={7.5} ry={5} fill="#7a2e3b" style={{ display: 'none' }} />
          <ellipse data-av="tongue" cx={-8} cy={-1} rx={6} ry={4} fill="#e8798c" {...INK} strokeWidth={2.2} style={{ display: 'none' }} />
          {/* buck teeth */}
          <rect x={-5.5} y={-9.5} width={11} height={8.5} rx={1.8} fill="white" {...INK} strokeWidth={2.4} />
          <path d="M0 -9 L0 -1.5" fill="none" {...INK} strokeWidth={2} />
        </g>
      </g>
    </Body>
  );
}

function BunnyEye({ x }: { x: number }) {
  const y = -31;
  return (
    <Eye
      x={x}
      y={y}
      open={
        <>
          <ellipse cx={x} cy={y} rx={10} ry={13} fill="white" {...INK} strokeWidth={3} />
          <ellipse cx={x} cy={y + 1.5} rx={5.5} ry={7.5} className="fill-ink" />
          <circle cx={x - 1.5} cy={y - 2.5} r={2.3} fill="white" />
        </>
      }
      happy={<path d={`M${x - 9} ${y + 4} Q${x} ${y - 11} ${x + 9} ${y + 4}`} fill="none" {...INK} strokeWidth={4} />}
    />
  );
}

function Hand({ side }: { side: 'l' | 'r' }) {
  return (
    <g data-av={`hand-${side}`} fill="white" {...INK}>
      <rect data-av={`finger-${side}`} x={2} y={-4.5} width={17} height={9} rx={4.5} />
      <circle r={8.5} />
    </g>
  );
}

const happily = (ms: number) => (rig: { smile(ms: number): void }) => rig.smile(ms);
const FLY: Move = { id: 'fly', label: 'Fly', ms: 2600, also: happily(2600) };
const LICK: Move = { id: 'lick', label: 'Lick', ms: 1800, also: happily(1800) };
const TWIRL: Move = { id: 'twirl', label: 'Twirl', ms: 1600, also: happily(1600) };

export const bunny: Character = {
  id: 'bunny',
  name: 'Melissa',
  label: 'Child',
  shape: {
    hands: { l: [-50, 40], r: [42, 44] },
    shoulder: SHOULDER.x,
    shoulderY: SHOULDER.y,
    shadow: 46,
    reach: 44,
    arm: 58,
    cheer: [46, -2],
    wave: [50, 2],
    sway: 0.6,
    gesture: 0.6,
    spring: 470,
    squash: 1.2,
    mouth: [2, 8],
    center: [0, 10],
    top: -116,
    handScale: 0.6,
  },
  Art,

  animate(root) {
    const q = finder(root);
    const head = q('head');
    const feet = q('feet');
    const prop = q('prop');
    const whir = q('whir');
    const lolli = q('lolli');
    const swirl = q('swirl');
    const blush = q('blush');
    const tongue = q('tongue');
    const arms = { l: q('arm-l'), r: q('arm-r') };
    let blades = 0;
    let rpm = 7;
    let turn = 0;
    let twist = 1;
    let stick = -22;

    return (f) => {
      const fly = f.act === 'fly' ? hold(f.actP, 0.28) : 0;
      const lick = f.act === 'lick' ? hold(f.actP, 0.25) : 0;
      const twirl = f.act === 'twirl' ? hold(f.actP, 0.2) : 0;

      // propeller: ticks over, whirs when she's pleased or off the ground
      const fast = f.act === 'fly' || f.cheering || f.air > 8;
      rpm = toward(rpm, fast ? 46 : f.happy ? 24 : 7, 5, f.dt);
      blades += rpm * f.dt;
      const blur = clamp((rpm - 18) / 22);
      prop.setAttribute('transform', `translate(0 -109) scale(${Math.cos(blades)} 1)`);
      prop.setAttribute('opacity', String(1 - blur * 0.75));
      whir.setAttribute('opacity', String(blur * 0.6));

      // head bobbles; feet dangle in the air; cheeks glow when she's happy
      head.setAttribute('transform', `rotate(${Math.sin(f.t * 2.2) * 2 - f.tilt * 0.3 + (f.talking ? Math.sin(f.t * 9) * f.voice * 4 : 0)} 0 20)`);
      const dangle = clamp(f.air / 30) + fly;
      feet.setAttribute('transform', `translate(0 ${Math.min(1, dangle) * 5}) rotate(${Math.sin(f.t * 7) * 5 * Math.min(1, dangle)} 0 70)`);
      blush.setAttribute('opacity', String(f.happy ? 1 : 0.75));
      tongue.style.display = lick > 0.5 ? '' : 'none';

      // the lollipop rides in her left hand: it sways, points like a wand, and its swirl turns
      twist = toward(twist, twirl ? 16 : f.happy || f.cheering ? 5 : 1, 4, f.dt);
      turn += twist * f.dt;
      swirl.setAttribute('transform', `rotate(${(turn * 57.3) % 360})`);
      const aimed = f.pointing && f.pointing.x < 0;
      const want = aimed
        ? (Math.atan2(f.pointing!.y - f.hands.l.y, f.pointing!.x - f.hands.l.x) * 180) / Math.PI + 90
        : lick
          ? 15 + Math.sin(f.actT * 10) * 4
          : -22 + Math.sin(f.t * 1.5) * 3 + f.tilt * 0.8 + (f.cheering ? Math.sin(f.t * 16) * 8 : 0);
      stick = toward(stick, want, 10, f.dt);
      lolli.setAttribute('transform', `translate(${f.hands.l.x} ${f.hands.l.y}) rotate(${stick})`);

      for (const side of ['l', 'r'] as const) {
        const sign = side === 'l' ? -1 : 1;
        arms[side].setAttribute('d', `M${sign * SHOULDER.x} ${SHOULDER.y} L${f.hands[side].x} ${f.hands[side].y}`);
      }

      if (fly) return { lift: fly * 54 + Math.sin(f.t * 9) * 2 * fly, lean: Math.sin(f.t * 3.1) * 5 * fly };
      if (lick) return { hands: { l: [-60, 78] } };
      if (twirl) return { hands: { l: [-58, 6] } };
    };
  },

  moves: [FLY, LICK, TWIRL],
  idle: (rig, stage) =>
    pick([
      [30, () => stroll(rig, stage)],
      [16, () => rig.bounce(Math.random() < 0.5 ? 1 : 2)],
      [15, () => play(rig, LICK)],
      [13, () => play(rig, FLY)],
      [12, () => play(rig, TWIRL)],
      [8, () => glance(rig, stage)],
      [6, () => rig.wave(1300)],
    ]),
  tapLines: MELISSA_LINES,
};
