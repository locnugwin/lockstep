import { Body, Eye, clamp, finder, glance, hold, pick, play, stroll, toward, type Character, type Move } from './parts';
import { MELISSA_LINES } from './melissa';

// Lil pup: Melissa as a fluffy white puppy, sitting up and listening. All fluff is clouds of circles.
// Her tail wags (harder when she's pleased or talking), her ears flop as she bounds about,
// and she cocks her head, pants, wiggles and sits up to beg.
const FUR = '#fcfbf8';
const SHADE = '#c2cbda';
const EAR = '#ebe7df';
const EAR_SHADE = '#b9bfcc';

type Puff = [x: number, y: number, r: number];
const TAIL: Puff[] = [[34, 64, 10], [45, 53, 12], [54, 40, 13], [58, 25, 12]];
const BODY: Puff[] = [[0, 52, 36], [-23, 64, 24], [23, 64, 24], [0, 32, 27]];
const HEAD: Puff[] = [[0, -50, 42], [-20, -80, 20], [2, -89, 22], [24, -80, 20], [-33, -38, 22], [33, -38, 22], [0, -24, 26]];
const EAR_L: Puff[] = [[-42, -68, 15], [-51, -52, 16], [-53, -34, 14], [-50, -19, 11]];
const EAR_PIVOT = { x: 34, y: -78 };
const NECK = '0 -8';
const CHEST = { x: 12, y: 42 };

/** A cloud of fur, with a rim of shade showing underneath it. */
function Fluff({ puffs, fill = FUR, shade = SHADE }: { puffs: Puff[]; fill?: string; shade?: string }) {
  return (
    <>
      <g fill={shade}>
        {puffs.map(([x, y, r], i) => (
          <circle key={i} cx={x} cy={y + 4} r={r + 0.5} />
        ))}
      </g>
      <g fill={fill}>
        {puffs.map(([x, y, r], i) => (
          <circle key={i} cx={x} cy={y} r={r} />
        ))}
      </g>
    </>
  );
}

const mirror = (puffs: Puff[]): Puff[] => puffs.map(([x, y, r]) => [-x, y, r]);

function Art() {
  return (
    <Body
      shadow={52}
      loose={
        <>
          {/* front legs, from the chest to wherever the paws are */}
          <g fill="none" strokeLinecap="round">
            <path data-av="leg-l" stroke={SHADE} strokeWidth={22} />
            <path data-av="leg-r" stroke={SHADE} strokeWidth={22} />
            <path data-av="fur-l" stroke={FUR} strokeWidth={18} />
            <path data-av="fur-r" stroke={FUR} strokeWidth={18} />
          </g>
          <Paw side="l" />
          <Paw side="r" />
        </>
      }
    >
      <g data-av="tail">
        <Fluff puffs={TAIL} />
      </g>
      <Fluff puffs={[[-31, 82, 9], [31, 82, 9]]} />
      <Fluff puffs={BODY} />
      <g data-av="head">
        <Fluff puffs={HEAD} />
        <g data-av="ear-l">
          <Fluff puffs={EAR_L} fill={EAR} shade={EAR_SHADE} />
        </g>
        <g data-av="ear-r">
          <Fluff puffs={mirror(EAR_L)} fill={EAR} shade={EAR_SHADE} />
        </g>
        <g data-av="face">
          <circle cx={0} cy={-31} r={17} fill="white" />
          <PuppyEye x={-17} y={-55} />
          <PuppyEye x={17} y={-55} />
          <g data-av="smile" fill="none" className="stroke-ink" strokeWidth={2.8} strokeLinecap="round">
            <path d="M0 -33 L0 -27 M-9 -28 Q-4.5 -21 0 -27 Q4.5 -21 9 -28" />
          </g>
          <ellipse data-av="open" cx={0} cy={-22} rx={7.5} ry={5} fill="#5b2b3a" style={{ display: 'none' }} />
          <ellipse data-av="tongue" cx={0} cy={-19} rx={4.5} ry={4} fill="#e88a9a" style={{ display: 'none' }} />
          <ellipse cx={0} cy={-38} rx={8.5} ry={6.5} className="fill-ink" />
          <ellipse cx={-2.5} cy={-40.5} rx={2.6} ry={1.5} fill="white" opacity={0.6} />
        </g>
      </g>
    </Body>
  );
}

function PuppyEye({ x, y }: { x: number; y: number }) {
  return (
    <Eye
      x={x}
      y={y}
      open={
        <>
          <circle cx={x} cy={y} r={6.5} className="fill-ink" />
          <circle cx={x - 2} cy={y - 2.2} r={2.1} fill="white" />
        </>
      }
      happy={<path d={`M${x - 7} ${y + 2} Q${x} ${y - 8} ${x + 7} ${y + 2}`} fill="none" className="stroke-ink" strokeWidth={4} strokeLinecap="round" />}
    />
  );
}

function Paw({ side }: { side: 'l' | 'r' }) {
  return (
    <g data-av={`hand-${side}`}>
      <rect data-av={`finger-${side}`} x={2} y={-6} width={20} height={12} rx={6} fill={FUR} />
      <ellipse cy={1} rx={14.5} ry={11} fill={SHADE} />
      <ellipse cy={-1} rx={12.5} ry={9} fill={FUR} />
      <path d="M-4 1 L-4 6 M4 1 L4 6" fill="none" stroke={SHADE} strokeWidth={2.2} strokeLinecap="round" />
    </g>
  );
}

const happily = (ms: number) => (rig: { smile(ms: number): void }) => rig.smile(ms);
const TILT: Move = { id: 'tilt', label: 'Head tilt', ms: 1900 };
const PANT: Move = { id: 'pant', label: 'Pant', ms: 2300, also: happily(2300) };
const WIGGLE: Move = { id: 'wiggle', label: 'Wiggle', ms: 1300, also: happily(1300) };
const BEG: Move = { id: 'beg', label: 'Sit up', ms: 1900, also: happily(1900) };

export const dog: Character = {
  id: 'dog',
  name: 'Melissa',
  label: 'Lil pup',
  shape: {
    hands: { l: [-13, 79], r: [13, 79] },
    shoulder: CHEST.x,
    shoulderY: CHEST.y,
    shadow: 52,
    reach: 62,
    cheer: [20, 8],
    wave: [38, 14],
    sway: 0.25,
    gesture: 0.55,
    mouth: [2, 9],
    center: [0, 0],
    top: -111,
    handScale: 0.5,
    arm: 82,
  },
  Art,

  animate(root) {
    const q = finder(root);
    const tail = q('tail');
    const head = q('head');
    const ears = [q('ear-l'), q('ear-r')];
    const smile = q('smile');
    const open = q<SVGEllipseElement>('open');
    const tongue = q<SVGEllipseElement>('tongue');
    const legs = { l: [q('leg-l'), q('fur-l')], r: [q('leg-r'), q('fur-r')] };
    let wag = 0;
    let speed = 5;
    let swing = 9;
    let flop = 0;
    let cock = -4;
    let side = 1;
    let was: string | null = null;

    return (f) => {
      if (f.act === 'tilt' && was !== 'tilt') side = -side;
      was = f.act;
      const tilt = f.act === 'tilt' ? hold(f.actP, 0.2) : 0;
      const pant = f.act === 'pant' ? hold(f.actP, 0.12) : 0;
      const wiggle = f.act === 'wiggle' ? hold(f.actP, 0.2) : 0;
      const beg = f.act === 'beg' ? hold(f.actP, 0.2) : 0;

      // tail: a slow sweep, a blur when she's pleased
      const excited = f.happy || f.talking || f.cheering || f.waving || pant > 0 || wiggle > 0 || beg > 0;
      speed = toward(speed, excited ? 21 : 5, 6, f.dt);
      swing = toward(swing, excited ? 24 : 9, 6, f.dt);
      wag += f.dt * speed;
      tail.setAttribute('transform', `rotate(${Math.sin(wag) * swing} 27 66)`);

      // ears lift as she drops and flatten as she rises; the head cocks to one side to listen
      flop = toward(flop, clamp(-f.vy * 0.07, -8, 34) + f.moving * 6, 12, f.dt);
      cock = toward(cock, tilt ? side * 15 * tilt : -4 + f.look.x * 1.3, 9, f.dt);
      head.setAttribute('transform', `rotate(${cock + wiggle * Math.sin(f.actT * 26) * -3} ${NECK})`);
      ears.forEach((ear, i) => {
        const sign = i === 0 ? 1 : -1;
        const drift = Math.sin(f.t * 2.3 + i) * 1.5 - cock * 0.5 * sign;
        ear.setAttribute('transform', `rotate(${sign * (flop + drift)} ${-sign * EAR_PIVOT.x} ${EAR_PIVOT.y})`);
      });

      // mouth: the rig opens it for speech; panting opens it too, tongue out
      const panting = pant > 0 && !f.talking;
      if (panting) {
        smile.style.display = 'none';
        open.style.display = '';
        open.setAttribute('ry', String(6 + Math.sin(f.t * 15) * 1.2));
      }
      const gape = panting ? 1 : f.talking ? clamp(f.voice * 1.6) : 0;
      tongue.style.display = gape > 0.15 ? '' : 'none';
      tongue.setAttribute('cy', String(panting ? -16 + Math.sin(f.t * 15) * 1.5 : -20 + f.voice * 4));
      tongue.setAttribute('ry', String(panting ? 7 : 1.5 + gape * 4));

      for (const side of ['l', 'r'] as const) {
        const sx = (side === 'l' ? -1 : 1) * CHEST.x;
        for (const leg of legs[side]) leg.setAttribute('d', `M${sx} ${CHEST.y} L${f.hands[side].x} ${f.hands[side].y - 4}`);
      }

      return {
        lean: wiggle * Math.sin(f.actT * 26) * 5,
        dx: wiggle * Math.sin(f.actT * 26) * 2,
        hands: beg ? { l: [-20, 12 + Math.sin(f.t * 11) * 3], r: [20, 12 - Math.sin(f.t * 11) * 3] } : undefined,
      };
    };
  },

  moves: [TILT, PANT, WIGGLE, BEG],
  idle: (rig, stage) =>
    pick([
      [34, () => stroll(rig, stage)],
      [18, () => play(rig, TILT)],
      [14, () => play(rig, PANT)],
      [10, () => play(rig, WIGGLE)],
      [8, () => play(rig, BEG)],
      [8, () => rig.bounce(2)],
      [8, () => glance(rig, stage)],
    ]),
  onSpoken: (rig) => play(rig, WIGGLE),
  tapLines: MELISSA_LINES,
};
