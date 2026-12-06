import { Body, clamp, finder, hold, joint, pick, play, stroll, toward, type Character, type Move } from './parts';

// Clyde. Just Clyde. A stick figure with a ring for a head, a green cap and a green shirt.
// He has no face, so the cap does his talking: it flaps like a lid with each syllable.
// He walks rather than hops, and keeps his gestures to a minimum.
const GREEN = '#2f6f3a';
const GREEN_LIGHT = '#4d9457';
const HEAD_Y = -98;
const CAP = 'M-37 -105 C-37 -127 -21 -140 0 -140 C21 -140 37 -127 37 -105 Q37 -102 33 -102 L-33 -102 Q-37 -102 -37 -105Z';
const SHIRT = 'M-14 -37 Q-15 -43 -8 -43 L8 -43 Q15 -43 14 -37 L11 -5 Q10 1 4 1 L-4 1 Q-10 1 -11 -5Z';
const SHOULDER = { x: 11, y: -31 };
const HIP_Y = 2;
const ARM = 36; // upper arm and forearm
const LEG = 43.2; // thigh and shin
const STANCE = 13;

function Art() {
  return (
    <Body
      shadow={40}
      loose={
        <g className="stroke-ink" fill="none" strokeWidth={7} strokeLinecap="round" strokeLinejoin="round">
          <path data-av="arm-l" />
          <path data-av="arm-r" />
          <Hand side="l" />
          <Hand side="r" />
        </g>
      }
    >
      <g className="stroke-ink" fill="none" strokeWidth={8} strokeLinecap="round" strokeLinejoin="round">
        <path data-av="leg-l" />
        <path data-av="leg-r" />
        {/* spine and neck */}
        <path d={`M0 ${HIP_Y} L0 -66`} />
      </g>
      <path d={SHIRT} fill={GREEN} />
      <path d="M-8 -36 L-6 -12" fill="none" stroke={GREEN_LIGHT} strokeWidth={4} strokeLinecap="round" />
      <g data-av="head">
        <circle cx={0} cy={HEAD_Y} r={29.5} fill="none" className="stroke-ink" strokeWidth={9} />
        <g data-av="cap">
          <path d={CAP} fill={GREEN} />
          <path d="M-27 -110 C-26 -122 -17 -131 -5 -133" fill="none" stroke={GREEN_LIGHT} strokeWidth={5} strokeLinecap="round" />
        </g>
      </g>
    </Body>
  );
}

function Hand({ side }: { side: 'l' | 'r' }) {
  return (
    <g data-av={`hand-${side}`}>
      <path data-av={`finger-${side}`} d="M0 0 L14 0" strokeWidth={5.5} />
      <circle r={5} className="fill-ink" stroke="none" />
    </g>
  );
}

const TIP: Move = { id: 'tip', label: 'Tip cap', ms: 1500 };
const SHRUG: Move = { id: 'shrug', label: 'Shrug', ms: 1400 };
const LEAN: Move = { id: 'lean', label: 'Lean', ms: 2600 };

export const clyde: Character = {
  id: 'clyde',
  name: 'Clyde',
  label: 'Clyde',
  // ElevenLabs' stock "Clyde" voice
  voiceId: '2EiwWnXFnvU5JabPnv8n',
  shape: {
    hands: { l: [-39, 34], r: [39, 34] },
    shoulder: SHOULDER.x,
    shoulderY: SHOULDER.y,
    shadow: 40,
    gait: 'walk',
    arm: ARM * 2 - 1,
    reach: ARM * 2 - 1,
    cheer: [42, -98],
    wave: [46, -74],
    sway: 0.4,
    gesture: 0.45,
    spring: 330,
    squash: 0.5,
    center: [0, -20],
    top: -140,
    handScale: 1.35,
    foot: 6,
  },
  Art,

  animate(root) {
    const q = finder(root);
    const head = q('head');
    const cap = q('cap');
    const arms = { l: q<SVGPathElement>('arm-l'), r: q<SVGPathElement>('arm-r') };
    const legs = { l: q<SVGPathElement>('leg-l'), r: q<SVGPathElement>('leg-r') };
    let lid = 0;
    let pop = 0;

    return (f) => {
      const tip = f.act === 'tip' ? hold(f.actP, 0.3) : 0;
      const shrug = f.act === 'shrug' ? hold(f.actP, 0.3) : 0;
      const lean = f.act === 'lean' ? hold(f.actP, 0.18) : 0;

      // the cap: a lid that lifts at the front with the voice, pops when he's pleased, and can be tipped
      lid = toward(lid, f.talking ? 3 + f.voice * 24 : 0, 30, f.dt);
      pop = toward(pop, f.happy ? Math.abs(Math.sin(f.t * 10)) * 7 : 0, 18, f.dt);
      const capUp = pop + tip * 10 + clamp(f.vy * 0.012, -3, 6);
      cap.setAttribute('transform', `translate(0 ${-capUp}) rotate(${-lid - tip * 16} -33 -102)`);
      // no eyes to look with: the whole head turns a little toward what he's watching
      head.setAttribute('transform', `translate(${f.look.x * 0.9} ${f.look.y * 0.5 + shrug * 5}) rotate(${f.look.x * 1.6 - lean * 8} 0 -66)`);

      // legs: stride when walking, tuck in the air, and bend at the knee as the body sinks into a crouch
      // (the rig lowers all of him by `sink`, so the feet come up by as much to stay on the floor)
      const tuck = clamp((f.air - 4) / 40);
      const sink = f.sink ?? 0;
      const heel = ((f.heel ?? 0) * Math.PI) / 180;
      const knee = f.dir >= 0 ? -1 : 1;
      for (const side of ['l', 'r'] as const) {
        const sign = side === 'l' ? -1 : 1;
        const swing = f.stride + (sign > 0 ? Math.PI : 0);
        const x = sign * STANCE * (1 - f.moving * 0.45) + Math.sin(swing) * 15 * f.moving * Math.sign(f.dir || 1) + sign * tuck * 9;
        const y = Math.min(HIP_Y + LEG * 2 - 0.5, 86 - sink) - Math.max(0, Math.cos(swing)) * 9 * f.moving - tuck * 20;
        const [kx, ky] = joint(0, HIP_Y, x, y, LEG, LEG, f.moving > 0.05 ? knee : sign > 0 ? -1 : 1);
        const toe = f.moving > 0.3 ? Math.sign(f.dir || 1) : sign;
        // up on his toes, the foot points down from the ankle
        legs[side].setAttribute('d', `M0 ${HIP_Y} L${kx} ${ky} L${x} ${y} L${x + toe * 9 * Math.cos(heel)} ${y + 9 * Math.sin(heel)}`);
      }

      // arms follow the hands, elbows out
      for (const side of ['l', 'r'] as const) {
        const sign = side === 'l' ? -1 : 1;
        const hand = f.hands[side];
        const sx = sign * SHOULDER.x;
        const sy = SHOULDER.y + shrug * -5;
        // elbows out when the arm hangs or reaches up, down when it's held out to the side
        const [ex, ey] = [joint(sx, sy, hand.x, hand.y, ARM, ARM, 1), joint(sx, sy, hand.x, hand.y, ARM, ARM, -1)].sort(
          (a, b) => b[1] + sign * b[0] * 0.5 - (a[1] + sign * a[0] * 0.5),
        )[0];
        arms[side].setAttribute('d', `M${sx} ${sy} L${ex} ${ey} L${hand.x} ${hand.y}`);
      }

      if (tip) return { hands: { r: [32, -100 - tip * 3] } };
      if (shrug) return { hands: { l: [-52, -22], r: [52, -22] } };
      if (lean) return { lean: lean * 9, hands: { l: [-19, -2] } };
    };
  },

  moves: [TIP, SHRUG, LEAN],
  // mostly he just stands there
  idle: (rig, stage) =>
    pick([
      [34, () => {}],
      [26, () => stroll(rig, stage)],
      [14, () => play(rig, LEAN)],
      [14, () => play(rig, SHRUG)],
      [12, () => play(rig, TIP)],
    ]),
  // no bouncing for a line: a tip of the cap once it's said
  onSpeak: () => {},
  onSpoken: (rig) => play(rig, TIP),
  tapLines: [
    "Clyde. Just Clyde. I'm your Lockstep coach.",
    "Take your time. I'm not going anywhere.",
    'If something feels sore or unsteady, stop and rest. That comes first.',
    'Every step counts. Good to have you here.',
  ],
};
