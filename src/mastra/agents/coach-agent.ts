import { Agent } from '@mastra/core/agent';
import { Memory } from '@mastra/memory';
import { coachTool } from '../tools/coach-tool';

export const coachAgent = new Agent({
    id: 'coach-agent',
    name: 'Coach Agent',
    instructions: ``,
    model: '',
    tools: { coachTool },
    memory: new Memory(),
  });
  