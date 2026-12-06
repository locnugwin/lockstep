import { referToClinicianTool } from './clinician-tools';
import { getGaitObservationsTool, getSessionChangesTool } from './metrics-tools';

export { getGaitObservationsTool, getSessionChangesTool, referToClinicianTool };

// The profile and training plan go straight into the debrief prompt; these are the
// things the coach chooses to look up or act on.
export const coachTools = {
  getGaitObservationsTool,
  getSessionChangesTool,
  referToClinicianTool,
};
