
import { Mastra } from '@mastra/core/mastra';
import { PinoLogger } from '@mastra/loggers';
import { LibSQLStore } from '@mastra/libsql';
import { DuckDBStore } from "@mastra/duckdb";
import { MastraCompositeStore } from '@mastra/core/storage';
import { Observability, MastraStorageExporter, MastraPlatformExporter, SensitiveDataFilter } from '@mastra/observability';
import { debriefWorkflow } from './workflows/debrief-workflow';
import { coachAgent } from './agents/coach-agent';
import { gestureAgent } from './agents/gesture-agent';
import { debriefAgent } from './agents/debrief-agent';
import { videoCheckAgent } from './agents/video-check-agent';
import { coachRoutes } from './routes';


export const mastra = new Mastra({
  workflows: { debriefWorkflow },
  agents: { coachAgent, gestureAgent, debriefAgent, videoCheckAgent },
  server: {
    apiRoutes: coachRoutes,
    // a 30 s capture is ~1 MB of landmarks; leave room for longer ones (and thumbs-up photos)
    bodySizeLimit: 20 * 1024 * 1024,
  },
  storage: new MastraCompositeStore({
    id: 'composite-storage',
    default: new LibSQLStore({
      id: "mastra-storage",
      // Uses a hosted database when deployed (mastra env db create --kind turso),
      // and a local file during development.
      url: process.env.TURSO_DATABASE_URL ?? "file:./mastra.db",
      authToken: process.env.TURSO_AUTH_TOKEN,
    }),
    domains: {
      observability: await new DuckDBStore().getStore('observability'),
    }
  }),
  logger: new PinoLogger({
    name: 'Mastra',
    level: 'info',
  }),
  observability: new Observability({
    configs: {
      default: {
        serviceName: 'mastra',
        exporters: [
          new MastraStorageExporter(), // Persists observability events to Mastra Storage
          new MastraPlatformExporter(), // Sends observability events to Mastra Platform (if MASTRA_PLATFORM_ACCESS_TOKEN is set)
        ],
        spanOutputProcessors: [
          new SensitiveDataFilter(), // Redacts sensitive data like passwords, tokens, keys
        ],
      },
    },
  }),
});
