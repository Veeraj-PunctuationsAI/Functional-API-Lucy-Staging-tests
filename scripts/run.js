#!/usr/bin/env node
/**
 * Newman orchestrator (interactive).
 *
 * One command does everything:
 *   1. Asks which environment to test (staging / qa / prod) in the terminal.
 *   2. Opens a browser for a one-time Auth0 login, captures the id_token, and
 *      closes the window (cached logins skip this step).
 *   3. Runs every collection to the end, injecting the token.
 *   4. Writes an htmlextra report per collection plus a combined summary, then
 *      opens the summary in your browser.
 *
 * Non-interactive usage (skips the prompt) is still supported:
 *   node scripts/run.js --env=staging
 *   node scripts/run.js --env=qa --only=KERRY_Question_Testing
 *   node scripts/run.js --fresh-login
 *   node scripts/run.js --no-open        # don't auto-open the report
 */

const path = require("path");
const fs = require("fs");
const readline = require("readline");
const { execFile } = require("child_process");
const newman = require("newman");
const config = require("../config/runner.config");
const { getIdToken } = require("./auth");

const ROOT = path.join(__dirname, "..");
const COLLECTIONS_DIR = path.join(ROOT, "collections");
const REPORTS_DIR = path.join(ROOT, "reports");

function parseArgs(argv) {
  const args = {};
  for (const raw of argv.slice(2)) {
    const match = raw.match(/^--([^=]+)(?:=(.*))?$/);
    if (match) args[match[1]] = match[2] === undefined ? true : match[2];
  }
  return args;
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) =>
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    })
  );
}

/** Ask the user to choose an environment by number or name. */
async function promptEnvironment() {
  const envs = Object.keys(config.environments);
  console.log("\nWhich environment do you want to test?");
  envs.forEach((e, i) => console.log(`  ${i + 1}) ${e}  (${config.environments[e]})`));

  for (;;) {
    const answer = await ask("Enter number or name: ");
    if (!answer) continue;
    const byNumber = envs[Number.parseInt(answer, 10) - 1];
    const pick = byNumber || envs.find((e) => e.toLowerCase() === answer.toLowerCase());
    if (pick) return pick;
    console.log(`"${answer}" is not valid. Choose one of: ${envs.join(", ")}`);
  }
}

/** Open a file with the OS default application (best effort). */
function openInBrowser(file) {
  try {
    if (process.platform === "win32") {
      // `start` is a cmd builtin; the empty "" is the window title.
      execFile("cmd", ["/c", "start", "", file], () => {});
    } else if (process.platform === "darwin") {
      execFile("open", [file], () => {});
    } else {
      execFile("xdg-open", [file], () => {});
    }
  } catch {
    /* opening the report is a convenience; ignore failures */
  }
}

/** Discard all reports from previous runs, then ensure the folder exists. */
function resetReportsDir() {
  if (fs.existsSync(REPORTS_DIR)) {
    for (const entry of fs.readdirSync(REPORTS_DIR)) {
      fs.rmSync(path.join(REPORTS_DIR, entry), { recursive: true, force: true });
    }
  }
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
}

/** Newman env vars: per-collection baseUrl, the bearer token, and identity. */
function buildEnvVars(baseUrl, tokenVar, idToken) {
  const envVars = [
    { key: "baseUrl", value: baseUrl },
    { key: tokenVar, value: idToken },
  ];
  for (const [key, value] of Object.entries(config.user)) {
    envVars.push({ key, value: String(value) });
  }
  return envVars;
}

/** Run a single collection; resolves with its run summary. */
function runCollection(collection, envVars, reportFile) {
  return new Promise((resolve) => {
    newman.run(
      {
        collection: require(path.join(COLLECTIONS_DIR, collection.file)),
        envVar: envVars,
        reporters: ["cli", "htmlextra"],
        reporter: {
          htmlextra: {
            export: reportFile,
            title: collection.name,
            browserTitle: `${collection.name} - API Test Report`,
          },
        },
        bail: false,
      },
      (err, summary) => resolve({ collection, err, summary, reportFile })
    );
  });
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Build a self-contained summary HTML in the house style (see lucy report). */
function writeSummaryReport(results, env, host, stamp) {
  const rows = results
    .map(({ collection, err, summary }) => {
      const name = escapeHtml(collection.displayName || collection.name);
      if (err || !summary) {
        return `      <tr>
        <td class="name">${name}</td>
        <td>-</td>
        <td>-</td>
        <td class="over">ERROR</td>
        <td>-</td>
      </tr>`;
      }
      const s = summary.run.stats;
      const iterations = s.iterations.total;
      const assertions = s.assertions.total;
      const failed = s.assertions.failed;
      const skipped = s.assertions.pending || 0;
      const failedCls = failed > 0 ? ' class="over"' : "";
      return `      <tr>
        <td class="name">${name}</td>
        <td>${iterations}</td>
        <td>${assertions}</td>
        <td${failedCls}>${failed}</td>
        <td>${skipped}</td>
      </tr>`;
    })
    .join("\n");

  const when = new Date().toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Functional API test summary - ${escapeHtml(env)} - ${when}</title>

<style>
  body {
    margin: 0;
    padding: 32px;
    color: #1c1c1c;
    background: #ffffff;
    font: 14px/1.5 -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  }

  h1 { font-size: 20px; font-weight: 650; margin: 0 0 6px; }

  .meta { color: #6b6b6b; font-size: 13px; margin: 0 0 20px; }

  table { border-collapse: collapse; }

  th, td {
    border: 1px solid #d6d6d6;
    padding: 10px 14px;
    text-align: left;
    vertical-align: top;
  }

  th {
    background: #f2f2f2;
    font-weight: 650;
    font-size: 13px;
  }

  th, td.name { white-space: nowrap; }

  td { font-variant-numeric: tabular-nums; }

  td.name { font-weight: 550; }

  td.over { color: #b0322c; font-weight: 600; }

  .note { color: #6b6b6b; font-size: 12px; margin-top: 16px; max-width: 720px; }
</style>
</head>

<body>

  <h1>Functional API test summary</h1>

  <p class="meta">
    ${escapeHtml(env)} &middot; ${escapeHtml(host)} &middot; ${when}
  </p>

  <table>
    <thead>
      <tr>
        <th>Test Name</th>
        <th>Total<br>Iterations</th>
        <th>Total<br>Assertions</th>
        <th>Failed Tests</th>
        <th>Skipped Tests</th>
      </tr>
    </thead>
    <tbody>
${rows}
    </tbody>
  </table>

  <p class="note">
    Failed Tests counts assertions that did not pass; a non-zero value is shown
    in red. Skipped Tests counts assertions that were skipped. Per-request detail
    for each collection is in the matching HTML report in this folder.
  </p>

</body>
</html>`;

  const file = path.join(REPORTS_DIR, `SUMMARY-${stamp}.html`);
  fs.writeFileSync(file, html, "utf8");
  return file;
}

async function main() {
  const args = parseArgs(process.argv);

  // Environment: from --env, or ask interactively.
  let env = args.env;
  if (!env) env = await promptEnvironment();
  const host = config.environments[env];
  if (!host) {
    console.error(
      `\n[ERROR] Unknown environment "${env}". Valid options: ${Object.keys(
        config.environments
      ).join(", ")}\n`
    );
    process.exit(1);
  }

  let collections = config.collections;
  if (args.only) {
    collections = collections.filter((c) => c.name === args.only);
    if (collections.length === 0) {
      console.error(
        `\n[ERROR] No collection named "${args.only}". Valid options:\n` +
          config.collections.map((c) => `        - ${c.name}`).join("\n") +
          "\n"
      );
      process.exit(1);
    }
  }

  // One token, one login: reused for every collection in this run.
  const idToken = await getIdToken({ env, forceNew: !!args["fresh-login"] });
  if (!idToken) {
    console.error("\n[ERROR] Could not obtain an Auth0 token. Aborting.\n");
    process.exit(1);
  }

  // Discard reports/results from previous runs so only the latest run remains.
  resetReportsDir();
  console.log("Cleared previous reports from reports/.");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");

  console.log(`\n=== Functional API Test Automation ===`);
  console.log(`Environment : ${env} (${host})`);
  console.log(`Collections : ${collections.map((c) => c.name).join(", ")}\n`);

  const results = [];
  for (const collection of collections) {
    const baseUrl = `${host}${collection.basePath}`;
    const envVars = buildEnvVars(baseUrl, collection.tokenVar, idToken);
    const reportFile = path.join(REPORTS_DIR, `${collection.name}-${stamp}.html`);
    console.log(`\n--- Running ${collection.name} (baseUrl: ${baseUrl}) ---`);
    results.push(await runCollection(collection, envVars, reportFile));
  }

  console.log(`\n\n=== Combined Summary ===`);
  let totalFailures = 0;
  let hadError = false;
  for (const { collection, err, summary, reportFile } of results) {
    if (err || !summary) {
      hadError = true;
      console.log(`  [ERROR] ${collection.name}: ${err ? err.message : "no summary"}`);
      continue;
    }
    const stats = summary.run.stats;
    const failures = summary.run.failures.length;
    totalFailures += failures;
    const status = failures === 0 ? "PASS" : "FAIL";
    console.log(
      `  [${status}] ${collection.name}: ` +
        `${stats.assertions.total - stats.assertions.failed}/${stats.assertions.total} assertions passed, ` +
        `${stats.requests.total} requests`
    );
    console.log(`          report: ${path.relative(ROOT, reportFile)}`);
  }

  const summaryFile = writeSummaryReport(results, env, host, stamp);
  console.log(`\nSummary report: ${path.relative(ROOT, summaryFile)}`);
  if (!args["no-open"]) openInBrowser(summaryFile);

  console.log("");
  if (hadError || totalFailures > 0) {
    console.log(`Result: FAILED (${totalFailures} assertion failure(s))\n`);
    process.exit(1);
  }
  console.log(`Result: ALL PASSED\n`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
