import { createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';

const coachWorkflow = createWorkflow({
    id: 'coach-workflow',
    inputSchema: z.object({
      sessionId: z.string()
    }),
    outputSchema: z.object({
      summary: z.string(),
    })
  })
  
coachWorkflow.commit();

export { coachWorkflow };
