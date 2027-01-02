// Use case: component provisioning state machine.
//
// Given a components row in the catalog, runs the pending steps in order,
// logging each transition to provision_log:
//
//   pending ──repo──▶ repo_created ──secrets──▶ secrets_written
//   secrets_written ──vars──▶ vars_written
//   vars_written ──manifest──▶ manifest_pr_opened ──▶ ready
//
// Every step is idempotent: it checks external state before acting, so a
// 'failed' component can be retried and resumes from the last good status.

import sodium from 'libsodium-wrappers';
import { readManifestFile } from './appModel.js';
import { validComponentName, validRepoName, validShortname, shortnameFor,
  resolveConfig, BRANCH_STRATEGIES } from '../../domain/component.js';

// What the provisioner materializes into each new repo, per template kind.
// Values come from the platform credential store (Supabase) — secrets are
// written as GitHub repo secrets, vars as GitHub repo variables, matching
// the *Id references declared in the app-model's infrastructures.
// VERCEL_PROJECT_ID is written empty: the infra is created lazily by the
// deploy workflow (scripts/ensure-vercel-project.sh) on first deploy.
const SPECS = {
  app: {
    key: 'app',
    manifest: true,
    secrets: ['VERCEL_TOKEN', 'DOCKER_TOKEN', 'ORCHESTRATOR_TOKEN', 'GRAFANA_OTLP_AUTH'],
    vars: ['VERCEL_ORG_ID', 'VERCEL_PROJECT_ID', 'DOCKER_USERNAME', 'DEPLOY_ENVIRONMENTS',
      'GRAFANA_OTLP_ENDPOINT'],
  },
  lib: {
    key: 'lib',
    manifest: false, // libs publish to Central, they are not deploy components
    secrets: ['SONATYPE_USERNAME', 'SONATYPE_TOKEN', 'GPG_PRIVATE_KEY', 'GPG_PASSPHRASE',
      'GRAFANA_OTLP_AUTH'],
    vars: ['GRAFANA_OTLP_ENDPOINT'],
  },
  cm: {
    key: 'cm',
    manifest: true, // registered as a configmap component (`*-cm` repo)
    secrets: ['VERCEL_TOKEN'],
    vars: ['VERCEL_ORG_ID'],
  },
  secrets: {
    key: 'secrets',
    manifest: true, // registered as a secrets component (`*-secrets` repo)
    secrets: ['VERCEL_TOKEN', 'SUPABASE_SERVICE_ROLE_KEY'],
    vars: ['VERCEL_ORG_ID', 'SUPABASE_URL'],
  },
  // OAM application model — the repo hosts the app's own
  // oam-application-definition.yml, so it never registers into a manifest.
  'app-model': {
    key: 'app-model',
    manifest: false,
    secrets: ['ORCHESTRATOR_TOKEN'],
    vars: [],
  },
};

// Binding kinds for stepManifest — CM and secrets components bind to an
// existing app's infra instead of getting their own (the OAM entry carries
// no `type:`; topo-deploy reads the kind from the repo's deploy.yml caller).
export const BINDING_TYPES = { cm: 'configmap', secrets: 'secrets' };

export const specFor = (kind) => SPECS[kind];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const provisionComponent = ({ catalog, store, repoHost, templates }) => {
  const gh = repoHost.api;
  const OWNER = repoHost.owner;
  // Each component registers into the OAM definition hosted by its
  // application's app-model repo — env manifestRepo is the legacy fallback
  // for apps that don't have an app-model component yet.
  const manifestRepo = async (comp) =>
    await catalog.appModelRepo(comp.application) || repoHost.manifestRepo;

  // Resolves the template's provisioning spec from the catalog row — the
  // row's own spec jsonb is authoritative; the hardcoded kind-based SPECS
  // only serve as fallback for legacy rows without one.
  async function specOf(comp) {
    const tpl = await templates.get(comp.template);
    const spec = tpl && (Array.isArray(tpl.spec?.secrets)
      ? { key: tpl.kind, ...tpl.spec } : specFor(tpl.kind));
    if (!spec) throw new Error(`unknown template '${comp.template}'`);
    return spec;
  }

  // --- Steps ---------------------------------------------------------------

  async function stepRepo(comp) {
    const repoName = comp.repo.split('/')[1];
    let created = false;
    try {
      await gh(`/repos/${OWNER}/${repoName}`);
    } catch {
      const tpl = await gh(`/repos/${OWNER}/${comp.template}`);
      if (!tpl.is_template)
        throw new Error(`${comp.template} is not marked as a template repository`);
      await gh(`/repos/${OWNER}/${comp.template}/generate`, {
        method: 'POST',
        body: { owner: OWNER, name: repoName, description: comp.description,
          private: false, include_all_branches: false },
      });
      created = true;
    }

    // GitHub's generate endpoint copies only the template's default branch.
    // The component's branch strategy decides what the repo converges to:
    //   gitflow → protected main + development (development = default)
    //   trunk   → protected main only (development is dropped if copied)
    // Repo init is racy right after generation — retry.
    const strategy = comp.branch_strategy === 'trunk' ? 'trunk' : 'gitflow';
    const wanted = strategy === 'trunk' ? ['main'] : ['main', 'development'];
    const defaultBranch = strategy === 'trunk' ? 'main' : 'development';
    let branches;
    for (let i = 0; i < 8; i++) {
      branches = await gh(`/repos/${OWNER}/${repoName}/branches?per_page=100`).catch(() => []);
      if (branches.length) break;
      await sleep(1500);
    }
    const sha = branches[0]?.commit?.sha;
    if (!sha) throw new Error(`repo ${OWNER}/${repoName} has no branches after generation`);
    for (const name of wanted) {
      if (branches.some((b) => b.name === name)) continue;
      await gh(`/repos/${OWNER}/${repoName}/git/refs`, {
        method: 'POST', body: { ref: `refs/heads/${name}`, sha },
      });
    }
    const repo = await gh(`/repos/${OWNER}/${repoName}`, {
      method: 'PATCH', body: { default_branch: defaultBranch },
    });
    if (strategy === 'trunk' && branches.some((b) => b.name === 'development'))
      await gh(`/repos/${OWNER}/${repoName}/git/refs/heads/development`, { method: 'DELETE' });
    // Same policy as the org's other repos: PR required (0 approvals),
    // admins enforced, no force-push, no delete.
    for (const name of wanted) {
      await gh(`/repos/${OWNER}/${repoName}/branches/${name}/protection`, {
        method: 'PUT',
        body: {
          required_status_checks: null,
          enforce_admins: true,
          required_pull_request_reviews: { required_approving_review_count: 0 },
          restrictions: null,
          allow_force_pushes: false,
          allow_deletions: false,
        },
      });
    }
    return { repo_created: created, default_branch: repo.default_branch,
      branch_strategy: strategy, protected: wanted };
  }

  async function stepSecrets(comp, cfg) {
    const spec = await specOf(comp);
    const names = spec.secrets.filter((n) => cfg[n]);
    const skipped = spec.secrets.filter((n) => !cfg[n]);
    await sodium.ready;
    const { key, key_id } = await gh(`/repos/${comp.repo}/actions/secrets/public-key`);
    for (const name of names) {
      const sealed = sodium.crypto_box_seal(cfg[name],
        sodium.from_base64(key, sodium.base64_variants.ORIGINAL));
      await gh(`/repos/${comp.repo}/actions/secrets/${name}`, {
        method: 'PUT',
        body: { encrypted_value: sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL),
          key_id },
      });
    }
    return { secrets_written: names, secrets_skipped: skipped };
  }

  async function stepVars(comp, cfg) {
    const spec = await specOf(comp);
    const written = [];
    for (const name of spec.vars) {
      // Placeholder vars are written empty and resolved lazily downstream
      // (VERCEL_PROJECT_ID is filled by the first deploy run).
      const value = name === 'VERCEL_PROJECT_ID' ? '' : cfg[name];
      if (!value && name !== 'VERCEL_PROJECT_ID') continue;
      try {
        await gh(`/repos/${comp.repo}/actions/variables`, {
          method: 'POST', body: { name, value } });
      } catch (e) {
        if (!/409|already exists/i.test(e.message)) throw e;
        await gh(`/repos/${comp.repo}/actions/variables/${name}`, {
          method: 'PATCH', body: { value } });
      }
      written.push(name);
    }
    // The app-model repo hosting this component's OAM — integration
    // deploys read it to gate which environment each branch deploys to.
    const modelRepo = await manifestRepo(comp).catch(() => null);
    if (modelRepo) {
      try {
        await gh(`/repos/${comp.repo}/actions/variables`, {
          method: 'POST', body: { name: 'APP_MODEL_REPO', value: modelRepo } });
      } catch (e) {
        if (!/409|already exists/i.test(e.message)) throw e;
        await gh(`/repos/${comp.repo}/actions/variables/APP_MODEL_REPO`, {
          method: 'PATCH', body: { value: modelRepo } });
      }
      written.push('APP_MODEL_REPO');
    }
    // Secrets components: fill `application:` in every
    // secrets/<env>/secrets-*.yaml with the configured component — it's the
    // credential-store key (`<APP>__<ENV>` map) sec-deploy resolves.
    if (spec.key === 'secrets' && comp.config?.configures) {
      const target = comp.config.configures;
      const info = await gh(`/repos/${comp.repo}`);
      const base = info.default_branch || 'main';
      const { tree } = await gh(
        `/repos/${comp.repo}/git/trees/${base}?recursive=1`);
      const paths = (tree || [])
        .filter((t) => /^secrets\/[^/]+\/secrets-[^/]+\.ya?ml$/.test(t.path))
        .map((t) => t.path);
      const files = [];
      for (const path of paths) {
        const f = await gh(`/repos/${comp.repo}/contents/${path}?ref=${base}`);
        const text = Buffer.from(f.content, 'base64').toString('utf8');
        const next = text.replace(/^application:\s*\S+/m,
          `application: ${target}`);
        if (next !== text) files.push({ path, content: next });
      }
      if (files.length) {
        await commitFiles(comp.repo, 'chore/secrets-application', base,
          'chore: set secrets application', files);
        const pr = await openAndMergePr(comp.repo, 'chore/secrets-application',
          base, 'chore: set secrets application',
          `Points the secrets declarations at \`${target}\` — its credential-store entry (\`${target.toUpperCase().replace(/-/g, '_')}__<ENV>\`) holds the secret values as a {NAME: value} map.\n\nGenerated by Ensemble.`);
        written.push(`application:${target}${pr.merged ? '' : ' (pr open)'}`);
      }
    }
    return { vars_written: written };
  }

  // Writes files to `repo` on `branch` (created from `baseBranch`) via the
  // Git Data API — POST-only. Used instead of PUT /contents, which some
  // corporate proxies block outright (file-upload DLP rule), and batches
  // several files in a single commit.
  async function commitFiles(repo, branch, baseBranch, message, files) {
    const base = await gh(`/repos/${repo}/git/ref/heads/${baseBranch}`);
    const tree = [];
    for (const f of files) {
      const blob = await gh(`/repos/${repo}/git/blobs`, {
        method: 'POST',
        body: { content: Buffer.from(f.content).toString('base64'), encoding: 'base64' },
      });
      tree.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
    }
    const t = await gh(`/repos/${repo}/git/trees`, {
      method: 'POST', body: { base_tree: base.object.sha, tree } });
    const c = await gh(`/repos/${repo}/git/commits`, {
      method: 'POST', body: { message, tree: t.sha, parents: [base.object.sha] } });
    try {
      await gh(`/repos/${repo}/git/refs`, {
        method: 'POST', body: { ref: `refs/heads/${branch}`, sha: c.sha } });
    } catch (e) {
      if (!/Reference already exists/.test(e.message)) throw e;
      await gh(`/repos/${repo}/git/refs/heads/${branch}`, {
        method: 'PATCH', body: { sha: c.sha } });
    }
  }

  // Deploy-target binding (SAR convention): each repo declares the ci_ids
  // it deploys to in `.deploy/cd/{env}/cd.yml`; the manifest keeps no
  // per-component `infra:`. cm/secrets repos bind the same ids as the app
  // they configure — derived here from the manifest's infrastructures whose
  // `properties.project` matches the configured app's repo (a cm deploys
  // env vars into exactly that Vercel project).
  function ciIdsByEnv(manifestText, project) {
    const out = {};
    let env = null, id = null, inEnvs = false;
    for (const line of manifestText.split('\n')) {
      if (/^environments:/.test(line)) { inEnvs = true; continue; }
      if (inEnvs && /^\S/.test(line)) break;
      if (!inEnvs) continue;
      let m;
      if ((m = line.match(/^  - name: (\S+)/))) { env = m[1]; id = null; continue; }
      if ((m = line.match(/^      - id: (\S+)/))) { id = m[1]; continue; }
      if ((m = line.match(/^          project: (\S+)/)) && m[1] === project && env && id)
        (out[env] ||= []).push(id);
    }
    return out;
  }

  // Pushes `.deploy/cd/{env}/cd.yml` into the component repo on a
  // `chore/deploy-targets` branch, opens a PR against the default branch
  // and merges it (main/development are protected). REST merge is a PUT —
  // GraphQL mergePullRequest is a POST, which the corporate proxy allows.
  async function writeDeployTargets(comp, idsByEnv) {
    const files = Object.entries(idsByEnv).map(([env, ids]) => ({
      path: `.deploy/cd/${env}/cd.yml`,
      content: ids.map((i) => `- ci_id: ${i}`).join('\n') + '\n',
    }));
    if (!files.length) return { deploy_targets: 'skipped: no infra bindings' };
    const repo = comp.repo;
    const info = await gh(`/repos/${repo}`);
    const base = info.default_branch || 'main';
    if (await gh(`/repos/${repo}/contents/.deploy/cd?ref=${base}`).catch(() => null))
      return { deploy_targets: 'skipped: .deploy/cd already present' };
    await commitFiles(repo, 'chore/deploy-targets', base,
      'chore: declare deploy targets', files);
    const pr = await openAndMergePr(repo, 'chore/deploy-targets', base,
      'chore: declare deploy targets',
      `Declares the ci_ids this component deploys to in \`.deploy/cd/{env}/cd.yml\`, consumed by the orchestrator (topo-deploy).\n\nGenerated by Ensemble.`);
    if (!pr.merged)
      return { deploy_targets_pr: pr.number, deploy_targets_merged: false };
    return { deploy_targets_pr: pr.number, deploy_targets: files.map((f) => f.path) };
  }

  // Opens (or reuses) a PR from `branch` onto `base` and merges it via the
  // GraphQL mergePullRequest mutation — REST merge is a PUT, which the
  // corporate proxy blocks. Returns { number, merged }.
  async function openAndMergePr(repo, branch, base, title, body) {
    const open = await gh(
      `/repos/${repo}/pulls?head=${repo.split('/')[0]}:${branch}&base=${base}&state=open`);
    const pr = open[0] || await gh(`/repos/${repo}/pulls`, {
      method: 'POST', body: { title, head: branch, base, body },
    });
    const g = await gh('/graphql', {
      method: 'POST',
      body: { query: `mutation { mergePullRequest(input: {pullRequestId: "${pr.node_id}"}) { pullRequest { merged } } }` },
    });
    if (g.errors?.length) throw new Error(`mergePullRequest: ${g.errors[0].message}`);
    return { number: pr.number,
      merged: !!g.data?.mergePullRequest?.pullRequest?.merged };
  }

  // Insert the infra block (app components only) and the component entry
  // into manifest.yml, bump its version, and open the registration PR.
  // Binding kinds (cm → configmap, secrets → secrets) register differently:
  // no new infra — they inherit the configured app's deploy targets
  // (`config.configures`), and the app gains a
  // `needs: [<comp>]` edge so config/secrets land before the app deploys.
  async function stepManifest(comp) {
    const spec = await specOf(comp);
    if (!spec.manifest)
      return { skipped: 'lib template: not a deploy component' };
    const bindingType = BINDING_TYPES[spec.key];
    const repoName = comp.repo.split('/')[1];
    const repo = await manifestRepo(comp);
    const m = await readManifestFile(repoHost, repo, 'main');
    if (!m) throw new Error(`no OAM definition file in ${repo}`);
    let text = m.text;
    if (new RegExp(`^  - name: ${comp.name}\\s*$`, 'm').test(text))
      return { skipped: 'component already in manifest' };

    text = text.replace(/^(\s*)version: (\d+)\.(\d+)\.\d+/m,
      (_m, ind, maj, min) => `${ind}version: ${maj}.${Number(min) + 1}.0`);

    let idsByEnv = null;
    let prLine;
    if (bindingType) {
      const target = comp.config?.configures;
      if (!target)
        throw new Error(`${bindingType} component needs config.configures — the app it configures`);
      const block = text.match(
        new RegExp(`  - name: ${target}\\n(?:    [^\\n]*\\n?)+`))?.[0];
      if (!block)
        throw new Error(`target component '${target}' not found in manifest`);
      const targetRepo = block.match(/^    repo: \S+\/(\S+)/m)?.[1] ?? target;
      idsByEnv = ciIdsByEnv(text, targetRepo);
      if (!Object.keys(idsByEnv).length)
        throw new Error(`target '${target}' has no infra bindings in manifest`);
      const needs = block.match(/^    needs: \[([^\]]*)\]/m)?.[1]?.trim();
      if (!needs?.split(',').map((s) => s.trim()).includes(comp.name)) {
        text = text.replace(block, block.replace(/^    needs: \[[^\]]*\]/m,
          `    needs: [${needs ? `${needs}, ` : ''}${comp.name}]`));
      }
      prLine = `- ${bindingType} for \`${target}\` — binds to ${Object.values(idsByEnv).flat().join(', ')} via .deploy/cd`;
    } else {
      const infra = [
        `      - id: ${comp.name}-pro`,
        `        type: vercel`,
        `        properties:`,
        `          project: ${repoName}`,
        `          orgId: VERCEL_ORG_ID`,
        `          projectId: VERCEL_PROJECT_ID`,
        `          credentialsId: VERCEL_TOKEN`,
        ``,
      ].join('\n');
      if (!/^components:/m.test(text)) throw new Error('manifest has no components section');
      text = text.replace(/^components:/m, `${infra}components:`);
      idsByEnv = { pro: [`${comp.name}-pro`] };
      prLine = `- infra \`${comp.name}-pro\` (vercel)`;
    }

    const entry = [
      `  - name: ${comp.name}`,
      `    repo: ${comp.repo}`,
      `    version: "0.1.0"`,
      `    needs: []`,
      ``,
    ].join('\n');
    text = text.endsWith('\n') ? text + entry : `${text}\n${entry}`;

    // Deploy targets land in the component repo (.deploy/cd/{env}/cd.yml) —
    // the manifest entry stays infra-free (SAR convention).
    const targets = await writeDeployTargets(comp, idsByEnv);

    const branch = `component/${comp.name}`;
    await commitFiles(repo, branch, 'main',
      `Register component ${comp.name}`, [{ path: m.name, content: text }]);

    let pr;
    const open = await gh(
      `/repos/${repo}/pulls?head=${repo.split('/')[0]}:${branch}&base=main&state=open`);
    if (open.length) {
      pr = open[0];
    } else {
      pr = await gh(`/repos/${repo}/pulls`, {
        method: 'POST',
        body: {
          title: `Register component ${comp.name}`,
          head: branch,
          base: 'main',
          body: `Provisions \`${comp.repo}\` (template \`${comp.template}\`).\n\n- component \`${comp.name}\`\n${prLine}\n\nManifest CI validates that tag \`0.1.0\` exists — merge after the repo's first release.\n\nGenerated by Ensemble.`,
        },
      });
    }
    return { manifest_pr: pr.number, manifest_pr_url: pr.html_url, ...targets };
  }

  const STEPS = [
    { from: 'pending', to: 'repo_created', run: stepRepo },
    { from: 'repo_created', to: 'secrets_written', run: stepSecrets },
    { from: 'secrets_written', to: 'vars_written', run: stepVars },
    { from: 'vars_written', to: 'manifest_pr_opened', run: stepManifest },
    // Rows that reached the removed targets_written state resume here too.
    { from: 'targets_written', to: 'manifest_pr_opened', run: stepManifest },
  ];

  const running = new Set();

  // Executes every pending step for the component. Throws on failure — the
  // row ends in status 'failed' with the offending step in provision_log,
  // and a later call resumes from the last completed status.
  async function provision(name) {
    if (running.has(name)) throw new Error(`provisioning already running for ${name}`);
    running.add(name);
    try {
      let comp = await catalog.get(name);
      if (!comp) throw new Error(`component ${name} not found`);
      // Platform credential store (Supabase) with env vars as local fallback.
      const stored = await store.all();
      const cfg = new Proxy(process.env, { get: (e, k) => stored[k] ?? e[k] });
      for (const step of STEPS) {
        if (comp.status !== step.from) continue;
        try {
          const detail = await step.run(comp, cfg);
          const fields = {};
          if (detail?.manifest_pr) fields.manifest_pr = detail.manifest_pr;
          comp = await catalog.logStep(name, step.to, { step: step.to, ok: true, ...detail }, fields);
        } catch (e) {
          await catalog.logStep(name, 'failed', { step: step.to, ok: false, error: String(e.message || e) });
          throw e;
        }
      }
      if (comp.status === 'manifest_pr_opened')
        comp = await catalog.logStep(name, 'ready', { step: 'ready', ok: true });
      return comp;
    } finally {
      running.delete(name);
    }
  }

  return provision;
};

// Use case: validate + persist the catalog row, then provision it.
// Returns { status, ... } — the REST adapter maps it to HTTP.
export const createComponent = ({ catalog, repoHost, templates, provision, applications }) =>
  async ({ name, shortname, repo, description = '', template, config, application, createdBy }) => {
    if (!validComponentName(name))
      return { status: 400, error: 'name must be lowercase letters, digits and hyphens' };
    if (!validRepoName(repo))
      return { status: 400, error: 'repo must be a valid GitHub repository name' };
    if (!String(description).trim())
      return { status: 400, error: 'description is required' };
    const short = shortname || shortnameFor(name);
    if (!validShortname(short))
      return { status: 400, error: 'shortname must be uppercase letters and digits' };

    let tpl;
    try {
      tpl = await templates.get(template);
    } catch (e) {
      return { status: 502, error: String(e.message || e) };
    }
    if (!tpl)
      return { status: 400, error: `unknown template '${template}'` };
    if (await catalog.get(name))
      return { status: 409, error: `component '${name}' already exists` };
    if (application && !(await applications?.get(application)))
      return { status: 400, error: `unknown application '${application}'` };

    // Personalización answers are resolved server-side against the
    // template's declared fields — fixed values are authoritative, select
    // values must match a declared option.
    const resolved = resolveConfig(tpl.fields, config || {});
    const branchStrategy = BRANCH_STRATEGIES.includes(resolved.branch_strategy)
      ? resolved.branch_strategy : 'gitflow';

    const row = await catalog.create({
      name,
      shortname: short,
      repo: `${repoHost.owner}/${repo}`,
      description: String(description).slice(0, 500),
      template,
      branch_strategy: branchStrategy,
      config: resolved,
      application: application || null,
      created_by: createdBy,
    });

    try {
      return { status: 201, component: await provision(row.name) };
    } catch (e) {
      return { status: 502, error: String(e.message || e), component: await catalog.get(name) };
    }
  };
