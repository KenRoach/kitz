#!/usr/bin/env node
// wa-deploy — deploy the KitZ WhatsApp worker (wa-worker) on Railway from main
// and prove the new build is live. Zero dependencies (Node 20+).
//
// Why: the wa-worker kept running an old build (/health sha "local") because
// "Redeploy" in Railway restarts the old image. That left the merged Baileys
// fix out of production, so WhatsApp messages arrived as "Waiting for this message".
//
//   node scripts/wa-deploy.mjs status            read-only: health + Railway service + last deploys
//   node scripts/wa-deploy.mjs deploy            set source repo/branch, deploy latest commit, wait, verify
//   node scripts/wa-deploy.mjs deploy --dry-run  show the plan, change nothing
//   node scripts/wa-deploy.mjs logs [--grep x]   recent runtime logs of the latest deployment
//   node scripts/wa-deploy.mjs watch             poll /health until the sha is no longer "local"
//
// Auth (token stays on your machine; never commit it):
//   RAILWAY_TOKEN          account/team token  -> Authorization: Bearer
//   RAILWAY_PROJECT_TOKEN  project token       -> Project-Access-Token
//
// Options / env (flags win):
//   --repo         WA_DEPLOY_REPO        default Mealkitz-Dev/kitz-os-v4
//   --branch       WA_DEPLOY_BRANCH      default main
//   --service      WA_DEPLOY_SERVICE     default wa-worker (name or id)
//   --environment  WA_DEPLOY_ENVIRONMENT default production (name or id)
//   --project      RAILWAY_PROJECT_ID    project id (optional; discovered otherwise)
//   --health-url   WA_HEALTH_URL         default https://wa-worker-production.up.railway.app/health
//   --skip-source  do not change the service source (only deploy)
//   --yes          do not ask for confirmation
//   --timeout      minutes to wait for build + health (default 15)
//   --interval     seconds between polls (default 10)
//   RAILWAY_API_URL  default https://backboard.railway.com/graphql/v2

import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";

export const DEFAULTS = {
  repo: "Mealkitz-Dev/kitz-os-v4",
  branch: "main",
  service: "wa-worker",
  environment: "production",
  healthUrl: "https://wa-worker-production.up.railway.app/health",
  apiUrl: "https://backboard.railway.com/graphql/v2",
  timeoutMin: 15,
  intervalSec: 10,
};

const TERMINAL_OK = new Set(["SUCCESS"]);
const TERMINAL_BAD = new Set(["FAILED", "CRASHED", "REMOVED", "SKIPPED"]);

// ---------------------------------------------------------------- args/config

export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { out._.push(a); continue; }
    const [k, inline] = a.slice(2).split("=", 2);
    const next = argv[i + 1];
    if (inline !== undefined) out[k] = inline;
    else if (next !== undefined && !next.startsWith("--") && !BOOL_FLAGS.has(k)) { out[k] = next; i++; }
    else out[k] = true;
  }
  return out;
}
const BOOL_FLAGS = new Set(["yes", "dry-run", "skip-source", "help", "json"]);

export function buildConfig(args, env = process.env) {
  const num = (v, d) => (v === undefined || v === true ? d : Number(v));
  const cfg = {
    repo: args.repo ?? env.WA_DEPLOY_REPO ?? DEFAULTS.repo,
    branch: args.branch ?? env.WA_DEPLOY_BRANCH ?? DEFAULTS.branch,
    service: args.service ?? env.WA_DEPLOY_SERVICE ?? DEFAULTS.service,
    environment: args.environment ?? env.WA_DEPLOY_ENVIRONMENT ?? DEFAULTS.environment,
    projectId: args.project ?? env.RAILWAY_PROJECT_ID ?? null,
    healthUrl: args["health-url"] ?? env.WA_HEALTH_URL ?? DEFAULTS.healthUrl,
    apiUrl: env.RAILWAY_API_URL ?? DEFAULTS.apiUrl,
    timeoutMs: num(args.timeout, DEFAULTS.timeoutMin) * 60_000,
    intervalMs: num(args.interval, DEFAULTS.intervalSec) * 1000,
    skipSource: Boolean(args["skip-source"]),
    yes: Boolean(args.yes),
    dryRun: Boolean(args["dry-run"]),
    grep: typeof args.grep === "string" ? args.grep : null,
    token: null,
    tokenKind: null,
  };
  if (env.RAILWAY_TOKEN) { cfg.token = env.RAILWAY_TOKEN; cfg.tokenKind = "account"; }
  else if (env.RAILWAY_PROJECT_TOKEN) { cfg.token = env.RAILWAY_PROJECT_TOKEN; cfg.tokenKind = "project"; }
  return cfg;
}

// ---------------------------------------------------------------- HTTP

export async function getHealth(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    const body = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, body };
  } catch (err) {
    return { ok: false, status: 0, body: null, error: String(err?.message ?? err) };
  }
}

export function isOldBuild(health) {
  const sha = health?.body?.sha;
  return !sha || sha === "local";
}

export function makeRailway(cfg) {
  if (!cfg.token) throw new UserError("No Railway token. Set RAILWAY_TOKEN (account/team) or RAILWAY_PROJECT_TOKEN.");
  const headers = { "content-type": "application/json" };
  if (cfg.tokenKind === "project") headers["Project-Access-Token"] = cfg.token;
  else headers.authorization = `Bearer ${cfg.token}`;
  return async function gql(query, variables = {}) {
    const res = await fetch(cfg.apiUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(30_000),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.errors?.length) {
      const msg = json.errors?.map((e) => e.message).join("; ") || `HTTP ${res.status}`;
      throw new RailwayError(msg);
    }
    return json.data;
  };
}

export class UserError extends Error {}
export class RailwayError extends Error {}

// ---------------------------------------------------------------- Railway ops

const PROJECT_FIELDS = `id name
  services { edges { node { id name } } }
  environments { edges { node { id name } } }`;

const nodes = (conn) => (conn?.edges ?? []).map((e) => e.node);
const pick = (list, want) => list.filter((x) => x.id === want || x.name === want);

export async function resolveTarget(gql, cfg) {
  let projects;
  let tokenEnvId = null;
  if (cfg.projectId) {
    const d = await gql(`query($id: String!) { project(id: $id) { ${PROJECT_FIELDS} } }`, { id: cfg.projectId });
    projects = [d.project];
  } else if (cfg.tokenKind === "project") {
    const t = await gql(`query { projectToken { projectId environmentId } }`);
    tokenEnvId = t.projectToken.environmentId;
    const d = await gql(`query($id: String!) { project(id: $id) { ${PROJECT_FIELDS} } }`, { id: t.projectToken.projectId });
    projects = [d.project];
  } else {
    const d = await gql(`query { projects { edges { node { ${PROJECT_FIELDS} } } } }`);
    projects = nodes(d.projects);
  }

  const matches = [];
  for (const p of projects) {
    const services = pick(nodes(p.services), cfg.service);
    const envs = tokenEnvId
      ? nodes(p.environments).filter((e) => e.id === tokenEnvId)
      : pick(nodes(p.environments), cfg.environment);
    for (const s of services) for (const e of envs) matches.push({ project: p, service: s, environment: e });
  }
  if (matches.length === 0) {
    const seen = projects.map((p) => `${p.name}: [${nodes(p.services).map((s) => s.name).join(", ")}]`).join("; ");
    throw new UserError(`No service "${cfg.service}" in environment "${cfg.environment}". Projects seen: ${seen || "none"}. Pass --project/--service/--environment.`);
  }
  if (matches.length > 1) {
    const list = matches.map((m) => `${m.project.name} (${m.project.id})`).join(", ");
    throw new UserError(`"${cfg.service}" found in several projects: ${list}. Pass --project <id>.`);
  }
  return matches[0];
}

export async function getServiceInstance(gql, t) {
  const d = await gql(
    `query($s: String!, $e: String!) { serviceInstance(serviceId: $s, environmentId: $e) {
       source { repo image } numReplicas
     } }`,
    { s: t.service.id, e: t.environment.id },
  );
  return d.serviceInstance;
}

export async function listDeployments(gql, t, first = 3) {
  const d = await gql(
    `query($input: DeploymentListInput!, $first: Int) { deployments(input: $input, first: $first) {
       edges { node { id status createdAt meta } } } }`,
    { input: { projectId: t.project.id, serviceId: t.service.id, environmentId: t.environment.id }, first },
  );
  return nodes(d.deployments);
}

export async function connectSource(gql, t, repo, branch) {
  await gql(
    `mutation($id: String!, $input: ServiceConnectInput!) { serviceConnect(id: $id, input: $input) { id } }`,
    { id: t.service.id, input: { repo, branch } },
  );
}

export async function deployLatest(gql, t) {
  const d = await gql(
    `mutation($s: String!, $e: String!) { serviceInstanceDeployV2(serviceId: $s, environmentId: $e) }`,
    { s: t.service.id, e: t.environment.id },
  );
  return d.serviceInstanceDeployV2; // deployment id
}

export async function deploymentStatus(gql, id) {
  const d = await gql(`query($id: String!) { deployment(id: $id) { id status } }`, { id });
  return d.deployment.status;
}

export async function deploymentLogs(gql, id, limit = 200) {
  const d = await gql(
    `query($id: String!, $limit: Int) { deploymentLogs(deploymentId: $id, limit: $limit) { timestamp severity message } }`,
    { id, limit },
  );
  return d.deploymentLogs ?? [];
}

// ---------------------------------------------------------------- polling

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(check, { timeoutMs, intervalMs, onTick = () => {} }) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const r = await check();
    onTick(r);
    if (r.done) return r;
    if (Date.now() >= end) return { ...r, done: false, timedOut: true };
    await sleep(intervalMs);
  }
}

export async function waitForDeployment(gql, id, cfg, log) {
  return waitFor(
    async () => {
      const status = await deploymentStatus(gql, id);
      return { status, done: TERMINAL_OK.has(status) || TERMINAL_BAD.has(status), ok: TERMINAL_OK.has(status) };
    },
    { timeoutMs: cfg.timeoutMs, intervalMs: cfg.intervalMs, onTick: (r) => log(`  deployment ${id.slice(0, 8)}: ${r.status}`) },
  );
}

export async function waitForHealthyNewBuild(cfg, before, log) {
  const minSessions = before?.body?.activeSessions ?? 0;
  return waitFor(
    async () => {
      const h = await getHealth(cfg.healthUrl);
      const sha = h.body?.sha;
      const sessions = h.body?.activeSessions ?? 0;
      const fresh = h.ok && !isOldBuild(h) && sha !== before?.body?.sha;
      return { health: h, done: fresh && sessions >= minSessions, fresh, sessions };
    },
    {
      timeoutMs: cfg.timeoutMs,
      intervalMs: cfg.intervalMs,
      onTick: (r) => log(`  health: ${r.health.status} sha=${r.health.body?.sha ?? "?"} sessions=${r.sessions}/${minSessions}`),
    },
  );
}

// ---------------------------------------------------------------- commands

function fmtHealth(h) {
  if (!h.body) return `unreachable (${h.error ?? h.status})`;
  const b = h.body;
  const up = typeof b.uptime === "number" ? `${(b.uptime / 86400).toFixed(1)}d` : "?";
  return `sha=${b.sha} version=${b.version} sessions=${b.activeSessions} uptime=${up}${isOldBuild(h) ? "  <-- OLD BUILD" : ""}`;
}

async function cmdStatus(cfg, io) {
  const h = await getHealth(cfg.healthUrl);
  io.log(`health   ${cfg.healthUrl}\n         ${fmtHealth(h)}`);
  if (!cfg.token) { io.log("railway  (skipped: no RAILWAY_TOKEN / RAILWAY_PROJECT_TOKEN)"); return isOldBuild(h) ? 2 : 0; }
  const gql = makeRailway(cfg);
  const t = await resolveTarget(gql, cfg);
  const si = await getServiceInstance(gql, t);
  io.log(`railway  ${t.project.name} / ${t.environment.name} / ${t.service.name}`);
  io.log(`         source=${si?.source?.repo ?? si?.source?.image ?? "none"} replicas=${si?.numReplicas ?? "?"}`);
  if (si?.source?.repo !== cfg.repo) io.log(`         <-- source is not ${cfg.repo}; "deploy" will fix it`);
  for (const d of await listDeployments(gql, t)) {
    const sha = d.meta?.commitHash ? ` ${String(d.meta.commitHash).slice(0, 7)}` : "";
    io.log(`         ${d.createdAt} ${d.status}${sha} ${d.id}`);
  }
  return isOldBuild(h) ? 2 : 0;
}

async function cmdDeploy(cfg, io) {
  const gql = makeRailway(cfg);
  const before = await getHealth(cfg.healthUrl);
  io.log(`before   ${fmtHealth(before)}`);
  const t = await resolveTarget(gql, cfg);
  const si = await getServiceInstance(gql, t);
  const currentRepo = si?.source?.repo ?? si?.source?.image ?? "none";
  const changeSource = !cfg.skipSource;

  io.log(`\nPLAN  ${t.project.name} / ${t.environment.name} / ${t.service.name}`);
  if (changeSource) io.log(`  1. source: ${currentRepo} -> ${cfg.repo}@${cfg.branch}`);
  io.log(`  ${changeSource ? 2 : 1}. deploy latest commit of the source branch (a NEW build, not Redeploy)`);
  io.log(`  ${changeSource ? 3 : 2}. wait for SUCCESS, then /health sha != "local" and sessions >= ${before.body?.activeSessions ?? 0}`);
  if ((si?.numReplicas ?? 1) > 1) io.log(`  ! replicas=${si.numReplicas}: two Baileys sockets on one number fight each other; set to 1 in Railway.`);
  io.log("  Not touched: env variables, QR sessions, other services.");

  if (cfg.dryRun) { io.log("\n--dry-run: nothing changed."); return 0; }
  if (!cfg.yes && !(await io.confirm("\nDeploy to PRODUCTION? type 'deploy' to continue: ", "deploy"))) {
    io.log("Aborted. Nothing changed.");
    return 1;
  }

  if (changeSource) {
    io.log(`\n> connecting source ${cfg.repo}@${cfg.branch}`);
    await connectSource(gql, t, cfg.repo, cfg.branch);
  }
  io.log("> triggering deploy of latest commit");
  const id = await deployLatest(gql, t);
  io.log(`  deployment id ${id}`);

  const dep = await waitForDeployment(gql, id, cfg, io.log);
  if (!dep.ok) {
    io.log(`\nFAIL deployment ${dep.timedOut ? "timed out" : dep.status}. Logs: node scripts/wa-deploy.mjs logs`);
    return 1;
  }
  io.log("> build live; checking /health");
  const h = await waitForHealthyNewBuild(cfg, before, io.log);
  if (!h.done) {
    io.log(`\nFAIL health never showed a new build with all sessions (${fmtHealth(h.health)}).`);
    io.log("  If sha is new but sessions dropped: the QR session needs re-linking.");
    return 1;
  }
  io.log(`\nOK   ${fmtHealth(h.health)}`);
  io.log("Next: send ONE test WhatsApp and confirm it reads on the phone; watch logs for baileys.retry_receipt.*");
  return 0;
}

async function cmdLogs(cfg, io) {
  const gql = makeRailway(cfg);
  const t = await resolveTarget(gql, cfg);
  const [latest] = await listDeployments(gql, t, 1);
  if (!latest) { io.log("No deployments."); return 1; }
  io.log(`deployment ${latest.id} ${latest.status} ${latest.createdAt}`);
  for (const l of await deploymentLogs(gql, latest.id)) {
    if (cfg.grep && !l.message.includes(cfg.grep)) continue;
    io.log(`${l.timestamp} ${l.severity ?? ""} ${l.message}`);
  }
  return 0;
}

async function cmdWatch(cfg, io) {
  const before = await getHealth(cfg.healthUrl);
  io.log(`watching ${cfg.healthUrl} (now: ${fmtHealth(before)})`);
  const r = await waitFor(
    async () => { const h = await getHealth(cfg.healthUrl); return { health: h, done: h.ok && !isOldBuild(h) }; },
    { timeoutMs: cfg.timeoutMs, intervalMs: cfg.intervalMs, onTick: (x) => io.log(`  ${new Date().toISOString()} ${fmtHealth(x.health)}`) },
  );
  io.log(r.done ? `\nOK new build live: ${fmtHealth(r.health)}` : "\nStill old build at timeout.");
  return r.done ? 0 : 2;
}

const HELP = `wa-deploy — deploy KitZ wa-worker on Railway from main and verify it

  node scripts/wa-deploy.mjs status
  node scripts/wa-deploy.mjs deploy [--dry-run] [--yes] [--skip-source]
  node scripts/wa-deploy.mjs logs [--grep baileys.retry_receipt]
  node scripts/wa-deploy.mjs watch [--timeout 120 --interval 60]

Token: RAILWAY_TOKEN (account/team) or RAILWAY_PROJECT_TOKEN. See header of this file for all options.
Exit codes: 0 ok, 1 failure/aborted, 2 old build still running.`;

export async function main(argv, io) {
  const args = parseArgs(argv);
  const cmd = args._[0];
  if (!cmd || args.help) { io.log(HELP); return cmd ? 0 : 1; }
  const cfg = buildConfig(args, io.env);
  const run = { status: cmdStatus, deploy: cmdDeploy, logs: cmdLogs, watch: cmdWatch }[cmd];
  if (!run) { io.log(`Unknown command "${cmd}".\n\n${HELP}`); return 1; }
  try {
    return await run(cfg, io);
  } catch (err) {
    if (err instanceof UserError || err instanceof RailwayError) { io.log(`ERROR ${err.message}`); return 1; }
    throw err;
  }
}

async function confirmTty(question, expected) {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await rl.question(question)).trim() === expected; } finally { rl.close(); }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2), { log: (m) => console.log(m), env: process.env, confirm: confirmTty })
    .then((code) => process.exit(code))
    .catch((err) => { console.error(err); process.exit(1); });
}
