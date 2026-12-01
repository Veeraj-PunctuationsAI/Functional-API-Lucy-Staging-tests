# Functional API Test Automation

Automated functional API testing for the Lucy.ai QnA endpoints, built on
[Postman](https://www.postman.com/) collections executed via
[Newman](https://github.com/postmanlabs/newman), with **automated Auth0 login**
via [Playwright](https://playwright.dev/).

Replaces the old manual loop (open Postman → paste fresh tokens → run each
collection by hand → collect reports) with a single command. You log in **once**
in a browser window; everything else is automatic.

## How it works

Run `npm test` and follow the prompts:

1. **Pick the environment** in the terminal (staging / qa / prod) by number or
   name.
2. The runner obtains an Auth0 **`id_token`**:
   - If a valid one is cached (`.lucy_auth_cache.json`), it's reused — no login.
   - Otherwise a real Chromium window opens at that environment. You **log in
     once**; the script captures the `id_token` from the `/oauth/token` network
     response automatically, **closes the window**, and caches the token.
3. That `id_token` is injected as the bearer (`token_XXXX`) for every
   collection. It is **user-scoped and the same for all companies**, so one
   login covers every collection in the run.
4. Each collection's `Setup/Start_API_*` request exchanges the bearer for a
   company-scoped `authToken`, then the remaining requests run and assert.
5. An htmlextra report is written per collection into `reports/`, plus a
   combined **`SUMMARY-*.html`** which is **opened in your browser
   automatically**. The process exits non-zero if anything failed.

## Collections under test

| Collection                       | Company | Base path  | Bearer var   |
| -------------------------------- | ------- | ---------- | ------------ |
| `KERRY_Question_Testing`         | 1396    | `/api/qna` | `token_1396` |
| `KRAFT_Tableau_Question_Testing` | 880     | `/api/qna` | `token_880`  |
| `Shared-Trained_220`             | 220     | `/api/qna` | `token_220`  |

## Prerequisites

- [Node.js](https://nodejs.org/) 18+ (tested on v25)
- One-time install of dependencies and the Playwright browser:

```bash
npm install
npx playwright install chromium
```

## Running

```bash
npm test                 # interactive: asks for env, logs in, runs all, opens report
```

That's the main flow: it asks which environment, opens the browser for a
one-time login, runs every collection, and opens the summary report.

To skip the environment prompt (e.g. for automation), pass `--env`:

```bash
npm run test:qa          # against QA
npm run test:staging     # against staging
npm run test:prod        # against prod
npm run test:kerry       # just the KERRY collection
npm run test:kraft       # just the KRAFT_Tableau collection
npm run test:shared220   # just the Shared-Trained_220 collection
```

Extra flags:

```bash
node scripts/run.js --env=qa --only=KRAFT_Tableau_Question_Testing
node scripts/run.js --fresh-login      # ignore the cache and log in again
node scripts/run.js --no-open          # don't auto-open the summary report
```

Refresh the cached login without running tests:

```bash
npm run login            # staging
npm run login:fresh      # force a new login
node scripts/auth.js --env=qa
```

> **If the browser opens already logged in**, it may not request a new token and
> capture will time out. Log out (or use `--fresh-login`) and retry — a fresh
> session is required so Auth0 issues a new `id_token`.

## Reports

At the end of a run, a self-contained **`reports/SUMMARY-<timestamp>.html`** is
written and opened automatically. It's a single clean table — one row per
collection with **Total Iterations, Total Assertions, Failed Tests, Skipped
Tests** — using friendly `displayName`s from the config. Any non-zero Failed
Tests count is shown in red.

A detailed per-collection report (`reports/<Collection>-<timestamp>.html`) is
also produced for drilling into individual request/response failures. All
reports are git-ignored.

## Configuration

Everything lives in `config/runner.config.js`:

- `environments` — host per environment (prod / qa / staging).
- `defaultEnvironment` — used when `--env` is omitted (currently `staging`).
- `user` — the identity sent in the `/start` body. Override per run with the
  `LUCY_USER`, `LUCY_FIRST_NAME`, `LUCY_LAST_NAME` environment variables.
- `loginWaitSeconds` — how long the browser waits for you to finish logging in.
- `collections` — loaded from `config/collections.json`; the list of collections
  to run, each with its `name`, `displayName`, `file`, `basePath`, and
  `tokenVar`. The generator (see below) manages this file for you.

## Project structure

```text
.
├── collections/            # Postman collections (v2.1) — hand-exported or generated
├── clients/                # client definitions for the generator (see below)
│   └── _template.json       # copy this to start a new client
├── config/
│   ├── runner.config.js     # environments, identity; reads collections.json
│   └── collections.json     # the list of collections to run (managed by generator)
├── scripts/
│   ├── auth.js              # Playwright login + id_token capture + cache
│   ├── lucy-api.js          # /start + /answers helpers (used for baselining)
│   ├── make-collection.js   # generate a client collection + auto-baseline
│   └── run.js               # Newman orchestrator (login -> run -> report)
├── reports/                 # generated HTML reports (git-ignored)
├── .lucy_auth_cache.json    # cached id_token (git-ignored, created at runtime)
├── package.json
└── README.md
```

## Security notes

- `.lucy_auth_cache.json` holds a live `id_token` — it is git-ignored; never
  commit it.
- The identity email in `config/runner.config.js` can be overridden with env
  vars if you prefer not to keep it in source.

## Adding a new client (from scratch, no Postman collection needed)

Every client's tests share the same shape (a `Start_API` call + a list of
`/answers` question checks), so you don't hand-write collections. Instead you
describe the client in a small JSON file and a generator builds the collection,
**auto-baselines the expected answer source for each question against the live
API**, and registers it so `npm test` picks it up.

1. Copy the template and fill it in. One file can define **one client** or
   **many** (under a `clients` array):

```bash
cp clients/_template.json clients/new-clients.json
```

```json
{
  "clients": [
    {
      "name": "Maryville_Question_Testing",
      "displayName": "Maryville University",
      "companyId": 1394,
      "questions": [
        "What programs does Maryville offer?",
        "What are the admission requirements?",
        { "q": "Where is the campus?", "expectedSource": "Campus Info" }
      ]
    },
    {
      "name": "Acme_Question_Testing",
      "displayName": "Acme Corp",
      "companyId": 2731,
      "solrCompanies": "2731",
      "questions": ["What is the returns policy?", "How do I contact support?"]
    }
  ]
}
```

A single-client file (just the client object, no `clients` wrapper) also works.

- `companyId` is the only hard requirement besides `name` and `questions`.
- A question can be a plain string (its expected source is **auto-baselined** —
  the current top-ranked source becomes the expectation) or an object with an
  explicit `expectedSource` if you already know it.
- Optional fields: `basePath` (default `/api/qna`), `tokenVar` (default
  `token_<companyId>`), and `solrCompanies` if the client needs the
  `selected_solr_companies` query param.

2. Generate the collection(s). One login covers every client in the file; each
   client's questions are baselined in turn:

```bash
npm run make-collection -- --client=new-clients
```

Useful flags:

```bash
npm run make-collection -- --client=new-clients --env=qa      # baseline against QA
npm run make-collection -- --client=new-clients --no-baseline # don't hit the API
```

3. Review and run. Each new collection lands in `collections/` and is added to
   `config/collections.json` automatically:

```bash
npm run test -- --only=Maryville_Question_Testing   # one client
npm test                                            # everything
```

Any question the baseline couldn't answer is flagged and left without a source —
add one in the client file (or the generated collection) and re-run the
generator.

### Adding a pre-made Postman collection

If you already have a Postman export (v2.1), drop it in `collections/` and add
an entry to `config/collections.json` with its `name`, `displayName`, `file`,
`basePath`, and `tokenVar`.

## Roadmap

- **CI integration**: the runner exits non-zero on failure and can emit JUnit
  XML via an added reporter; the browser login step would need a headless /
  service-account strategy in CI.
```
