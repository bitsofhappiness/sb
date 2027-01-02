# Application Overview (Shared Agent Context)

> **IMPORTANT FOR AI AGENTS:** Keep this file **always up to date**. Whenever you add, modify, or remove pages, APIs, data models, GCP resources, dependencies, or environment variables under `src/`, update this file in the same change. It serves as the primary shared context across planning and coding sessions.

## Application Stack
- **Runtime:** Node.js 22 (TypeScript, CommonJS)
- **Web Framework:** Fastify 5 monolith
- **App Mode:** Defined in `src/mode.json` (`mpa` | `api-only` | `hybrid` — currently `hybrid`)
- **Hosting:** Google Cloud Run (single-tenant deployment, max 60m request timeout)
- **Auth & Platform Zone (LOCKED):** `/__admin`, `/__api/platform/*`, `/__healthz`, and `packages/platform/*` are protected and cannot be modified by customer code or AI agents.
- **Editable Zone:** Everything under `src/`

## Directory Layout (`src/`)
- `src/mode.json` — Application topology declaration
- `src/app.ts` — Fastify route registration entrypoint (`registerAppRoutes(app)`)
- `src/pages/` — Server-rendered HTML pages
- `src/api/` — JSON/REST API route handlers
- `src/public/` — Static assets served at `/public/*`
- `src/tests/` — Node.js built-in test runner (`node --test`) unit & integration suites

## Current Pages
- `GET /` — Starter welcome page (`src/pages/home.ts`)

## Current APIs
- `GET /api/health` — Returns `{ status: "ok", mode, timestamp }` (`src/api/health.ts`)

## Provisioned GCP Resources & Environment Variables
- None yet beyond the base Cloud Run service.
- Use Application Default Credentials (ADC) and environment variables for any future GCP services (Firestore, Cloud SQL, AlloyDB, Spanner, Memorystore/Redis, Cloud Storage, BigQuery, Pub/Sub, Cloud Tasks, Secret Manager, Vertex AI).

## Architecture Notes
- Verify all changes with `npm run build && npm run lint && npm test`.
- Keep customer route errors contained — never touch locked platform routes.
- Update this file with every meaningful change so future sessions stay accurate.
