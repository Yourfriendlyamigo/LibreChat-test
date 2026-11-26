#!/usr/bin/env bash
# Publishes the Dokploy server through a Cloudflare Tunnel, 100% from the CLI.
# No inbound ports needed: cloudflared dials out to Cloudflare.
#   APP_HOST   -> Traefik (http://localhost:80) -> LibreChat
#   PANEL_HOST -> Dokploy panel (http://localhost:3000)   [optional]
#
# Run ON the Dokploy server (Ubuntu/Debian) as root. Needs: curl, jq
# Usage:
#   export CF_API_TOKEN=...      # token with: Account > Cloudflare Tunnel: Edit, Zone > DNS: Edit
#   export CF_ACCOUNT_ID=...
#   export CF_ZONE=example.com
#   export APP_HOST=chat.example.com
#   export PANEL_HOST=dokploy.example.com   # optional
#   sudo -E ./deploy/cloudflare-tunnel.sh
set -euo pipefail

: "${CF_API_TOKEN:?}"; : "${CF_ACCOUNT_ID:?}"; : "${CF_ZONE:?}"; : "${APP_HOST:?}"
PANEL_HOST="${PANEL_HOST:-}"
TUNNEL_NAME="${TUNNEL_NAME:-tawazun-librechat}"
CF="https://api.cloudflare.com/client/v4"

cf() {  # cf METHOD PATH [JSON]
  local out
  out=$(curl -sS -X "$1" "$CF$2" -H "Authorization: Bearer $CF_API_TOKEN" -H 'Content-Type: application/json' ${3:+-d "$3"})
  [[ $(jq -r .success <<<"$out") == "true" ]] || { echo "Cloudflare API error on $1 $2:" >&2; jq .errors <<<"$out" >&2; exit 1; }
  echo "$out"
}

# ---- 1. Zone ---------------------------------------------------------------
zone_id=$(cf GET "/zones?name=$CF_ZONE" | jq -r '.result[0].id')
[[ "$zone_id" != "null" ]] || { echo "Zone $CF_ZONE not found"; exit 1; }
echo "Zone $CF_ZONE = $zone_id"

# ---- 2. Tunnel (remotely managed) -----------------------------------------
tunnel_id=$(cf GET "/accounts/$CF_ACCOUNT_ID/cfd_tunnel?name=$TUNNEL_NAME&is_deleted=false" | jq -r '.result[0].id // empty')
if [[ -z "$tunnel_id" ]]; then
  tunnel_id=$(cf POST "/accounts/$CF_ACCOUNT_ID/cfd_tunnel" \
    "$(jq -n --arg n "$TUNNEL_NAME" '{name:$n, config_src:"cloudflare"}')" | jq -r .result.id)
  echo "Created tunnel $TUNNEL_NAME = $tunnel_id"
else
  echo "Using tunnel $TUNNEL_NAME = $tunnel_id"
fi

# ---- 3. Ingress rules ------------------------------------------------------
ingress=$(jq -n --arg app "$APP_HOST" --arg panel "$PANEL_HOST" '
  [ {hostname:$app, service:"http://localhost:80", originRequest:{noTLSVerify:true}} ]
  + (if $panel != "" then [ {hostname:$panel, service:"http://localhost:3000"} ] else [] end)
  + [ {service:"http_status:404"} ]')
cf PUT "/accounts/$CF_ACCOUNT_ID/cfd_tunnel/$tunnel_id/configurations" \
  "$(jq -n --argjson i "$ingress" '{config:{ingress:$i}}')" >/dev/null
echo "Ingress set"

# ---- 4. DNS CNAMEs -> <tunnel>.cfargotunnel.com ----------------------------
upsert_cname() {
  local host=$1 body rec
  body=$(jq -n --arg h "$host" --arg c "$tunnel_id.cfargotunnel.com" '{type:"CNAME", name:$h, content:$c, proxied:true, ttl:1}')
  rec=$(cf GET "/zones/$zone_id/dns_records?name=$host" | jq -r '.result[0].id // empty')
  if [[ -n "$rec" ]]; then cf PUT "/zones/$zone_id/dns_records/$rec" "$body" >/dev/null
  else cf POST "/zones/$zone_id/dns_records" "$body" >/dev/null; fi
  echo "DNS $host -> tunnel"
}
upsert_cname "$APP_HOST"
[[ -n "$PANEL_HOST" ]] && upsert_cname "$PANEL_HOST"

# ---- 5. Install + run cloudflared as a service -----------------------------
if ! command -v cloudflared >/dev/null; then
  mkdir -p --mode=0755 /usr/share/keyrings
  curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
  echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" \
    > /etc/apt/sources.list.d/cloudflared.list
  apt-get update -qq && apt-get install -y -qq cloudflared
fi
token=$(cf GET "/accounts/$CF_ACCOUNT_ID/cfd_tunnel/$tunnel_id/token" | jq -r .result)
if systemctl is-active --quiet cloudflared; then
  echo "cloudflared service already running (config is pulled from Cloudflare automatically)"
else
  cloudflared service install "$token"
fi
systemctl --no-pager status cloudflared | head -5
echo "Done: https://$APP_HOST ${PANEL_HOST:+and https://$PANEL_HOST}"
