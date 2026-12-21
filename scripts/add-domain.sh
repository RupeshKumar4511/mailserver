#!/usr/bin/env bash
# Usage: sudo ./scripts/add-domain.sh example.com [selector]
set -euo pipefail

DOMAIN="${1:?usage: add-domain.sh example.com [selector]}"
SELECTOR="${2:-mail}"
KEYDIR=/var/lib/rspamd/dkim
KEY="$KEYDIR/$DOMAIN.$SELECTOR.key"

mkdir -p "$KEYDIR"
if [ ! -f "$KEY" ]; then
  rspamadm dkim_keygen -s "$SELECTOR" -d "$DOMAIN" -b 2048 -k "$KEY" | tee "$KEYDIR/$DOMAIN.$SELECTOR.dns.txt"
  chown _rspamd:_rspamd "$KEY"
  chmod 640 "$KEY"
else
  echo "Key already exists; existing DNS record:"
  cat "$KEYDIR/$DOMAIN.$SELECTOR.dns.txt"
fi

sudo -u postgres psql -d mailserver -v d="$DOMAIN" -v s="$SELECTOR" <<'SQL'
INSERT INTO domains (domain, dkim_selector) VALUES (:'d', :'s') ON CONFLICT (domain) DO NOTHING;
SQL

systemctl reload rspamd
echo
echo "Add the TXT record above to DNS as: ${SELECTOR}._domainkey.${DOMAIN}"