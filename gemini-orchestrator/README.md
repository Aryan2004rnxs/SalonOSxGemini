# gemini-orchestrator

The Hivance AI Copilot backend: a [`google-adk`](https://google.github.io/adk-docs/)
agent served over FastAPI on **Cloud Run**, using **Gemini via Vertex AI**, with
chat threads persisted in the existing Supabase Postgres.

It replaces the old fake `salon-erp-base/src/services/aiService.ts` simulation
with a real agent that answers from each salon's live data — scoped to exactly
what the signed-in user may see (Postgres RLS). See the architecture blueprint at
[`../BUILD_EXPLANATION.md`](../BUILD_EXPLANATION.md).

## API

| Method & path | Purpose |
|---|---|
| `GET /healthz` | Liveness probe |
| `POST /api/ai/chat` | One chat turn — `{ session_id?, message }` → `{ session_id, parts[] }` |
| `GET /api/ai/sessions` | List the caller's threads |
| `GET /api/ai/sessions/{id}` | Full message history of one thread |
| `DELETE /api/ai/sessions/{id}` | Delete a thread |

All routes require `Authorization: Bearer <supabase_access_token>`.

## Layout

```
app/
  main.py       FastAPI app + routes (auth → runner → response shaping)
  auth.py       Verify the Supabase ES256 JWT via JWKS
  agent.py      LlmAgent(model, tools, instruction) + Runner
  session.py    DatabaseSessionService factory + thread helpers
  supa.py       Per-request, token-bound (RLS-scoped) Supabase client
  schemas.py    Pydantic request/response + MessagePart contract
  tools/        Salon tools (financial, service analytics, staff breakdown,
                stylist, commission, customer insights, catalog/pricing)
Dockerfile · requirements.txt · deploy.sh · cloudbuild.yaml
```

---

## Local development

1. **Python 3.12+** and a virtualenv:
   ```bash
   cd gemini-orchestrator
   python -m venv .venv && source .venv/bin/activate   # Windows: .venv\Scripts\activate
   pip install -r requirements.txt
   ```
2. **Credentials** — authenticate for Vertex locally:
   ```bash
   gcloud auth application-default login
   ```
3. **Env** — `cp .env.example .env` and fill in `SUPABASE_URL`, `SUPABASE_ANON_KEY`,
   `DATABASE_URL` (Supabase pooled Postgres), and the `GOOGLE_CLOUD_*` values.
4. **Run**:
   ```bash
   set -a && source .env && set +a
   uvicorn app.main:app --reload --port 8080
   ```
5. **Smoke test** (grab a real token from a logged-in browser:
   `localStorage['hivance-auth']` → `access_token`):
   ```bash
   curl localhost:8080/healthz
   curl -X POST localhost:8080/api/ai/chat \
     -H "Authorization: Bearer $SUPABASE_JWT" -H 'Content-Type: application/json' \
     -d '{"message":"analyze today'\''s performance"}'
   ```

---

## GCP provisioning (first-time setup — nothing exists yet)

Project `salonos-500214`, region `asia-south1`. Vertex model region defaults to
`us-central1` (`GOOGLE_CLOUD_LOCATION`) — confirm your chosen Gemini model is
offered there or pick a supported region.

```bash
# 0. CLI + project
gcloud auth login
gcloud config set project salonos-500214

# 1. Enable APIs
gcloud services enable \
  aiplatform.googleapis.com run.googleapis.com artifactregistry.googleapis.com \
  cloudbuild.googleapis.com secretmanager.googleapis.com iamcredentials.googleapis.com

# 2. Runtime service account for the Cloud Run service (least privilege:
#    Vertex + read the 3 secrets; NO Supabase service-role anywhere)
gcloud iam service-accounts create gemini-orchestrator-run \
  --display-name "Hivance AI orchestrator (Cloud Run runtime)"
RUN_SA="gemini-orchestrator-run@salonos-500214.iam.gserviceaccount.com"
gcloud projects add-iam-policy-binding salonos-500214 \
  --member "serviceAccount:${RUN_SA}" --role roles/aiplatform.user
gcloud projects add-iam-policy-binding salonos-500214 \
  --member "serviceAccount:${RUN_SA}" --role roles/secretmanager.secretAccessor

# 3. Let the Cloud Build SA deploy Cloud Run as that runtime SA
PROJ_NUM=$(gcloud projects describe salonos-500214 --format='value(projectNumber)')
CB_SA="${PROJ_NUM}@cloudbuild.gserviceaccount.com"
gcloud projects add-iam-policy-binding salonos-500214 --member "serviceAccount:${CB_SA}" --role roles/run.admin
gcloud projects add-iam-policy-binding salonos-500214 --member "serviceAccount:${CB_SA}" --role roles/artifactregistry.writer
gcloud iam service-accounts add-iam-policy-binding "${RUN_SA}" \
  --member "serviceAccount:${CB_SA}" --role roles/iam.serviceAccountUser

# 4. Artifact Registry (Docker) repo
gcloud artifacts repositories create hivance \
  --repository-format=docker --location=asia-south1 \
  --description "Hivance service images"

# 5. Secrets  (reuse the existing SUPABASE_URL; add anon key + session DB URL)
printf 'https://<ref>.supabase.co'                | gcloud secrets create SUPABASE_URL       --data-file=- 2>/dev/null || true
printf '<supabase-anon-or-publishable-key>'       | gcloud secrets create SUPABASE_ANON_KEY  --data-file=-
printf 'postgresql://postgres.<ref>:<pw>@<pooler-host>:6543/postgres' | gcloud secrets create DATABASE_URL --data-file=-
# grant the runtime SA access (if the secrets are new)
for S in SUPABASE_URL SUPABASE_ANON_KEY DATABASE_URL; do
  gcloud secrets add-iam-policy-binding "$S" --member "serviceAccount:${RUN_SA}" --role roles/secretmanager.secretAccessor
done
```

## Deploy

```bash
cd gemini-orchestrator
./deploy.sh                         # gcloud run deploy --source .  (see script for flags)
# or, via Cloud Build:
gcloud builds submit --config gemini-orchestrator/cloudbuild.yaml gemini-orchestrator
```

Then wire the frontend:
```bash
# salon-erp-base/.env  (and the build secret in salon-erp-base/cloudbuild.yaml)
VITE_ORCHESTRATOR_URL=<the Cloud Run URL printed by deploy.sh>
```
Redeploy the PWA. The service is `--allow-unauthenticated` at the IAM layer (like
`services/auth-bridge`) because it enforces its own Supabase-JWT check on every
request.

---

## Verify tenant isolation (the critical test)

1. Sign in as a user in **salon A**, open the AI Copilot, ask "analyze today's
   performance", confirm the numbers match salon A's Supabase data.
2. Repeat `POST /api/ai/chat` with a **salon B** token → confirm salon B only
   ever sees salon B data.
3. Send a tampered/expired token → expect `401`.

Because every tool queries through the caller's own JWT, RLS guarantees the AI
can never read another tenant's rows.
