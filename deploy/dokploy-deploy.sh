#!/usr/bin/env bash
# Creates/updates the LibreChat compose app on Dokploy via its REST API and deploys it.
# Idempotent: re-run any time to push config + env and redeploy.
#
# Needs: curl, jq, openssl
# Usage:
#   export DOKPLOY_URL=https://dokploy.example.com      # or http://SERVER_IP:3000
#   export DOKPLOY_API_KEY=...                           # Dokploy > Settings > Profile > API/CLI Keys
#   export APP_DOMAIN=chat.example.com
#   export GIT_URL=https://github.com/Yourfriendlyamigo/LibreChat-test.git
#   ./deploy/dokploy-deploy.sh
set -euo pipefail

: "${DOKPLOY_URL:?set DOKPLOY_URL}"
: "${DOKPLOY_API_KEY:?set DOKPLOY_API_KEY}"
: "${APP_DOMAIN:?set APP_DOMAIN (e.g. chat.example.com)}"
GIT_URL="${GIT_URL:-https://github.com/Yourfriendlyamigo/LibreChat-test.git}"
GIT_BRANCH="${GIT_BRANCH:-main}"
PROJECT_NAME="${PROJECT_NAME:-tawazun-ai}"
COMPOSE_NAME="${COMPOSE_NAME:-librechat}"

DIR="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="$DIR/.env.dokploy"
API="${DOKPLOY_URL%/}/api"

api_get()  { curl -fsS -H "x-api-key: $DOKPLOY_API_KEY" -H 'accept: application/json' "$API/$1"; }
api_post() { curl -fsS -X POST -H "x-api-key: $DOKPLOY_API_KEY" -H 'Content-Type: application/json' "$API/$1" -d "$2"; }

# ---- 1. Build env file (generate secrets once) -----------------------------
if [[ ! -f "$ENV_FILE" ]]; then
  echo "Creating $ENV_FILE with fresh secrets"
  cp "$DIR/dokploy.env.example" "$ENV_FILE"
  while grep -q '__GENERATE_[0-9]*__' "$ENV_FILE"; do
    n=$(grep -o '__GENERATE_[0-9]*__' "$ENV_FILE" | head -1 | tr -dc '0-9')
    sed -i "0,/__GENERATE_${n}__/s//$(openssl rand -hex $((n / 2)))/" "$ENV_FILE"
  done
fi
sed -i "s|^DOMAIN_CLIENT=.*|DOMAIN_CLIENT=https://$APP_DOMAIN|; s|^DOMAIN_SERVER=.*|DOMAIN_SERVER=https://$APP_DOMAIN|" "$ENV_FILE"
if grep -q '__REQUIRED__' "$ENV_FILE"; then
  echo "Fill these in $ENV_FILE, then re-run:"; grep '__REQUIRED__' "$ENV_FILE"; exit 1
fi

# ---- 2. Project + environment ----------------------------------------------
projects=$(api_get project.all)
project_id=$(jq -r --arg n "$PROJECT_NAME" '.[] | select(.name==$n) | .projectId' <<<"$projects" | head -1)
if [[ -z "$project_id" ]]; then
  echo "Creating project $PROJECT_NAME"
  api_post project.create "$(jq -n --arg n "$PROJECT_NAME" '{name:$n, description:"Tawazun LibreChat"}')" >/dev/null
  projects=$(api_get project.all)
  project_id=$(jq -r --arg n "$PROJECT_NAME" '.[] | select(.name==$n) | .projectId' <<<"$projects" | head -1)
fi
project=$(jq --arg id "$project_id" '.[] | select(.projectId==$id)' <<<"$projects")
env_id=$(jq -r '(.environments | map(select(.isDefault)) + .environments)[0].environmentId' <<<"$project")
echo "Project $project_id / environment $env_id"

# ---- 3. Compose app --------------------------------------------------------
find_compose() { api_get "project.one?projectId=$project_id" | jq -r --arg n "$COMPOSE_NAME" '[.environments[].compose[]? | select(.name==$n)][0].composeId // empty'; }
compose_id=$(find_compose)
if [[ -z "$compose_id" ]]; then
  echo "Creating compose app $COMPOSE_NAME"
  api_post compose.create "$(jq -n --arg n "$COMPOSE_NAME" --arg e "$env_id" \
    '{name:$n, environmentId:$e, composeType:"docker-compose", sourceType:"git", appName:"tawazun-librechat"}')" >/dev/null
  compose_id=$(find_compose)
fi
echo "Compose $compose_id"

api_post compose.update "$(jq -n --arg id "$compose_id" --arg url "$GIT_URL" --arg br "$GIT_BRANCH" '{
  composeId:$id, sourceType:"git", customGitUrl:$url, customGitBranch:$br,
  composePath:"./docker-compose.dokploy.yml", composeType:"docker-compose", autoDeploy:true }')" >/dev/null
echo "Git source set: $GIT_URL@$GIT_BRANCH"

api_post compose.saveEnvironment "$(jq -n --arg id "$compose_id" --rawfile env "$ENV_FILE" \
  '{composeId:$id, env:$env, createEnvFile:true}')" >/dev/null
echo "Environment pushed ($(grep -c '=' "$ENV_FILE") vars)"

# ---- 4. Domain (TLS terminates at Cloudflare; Traefik serves plain HTTP) ----
has_domain=$(api_get "domain.byComposeId?composeId=$compose_id" | jq -r --arg h "$APP_DOMAIN" 'map(select(.host==$h)) | length')
if [[ "$has_domain" == "0" ]]; then
  api_post domain.create "$(jq -n --arg id "$compose_id" --arg h "$APP_DOMAIN" '{
    composeId:$id, serviceName:"api", host:$h, port:3080, path:"/",
    https:false, certificateType:"none", domainType:"compose" }')" >/dev/null
  echo "Domain $APP_DOMAIN -> api:3080 added"
fi

# ---- 5. Deploy -------------------------------------------------------------
api_post compose.deploy "$(jq -n --arg id "$compose_id" '{composeId:$id, title:"CLI deploy"}')" >/dev/null
echo "Deploy queued. Follow it with:"
echo "  curl -s -H 'x-api-key: \$DOKPLOY_API_KEY' '$API/compose.one?composeId=$compose_id' | jq '{composeStatus}'"
