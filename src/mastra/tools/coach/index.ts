import { referToClinicianTool } from './clinician-tools';
import { getFindingDetailTool, getPastSessionsTool } from './session-tools';

export { getFindingDetailTool, getPastSessionsTool, referToClinicianTool };

// The profile, plan and this walk's findings go straight into the debrief prompt; these are
// the things the coach chooses to look up or act on.
export const coachTools = {
  getFindingDetailTool,
  getPastSessionsTool,
  referToClinicianTool,
};
