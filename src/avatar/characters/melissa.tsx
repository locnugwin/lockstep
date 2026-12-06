import { useId } from 'react';
import { Body, Eye, glance, pick, stroll, type Character } from './parts';

// Melissa, the original coach: the socket from the Lockstep logo on a long pylon, in a red trainer.
const SOCKET =
  'M-62 -128 C-31 -114 31 -118 62 -142 C70 -90 62 -42 46 -16 Q40 -4 24 -2 L-24 -2 Q-40 -4 -46 -16 C-62 -50 -68 -90 -62 -128Z';
const SHOE = 'M-23 86 L-23 71 Q-23 67 -18 67 L12 67 C20 70 31 73 39 77 Q47 80 47 86Z';
const RED = '#bf616a';

function Art() {
  const clip = useId();
  return (
    <Body
      shadow={66}
      loose={
        <>
          <Hand side="l" />
          <Hand side="r" />
        </>
      }
    >
      {/* pylon and adapter */}
      <rect x={-7} y={6} width={14} height={66} className="fill-[#81a1c1]" />
      <rect x={-17} y={-4} width={34} height={12} rx={4} className="fill-ink" />
      {/* red trainer */}
      <clipPath id={clip}>
        <path d={SHOE} />
      </clipPath>
      <path d={SHOE} fill={RED} />
      <g clipPath={`url(#${clip})`} className="fill-canvas stroke-canvas">
        <circle cx={46} cy={89} r={12} stroke="none" />
        <rect x={-23} y={67} width={7} height={30} stroke="none" />
        <path d="M6 86 L13 72 M14 86 L21 74" strokeWidth={3.2} fill="none" />
      </g>
      <rect x={-24.5} y={84} width={73} height={6.5} rx={3.2} className="fill-canvas" />
      {/* socket */}
      <path d={SOCKET} className="fill-tide" />
      <path d="M-48 -100 C-48 -70 -42 -46 -32 -26" fill="none" stroke="white" strokeOpacity={0.5} strokeWidth={6} strokeLinecap="round" />
      <g data-av="face">
        <SocketEye x={-18.6} y={-73.8} />
        <SocketEye x={20.6} y={-75.8} />
        <path data-av="smile" d="M-6 -53.8 Q1 -46.8 8 -53.8" fill="none" className="stroke-canvas" strokeWidth={3.5} strokeLinecap="round" />
        <ellipse data-av="open" cx={1} cy={-50.8} rx={5.6} ry={5} className="fill-canvas" style={{ display: 'none' }} />
      </g>
    </Body>
  );
}

function SocketEye({ x, y }: { x: number; y: number }) {
  return (
    <Eye
      x={x}
      y={y}
      open={<rect x={x - 5} y={y - 11} width={10} height={22} rx={5} className="fill-canvas" />}
      happy={
        <path d={`M${x - 8} ${y + 3} Q${x} ${y - 9} ${x + 8} ${y + 3}`} fill="none" className="stroke-canvas" strokeWidth={4.5} strokeLinecap="round" />
      }
    />
  );
}

function Hand({ side }: { side: 'l' | 'r' }) {
  return (
    <g data-av={`hand-${side}`} className="fill-frost">
      <rect data-av={`finger-${side}`} x={2} y={-5} width={24} height={10} rx={5} />
      <circle r={13} />
    </g>
  );
}

/** Lines for tapping Melissa, until the live coach supplies its own. Her other looks say them too. */
export const MELISSA_LINES = [
  "Hi, I'm Melissa, your Lockstep coach. We'll take this one step at a time, together.",
  "There's no rush. A steady, comfortable pace is exactly right.",
  'If anything feels sore or unsteady, stop and rest. That always comes first.',
  "Every step counts. I'm glad you're here.",
];

export const melissa: Character = {
  id: 'melissa',
  name: 'Melissa',
  label: 'Melissa',
  shape: { hands: { l: [-88, -59], r: [88, -59] }, shoulder: 34, shoulderY: -65, shadow: 66 },
  Art,
  moves: [],
  // a life of her own between lines: wander, bounce, glance at the live feed, wave
  idle: (rig, stage) =>
    pick([
      [50, () => stroll(rig, stage)],
      [20, () => rig.bounce(Math.random() < 0.5 ? 1 : 2)],
      [18, () => glance(rig, stage)],
      [12, () => rig.wave(1300)],
    ]),
  tapLines: MELISSA_LINES,
};
