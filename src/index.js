// Composition root — the only file that knows how the layers connect:
// env config → output adapters → use cases → REST adapters → app.
import { createRequire } from 'node:module';
import { env, catalogReady, provisioningEnabled } from './config/env.js';
import { githubIdentity } from './infrastructure/adapters/output/githubIdentity.js';
import { githubAdmin } from './infrastructure/adapters/output/githubAdmin.js';
import { supabaseClient } from './infrastructure/adapters/output/supabase/client.js';
import { manifestRepoFor } from './application/usecases/appModel.js';
import { componentCatalog } from './infrastructure/adapters/output/supabase/componentCatalog.js';
import { memberCatalog } from './infrastructure/adapters/output/supabase/memberCatalog.js';
import { applicationCatalog } from './infrastructure/adapters/output/supabase/applicationCatalog.js';
import { teamCatalog } from './infrastructure/adapters/output/supabase/teamCatalog.js';
import { releaseCatalog } from './infrastructure/adapters/output/supabase/releaseCatalog.js';
import { templateCatalog } from './infrastructure/adapters/output/supabase/templateCatalog.js';
import { platformConfigStore } from './infrastructure/adapters/output/supabase/platformConfigStore.js';
import { resolveSession } from './application/usecases/resolveSession.js';
import { exchangeOAuthCode } from './application/usecases/exchangeOAuthCode.js';
import { listTemplates, createTemplate } from './application/usecases/listTemplates.js';
import { provisionComponent, createComponent }
  from './application/usecases/provisionComponent.js';
import { createMember } from './application/usecases/members.js';
import { listApplications, getApplication, createApplication,
  addApplicationMember }
  from './application/usecases/applications.js';
import { listTeams, getTeam, createTeam, addTeamMember }
  from './application/usecases/teams.js';
import { listSecrets, upsertSecret, readSecret, allowedEnvironments }
  from './application/usecases/secrets.js';
import { listReleases, createRelease, getRelease, publishRelease, deployRelease,
  releaseOptions, listDeployments }
  from './application/usecases/releases.js';
import { createApp } from './app.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');

const provider = githubIdentity({
  clientId: env.githubClientId,
  clientSecret: env.githubClientSecret,
});
const repoHost = githubAdmin({
  token: env.provisioningToken,
  owner: env.githubOwner,
  manifestRepo: env.manifestRepo,
});
const sb = supabaseClient({ url: env.supabaseUrl, key: env.supabaseServiceKey });
const catalog = componentCatalog({ client: sb });
const templates = templateCatalog({ client: sb });
const members = memberCatalog({ client: sb });
const applications = applicationCatalog({ client: sb });
const teams = teamCatalog({ client: sb });
const releases = releaseCatalog({ client: sb });
const store = platformConfigStore({ client: sb });

const usecases = {
  resolveSession: resolveSession({ provider, allowedUsers: env.allowedUsers, members }),
  exchangeOAuthCode: exchangeOAuthCode({ provider, allowedUsers: env.allowedUsers, members }),
  listTemplates: listTemplates({ templates }),
  createTemplate: createTemplate({ templates, repoHost, store }),
  platformKeys: store.keys,
  listMembers: members.list,
  createMember: createMember({ members, repoHost }),
  listApplications: listApplications({ applications }),
  getApplication: getApplication({ applications }),
  createApplication: createApplication({ applications, catalog, teams }),
  addApplicationMember: addApplicationMember({ applications, members }),
  listTeams: listTeams({ teams }),
  getTeam: getTeam({ teams }),
  createTeam: createTeam({ teams, members }),
  addTeamMember: addTeamMember({ teams, members }),
  listSecrets: listSecrets({ store }),
  upsertSecret: upsertSecret({ store, applications, components: catalog }),
  readSecret: readSecret({ store, applications, components: catalog }),
  secretEnvs: allowedEnvironments({ applications }),
  listReleases: listReleases({ releases, repoHost, manifestRepo: env.manifestRepo }),
  releaseOptions: releaseOptions({ repoHost, manifestRepo: env.manifestRepo,
    catalog, applications }),
  createRelease: createRelease({ releases, repoHost,
    manifestRepo: env.manifestRepo, catalog }),
  getRelease: getRelease({ releases, repoHost, manifestRepo: env.manifestRepo,
                           catalog }),
  publishRelease: publishRelease({ releases, repoHost, manifestRepo: env.manifestRepo }),
  deployRelease: deployRelease({ releases, repoHost, manifestRepo: env.manifestRepo,
    catalog }),
  listDeployments: listDeployments({ releases }),
  listComponents: catalog.list,
  getComponent: catalog.get,
  provision: provisionComponent({ catalog, store, repoHost, templates }),
  manifestRepoFor: manifestRepoFor({ catalog, repoHost }),
};
usecases.createComponent = createComponent({
  catalog, repoHost, templates, applications, provision: usecases.provision,
});

createApp({ pkg, env, usecases, catalogReady, provisioningEnabled })
  .listen(env.port, () => console.log(`${pkg.name}:${pkg.version} on :${env.port}`));
