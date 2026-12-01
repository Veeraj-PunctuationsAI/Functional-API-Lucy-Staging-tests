#!/usr/bin/env node
/**
 * Thin helpers around the Lucy QnA API, used for baselining new collections
 * (and reusable by diagnostics). Read-only calls set saveHistory=false.
 */

const config = require("../config/runner.config");

/** Exchange an Auth0 id_token for a company-scoped authToken. */
async function startSession(baseUrl, idToken, companyId) {
  const res = await fetch(`${baseUrl}/start`, {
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
  if (!res.ok) {
    throw new Error(`/start failed: ${res.status} ${await res.text()}`);
  }
  const data = await res.json();
  if (!data.authToken) throw new Error("No authToken returned from /start.");
  return data.authToken;
}

/**
 * Ask a question and return { status, cites } where cites is the ordered list
 * of answer sources (cites[0] is the top-ranked answer's source).
 */
async function fetchAnswerSources(
  baseUrl,
  authToken,
  question,
  { companyId, solrCompanies, limit = 12 } = {}
) {
  const params = new URLSearchParams({
    q: question,
    source: "lucy",
    selected_answers_limit: String(limit),
    resultsize: "small",
    debugmode: "true",
    t: String(Math.floor(Date.now() / 1000)),
    researchType: "QnA",
    selectedLanguage: "null",
    view: "answer",
    isdocview: "false",
    saveHistory: "false",
    "lucy-version": "4",
    companyId: String(companyId),
    synopsis: "false",
  });
  if (solrCompanies) params.set("selected_solr_companies", solrCompanies);

  const res = await fetch(`${baseUrl}/answers?${params.toString()}`, {
    headers: { "x-auth-token": authToken },
  });
  let cites = [];
  try {
    const data = await res.json();
    const answers = Array.isArray(data.answers) ? data.answers : [];
    cites = answers.map((a) => a.Cite).filter(Boolean);
  } catch {
    /* non-JSON response leaves cites empty */
  }
  return { status: res.status, cites };
}

module.exports = { startSession, fetchAnswerSources };
