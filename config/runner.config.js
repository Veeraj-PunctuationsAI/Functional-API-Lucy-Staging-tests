/**
 * Central configuration for the Newman test runner.
 *
 * Auth model (see scripts/auth.js):
 *   1. A real browser login captures an Auth0 `id_token` (intercepted from the
 *      /oauth/token response). This token is USER-scoped and the SAME for every
 *      company, so a single login covers all collections.
 *   2. That `id_token` is injected as each collection's `token_XXXX` bearer.
 *   3. Each collection's `Setup/Start_API_*` request then exchanges it for a
 *      company-scoped `authToken` used by the remaining requests.
 *
 * The id_token is cached on disk (.lucy_auth_cache.json) for its lifetime, so
 * back-to-back runs do not require repeated logins.
 *
 * The list of collections lives in config/collections.json (managed by
 * scripts/make-collection.js when you add a new client).
 */

const collections = require("./collections.json");

module.exports = {
  // Host per environment. The collection's `baseUrl` is rebuilt as host + basePath.
  environments: {
    prod: "https://ask.lucy.ai",
    qa: "https://qa.lucy.ai",
    staging: "https://staging.lucy.ai",
  },

  // Default environment when --env is not passed.
  defaultEnvironment: "staging",

  // Identity used in the /start request body. Override per-run with the
  // LUCY_USER / LUCY_FIRST_NAME / LUCY_LAST_NAME environment variables.
  user: {
    "test-user": process.env.LUCY_USER || "veeraj.shetty@capacity.com",
    "test-first-name": process.env.LUCY_FIRST_NAME || "Veeraj",
    "test-last-name": process.env.LUCY_LAST_NAME || "Shetty",
  },

  // How long (seconds) the browser waits for you to finish logging in.
  loginWaitSeconds: 300,

  // Collections to run, in order. Loaded from config/collections.json; each has:
  //   name        : unique id / collection name
  //   displayName : friendly name shown in the summary report
  //   file        : collection JSON file under collections/
  //   basePath    : product path appended to the environment host for baseUrl
  //   tokenVar    : the collection variable that holds the Auth0 bearer token
  collections,
};
