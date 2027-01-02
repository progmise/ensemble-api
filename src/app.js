import express from 'express';
import { systemRouter } from './infrastructure/adapters/input/rest/routes/system.js';
import { authRouter } from './infrastructure/adapters/input/rest/routes/auth.js';
import { proxyRouter } from './infrastructure/adapters/input/rest/routes/proxy.js';
import { componentsRouter } from './infrastructure/adapters/input/rest/routes/components.js';
import { membersRouter } from './infrastructure/adapters/input/rest/routes/members.js';
import { applicationsRouter } from './infrastructure/adapters/input/rest/routes/applications.js';
import { teamsRouter } from './infrastructure/adapters/input/rest/routes/teams.js';
import { secretsRouter } from './infrastructure/adapters/input/rest/routes/secrets.js';
import { releasesRouter } from './infrastructure/adapters/input/rest/routes/releases.js';

// Express wiring: middleware + routers. Receives already-built use cases —
// nothing here knows about GitHub, Supabase, or env vars.
export const createApp = ({ pkg, env, usecases, catalogReady, provisioningEnabled }) => {
  const app = express();
  app.use(express.json());

  app.use(authRouter({ env, usecases }));
  app.use(proxyRouter({ usecases }));
  app.use(componentsRouter({ usecases, catalogReady, provisioningEnabled }));
  app.use(membersRouter({ usecases, catalogReady }));
  app.use(applicationsRouter({ usecases, catalogReady }));
  app.use(teamsRouter({ usecases, catalogReady }));
  app.use(secretsRouter({ usecases, catalogReady }));
  app.use(releasesRouter({ usecases, catalogReady }));
  app.use(systemRouter({ version: pkg.version }));

  // Unknown API routes return JSON 404.
  app.use('/api', (_req, res) => res.status(404).json({ error: 'not found' }));

  // Uncaught handler errors stay JSON — Express's default is an HTML page.
  app.use('/api', (err, _req, res, _next) =>
    res.status(500).json({ error: String(err?.message || err) }));
  return app;
};
