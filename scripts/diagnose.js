#!/usr/bin/env node
/**
 * Read-only diagnostic (does NOT modify or run the Postman tests).
 *
 * For a collection, it replays each `/answers` question against the chosen
 * environment using your cached login, and prints — for every question — the
 * expected source (parsed from the collection's own assertion) alongside the
 * sources the API actually returned. This makes it obvious whether a failure is
 * a data gap (expected source absent), a naming change, or a ranking issue.
 *
 * Side-effect safe: forces saveHistory=false so it does not write user history.
 *
 * Usage:
 *   node scripts/diagnose.js --env=staging --only=KERRY_Question_Testing
 *   node scripts/diagnose.js --env=staging            # defaults to KERRY
 */

const path = require("path");
const config = require("../config/runner.config");
const { getIdToken } = require("./auth");

const COLLECTIONS_DIR = path.join(__dirname, "..", "collections");

function parseArgs(argv) {
  const args = {};
  for (const raw of argv.slice(2)) {
    const m = raw.match(/^--([^=]+)(?:=(.*))?$/);
    if (m) args[m[1]] = m[2] === undefined ? true : m[2];
  }
  return args;
}

/** Pull the expected source string out of a request's test script. */
function expectedSourceFrom(item) {
  const events = item.event || [];
  for (const ev of events) {
    const src = (ev.script && ev.script.exec ? ev.script.exec.join("\n") : "") || "";
    const m = src.match(/Cite\.includes\((?:"([^"]+)"|'([^']+)')\)/);
    if (m) return m[1] || m[2];
  }
  return null;
}

/** Rebuild a fully-encoded answers URL for the target baseUrl. */
function buildUrl(item, baseUrl) {
  const url = item.request.url;
  const pathPart = (url.path || []).join("/");
  const params = new URLSearchParams();
  for (const q of url.query || []) {
    if (q.disabled) continue;
    let value = q.value == null ? "" : String(q.value).replace(/\n/g, "");
    if (q.key === "saveHistory") value = "false"; // avoid side effects
    params.set(q.key, value);
  }
  return `${baseUrl}/${pathPart}?${params.toString()}`;
}

function collectQuestionItems(items, out = []) {
  for (const item of items) {
    if (Array.isArray(item.item)) collectQuestionItems(item.item, out);
    const req = item.request;
    if (req && req.method === "GET" && /\/answers/.test(item.request.url.raw || "")) {
      out.push(item);
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv);
  const env = args.env || config.defaultEnvironment;
  const host = config.environments[env];
  if (!host) throw new Error(`Unknown environment "${env}"`);

  const name = args.only || "KERRY_Question_Testing";
  const cfg = config.collections.find((c) => c.name === name);
  if (!cfg) throw new Error(`Unknown collection "${name}"`);

  const collection = require(path.join(COLLECTIONS_DIR, cfg.file));
  const baseUrl = `${host}${cfg.basePath}`;
  const companyId = (cfg.tokenVar.match(/\d+/) || [])[0];

  const idToken = await getIdToken({ env });
  if (!idToken) throw new Error("Could not obtain an Auth0 token.");

  // Exchange for the company authToken (same as the collection's Start_API).
  console.log(`\nStarting QnA session for company ${companyId} on ${env}...`);
  const startRes = await fetch(`${baseUrl}/start`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${idToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/plain, */*",
    },
    body: JSON.stringify({
      user: config.user["test-user"],
      conn: "",
      firstname: config.user["test-first-name"],
      lastname: config.user["test-last-name"],
      company: Number(companyId),
      sourceid: "",
    }),
  });
  if (!startRes.ok) {
    throw new Error(`/start failed: ${startRes.status} ${await startRes.text()}`);
  }
  const authToken = (await startRes.json()).authToken;
  if (!authToken) throw new Error("No authToken returned from /start.");

  const questions = collectQuestionItems(collection.item || []);
  console.log(`\n=== Source diagnostic: ${name} on ${env} (${baseUrl}) ===`);
  console.log(`Replaying ${questions.length} question(s)...\n`);

  for (const item of questions) {
    const expected = expectedSourceFrom(item);
    const url = buildUrl(item, baseUrl);
    let cites = [];
    let status;
    try {
      const res = await fetch(url, { headers: { "x-auth-token": authToken } });
      status = res.status;
      const data = await res.json();
      const answers = Array.isArray(data.answers) ? data.answers : [];
      cites = [...new Set(answers.map((a) => a.Cite).filter(Boolean))];
    } catch (err) {
      console.log(`Q: ${item.name}\n   [request error] ${err.message}\n`);
      continue;
    }

    const found = expected && cites.some((c) => c.includes(expected));
    const mark = found ? "PASS" : "FAIL";
    console.log(`[${mark}] ${item.name}`);
    console.log(`   expected source : ${expected || "(none parsed)"}`);
    console.log(`   http status     : ${status}, answers returned: ${cites.length}`);
    console.log(
      `   actual sources  : ${cites.length ? cites.join(" | ") : "(no answers)"}`
    );
    console.log("");
  }
}

main().catch((err) => {
  console.error("\n[ERROR]", err.message, "\n");
  process.exit(1);
});
