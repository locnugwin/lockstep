import { Body, clamp, finder, glance, hold, pick, play, stroll, toward, type Character, type Move } from './parts';
import { MELISSA_LINES } from './melissa';

// Skull: Melissa as a skull, and nothing but: no body, no hands. It hangs in the air in a cloud of
// dark, turned three-quarters, one eye bulging out of its socket and the jaw hanging open.
// The jaw swings on its hinge to talk and chatters when pleased; the eye strains and stares;
// it glides instead of hopping, rolls right over, and looms in close. With no hands, it
// leans toward what it points at and rocks from side to side to wave.
const BONE = '#f1eee6';
const BONE_SHADE = '#cbc6b9';
const DARK = '#1f232b';
const CRANIUM =
  'M-64 -34 C-68 -86 -30 -122 14 -120 C50 -118 72 -92 70 -58 C69 -44 64 -34 60 -26 L58 -2 Q57 8 48 8 L4 8 Q-6 8 -10 0 L-14 -8 C-40 -6 -62 -14 -64 -34Z';
const JAW = 'M-15 -3 L-3 -3 L4 23 Q6 30 14 30 L50 30 Q58 30 58 38 L58 42 Q58 52 46 52 L8 52 Q-4 52 -8 40Z';
const HINGE = '-9 -3';
const EYE = { x: 18, y: -50 };
const SMOKE = Array.from({ length: 9 }, (_, i) => (i / 9) * Math.PI * 2);

function Art() {
  return (
    <Body shadow={56}>
      {/* the dark it hangs in */}
      <g data-av="smoke" fill={DARK}>
        <circle cx={2} cy={-28} r={90} />
        {SMOKE.map((a, i) => (
          <circle key={i} cx={2 + Math.cos(a) * 80} cy={-28 + Math.sin(a) * 80} r={i % 2 ? 24 : 29} />
        ))}
      </g>
      <g data-av="jaw">
        <path d={JAW} fill={BONE} />
        <path d="M2 40 L46 44" fill="none" stroke={BONE_SHADE} strokeWidth={5} strokeLinecap="round" />
        {[13, 21.4, 29.8, 38.2, 46.6].map((x) => (
          <rect key={x} x={x} y={21} width={7.4} height={12} rx={2.6} fill={BONE} />
        ))}
      </g>
      {[7, 15.5, 24, 32.5, 41, 49.5].map((x) => (
        <rect key={x} x={x} y={5} width={7.5} height={13} rx={2.6} fill={BONE} />
      ))}
      <path d={CRANIUM} fill={BONE} />
      <path d="M-50 -30 C-36 -18 -18 -16 -4 -18 M-6 -4 C12 -12 34 -10 48 -2" fill="none" stroke={BONE_SHADE} strokeWidth={5} strokeLinecap="round" />
      <path d="M-46 -62 C-40 -86 -22 -102 0 -107" fill="none" stroke="white" strokeOpacity={0.8} strokeWidth={6} strokeLinecap="round" />
      {/* sockets and nose */}
      <ellipse cx={16} cy={-50} rx={24} ry={22} fill={DARK} />
      <ellipse cx={61} cy={-53} rx={7} ry={14} fill={DARK} />
      <path d="M45 -28 Q51 -16 50 -9 Q44 -4 38 -9 Q38 -18 45 -28Z" fill={DARK} />
      <g data-av="face">
        <g data-av="eyeball">
          <circle cx={EYE.x} cy={EYE.y} r={16} fill="white" stroke={BONE_SHADE} strokeWidth={1.5} />
          <g data-av="pupil">
            <circle cx={EYE.x + 3} cy={EYE.y} r={6.5} fill="#8a93a3" />
            <circle cx={EYE.x + 3} cy={EYE.y} r={3.4} className="fill-ink" />
            <circle cx={EYE.x + 1} cy={EYE.y - 2.5} r={1.6} fill="white" />
          </g>
        </g>
      </g>
    </Body>
  );
}

const CHATTER: Move = { id: 'chatter', label: 'Chatter', ms: 1100 };
const BULGE: Move = { id: 'bulge', label: 'Bulge', ms: 1500 };
const ROLL: Move = { id: 'roll', label: 'Roll over', ms: 1000 };
const LOOM: Move = { id: 'loom', label: 'Loom', ms: 2000 };

export const skull: Character = {
  id: 'skull',
  name: 'Melissa',
  label: 'Skull',
  shape: {
    hands: { l: [-70, 0], r: [70, 0] },
    shoulder: 0,
    shoulderY: -30,
    shadow: 56,
    gait: 'float',
    hover: [20, 5],
    spring: 300,
    squash: 0.35,
    center: [2, -28],
    top: -122,
    turns: true,
  },
  Art,

  animate(root) {
    const q = finder(root);
    const jaw = q('jaw');
    const smoke = q('smoke');
    const eyeball = q('eyeball');
    const pupil = q('pupil');
    let gape = 9;
    let lean = 0;
    let cheered = -10;
    let wasCheering = false;

    return (f) => {
      const chatter = f.act === 'chatter' ? hold(f.actP, 0.15) : 0;
      const bulge = Math.max(f.act === 'bulge' ? hold(f.actP, 0.2) : 0, f.act === 'loom' ? hold(f.actP, 0.3) * 0.6 : 0);
      const loom = f.act === 'loom' ? hold(f.actP, 0.3) : 0;
      if (f.cheering && !wasCheering) cheered = f.t;
      wasCheering = f.cheering;
      const cheer = clamp((f.t - cheered) / 1.4);

      // jaw: hangs open, drops with the voice and with a climb, clacks to chatter, wave or grin
      const clack = Math.max(chatter, f.waving || f.happy ? 1 : 0);
      const slack = 9 + clamp(f.vy * 0.03, -6, 10) + loom * 14;
      const open = f.talking ? 4 + f.voice * 30 : slack * (1 - clack) + Math.abs(Math.sin(f.t * 24)) * 16 * clack;
      gape = toward(gape, open, 34, f.dt);
      jaw.setAttribute('transform', `rotate(${gape} ${HINGE})`);

      // the eye: always straining a little, and now and then right out of its socket
      const strain = 1 + Math.sin(f.t * 2.6) * 0.04 + bulge * 0.42;
      const quiver = bulge * Math.sin(f.t * 52) * 1.1;
      eyeball.setAttribute('transform', `translate(${EYE.x + quiver} ${EYE.y}) scale(${strain}) translate(${-EYE.x} ${-EYE.y})`);
      pupil.setAttribute('transform', `translate(${EYE.x + f.look.x * 0.9} ${EYE.y + f.look.y * 0.9}) scale(${1 - bulge * 0.35}) translate(${-EYE.x} ${-EYE.y})`);

      smoke.setAttribute('transform', `rotate(${f.t * 9} 2 -28) scale(${1 + Math.sin(f.t * 1.3) * 0.015})`);

      // no hands: lean toward what's pointed at, rock to wave
      lean = toward(lean, f.pointing ? clamp(f.pointing.x * 0.12, -16, 16) : f.waving ? Math.sin(f.t * 13) * 10 : 0, 10, f.dt);
      const turn = f.act === 'roll' ? f.actP : cheer;
      const eased = turn * turn * (3 - 2 * turn);
      return {
        lean,
        spin: (f.act === 'roll' ? 360 : 720) * (eased % 1),
        grow: 1 + loom * 0.26,
        lift: loom * -6,
      };
    };
  },

  moves: [CHATTER, BULGE, ROLL, LOOM],
  idle: (rig, stage) =>
    pick([
      [30, () => stroll(rig, stage)],
      [16, () => play(rig, BULGE)],
      [15, () => play(rig, CHATTER)],
      [12, () => play(rig, LOOM)],
      [12, () => play(rig, ROLL)],
      [8, () => glance(rig, stage)],
      [7, () => {}],
    ]),
  onSpeak: (rig) => rig.act(BULGE.id, 700),
  onSpoken: (rig) => play(rig, CHATTER),
  tapLines: MELISSA_LINES,
};
