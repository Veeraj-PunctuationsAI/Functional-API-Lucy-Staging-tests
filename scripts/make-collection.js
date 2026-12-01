#!/usr/bin/env node
/**
 * Generate a Postman collection for a new client from a tiny definition file,
 * then register it in config/collections.json so `npm test` picks it up.
 *
 * A client definition file (clients/<name>.json) can hold ONE client:
 *   {
 *     "name": "Maryville_Question_Testing",   // required, unique
 *     "displayName": "Maryville University",   // optional (defaults to name)
 *     "companyId": 1394,                        // required
 *     "basePath": "/api/qna",                  // optional
 *     "tokenVar": "token_1394",                // optional (defaults token_<id>)
 *     "solrCompanies": "1394",                 // optional, client-wide
 *     "questions": [
 *       "What programs are offered?",          // source auto-baselined
 *       { "q": "Admission requirements?", "expectedSource": "Admissions" }
 *     ]
 *   }
 *
 * ...or MANY clients, as a bare array or under a "clients" key:
 *   { "clients": [ { ...client A... }, { ...client B... } ] }
 *
 * Usage:
 *   node scripts/make-collection.js --client=clients/maryville.json
 *   node scripts/make-collection.js --client=maryville            # clients/maryville.json
 *   node scripts/make-collection.js --client=maryville --env=qa   # baseline against qa
 *   node scripts/make-collection.js --client=maryville --no-baseline
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const config = require("../config/runner.config");
const { getIdToken } = require("./auth");
const { startSession, fetchAnswerSources } = require("./lucy-api");

const ROOT = path.join(__dirname, "..");
const COLLECTIONS_DIR = path.join(ROOT, "collections");
const CLIENTS_DIR = path.join(ROOT, "clients");
const COLLECTIONS_JSON = path.join(ROOT, "config", "collections.json");

function parseArgs(argv) {
  const args = {};
  for (const a of argv.slice(2)) {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    if (m) args[m[1]] = m[2] === undefined ? true : m[2];
  }
  return args;
}

function resolveClientPath(clientArg) {
  if (!clientArg || clientArg === true) return null;
  // Accept a direct path, a bare name, or a name with/without .json.
  const candidates = [
    clientArg,
    path.join(CLIENTS_DIR, clientArg),
    path.join(CLIENTS_DIR, `${clientArg}.json`),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return path.resolve(c);
  }
  return null;
}

function normalizeQuestions(rawQuestions, clientSolr) {
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
    throw new Error("Client definition has no 'questions'.");
  }
  return rawQuestions.map((item, i) => {
    if (typeof item === "string") {
      return { q: item, expectedSource: null, solrCompanies: clientSolr || null };
    }
    if (item && typeof item === "object" && item.q) {
      return {
        q: item.q,
        expectedSource: item.expectedSource || null,
        solrCompanies: item.solrCompanies || clientSolr || null,
      };
    }
    throw new Error(`questions[${i}] must be a string or { q, expectedSource? }.`);
  });
}

function jsEscape(str) {
  return String(str).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildStartItem(def) {
  const globalKey = `authToken-${def.companyId}`;
  const exec = [
    'pm.test("Status code is 200", function () {',
    "    pm.response.to.have.status(200);",
    "});",
    "",
    'pm.test("Body matches string", function () {',
    '    pm.expect(pm.response.text()).to.include("authToken");',
    "});",
    "",
    "var responseBody = pm.response.json();",
    `pm.globals.set("${globalKey}", responseBody.authToken);`,
    "pm.collectionVariables.set('token', responseBody.token);",
  ];
  const body = JSON.stringify(
    {
      user: "{{test-user}}",
      conn: "",
      firstname: "{{test-first-name}}",
      lastname: "{{test-last-name}}",
      sourceid: "",
      company: Number(def.companyId),
    },
    null,
    2
  );
  return {
    name: `Start_API_${def.companyId}`,
    event: [
      { listen: "test", script: { type: "text/javascript", exec } },
    ],
    request: {
      auth: {
        type: "bearer",
        bearer: [{ key: "token", value: `{{${def.tokenVar}}}`, type: "string" }],
      },
      method: "POST",
      header: [{ key: "Content-Type", value: "application/json" }],
      body: { mode: "raw", raw: body, options: { raw: { language: "json" } } },
      url: {
        raw: "{{baseUrl}}/start",
        host: ["{{baseUrl}}"],
        path: ["start"],
      },
    },
    response: [],
  };
}

function buildQuestionExec(expectedSource) {
  const status = [
    'pm.test("Status code is 200", function () {',
    "    pm.response.to.have.status(200);",
    "});",
  ];
  if (!expectedSource) {
    // No baseline source found: keep a status check plus a TODO reminder.
    return [
      ...status,
      "",
      "// TODO: set an expected source for this question (no baseline found).",
    ];
  }
  const src = jsEscape(expectedSource);
  return [
    ...status,
    "",
    `pm.test("Answer from source -- ${src}", function () {`,
    '    const contentType = pm.response.headers.get("Content-Type") || "";',
    '    if (!(contentType.includes("application/json") || contentType.includes("text/plain"))) {',
    '        pm.expect.fail("contentType not json/text: " + contentType);',
    "    }",
    "    const jsonData = pm.response.json();",
    "    const answersArray = jsonData.answers || [];",
    "    let isSourceFound = false;",
    "    for (let i = 0; i < answersArray.length; i++) {",
    `        if (answersArray[i].Cite && answersArray[i].Cite.includes("${src}")) {`,
    "            isSourceFound = true;",
    "            break;",
    "        }",
    "    }",
    '    pm.expect(isSourceFound, "Expected source not found in answers").to.eql(true);',
    "});",
  ];
}

function buildQuestionItem(def, question, index) {
  const t = String(Math.floor(Date.now() / 1000));
  const query = [
    { key: "q", value: question.q },
    { key: "source", value: "lucy" },
    { key: "selected_answers_limit", value: String(def.limit) },
    { key: "resultsize", value: "small" },
    { key: "debugmode", value: "true" },
    { key: "t", value: t },
    { key: "researchType", value: "QnA" },
  ];
  if (question.solrCompanies) {
    query.push({ key: "selected_solr_companies", value: String(question.solrCompanies) });
  }
  query.push(
    { key: "selectedLanguage", value: "null" },
    { key: "view", value: "answer" },
    { key: "isdocview", value: "false" },
    { key: "saveHistory", value: "true" },
    { key: "lucy-version", value: "4" },
    { key: "companyId", value: String(def.companyId) },
    { key: "synopsis", value: "false" }
  );
  const rawQuery = query.map((p) => `${p.key}=${p.value}`).join("&");

  return {
    name: `Q${index + 1}: ${question.q}`,
    event: [
      {
        listen: "test",
        script: {
          type: "text/javascript",
          exec: buildQuestionExec(question.expectedSource),
        },
      },
    ],
    request: {
      method: "GET",
      header: [{ key: "x-auth-token", value: `{{authToken-${def.companyId}}}` }],
      url: {
        raw: `{{baseUrl}}/answers?${rawQuery}`,
        host: ["{{baseUrl}}"],
        path: ["answers"],
        query,
      },
    },
    response: [],
  };
}

function buildCollection(def, host) {
  const questionItems = def.questions.map((q, i) => buildQuestionItem(def, q, i));
  return {
    info: {
      _postman_id: crypto.randomUUID(),
      name: def.name,
      schema:
        "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
    },
    item: [
      { name: "Setup", item: [buildStartItem(def)] },
      { name: "Questions", item: questionItems },
    ],
    event: [
      { listen: "prerequest", script: { type: "text/javascript", exec: [""] } },
      { listen: "test", script: { type: "text/javascript", exec: [""] } },
    ],
    variable: [
      { key: "token", value: "" },
      { key: "baseUrl", value: `${host}${def.basePath}` },
    ],
  };
}

function registerCollection(def) {
  const list = JSON.parse(fs.readFileSync(COLLECTIONS_JSON, "utf8"));
  const entry = {
    name: def.name,
    displayName: def.displayName,
    file: def.file,
    basePath: def.basePath,
    tokenVar: def.tokenVar,
  };
  const existing = list.findIndex((c) => c.name === def.name);
  let action;
  if (existing >= 0) {
    list[existing] = entry;
    action = "updated";
  } else {
    list.push(entry);
    action = "added";
  }
  fs.writeFileSync(COLLECTIONS_JSON, JSON.stringify(list, null, 2) + "\n", "utf8");
  return action;
}

/** Pull an array of raw client objects out of any supported file shape. */
function extractRawClients(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.clients)) return parsed.clients;
  if (parsed && typeof parsed === "object") return [parsed];
  throw new Error("Client file must be a client object, an array, or { clients: [...] }.");
}

/** Validate + fill defaults for a single raw client object. */
function normalizeDef(raw, index) {
  const where = raw && raw.name ? `client "${raw.name}"` : `client #${index + 1}`;
  if (!raw.name) throw new Error(`${where} needs a 'name'.`);
  if (raw.companyId === undefined) throw new Error(`${where} needs a 'companyId'.`);
  return {
    name: raw.name,
    displayName: raw.displayName || raw.name,
    companyId: raw.companyId,
    basePath: raw.basePath || "/api/qna",
    tokenVar: raw.tokenVar || `token_${raw.companyId}`,
    limit: raw.selectedAnswersLimit || 12,
    file: `${raw.name}.postman_collection.json`,
    questions: normalizeQuestions(raw.questions, raw.solrCompanies),
  };
}

/** Fill in missing expected sources for a client by querying the live API. */
async function baselineDef(def, baseUrl, idToken) {
  const authToken = await startSession(baseUrl, idToken, def.companyId);
  for (const q of def.questions) {
    if (q.expectedSource) {
      console.log(`  [given] ${q.q}\n          -> ${q.expectedSource}`);
      continue;
    }
    try {
      const { status, cites } = await fetchAnswerSources(baseUrl, authToken, q.q, {
        companyId: def.companyId,
        solrCompanies: q.solrCompanies,
        limit: def.limit,
      });
      q.expectedSource = cites[0] || null;
      if (q.expectedSource) {
        console.log(`  [ok]    ${q.q}\n          -> ${q.expectedSource}`);
      } else {
        console.log(
          `  [WARN]  ${q.q}\n          -> no answers (status ${status}); left without a source`
        );
      }
    } catch (e) {
      console.log(`  [WARN]  ${q.q}\n          -> baseline failed: ${e.message}`);
    }
  }
}

/** Build, write, and register a single client's collection. */
function writeDef(def, host) {
  const collection = buildCollection(def, host);
  const outFile = path.join(COLLECTIONS_DIR, def.file);
  fs.mkdirSync(COLLECTIONS_DIR, { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(collection, null, 2) + "\n", "utf8");
  const action = registerCollection(def);
  console.log(`  wrote  : ${path.relative(ROOT, outFile)}`);
  console.log(`  ${action.padEnd(6)} : ${path.relative(ROOT, COLLECTIONS_JSON)}`);
}

async function main() {
  const args = parseArgs(process.argv);

  const clientPath = resolveClientPath(args.client);
  if (!clientPath) {
    console.error(
      "\n[ERROR] Provide a client definition:\n" +
        "        node scripts/make-collection.js --client=clients/<name>.json\n"
    );
    process.exit(1);
  }

  const parsed = JSON.parse(fs.readFileSync(clientPath, "utf8"));
  const defs = extractRawClients(parsed).map((raw, i) => normalizeDef(raw, i));

  const env = args.env || config.defaultEnvironment;
  const host = config.environments[env];
  if (!host) {
    console.error(`\n[ERROR] Unknown environment "${env}".\n`);
    process.exit(1);
  }

  console.log(`\n=== Generate collections (${defs.length}) ===`);
  console.log(`Environment : ${env} (${host})`);
  console.log(`Clients     : ${defs.map((d) => d.name).join(", ")}`);

  const anyNeedsBaseline =
    !args["no-baseline"] && defs.some((d) => d.questions.some((q) => !q.expectedSource));

  let idToken = null;
  if (anyNeedsBaseline) {
    idToken = await getIdToken({ env });
    if (!idToken) {
      console.error("\n[ERROR] Could not obtain an Auth0 token for baselining.\n");
      process.exit(1);
    }
  }

  let totalMissing = 0;
  for (const def of defs) {
    const baseUrl = `${host}${def.basePath}`;
    console.log(`\n--- ${def.name} (company ${def.companyId}, ${def.questions.length} questions) ---`);

    const needsBaseline =
      !args["no-baseline"] && def.questions.some((q) => !q.expectedSource);
    if (needsBaseline) {
      console.log(`Baselining expected sources against ${baseUrl}...`);
      await baselineDef(def, baseUrl, idToken);
    } else if (!args["no-baseline"]) {
      console.log("All questions have an expected source; skipping baseline.");
    } else {
      console.log("--no-baseline: leaving expected sources as provided.");
    }

    writeDef(def, host);
    totalMissing += def.questions.filter((q) => !q.expectedSource).length;
  }

  if (totalMissing > 0) {
    console.log(
      `\n[NOTE] ${totalMissing} question(s) across all clients have no expected ` +
        `source. Add one in the client file (or generated collection) and re-run.`
    );
  }

  console.log(`\nDone. Next: npm test\n`);
}

main().catch((err) => {
  console.error(`\n[ERROR] ${err.stack || err.message}\n`);
  process.exit(1);
});
