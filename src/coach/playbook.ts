import type { PlaybookEntry } from './types';

export const PLAYBOOK: PlaybookEntry[] = [
  {
    id: 'step-length',
    title: 'Step length',
    area: 'stepLength',
    plainLanguage: 'Steps are longer with one leg than the other.',
    notable: [{ metric: 'stepLengthSI', comparator: 'gt', threshold: 20 }],
    cues: ['Try making every step about the same size.', 'Let your sound leg take a full step forward.'],
    referTo: 'pt',
  },
  {
    id: 'walking-speed',
    title: 'Walking speed',
    area: 'walkingSpeed',
    plainLanguage: 'Walking speed is on the slower side for this walk.',
    notable: [{ metric: 'walkingSpeed', comparator: 'lt', threshold: 0.8 }],
    cues: ['Walk at a pace that feels comfortable and in control.', 'Let your arms swing naturally.'],
    referTo: 'pt',
  },
  {
    id: 'stance-phase',
    title: 'Stance phase',
    area: 'stancePhase',
    plainLanguage: 'Less time is spent standing on the prosthetic leg than on the sound leg.',
    notable: [
      { metric: 'stanceTimeSI', comparator: 'gt', threshold: 20 },
      { metric: 'prostheticStancePct', comparator: 'lt', threshold: 55 },
    ],
    cues: ['See if you can stay on your prosthetic leg a little longer.', 'Let your hip settle over the prosthetic foot.'],
    referTo: 'both',
  },
  {
    id: 'swing-phase',
    title: 'Swing phase',
    area: 'swingPhase',
    plainLanguage: 'One leg spends longer swinging through than the other.',
    notable: [{ metric: 'swingTimeSI', comparator: 'gt', threshold: 20 }],
    cues: ['Try to keep an even rhythm: left, right, left, right.'],
    referTo: 'both',
  },

  // compensation patterns
  {
    id: 'trunk-lean',
    title: 'Trunk lean',
    area: 'compensations',
    plainLanguage: 'The upper body leans toward the prosthetic side or forward while walking.',
    notable: [
      { metric: 'trunkLeanLateralDeg', comparator: 'gt', threshold: 10 },
      { metric: 'trunkLeanForwardDeg', comparator: 'gt', threshold: 15 },
    ],
    cues: ['If it feels okay, try keeping your shoulders level.', 'Eyes up on the horizon.'],
    mayBeHelpfulBecause: 'Leaning can help with balance or comfort while the hip muscles get stronger.',
    referTo: 'both',
  },
  {
    id: 'hip-hiking',
    title: 'Hip hiking',
    area: 'compensations',
    plainLanguage: 'The hip lifts on the prosthetic side to help the foot clear the ground.',
    notable: [{ metric: 'hipHikeDeg', comparator: 'gt', threshold: 5 }],
    cues: ['If it feels okay, think "knee forward" as you start each step.'],
    mayBeHelpfulBecause: 'It can be a reliable way to make sure the foot clears the ground.',
    referTo: 'both',
  },
  {
    id: 'circumduction',
    title: 'Circumduction',
    area: 'compensations',
    plainLanguage: 'The prosthetic leg swings out to the side instead of straight forward.',
    notable: [{ metric: 'circumductionRatio', comparator: 'gt', threshold: 0.25 }],
    cues: ['If it feels okay, try swinging the leg straight through, like a pendulum.'],
    mayBeHelpfulBecause: 'It can help the foot clear the ground when the knee bends less in swing.',
    referTo: 'both',
  },
  {
    id: 'vaulting',
    title: 'Vaulting',
    area: 'compensations',
    plainLanguage: 'The sound foot rises onto its toes while the prosthetic leg swings through.',
    notable: [{ metric: 'vaultingRatio', comparator: 'gt', threshold: 0.06 }],
    cues: ['If it feels okay, try keeping your sound heel down a little longer.'],
    mayBeHelpfulBecause: 'It can give the prosthetic foot extra room to clear the ground.',
    referTo: 'both',
  },
  {
    id: 'wide-base',
    title: 'Wide base of support',
    area: 'compensations',
    plainLanguage: 'The feet land wider apart than the hips.',
    notable: [{ metric: 'stepWidthRatio', comparator: 'gt', threshold: 1.5 }],
    cues: ['If it feels steady, try bringing your feet a little closer, about hip width.'],
    mayBeHelpfulBecause: 'A wider stance can feel more stable, especially early on.',
    referTo: 'both',
  },

  // secondary observation w/ stability
  {
    id: 'stability',
    title: 'Stability',
    area: 'stability',
    plainLanguage: 'Steps are less consistent, with pauses or some unsteadiness.',
    notable: [
      { metric: 'stepTimeCV', comparator: 'gt', threshold: 0.12 },
      { metric: 'hesitationCount', comparator: 'gt', threshold: 1 },
      { metric: 'swayIndex', comparator: 'gt', threshold: 0.05 },
    ],
    cues: ["Take your time. There's no rush.", 'Keep something steady within reach.'],
    referTo: 'pt',
  },
];

export const playbookFor = (area: string) => PLAYBOOK.filter((p) => p.area === area);
