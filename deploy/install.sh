#!/bin/sh
# Runs ON THE PI (invoked by `make install-local`). Idempotent.
# $1: directory containing the binary + unit file (default /tmp/unbound-dashboard-install)
# Set SKIP_SERVE=1 to leave `tailscale serve` alone.
set -eu
cd "${1:-/tmp/unbound-dashboard-install}"

id unbound-dash >/dev/null 2>&1 || sudo useradd --system --no-create-home \
  --home-dir /var/lib/unbound-dashboard --shell /usr/sbin/nologin unbound-dash

# The dashboard's charts need Unbound's detailed counters.
CONF=/etc/unbound/unbound.conf.d/pi-hole.conf
if [ -f "$CONF" ] && ! grep -q '^\s*extended-statistics:\s*yes' "$CONF"; then
  echo "Turning on extended-statistics in $CONF"
  sudo sed -i 's/^\(\s*\)verbosity:\(.*\)$/\1verbosity:\2\n\1extended-statistics: yes/' "$CONF"
  sudo unbound-checkconf && sudo unbound-control reload_keep_cache
fi

sudo install -m 755 unbound-dashboard /usr/local/bin/unbound-dashboard
# The unit adds the service to the pihole group and sets PIHOLE_DB /
# PIHOLE_GRAVITY so it can read Pi-hole's query log and lists (read-only).
sudo install -m 644 unbound-dashboard.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now unbound-dashboard.service
sudo systemctl restart unbound-dashboard.service

# Expose on the tailnet over HTTPS as a Tailscale Service
# (https://unbound.<tailnet>.ts.net). Create svc:unbound in the admin console
# first (tcp:443, the node's tag, an auto-approver and an access rule): if
# this node advertises it before it exists, approval doesn't happen until it
# re-advertises (`tailscale serve drain svc:unbound` then `... advertise`).
SERVICE="${TS_SERVICE:-svc:unbound}"
if [ "${SKIP_SERVE:-0}" = 1 ]; then
  echo "SKIP_SERVE=1: not touching tailscale serve."
elif tailscale status --json --peers=false | grep -q '"Tags": \['; then
  sudo tailscale serve --bg --yes --service="$SERVICE" --https=443 http://127.0.0.1:8095
else
  echo "!! This node isn't tagged, so it can't host $SERVICE; serving at the node's own name on :8443."
  sudo tailscale serve --bg --yes --https=8443 http://127.0.0.1:8095
fi

echo
systemctl --no-pager --lines=3 status unbound-dashboard.service || true
