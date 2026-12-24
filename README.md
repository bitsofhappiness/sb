# AI Site Builder on Cloud Run

A single-tenant starter template repository that deploys to Google Cloud Run. Log into the protected admin console at `/__admin`, describe the site you want in plain language, approve the build brief (and any cost-bearing cloud resource requests), and let the coding agent edit your repository, verify, build, and deploy a preview revision.

## Deploy Your Own Copy (2 Clicks)

### Step 1: Create your repository from this template
Click **Use this template → Create a new repository** on GitHub (or use the link below after replacing `<OWNER>/<REPO>`):

[Use this template on GitHub](https://github.com/<OWNER>/<REPO>/generate)

> **Template Owner Note:** In GitHub go to **Settings → General** and check **Template repository**, then replace `<OWNER>/<REPO>` in this README with your repository slug.

### Step 2: Deploy to Google Cloud Run
From your newly created repository, click **Run on Google Cloud**:

[![Run on Google Cloud](https://deploy.cloud.run/button.svg)](https://deploy.cloud.run)

What the Cloud Run Button hooks run automatically:
1. **`prebuild` (`bash deploy.sh --prepare-only`):** Enables required GCP APIs, creates the `site-builder-sa` service account and IAM roles, creates the Artifact Registry repo and GCS build staging bucket, and creates `site-builder-cost-signing-secret`.
2. **Build & Deploy:** Builds the `Dockerfile` and deploys the Cloud Run service.
3. **`postcreate` (`bash deploy.sh --finalize`):** Attaches `site-builder-sa`, sets the 60-minute request timeout (`3600s`) and environment variables, generates `site-builder-bootstrap-hash` in Secret Manager (if absent), and prints your **Live URL**, **Admin URL**, and **Initial Admin Password** at the end of the output.

### Step 3: First Login
1. Open `<service-url>/__admin` and sign in using the printed initial password (any username).
2. Open **Settings** and rotate the admin password (required before running builds or changing settings).
3. Enter your repository URL and a fine-grained GitHub token scoped only to that repository with **Contents: Read and write** (plus force-push access for commit rollbacks).

## CLI Deploy (Alternative)

```bash
export GOOGLE_CLOUD_PROJECT="your-project-id"
export CLOUD_RUN_REGION="us-central1"
export SERVICE_NAME="ai-site-builder"
bash deploy.sh
```

## Architecture

- **`packages/platform/` (LOCKED):** Core Fastify server, Argon2id Basic Auth, Secret Manager adapter with TTL cache, GitHub Git engine with mutex & `force-with-lease` rollback, Cloud Build (GCS staging upload) & Cloud Run preview deployer, 3-layer protected-zone path guard, HMAC-signed `.ai/cost-approvals.jsonl` audit log, Vertex AI/Gemini planner & tool-calling coding agent, authenticated MCP Streamable HTTP client, and Admin Console SPA.
- **`src/` (AI-EDITABLE):** Customer application mode (`src/mode.json`), routes (`src/app.ts`), SSR pages (`src/pages/`), REST APIs (`src/api/`), static assets (`src/public/`), and test suite (`src/tests/`).

## Local Development

```bash
npm install
npm run verify
npm start
```

Without `GOOGLE_CLOUD_PROJECT` set, the server runs in local development mode with an in-memory secret store and default bootstrap password `local-dev-admin` (printed on startup). Set `GEMINI_API_KEY` to test live Gemini calls locally.
