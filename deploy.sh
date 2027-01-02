#!/usr/bin/env bash
set -euo pipefail

MODE="${1:-full}"
PROJECT_ID="${GOOGLE_CLOUD_PROJECT:?Set GOOGLE_CLOUD_PROJECT}"
if ! command -v gcloud >/dev/null 2>&1; then
  echo "Error: gcloud CLI not found. Run this in Google Cloud Shell or install Google Cloud SDK (e.g. brew install --cask google-cloud-sdk)." >&2
  exit 1
fi
REGION="${CLOUD_RUN_REGION:-${GOOGLE_CLOUD_REGION:-us-central1}}"
SERVICE_NAME="${SERVICE_NAME:-sb}"
GEMINI_MODEL="${GEMINI_MODEL:-gemini-3-flash-preview}"
VERTEX_AI_LOCATION="${VERTEX_AI_LOCATION:-global}"
ARTIFACT_REPO="${ARTIFACT_REGISTRY_REPO:-cloud-run-source-deploy}"
STAGING_BUCKET="${BUILD_STAGING_BUCKET:-${PROJECT_ID}-site-builder-builds}"
SA_NAME="site-builder-sa"
SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
GIT_COMMIT_SHA=$(git rev-parse --short HEAD 2>/dev/null || echo "unknown")

retry_gcloud() {
  local max_attempts=5
  local delay=5
  local attempt=1
  local tmp_err
  tmp_err=$(mktemp)
  while true; do
    if "$@" 2>"${tmp_err}"; then
      rm -f "${tmp_err}"
      return 0
    fi
    cat "${tmp_err}" >&2
    if grep -qE "AUTH_PERMISSION_DENIED|does not have permission|not found|INVALID_ARGUMENT" "${tmp_err}"; then
      rm -f "${tmp_err}"
      return 1
    fi
    if [ "${attempt}" -ge "${max_attempts}" ]; then
      rm -f "${tmp_err}"
      echo "Command failed after ${max_attempts} attempts: $*" >&2
      return 1
    fi
    echo "  [retry ${attempt}/${max_attempts}] transient error; waiting ${delay}s..." >&2
    sleep "${delay}"
    delay=$((delay * 2))
    attempt=$((attempt + 1))
  done
}

prepare_infra() {
  echo "1) Checking minimal required APIs..."
  REQUIRED_APIS=(
    "run.googleapis.com"
    "cloudbuild.googleapis.com"
    "artifactregistry.googleapis.com"
    "secretmanager.googleapis.com"
    "aiplatform.googleapis.com"
    "storage.googleapis.com"
    "iam.googleapis.com"
    "cloudresourcemanager.googleapis.com"
  )
  ENABLED_APIS=$(retry_gcloud gcloud services list --enabled --project="${PROJECT_ID}" --format="value(config.name)" 2>/dev/null || echo "")
  MISSING_APIS=()
  for API in "${REQUIRED_APIS[@]}"; do
    if ! printf "%s\n" "${ENABLED_APIS}" | grep -Fxq "${API}"; then
      MISSING_APIS+=("${API}")
    fi
  done
  if [ "${#MISSING_APIS[@]}" -gt 0 ]; then
    echo "Enabling missing APIs (batched): ${MISSING_APIS[*]}"
    retry_gcloud gcloud services enable "${MISSING_APIS[@]}" --project="${PROJECT_ID}"
    sleep 3
  else
    echo "All required APIs are already enabled."
  fi

  echo "2) Creating service account (idempotent)..."
  gcloud iam service-accounts describe "${SA_EMAIL}" --project="${PROJECT_ID}" >/dev/null 2>&1 || \
    retry_gcloud gcloud iam service-accounts create "${SA_NAME}" \
      --display-name="AI Site Builder Runtime SA" \
      --project="${PROJECT_ID}"

  echo "2b) Granting Cloud Build serviceAccountUser on ${SA_EMAIL}..."
  PROJECT_NUMBER=$(retry_gcloud gcloud projects describe "${PROJECT_ID}" --format="value(projectNumber)")
  BUILD_SAS=(
    "${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"
    "${PROJECT_NUMBER}@cloudbuild.gserviceaccount.com"
  )
  for BUILD_SA in "${BUILD_SAS[@]}"; do
    retry_gcloud gcloud iam service-accounts add-iam-policy-binding "${SA_EMAIL}" \
      --project="${PROJECT_ID}" \
      --member="serviceAccount:${BUILD_SA}" \
      --role="roles/iam.serviceAccountUser" \
      --quiet >/dev/null || true
    sleep 1
  done

  echo "2c) Granting serviceAccountUser on default Compute SA (${PROJECT_NUMBER}-compute@developer.gserviceaccount.com)..."
  COMPUTE_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"
  for CALLER_SA in "${SA_EMAIL}" "${PROJECT_NUMBER}@cloudbuild.gserviceaccount.com"; do
    retry_gcloud gcloud iam service-accounts add-iam-policy-binding "${COMPUTE_SA}" \
      --project="${PROJECT_ID}" \
      --member="serviceAccount:${CALLER_SA}" \
      --role="roles/iam.serviceAccountUser" \
      --quiet >/dev/null || true
    sleep 1
  done

  echo "3) Checking & binding minimal IAM roles (agent grants resource roles after approval)..."
  ROLES=(
    "roles/run.developer"
    "roles/cloudbuild.builds.editor"
    "roles/artifactregistry.writer"
    "roles/secretmanager.admin"
    "roles/aiplatform.user"
    "roles/storage.admin"
    "roles/logging.logWriter"
    "roles/mcp.toolUser"
    "roles/serviceusage.serviceUsageAdmin"
    "roles/resourcemanager.projectIamAdmin"
  )
  EXISTING_POLICY=$(retry_gcloud gcloud projects get-iam-policy "${PROJECT_ID}" \
    --flatten="bindings[].members" \
    --filter="bindings.members:serviceAccount:${SA_EMAIL}" \
    --format="value(bindings.role)" 2>/dev/null || echo "")
  for ROLE in "${ROLES[@]}"; do
    if printf "%s\n" "${EXISTING_POLICY}" | grep -Fxq "${ROLE}"; then
      echo "  [skip] ${ROLE} already bound"
    else
      echo "  [bind] ${ROLE}"
      retry_gcloud gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
        --member="serviceAccount:${SA_EMAIL}" \
        --role="${ROLE}" --quiet >/dev/null
      sleep 2
    fi
  done

  echo "4) Ensuring Artifact Registry repo and build staging bucket exist..."
  gcloud artifacts repositories describe "${ARTIFACT_REPO}" \
    --location="${REGION}" --project="${PROJECT_ID}" >/dev/null 2>&1 || \
    gcloud artifacts repositories create "${ARTIFACT_REPO}" \
      --repository-format=docker \
      --location="${REGION}" \
      --description="AI Site Builder container images" \
      --project="${PROJECT_ID}"

  gcloud storage buckets describe "gs://${STAGING_BUCKET}" --project="${PROJECT_ID}" >/dev/null 2>&1 || \
    gcloud storage buckets create "gs://${STAGING_BUCKET}" \
      --location="${REGION}" \
      --uniform-bucket-level-access \
      --project="${PROJECT_ID}"

  echo "5) Ensuring cost-approval HMAC signing secret exists..."
  if ! gcloud secrets describe site-builder-cost-signing-secret --project="${PROJECT_ID}" >/dev/null 2>&1; then
    SIGNING_SECRET=$(openssl rand -hex 32)
    printf "%s" "${SIGNING_SECRET}" | gcloud secrets create site-builder-cost-signing-secret \
      --data-file=- --replication-policy="automatic" --project="${PROJECT_ID}"
  fi
}

deploy_service() {
  echo "6) Deploying Cloud Run service (max 60m request timeout)..."
  gcloud run deploy "${SERVICE_NAME}" \
    --source="." \
    --region="${REGION}" \
    --service-account="${SA_EMAIL}" \
    --timeout=3600 \
    --memory=1Gi \
    --cpu=1 \
    --allow-unauthenticated \
    --set-env-vars="GOOGLE_CLOUD_PROJECT=${PROJECT_ID},CLOUD_RUN_REGION=${REGION},VERTEX_AI_LOCATION=${VERTEX_AI_LOCATION},SERVICE_NAME=${SERVICE_NAME},GEMINI_MODEL=${GEMINI_MODEL},ARTIFACT_REGISTRY_REPO=${ARTIFACT_REPO},BUILD_STAGING_BUCKET=${STAGING_BUCKET},GIT_COMMIT_SHA=${GIT_COMMIT_SHA}" \
    --project="${PROJECT_ID}"
}

finalize_service() {
  echo "Configuring Cloud Run service account, 60m timeout, and env vars..."
  gcloud run services update "${SERVICE_NAME}" \
    --region="${REGION}" \
    --service-account="${SA_EMAIL}" \
    --timeout=3600 \
    --update-env-vars="GOOGLE_CLOUD_PROJECT=${PROJECT_ID},CLOUD_RUN_REGION=${REGION},VERTEX_AI_LOCATION=${VERTEX_AI_LOCATION},SERVICE_NAME=${SERVICE_NAME},GEMINI_MODEL=${GEMINI_MODEL},ARTIFACT_REGISTRY_REPO=${ARTIFACT_REPO},BUILD_STAGING_BUCKET=${STAGING_BUCKET},GIT_COMMIT_SHA=${GIT_COMMIT_SHA}" \
    --project="${PROJECT_ID}" >/dev/null

  echo "Routing 100% traffic to latest Cloud Run revision..."
  gcloud run services update-traffic "${SERVICE_NAME}" \
    --region="${REGION}" \
    --to-latest \
    --project="${PROJECT_ID}" >/dev/null

  SERVICE_URL=$(gcloud run services describe "${SERVICE_NAME}" \
    --region="${REGION}" \
    --project="${PROJECT_ID}" \
    --format="value(status.url)")

  BOOTSTRAP_OUTPUT=""
  if ! gcloud secrets describe site-builder-bootstrap-hash --project="${PROJECT_ID}" >/dev/null 2>&1; then
    if [ ! -d node_modules/argon2 ]; then
      echo "Installing argon2 temporarily to hash bootstrap password..."
      npm install --no-save argon2 >/dev/null
    fi
    BOOTSTRAP_PASS=$(openssl rand -base64 24 | tr -d '/+=' | cut -c1-20)
    BOOTSTRAP_HASH=$(node -e "const argon2=require('argon2'); argon2.hash(process.argv[1], { type: argon2.argon2id }).then(console.log)" "${BOOTSTRAP_PASS}")
    printf "%s" "${BOOTSTRAP_HASH}" | gcloud secrets create site-builder-bootstrap-hash \
      --data-file=- --replication-policy="automatic" --project="${PROJECT_ID}"
    BOOTSTRAP_OUTPUT="Initial Admin Password: ${BOOTSTRAP_PASS}"
  else
    BOOTSTRAP_OUTPUT="Initial Admin Password: (already initialized in site-builder-bootstrap-hash)"
  fi

  REPO_HINT=$(git remote get-url origin 2>/dev/null || echo "")

  echo "================================================================"
  echo "DEPLOY COMPLETE"
  echo "Service: ${SERVICE_NAME} (${REGION})"
  echo "Live URL: ${SERVICE_URL}"
  echo "Health Check: ${SERVICE_URL}/__healthz"
  echo "Admin URL: ${SERVICE_URL}/__admin"
  echo "${BOOTSTRAP_OUTPUT}"
  if [ -n "${REPO_HINT}" ]; then
    echo "GitHub Repo: ${REPO_HINT} (set this + a fine-grained PAT in Settings)"
  fi
  echo "Security Advisory: Rotate the bootstrap password on initial login."
  echo "================================================================"
}

case "${MODE}" in
  --prepare-only)
    prepare_infra
    ;;
  --finalize)
    finalize_service
    ;;
  --print-summary)
    finalize_service
    ;;
  *)
    prepare_infra
    deploy_service
    finalize_service
    ;;
esac
