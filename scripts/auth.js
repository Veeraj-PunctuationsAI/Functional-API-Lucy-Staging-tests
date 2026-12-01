#!/usr/bin/env node
/**
 * Lucy authentication: capture an Auth0 id_token via a real browser login,
 * cache it on disk, and hand it to the Newman runner.
 *
 * Ported from the project's Python get_lucy_token.py / lucy_auth.py.
 *
 * How it works:
 *   - A fresh (non-persistent) Chromium window is opened at the Lucy
 *     environment URL. A fresh context is used on purpose: an already
 *     logged-in session would not re-request /oauth/token, so no token
 *     would be observed.
 *   - You log in by hand. The script watches network responses and grabs
 *     `id_token` from the /oauth/token response automatically.
 *   - The token is cached (per environment) in .lucy_auth_cache.json until
 *     shortly before it expires, so subsequent runs reuse it without a login.
 *
 * The id_token is USER-scoped (same for every company), which is why one
 * login is enough for every collection in a run.
 *
 * Run standalone to just refresh the cached token:
 *   node scripts/auth.js --env=staging
 *   node scripts/auth.js --env=staging --fresh-login
 */

const path = require("path");
const fs = require("fs");
const config = require("../config/runner.config");

const ROOT = path.join(__dirname, "..");
const CACHE_FILE = path.join(ROOT, ".lucy_auth_cache.json");

// Retire the token a little before Auth0 does, and never trust it longer
// than a working day even if Auth0 claims more.
const SAFETY_MARGIN_SECONDS = 5 * 60;
const MAX_TTL_SECONDS = 12 * 60 * 60;

function readCache() {
  try {
    const cache = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
    return cache && typeof cache === "object" ? cache : {};
  } catch {
    return {};
  }
}

function writeCache(cache) {
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2), "utf8");
}

function loadCachedToken(env) {
  const entry = readCache()?.environments?.[env]?.auth0;
  if (!entry) return null;
  const remaining = (entry.expires_at || 0) - Date.now() / 1000;
  if (remaining <= 0) {
    console.log("Cached Auth0 login has expired; a new login is needed.");
    return null;
  }
  console.log(
    `Reusing cached Auth0 login for "${env}" (valid for another ${(
      remaining / 3600
    ).toFixed(1)}h).`
  );
  return entry.id_token;
}

function saveCachedToken(env, idToken, expiresIn) {
  let lifetime = Number.parseInt(expiresIn, 10);
  if (!Number.isFinite(lifetime)) lifetime = MAX_TTL_SECONDS;
  lifetime = Math.min(lifetime - SAFETY_MARGIN_SECONDS, MAX_TTL_SECONDS);
  lifetime = Math.max(lifetime, 60);

  const cache = readCache();
  cache.environments = cache.environments || {};
  cache.environments[env] = cache.environments[env] || {};
  cache.environments[env].auth0 = {
    id_token: idToken,
    expires_at: Date.now() / 1000 + lifetime,
  };
  writeCache(cache);
  console.log(
    `Auth0 login cached for the next ${(lifetime / 3600).toFixed(1)}h.`
  );
}

/**
 * Open a browser, let the user log in, and capture the Auth0 id_token.
 * Returns { id_token, expires_in } or null.
 */
async function captureIdTokenViaLogin(env, waitSeconds) {
  // Required lazily so the runner can reuse a cached token without Playwright
  // being importable (e.g. before `npx playwright install`).
  const { chromium } = require("playwright");

  const url = config.environments[env];
  let captured = null;
  let expiresIn = null;

  const browser = await chromium.launch({ headless: false });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();

    page.on("response", async (response) => {
      if (captured || !response.url().includes("oauth/token")) return;
      try {
        const data = await response.json();
        if (data && data.id_token) {
          captured = data.id_token;
          expiresIn = data.expires_in;
          console.log("\n================================");
          console.log("AUTH0 TOKEN CAPTURED");
          console.log("================================");
          console.log("Token type :", data.token_type);
          console.log("Expires in :", data.expires_in, "seconds");
        }
      } catch (err) {
        console.log("Could not read Auth0 response:", err.message);
      }
    });

    console.log(`\nOpening Lucy at ${url}`);
    await page.goto(url, { waitUntil: "domcontentloaded" });

    console.log("\nBrowser opened. Log in to Lucy in the browser window.");
    console.log("The token is detected automatically — nothing to press here.");
    console.log(`Waiting up to ${waitSeconds}s for login...\n`);

    for (let elapsed = 0; elapsed < waitSeconds; elapsed++) {
      if (captured) break;
      if (elapsed && elapsed % 15 === 0) {
        console.log(`  still waiting... ${elapsed}s`);
      }
      await page.waitForTimeout(1000);
    }

    if (captured) {
      console.log("\nSUCCESS: Auth0 token captured.");
      await page.waitForTimeout(500);
    } else {
      console.log("\nERROR: Auth0 token was not captured.");
      console.log(
        "If Lucy was already logged in it may not have requested a new token.\n" +
          "Log out (or run with --fresh-login) and try again."
      );
    }
  } finally {
    await browser.close();
  }

  return captured ? { id_token: captured, expires_in: expiresIn } : null;
}

/**
 * Return a valid Auth0 id_token for the environment, from cache when possible,
 * otherwise via a browser login. Returns the token string or null.
 */
async function getIdToken({ env, forceNew = false, waitSeconds } = {}) {
  env = env || config.defaultEnvironment;
  if (!config.environments[env]) {
    throw new Error(
      `Unknown environment "${env}". Valid: ${Object.keys(
        config.environments
      ).join(", ")}`
    );
  }

  if (!forceNew) {
    const cached = loadCachedToken(env);
    if (cached) return cached;
  }

  console.log("\n================================");
  console.log("LUCY LOGIN REQUIRED");
  console.log("================================");
  console.log("Environment:", env);

  const details = await captureIdTokenViaLogin(
    env,
    waitSeconds || config.loginWaitSeconds
  );
  if (!details) return null;

  saveCachedToken(env, details.id_token, details.expires_in);
  return details.id_token;
}

module.exports = { getIdToken };

// Allow running standalone to refresh the cached token.
if (require.main === module) {
  const args = process.argv.slice(2).reduce((acc, raw) => {
    const m = raw.match(/^--([^=]+)(?:=(.*))?$/);
    if (m) acc[m[1]] = m[2] === undefined ? true : m[2];
    return acc;
  }, {});

  getIdToken({ env: args.env, forceNew: !!args["fresh-login"] })
    .then((token) => {
      if (token) {
        console.log("\nToken is ready and cached for the test run.");
        process.exit(0);
      }
      console.log("\nNo token was obtained.");
      process.exit(1);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
