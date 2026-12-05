import { getCameraStatusTool } from './camera-tools';
import { referToClinicianTool } from './clinician-tools';
import { getGaitObservationsTool, getSessionChangesTool } from './metrics-tools';
import { logPatientReportTool } from './observation-tools';
import { confirmProstheticSideTool, getPatientProfileTool } from './profile-tools';
import { pauseSessionTool } from './session-tools';

export {
  confirmProstheticSideTool,
  getCameraStatusTool,
  getGaitObservationsTool,
  getPatientProfileTool,
  getSessionChangesTool,
  logPatientReportTool,
  pauseSessionTool,
  referToClinicianTool,
};

export const coachTools = {
  getPatientProfileTool,
  confirmProstheticSideTool,
  getCameraStatusTool,
  getGaitObservationsTool,
  getSessionChangesTool,
  logPatientReportTool,
  referToClinicianTool,
  pauseSessionTool,
};
