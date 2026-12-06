import type { Side } from '../pose/landmarks';
import type { AmputationLevel } from '../pose/limb';

/**
 * How the coach should think and talk about each kind of limb. The coach's instructions
 * are built from this and the person's profile, so the same coach is tailored to whoever
 * is walking, instead of assuming one kind of prosthesis.
 */
export function limbBriefing(level: AmputationLevel, side: Side | null): string {
  const s = side ?? 'prosthetic';
  switch (level) {
    case 'rotationplasty':
      return `They had a rotationplasty on the ${s} side: their ankle was turned around and now works as their knee inside the prosthesis. Pointing the foot straightens that knee and pulling the foot up bends it, so control of that knee is their own muscle work, and strength and range there can be trained. Call it "your knee", the way they do; mention the ankle only to explain an exercise. The things to watch most closely are how far that knee bends as the leg swings through and whether it stays firm while they stand on it.`;
    case 'transfemoral':
      return `They have an above-knee prosthesis on the ${s} side, so that knee is a mechanical joint with no muscles of its own. How it bends and how stable it is depend on its settings and alignment and on their hip strength. Never coach the knee itself or suggest changing it: refer anything about how the prosthetic knee behaves to the prosthetist, and coach hip strength, step rhythm and confidence instead.`;
    case 'transtibial':
      return `They have a below-knee prosthesis on the ${s} side. The knee is their own, so how it bends and how firm it stays are coachable; the foot and ankle below it are the prosthesis.`;
    default:
      return `The amputation level isn't recorded. Keep advice about the ${s} side general, and don't guess at anything medical.`;
  }
}
