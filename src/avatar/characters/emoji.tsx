import { Body, Eye, finder, glance, hold, pick, play, stroll, toward, type Character, type Move } from './parts';
import { MELISSA_LINES } from './melissa';

// Blue guy: Melissa as a blue ball of astonishment: huge eyes, a small "o" of a mouth, and two mitts
// that fly to the top of her head when it all gets too much. She bounces like a rubber ball,
// her pupils dart about, and she wipes her brow when a line is safely said.
const BLUE = '#2385e6';
const BLUE_DARK = '#1869c6';
const BLUE_DEEP = '#0e3f7c';
const MITT = '#bccbe0';
const MITT_SHADE = '#94a8c5';
const R = 70;
const CY = 18;
const EYE = { x: 25, y: -5 };
const MOUTH_Y = 44;

function Art() {
  return (
    <Body
      shadow={58}
      loose={
        <>
          <Mitt side="l" />
          <Mitt side="r" />
          <path data-av="drop" d="M0 -10 C5 -3 7 1 7 4 A7 7 0 0 1 -7 4 C-7 1 -5 -3 0 -10Z" fill="#d4ecff" style={{ display: 'none' }} />
        </>
      }
    >
      <circle cx={0} cy={CY} r={R} fill={BLUE} />
      <path d="M-63.2 48 A70 70 0 0 0 63.2 48 A98 98 0 0 1 -63.2 48Z" fill={BLUE_DARK} />
      <path d="M-52 -8 C-46 -28 -30 -41 -10 -45" fill="none" stroke="white" strokeOpacity={0.45} strokeWidth={7} strokeLinecap="round" />
      <g data-av="face">
        <BigEye x={-EYE.x} />
        <BigEye x={EYE.x} />
        <ellipse data-av="mouth" cx={0} cy={MOUTH_Y} rx={8} ry={6} fill={BLUE_DEEP} />
        <ellipse data-av="tongue" cx={0} cy={MOUTH_Y} rx={5} ry={2} fill="#8cc1f7" style={{ display: 'none' }} />
        <path data-av="grin" d={`M-17 ${MOUTH_Y - 9} Q0 ${MOUTH_Y + 17} 17 ${MOUTH_Y - 9}Z`} fill={BLUE_DEEP} strokeLinejoin="round" style={{ display: 'none' }} />
      </g>
    </Body>
  );
}

function BigEye({ x }: { x: number }) {
  const y = EYE.y;
  return (
    <Eye
      x={x}
      y={y}
      open={
        <g data-av="ball">
          <circle cx={x} cy={y} r={22.5} fill="white" />
          <g data-av="pupil">
            <circle cx={x} cy={y} r={9.5} className="fill-ink" />
            <circle cx={x - 3.2} cy={y - 3.8} r={3.3} fill="white" />
          </g>
        </g>
      }
      happy={<path d={`M${x - 16} ${y + 7} Q${x} ${y - 17} ${x + 16} ${y + 7}`} fill="none" stroke="white" strokeWidth={6.5} strokeLinecap="round" />}
    />
  );
}

function Mitt({ side }: { side: 'l' | 'r' }) {
  return (
    <g data-av={`hand-${side}`}>
      <rect data-av={`finger-${side}`} x={8} y={-6} width={28} height={12} rx={6} fill={MITT} />
      <ellipse cy={3} rx={24} ry={13} fill={MITT_SHADE} />
      <ellipse rx={24} ry={12.5} fill={MITT} />
    </g>
  );
}

const GASP: Move = { id: 'gasp', label: 'Gasp', ms: 1900 };
const DART: Move = { id: 'dart', label: 'Dart eyes', ms: 1600 };
const PHEW: Move = { id: 'phew', label: 'Phew', ms: 1800, also: (rig) => rig.smile(1800) };
const WOBBLE: Move = { id: 'wobble', label: 'Wobble', ms: 1400 };

export const emoji: Character = {
  id: 'emoji',
  name: 'Melissa',
  label: 'Blue guy',
  shape: {
    hands: { l: [-87, 18], r: [87, 18] },
    shoulder: 42,
    shoulderY: 12,
    shadow: 58,
    reach: 96,
    cheer: [70, -48],
    wave: [86, -40],
    spring: 500,
    squash: 1.5,
    center: [0, CY],
    top: CY - R,
  },
  Art,

  animate(root) {
    const q = finder(root);
    const balls = [...root.querySelectorAll<SVGGElement>('[data-av="ball"]')];
    const pupils = [...root.querySelectorAll<SVGGElement>('[data-av="pupil"]')];
    const mouth = q<SVGEllipseElement>('mouth');
    const tongue = q<SVGEllipseElement>('tongue');
    const grin = q('grin');
    const drop = q('drop');
    let rx = 8;
    let ry = 6;

    return (f) => {
      const gasp = f.act === 'gasp' ? hold(f.actP, 0.13) : 0;
      const dart = f.act === 'dart' ? hold(f.actP, 0.2) : 0;
      const phew = f.act === 'phew' ? hold(f.actP, 0.2) : 0;
      const wobble = f.act === 'wobble' ? hold(f.actP, 0.25) : 0;

      // eyes: they pop and the pupils shrink in a gasp; otherwise the pupils rove and dart
      const px = f.look.x * 1.4 + dart * Math.sin(f.actT * 13) * 8;
      const py = f.look.y * 1.4 - gasp * 5;
      balls.forEach((ball, i) => {
        const x = (i === 0 ? -1 : 1) * EYE.x;
        ball.setAttribute('transform', `translate(${x} ${EYE.y}) scale(${1 + gasp * 0.1}) translate(${-x} ${-EYE.y})`);
        pupils[i].setAttribute('transform', `translate(${x + px} ${EYE.y + py}) scale(${1 - gasp * 0.3}) translate(${-x} ${-EYE.y})`);
      });

      // mouth: a small "o", stretched tall by the voice or a gasp; a grin when she's pleased
      const grinning = f.happy && !f.talking && !gasp;
      rx = toward(rx, gasp ? 14 : f.talking ? 11 : 8, 22, f.dt);
      ry = toward(ry, gasp ? 21 : f.talking ? 3 + f.voice * 17 : 6, 26, f.dt);
      mouth.style.display = grinning ? 'none' : '';
      grin.style.display = grinning ? '' : 'none';
      mouth.setAttribute('rx', String(rx));
      mouth.setAttribute('ry', String(ry));
      mouth.setAttribute('cy', String(MOUTH_Y + (ry - 6) * 0.25));
      tongue.style.display = !grinning && ry > 9 ? '' : 'none';
      tongue.setAttribute('cy', String(MOUTH_Y + (ry - 6) * 0.25 + ry * 0.58));
      tongue.setAttribute('rx', String(rx * 0.6));
      tongue.setAttribute('ry', String(ry * 0.24));

      // a bead of sweat runs off as she recovers
      drop.style.display = phew ? '' : 'none';
      if (phew) {
        drop.setAttribute('transform', `translate(${60 + f.actP * 6} ${-36 + f.actP * f.actP * 60})`);
        drop.setAttribute('opacity', String(Math.min(1, (1 - f.actP) * 3)));
      }

      if (gasp) {
        const shake = Math.sin(f.t * 46) * 1.7 * gasp;
        return { dx: shake, grow: 1 + gasp * 0.04, hands: { l: [-42, -50, -27], r: [42, -50, 27] } };
      }
      if (phew) return { hands: { l: [-38 + Math.sin(f.actT * 8) * 12, -52, -20] } };
      if (wobble) return { lean: Math.sin(f.actT * 9) * 13 * wobble };
      if (dart) return { dx: Math.sin(f.t * 40) * 0.8 * dart };
    };
  },

  moves: [GASP, DART, PHEW, WOBBLE],
  idle: (rig, stage) =>
    pick([
      [30, () => stroll(rig, stage)],
      [20, () => play(rig, GASP)],
      [16, () => play(rig, DART)],
      [12, () => play(rig, WOBBLE)],
      [12, () => rig.bounce(Math.random() < 0.5 ? 1 : 3)],
      [10, () => glance(rig, stage)],
    ]),
  onSpoken: (rig) => play(rig, PHEW),
  tapLines: MELISSA_LINES,
};
