#!/usr/bin/env bash
#
# One-shot build + deploy of the Hivance AI orchestrator to Cloud Run.
# Run from this directory (gemini-orchestrator/):  ./deploy.sh
#
# Prereqs (see README.md "GCP provisioning"): APIs enabled, runtime service
# account created, and the three secrets present in Secret Manager.

set -euo pipefail

PROJECT="${GCP_PROJECT:-salonos-500214}"
REGION="${GCP_REGION:-asia-south1}"
SERVICE="${SERVICE_NAME:-gemini-orchestrator}"
RUNTIME_SA="${RUNTIME_SA:-gemini-orchestrator-run@${PROJECT}.iam.gserviceaccount.com}"
# MUST be `global` for any Gemini 3.x model. Measured against this project on 2026-08-12 with a
# real generateContent call per region — not read off a doc:
#
#   gemini-3.5-flash-lite   us-central1 404   asia-south1 404   global 200
#   gemini-3.5-flash        global 200        gemini-3.6-flash  global 200
#   gemini-3.1-flash-lite   global 200        gemini-3.1-pro-preview global 200
#   gemini-2.5-flash        us-central1 200   asia-south1 200   global 200
#   gemini-2.5-flash-image  us-central1 200   global 200        <- imagegen.py, unaffected
#
# `gemini-3.1-pro` (no suffix) is 404 even on global; the Vertex id needs `-preview`.
#
# This is what took the assistant down: deploying 3.5-flash-lite while this still said
# us-central1 gave a 404 on EVERY turn. Re-run the preflight below after changing either value.
VERTEX_LOCATION="${VERTEX_LOCATION:-global}"

# Chosen on price, not on version number. gemini-3.5-flash-lite bills at $0.30/1M input and
# $2.50/1M output — byte-identical to the gemini-2.5-flash this replaced, and $0.03/1M cached
# the same — so app/ratelimit.py's ~12-paise-per-turn estimate and test_ratelimit.py's
# "under 60% of plan revenue" guard-rail both still hold with no change.
#
# gemini-3.6-flash was the obvious upgrade and is NOT used: at $1.50/$7.50 a chat turn costs
# ~53 paise, which is ~Rs.1,060/month against an Rs.800 plan at the current 2,000-turn ceiling.
# It would fail that existing test. Revisit only alongside new limits.
#
# Unlike 2.5-flash, 3.5-flash-lite is actually benchmarked on agentic tool use (OSWorld 74%,
# SWE-bench Pro 54.2%), which is what this service does all day — pick a tool, read the result.
GEMINI_MODEL="${GEMINI_MODEL:-gemini-3.5-flash-lite}"
# The analyst plans multi-step work and would benefit from more reasoning, but it runs on the
# same budget. Start it level with the master and let test_master_routing.py's fixtures decide
# whether it needs escalating — measuring beats guessing from a version number.
ANALYST_MODEL="${ANALYST_MODEL:-$GEMINI_MODEL}"
# Previously omitted here while cloudbuild.yaml set it — a drift the plan had already flagged.
# Named now so the preflight below can check it too.
IMAGE_MODEL="${IMAGE_MODEL:-gemini-2.5-flash-image}"

# ── Preflight: does the model actually resolve where we are about to point it? ────────────────
#
# This check exists because its absence caused an outage. GEMINI_MODEL is a string nobody
# validates: a wrong id, or a right id in a region that does not serve it, deploys perfectly
# green — the container starts, /healthz passes, the TCP probe succeeds — and then 404s on the
# first real turn. Every chat 502s and the only symptom is in the logs.
#
# So ask Vertex before shifting traffic. One generateContent call, one output token, cents.
preflight_model() {
    local model="$1" label="$2" url code
    if [ "${VERTEX_LOCATION}" = "global" ]; then
        url="https://aiplatform.googleapis.com/v1/projects/${PROJECT}/locations/global/publishers/google/models/${model}:generateContent"
    else
        url="https://${VERTEX_LOCATION}-aiplatform.googleapis.com/v1/projects/${PROJECT}/locations/${VERTEX_LOCATION}/publishers/google/models/${model}:generateContent"
    fi
    code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "${url}" \
        -H "Authorization: Bearer $(gcloud auth print-access-token --project "${PROJECT}")" \
        -H 'Content-Type: application/json' \
        -d '{"contents":[{"role":"user","parts":[{"text":"ping"}]}],"generationConfig":{"maxOutputTokens":1}}')
    if [ "${code}" = "200" ]; then
        echo "  ✓ ${label}: ${model} @ ${VERTEX_LOCATION}"
    else
        echo "  ✗ ${label}: ${model} @ ${VERTEX_LOCATION} -> HTTP ${code}" >&2
        echo "" >&2
        echo "REFUSING TO DEPLOY. This exact combination would 404 on every request." >&2
        echo "A 404 means the id is wrong, or the region does not serve it, or the project has" >&2
        echo "no access. Note that Gemini 3.x is global-endpoint only: set VERTEX_LOCATION=global." >&2
        exit 1
    fi
}

echo "Preflight: checking the models resolve in ${VERTEX_LOCATION}…"
preflight_model "${GEMINI_MODEL}"  "chat"
preflight_model "${ANALYST_MODEL}" "analyst"
preflight_model "${IMAGE_MODEL}"   "image"
echo

echo "Deploying ${SERVICE} to Cloud Run (${PROJECT}/${REGION})…"

gcloud run deploy "${SERVICE}" \
  --project "${PROJECT}" \
  --region "${REGION}" \
  --source . \
  --service-account "${RUNTIME_SA}" \
  --allow-unauthenticated \
  --memory 1Gi \
  --cpu 1 \
  --timeout 120 \
  --concurrency 20 \
  --min-instances 0 \
  --set-secrets "SUPABASE_URL=SUPABASE_URL:latest,SUPABASE_ANON_KEY=SUPABASE_ANON_KEY:latest,DATABASE_URL=DATABASE_URL:latest" \
  --set-env-vars "GOOGLE_GENAI_USE_VERTEXAI=TRUE,GOOGLE_CLOUD_PROJECT=${PROJECT},GOOGLE_CLOUD_LOCATION=${VERTEX_LOCATION},GEMINI_MODEL=${GEMINI_MODEL},ANALYST_MODEL=${ANALYST_MODEL},GEMINI_IMAGE_MODEL=${IMAGE_MODEL}"

echo
echo "Done. Service URL:"
gcloud run services describe "${SERVICE}" --project "${PROJECT}" --region "${REGION}" --format 'value(status.url)'
echo "→ Set VITE_ORCHESTRATOR_URL in salon-erp-base to that URL and redeploy the PWA."
