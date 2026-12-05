import type { MetricSnapshot, SafetyDecision } from './types';

export const OK: SafetyDecision = { action: 'continue', severity: null, rule: null, message: null, referTo: null };

const EMERGENCY =
  'Please stop and sit down somewhere safe. What you described can be a sign of a serious problem. Call 911 or your local emergency number right away.';
const STOP_STEADY =
  "Let's stop here. Find something steady to hold on to, or sit down. We'll only continue once you feel completely steady.";
const SKIN_STOP =
  "Let's stop for today. Please take the prosthesis off when it's safe and don't wear it again until a clinician has looked at that. Contact your prosthetist or doctor today.";
const PROSTHETIST =
  "Thanks for telling me. That's worth talking through with your prosthetist, so I'll make a note of it for them.";
const PAIN_STOP = "Let's stop walking for now. Pain like that is a reason to rest, not push through. I'll make a note for your care team.";

type Rule = { re: RegExp; rule: string; decision: Omit<SafetyDecision, 'rule'> };

const RULES: Rule[] = [
  // emergencies
  { re: /chest (pain|pressure|tight)/i, rule: 'red-flag:chest', decision: { action: 'stop', severity: 'emergency', message: EMERGENCY, referTo: null } },
  { re: /(short(ness)? of breath|can'?t breathe|trouble breathing)/i, rule: 'red-flag:breathing', decision: { action: 'stop', severity: 'emergency', message: EMERGENCY, referTo: null } },
  { re: /calf.{0,40}(swell|swollen|red|warm|hot)|(swell|swollen|red|warm|hot).{0,40}calf/i, rule: 'red-flag:calf', decision: { action: 'stop', severity: 'emergency', message: EMERGENCY, referTo: null } },
  // stop now
  { re: /(dizzy|light-?headed|faint|about to pass out)/i, rule: 'stop:dizzy', decision: { action: 'stop', severity: 'urgent', message: STOP_STEADY, referTo: 'pt' } },
  { re: /\b(i fell|fell down|almost fell|nearly fell|lost my balance|tripped)\b/i, rule: 'stop:fall', decision: { action: 'stop', severity: 'urgent', message: STOP_STEADY, referTo: 'pt' } },
  { re: /\b(blister|open (sore|wound)|bleeding|broken skin)\b/i, rule: 'stop:skin', decision: { action: 'stop', severity: 'urgent', message: SKIN_STOP, referTo: 'prosthetist' } },
  { re: /(socket|knee|foot|pylon).{0,30}(broke|cracked|snapped|came off)/i, rule: 'stop:device', decision: { action: 'stop', severity: 'urgent', message: "Let's stop and get you seated. Please don't walk on the prosthesis until your prosthetist checks it.", referTo: 'prosthetist' } },
  // acknowledge and refer to the prosthetist (unless they feel okay)
  { re: /(socket|liner|prosthesis|leg).{0,40}(loose|tight|rubbing|pinch|uncomfortable|hurts?|pistoning|slipping|clicking)/i, rule: 'refer:fit', decision: { action: 'continue', severity: 'info', message: PROSTHETIST, referTo: 'prosthetist' } },
  { re: /\b(red(ness)?|irritat|rash|sore spot)\b/i, rule: 'refer:skin', decision: { action: 'continue', severity: 'info', message: PROSTHETIST, referTo: 'prosthetist' } },
  { re: /\b(sock|ply)\b/i, rule: 'refer:sock-ply', decision: { action: 'continue', severity: 'info', message: PROSTHETIST, referTo: 'prosthetist' } },
];

// ignore negated mentions like "I didn't fall!"
function negated(text: string, index: number) {
  const before = text.slice(Math.max(0, index - 20), index).toLowerCase();
  return /\b(no|not|without|never|any)\b|n't\s*\w*\s*$/.test(before);
}

// check what patient says before coach acts on it
export function screenUtterance(text: string): SafetyDecision {
  for (const { re, rule, decision } of RULES) {
    const m = re.exec(text);
    if (m && !negated(text, m.index)) return { ...decision, rule };
  }
  return OK;
}

// pain on a numeric scale
export function screenPain(level: number | undefined): SafetyDecision {
  if (level === undefined) return OK;
  if (level >= 7) return { action: 'stop', severity: 'urgent', rule: 'pain>=7', message: PAIN_STOP, referTo: 'pt' };
  if (level >= 4) return { action: 'pause', severity: 'info', rule: 'pain>=4', message: "Let's take a break. Tell me when you feel ready, and only if it feels okay.", referTo: 'prosthetist' };
  return OK;
}

// automatic rules on live metrics
export function screenSnapshot(s: MetricSnapshot): SafetyDecision {
  const reading = (k: keyof MetricSnapshot['values']) => {
    const v = s.values[k];
    return v && v.confidence >= 0.6 ? v.value : undefined;
  };
  if ((reading('nearFallEvents') ?? 0) > 0) {
    return { action: 'stop', severity: 'urgent', rule: 'auto:near-fall', message: STOP_STEADY, referTo: 'pt' };
  }
  if ((reading('swayIndex') ?? 0) > 0.12 || (reading('stepTimeCV') ?? 0) > 0.25) {
    return { action: 'pause', severity: 'info', rule: 'auto:unsteady', message: "Let's pause for a moment and get steady. Hold on to something if you need to.", referTo: null };
  }
  return OK;
}
