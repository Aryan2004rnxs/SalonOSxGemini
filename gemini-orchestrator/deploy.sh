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

# ── Voice, which does NOT follow the rules above ──────────────────────────────────────────────
#
# Live has its own model and its own location, and both are pinned separately from chat on
# purpose. Measured against this project on 2026-08-12, with a real WebSocket connect per
# combination — the publisher registry is NOT a usable signal here, see below:
#
#   gemini-live-2.5-flash          global 200   us-central1 1008   us-east4 1008
#   gemini-3.1-flash-live-preview  global 1008  us-central1 1008   us-east4 1008
#
# The 3.1 preview is listed as launchStage EXPERIMENTAL, i.e. allowlist-only, and refuses
# everywhere with "was not found or your project does not have access to it" — which is Vertex's
# message for BOTH "no such model" and "not allowlisted", so it cannot be read as the former.
#
# THE REGISTRY LIES ABOUT LOCATION. `GET .../locations/us-central1/publishers/google/models/
# gemini-live-2.5-flash` returns 200 while a real connect to that same endpoint returns 1008. That
# is why preflight_live below opens an actual session instead of doing what preflight_model does.
#
# No Indian region serves Live at all (asia-south1 and asia-southeast1 are absent), so voice is
# global-only regardless of REGION above.
GEMINI_LIVE_MODEL="${GEMINI_LIVE_MODEL:-gemini-live-2.5-flash}"
GEMINI_LIVE_LOCATION="${GEMINI_LIVE_LOCATION:-global}"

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

# ── Live voice: opt-in, and it now takes NO secret at all ────────────────────────────────────
#
# There used to be a gate here that refused to deploy unless a GEMINI_API_KEY secret existed,
# because ephemeral tokens are a Gemini Developer API feature and auth_tokens.create() raises
# under vertexai=True. That gate was doing its job and the job was wrong: it verified the key was
# PRESENT, which it was, and could say nothing about whether the account behind it had any credit.
# It did not, so every voice session was refused with `1011 prepayment credits are depleted` while
# this script printed a tick.
#
# Voice is proxied through the service now (app/live.py, app/main.py) and runs on the same Vertex
# credentials as chat, so there is no key, no secret and nothing to gate on. What replaces the gate
# is a preflight that opens a real Live session — the only check that would have caught the actual
# fault, since a present key, a valid key and a funded key are three different things.
#
# Turn it on for one deploy with:   AI_LIVE_ENABLED=true ./deploy.sh
# Leave it unset and nothing changes.
LIVE_ENABLED="${AI_LIVE_ENABLED:-}"
EXTRA_ENV=""

# ── Preflight: can we actually HOLD a Live session, not just look one up? ─────────────────────
#
# preflight_model's one-shot generateContent is no use for voice: Live is a different endpoint with
# a different availability matrix, and its registry returns 200 for model/location pairs that a
# real connect refuses. So this opens a WebSocket, waits for setupComplete, and closes.
#
# It is the check that would have caught the reported bug. A depleted account fails HERE, loudly,
# before traffic shifts — rather than in a close frame delivered to a phone.
#
# TWO CAVEATS, both worth knowing before trusting a tick:
#   1. It authenticates as YOU, not as ${RUNTIME_SA}. Same caveat as preflight_model. It proves the
#      model and location are right; it does not prove the runtime SA can reach them.
#   2. It needs a local python with google-genai. If there isn't one, this WARNS AND CONTINUES
#      rather than blocking a deploy on a missing dev dependency — but an unchecked deploy is
#      exactly the state that let the original fault ship, so read the warning.
preflight_live() {
    local py="" cand
    for cand in python3 python py; do
        if command -v "${cand}" >/dev/null 2>&1 && "${cand}" -c 'import google.genai' >/dev/null 2>&1; then
            py="${cand}"; break
        fi
    done
    if [ -z "${py}" ]; then
        echo "  ! SKIPPED: no local python with google-genai, so the Live session was NOT verified." >&2
        echo "    A green deploy here does not mean voice works. pip install google-genai to check." >&2
        return 0
    fi

    # The access token is passed in explicitly rather than relying on ADC, so this uses the same
    # identity as every other preflight in this file. GEMINI_API_KEY/GOOGLE_API_KEY are popped
    # inside: a stray key in the shell would otherwise silently move the probe onto the Developer
    # API and pass while Vertex was broken, which is the precise failure being guarded against.
    if P="${PROJECT}" L="${GEMINI_LIVE_LOCATION}" M="${GEMINI_LIVE_MODEL}" \
       T="$(gcloud auth print-access-token --project "${PROJECT}")" "${py}" - <<'PY'
import asyncio, os, sys

os.environ.pop("GEMINI_API_KEY", None)
os.environ.pop("GOOGLE_API_KEY", None)

from google.genai import Client, types
from google.oauth2.credentials import Credentials


async def probe():
    client = Client(
        vertexai=True,
        project=os.environ["P"],
        location=os.environ["L"],
        credentials=Credentials(os.environ["T"]),
    )
    config = types.LiveConnectConfig(response_modalities=["AUDIO"])
    async with client.aio.live.connect(model=os.environ["M"], config=config):
        pass  # setupComplete has already been received by the time this runs


try:
    asyncio.run(asyncio.wait_for(probe(), 30))
except BaseException as exc:  # noqa: BLE001 — a preflight reports everything
    code = getattr(exc, "code", None)
    detail = getattr(exc, "message", None) or str(exc)
    print(f"{type(exc).__name__} code={code} {detail}"[:600], file=sys.stderr)
    sys.exit(1)
PY
    then
        echo "  ✓ voice: ${GEMINI_LIVE_MODEL} @ ${GEMINI_LIVE_LOCATION} (real session opened)"
    else
        echo "  ✗ voice: ${GEMINI_LIVE_MODEL} @ ${GEMINI_LIVE_LOCATION} refused — see the line above" >&2
        echo "" >&2
        echo "REFUSING TO DEPLOY VOICE. Read the code in that message:" >&2
        echo "  1008  the model is absent OR this project is not allowlisted for it. Both look the" >&2
        echo "        same. gemini-live-2.5-flash @ global is the pair known to work." >&2
        echo "  1011  a billing fault. THIS IS THE ORIGINAL BUG. Check that ${PROJECT} is attached" >&2
        echo "        to a funded billing account, and that whatever credits you expect are on THAT" >&2
        echo "        account — not on a different one you also own." >&2
        echo "  403   the identity running this script lacks roles/aiplatform.user." >&2
        echo "" >&2
        echo "Deploy without voice by leaving AI_LIVE_ENABLED unset." >&2
        exit 1
    fi
}

if [[ "${LIVE_ENABLED,,}" =~ ^(1|true|yes)$ ]]; then
  echo "Preflight: opening a real Live session…"
  preflight_live
  EXTRA_ENV=",AI_LIVE_ENABLED=true,GEMINI_LIVE_MODEL=${GEMINI_LIVE_MODEL},GEMINI_LIVE_LOCATION=${GEMINI_LIVE_LOCATION}"
  echo "Live voice: ENABLED (session ceiling ${AI_LIVE_MAX_SESSION_SECONDS:-45}s, owner/manager only)."
  echo "  Remember the other half: the PWA needs VITE_AI_LIVE_ENABLED=true at BUILD time,"
  echo "  or the mic button will not render at all."
  echo "  Deploy THIS service before pushing the frontend — the PWA auto-deploys on push and"
  echo "  /api/ai/live-ws has to exist before a bundle that opens it does."
else
  echo "Live voice: off (set AI_LIVE_ENABLED=true to enable)."
fi

echo "Deploying ${SERVICE} to Cloud Run (${PROJECT}/${REGION})…"

# THREE OF THE FLAGS BELOW CHANGED MEANING WHEN VOICE STARTED BEING PROXIED. Read before tuning:
#
#   --timeout 300      Was 120. A voice conversation is now ONE HELD-OPEN REQUEST, so the request
#                      timeout is a hard ceiling on it: it has to clear the client's 20s setup
#                      allowance plus AI_LIVE_MAX_SESSION_SECONDS (45) with headroom to raise that.
#                      At 120, setting the cap to 100s would have been silently truncated into
#                      sockets dropped mid-answer — a fault that reads as "Gemini stopped talking".
#
#   --concurrency 20   Unchanged, but it used to mean 20 concurrent token mints and now means 20
#                      concurrent CONVERSATIONS per instance. Still right: the per-session work is
#                      forwarding audio buffers, which is I/O-bound, and the per-user daily caps
#                      (3 on Counter, 6 on Full) keep the real number far below it.
#
#   --min-instances 0  Unchanged, but no longer free. A cold start now lands INSIDE the microphone
#                      handshake, which is why liveVoiceService.ts allows 20s for setup instead of
#                      10. Set this to 1 if "Starting…" is too slow to live with — that is a
#                      monthly bill for an always-warm instance, not a code change.
gcloud run deploy "${SERVICE}" \
  --project "${PROJECT}" \
  --region "${REGION}" \
  --source . \
  --service-account "${RUNTIME_SA}" \
  --allow-unauthenticated \
  --memory 1Gi \
  --cpu 1 \
  --timeout 300 \
  --concurrency 20 \
  --min-instances 0 \
  --set-secrets "SUPABASE_URL=SUPABASE_URL:latest,SUPABASE_ANON_KEY=SUPABASE_ANON_KEY:latest,DATABASE_URL=DATABASE_URL:latest" \
  --set-env-vars "GOOGLE_GENAI_USE_VERTEXAI=TRUE,GOOGLE_CLOUD_PROJECT=${PROJECT},GOOGLE_CLOUD_LOCATION=${VERTEX_LOCATION},GEMINI_MODEL=${GEMINI_MODEL},ANALYST_MODEL=${ANALYST_MODEL},GEMINI_IMAGE_MODEL=${IMAGE_MODEL}${EXTRA_ENV}"

echo
echo "Done. Service URL:"
gcloud run services describe "${SERVICE}" --project "${PROJECT}" --region "${REGION}" --format 'value(status.url)'
echo "→ Set VITE_ORCHESTRATOR_URL in salon-erp-base to that URL and redeploy the PWA."
