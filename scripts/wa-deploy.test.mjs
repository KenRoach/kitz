// node --test scripts/wa-deploy.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { main, parseArgs, buildConfig } from "./wa-deploy.mjs";

// One local server plays both Railway GraphQL (/graphql) and wa-worker (/health).
async function startMock({ deployOutcome = "SUCCESS", newSha = "abc1234", sessionsAfter = 2, projectToken = false } = {}) {
  const state = { sha: "local", sessions: 2, polls: 0, calls: [], headers: [] };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const send = (obj, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.url === "/health") return send({ ok: true, service: "wa-worker", version: "0.0.0-dev", sha: state.sha, activeSessions: state.sessions, uptime: 907346 });
    state.headers.push(req.headers);
    const { query, variables } = JSON.parse(body);
    const op = query.match(/(projectToken|projects|project\(|serviceInstanceDeployV2|serviceInstance\(|deployments\(|serviceConnect|deploymentLogs|deployment\()/)?.[1];
    state.calls.push({ op, variables });
    const project = {
      id: "p1", name: "kitz-prod",
      services: { edges: [{ node: { id: "s-wa", name: "wa-worker" } }, { node: { id: "s-web", name: "web" } }] },
      environments: { edges: [{ node: { id: "e-prod", name: "production" } }, { node: { id: "e-stg", name: "staging" } }] },
    };
    switch (op) {
      case "projectToken": return projectToken ? send({ data: { projectToken: { projectId: "p1", environmentId: "e-prod" } } }) : send({ errors: [{ message: "Not Authorized" }] });
      case "projects": return send({ data: { projects: { edges: [{ node: project }] } } });
      case "project(": return send({ data: { project } });
      case "serviceInstance(": return send({ data: { serviceInstance: { source: { repo: "KenRoach/kitz-os-v4" }, numReplicas: 1 } } });
      case "deployments(": return send({ data: { deployments: { edges: [{ node: { id: "d-old", status: "SUCCESS", createdAt: "2026-11-19T00:47:00Z", meta: {} } }] } } });
      case "serviceConnect": return send({ data: { serviceConnect: { id: "s-wa" } } });
      case "serviceInstanceDeployV2": return send({ data: { serviceInstanceDeployV2: "d-new-0001" } });
      case "deployment(": {
        state.polls++;
        if (state.polls < 2) return send({ data: { deployment: { id: "d-new-0001", status: "BUILDING" } } });
        if (deployOutcome === "SUCCESS") { state.sha = newSha; state.sessions = sessionsAfter; }
        return send({ data: { deployment: { id: "d-new-0001", status: deployOutcome } } });
      }
      case "deploymentLogs": return send({ data: { deploymentLogs: [
        { timestamp: "t1", severity: "info", message: "baileys.retry_receipt.resending id=1" },
        { timestamp: "t2", severity: "info", message: "server listening" },
      ] } });
      default: return send({ errors: [{ message: `unmocked: ${query}` }] }, 400);
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { state, base, close: () => new Promise((r) => server.close(r)) };
}

function io(env, { confirm = false } = {}) {
  const lines = [];
  return { lines, out: () => lines.join("\n"), log: (m) => lines.push(m), env, confirm: async () => confirm };
}
const fast = ["--interval", "0.01", "--timeout", "0.05"];
const envFor = (m, token = { RAILWAY_TOKEN: "tok" }) => ({ ...token, RAILWAY_API_URL: `${m.base}/graphql`, WA_HEALTH_URL: `${m.base}/health` });

test("parseArgs handles values, inline values and boolean flags", () => {
  const a = parseArgs(["deploy", "--yes", "--repo", "a/b", "--branch=dev", "--dry-run"]);
  assert.deepEqual(a, { _: ["deploy"], yes: true, repo: "a/b", branch: "dev", "dry-run": true });
});

test("buildConfig picks header kind from the token variable", () => {
  assert.equal(buildConfig({}, { RAILWAY_TOKEN: "x" }).tokenKind, "account");
  assert.equal(buildConfig({}, { RAILWAY_PROJECT_TOKEN: "x" }).tokenKind, "project");
  assert.equal(buildConfig({}, {}).token, null);
});

test("status without token flags the old build and exits 2", async () => {
  const m = await startMock();
  const o = io({ WA_HEALTH_URL: `${m.base}/health` });
  assert.equal(await main(["status"], o), 2);
  assert.match(o.out(), /sha=local .*OLD BUILD/);
  assert.match(o.out(), /skipped: no RAILWAY_TOKEN/);
  await m.close();
});

test("status with token shows wrong source repo", async () => {
  const m = await startMock();
  const o = io(envFor(m));
  assert.equal(await main(["status"], o), 2);
  assert.match(o.out(), /source=KenRoach\/kitz-os-v4/);
  assert.match(o.out(), /deploy" will fix it/);
  assert.equal(m.state.headers[0].authorization, "Bearer tok");
  await m.close();
});

test("deploy --dry-run changes nothing", async () => {
  const m = await startMock();
  const o = io(envFor(m));
  assert.equal(await main(["deploy", "--dry-run"], o), 0);
  assert.match(o.out(), /KenRoach\/kitz-os-v4 -> Mealkitz-Dev\/kitz-os-v4@main/);
  assert.ok(!m.state.calls.some((c) => c.op === "serviceConnect" || c.op === "serviceInstanceDeployV2"));
  await m.close();
});

test("deploy without confirmation aborts before any mutation", async () => {
  const m = await startMock();
  const o = io(envFor(m), { confirm: false });
  assert.equal(await main(["deploy"], o), 1);
  assert.match(o.out(), /Aborted/);
  assert.ok(!m.state.calls.some((c) => c.op === "serviceConnect" || c.op === "serviceInstanceDeployV2"));
  await m.close();
});

test("deploy --yes connects source, deploys, waits and verifies new sha", async () => {
  const m = await startMock();
  const o = io(envFor(m));
  assert.equal(await main(["deploy", "--yes", ...fast], o), 0, o.out());
  const connect = m.state.calls.find((c) => c.op === "serviceConnect");
  assert.deepEqual(connect.variables, { id: "s-wa", input: { repo: "Mealkitz-Dev/kitz-os-v4", branch: "main" } });
  const dep = m.state.calls.find((c) => c.op === "serviceInstanceDeployV2");
  assert.deepEqual(dep.variables, { s: "s-wa", e: "e-prod" });
  assert.match(o.out(), /OK +sha=abc1234/);
  await m.close();
});

test("deploy --skip-source does not touch the source", async () => {
  const m = await startMock();
  const o = io(envFor(m));
  assert.equal(await main(["deploy", "--yes", "--skip-source", ...fast], o), 0, o.out());
  assert.ok(!m.state.calls.some((c) => c.op === "serviceConnect"));
  await m.close();
});

test("deploy fails loudly when the build fails", async () => {
  const m = await startMock({ deployOutcome: "FAILED" });
  const o = io(envFor(m));
  assert.equal(await main(["deploy", "--yes", ...fast], o), 1);
  assert.match(o.out(), /FAIL deployment FAILED/);
  await m.close();
});

test("deploy fails when the new build loses a WhatsApp session", async () => {
  const m = await startMock({ sessionsAfter: 1 });
  const o = io(envFor(m));
  assert.equal(await main(["deploy", "--yes", ...fast], o), 1);
  assert.match(o.out(), /re-linking/);
  await m.close();
});

test("project token uses Project-Access-Token header and token environment", async () => {
  const m = await startMock({ projectToken: true });
  const o = io(envFor(m, { RAILWAY_PROJECT_TOKEN: "ptok" }));
  assert.equal(await main(["deploy", "--dry-run"], o), 0, o.out());
  assert.equal(m.state.headers[0]["project-access-token"], "ptok");
  assert.equal(m.state.headers[0].authorization, undefined);
  await m.close();
});

test("logs --grep filters lines", async () => {
  const m = await startMock();
  const o = io(envFor(m));
  assert.equal(await main(["logs", "--grep", "retry_receipt"], o), 0);
  assert.match(o.out(), /retry_receipt.resending/);
  assert.doesNotMatch(o.out(), /server listening/);
  await m.close();
});

test("unknown service gives a clear error", async () => {
  const m = await startMock();
  const o = io(envFor(m));
  assert.equal(await main(["status", "--service", "nope"], o), 1);
  assert.match(o.out(), /No service "nope"/);
  await m.close();
});

test("watch exits 2 while the old build is still running", async () => {
  const m = await startMock();
  const o = io(envFor(m));
  assert.equal(await main(["watch", ...fast], o), 2);
  await m.close();
});
