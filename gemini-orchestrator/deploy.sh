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
VERTEX_LOCATION="${VERTEX_LOCATION:-us-central1}"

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
  --set-env-vars "GOOGLE_GENAI_USE_VERTEXAI=TRUE,GOOGLE_CLOUD_PROJECT=${PROJECT},GOOGLE_CLOUD_LOCATION=${VERTEX_LOCATION},GEMINI_MODEL=${GEMINI_MODEL},ANALYST_MODEL=${ANALYST_MODEL}"

echo
echo "Done. Service URL:"
gcloud run services describe "${SERVICE}" --project "${PROJECT}" --region "${REGION}" --format 'value(status.url)'
echo "→ Set VITE_ORCHESTRATOR_URL in salon-erp-base to that URL and redeploy the PWA."
