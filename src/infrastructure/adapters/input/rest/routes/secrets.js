import { Router } from 'express';
import { authedUser } from '../middleware/session.js';
import { catalogGuard } from '../middleware/catalogGuard.js';

// Application secrets registry — backs the dashboard Seguridad view.
// POST stores values in the Vault (audited), GET lists names, and
// GET /:name/:environment reads values back. Environment access is
// role-gated server-side (member roles).
export const secretsRouter = ({ usecases, catalogReady }) => {
  const auth = authedUser({ resolveSession: usecases.resolveSession });
  const catalogOk = catalogGuard(catalogReady, 'credential store');

  return Router()
    .get('/api/secrets', async (req, res) => {
      const session = await auth(req, res);
      if (!session) return;
      if (!catalogOk(res)) return;
      const result = await usecases.listSecrets({ environment: req.query.environment });
      res.status(result.status).json(result.error ? { error: result.error } : result);
    })

    .get('/api/secrets/:name/:environment', async (req, res) => {
      const session = await auth(req, res);
      if (!session) return;
      if (!catalogOk(res)) return;
      const result = await usecases.readSecret({
        name: req.params.name, environment: req.params.environment,
        member: session.member,
      });
      res.status(result.status).json(result.error ? { error: result.error } : result);
    })

    .post('/api/secrets', async (req, res) => {
      const session = await auth(req, res);
      if (!session) return;
      if (!catalogOk(res)) return;
      const { name, environment, entries } = req.body || {};
      const result = await usecases.upsertSecret({
        name, environment, entries,
        member: session.member, actor: session.user.login,
      });
      res.status(result.status).json(result.error ? { error: result.error } : result);
    });
};
