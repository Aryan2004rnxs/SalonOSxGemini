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
  --set-env-vars "GOOGLE_GENAI_USE_VERTEXAI=TRUE,GOOGLE_CLOUD_PROJECT=${PROJECT},GOOGLE_CLOUD_LOCATION=${VERTEX_LOCATION},GEMINI_MODEL=gemini-2.5-flash"

echo
echo "Done. Service URL:"
gcloud run services describe "${SERVICE}" --project "${PROJECT}" --region "${REGION}" --format 'value(status.url)'
echo "→ Set VITE_ORCHESTRATOR_URL in salon-erp-base to that URL and redeploy the PWA."
