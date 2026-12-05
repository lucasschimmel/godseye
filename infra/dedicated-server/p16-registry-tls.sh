#!/usr/bin/env bash
# Run on godseye-pro. The publisher is restricted to the work VM by the guest and host firewalls.
set -euo pipefail

CONFIG=/etc/godseye-registry-tls/Caddyfile
UNIT=/etc/systemd/system/godseye-registry-tls.service
STATE=/var/lib/godseye-registry-tls
test -x /usr/bin/caddy
id caddy >/dev/null

install -d -m 0755 "$(dirname "$CONFIG")"
if [[ ! -e "$CONFIG" ]]; then
  install -m 0644 /dev/stdin "$CONFIG" <<'CADDY'
{
	admin off
	auto_https disable_redirects
	skip_install_trust
	servers {
		protocols h1 h2
	}
}

https://10.20.1.10:5443 {
	bind 10.20.1.10
	tls internal
	reverse_proxy 10.20.1.10:5000
}
CADDY
fi

install -m 0644 /dev/stdin "$UNIT" <<'SYSTEMD'
[Unit]
Description=G.O.D.S.E.Y.E private Zot TLS listener
After=network-online.target zot.service
Wants=network-online.target
Requires=zot.service

[Service]
User=caddy
Group=caddy
Environment=XDG_DATA_HOME=/var/lib/godseye-registry-tls
Environment=XDG_CONFIG_HOME=/var/lib/godseye-registry-tls
StateDirectory=godseye-registry-tls
StateDirectoryMode=0700
ExecStart=/usr/bin/caddy run --config /etc/godseye-registry-tls/Caddyfile --adapter caddyfile
Restart=on-failure
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
SYSTEMD

systemctl daemon-reload
systemctl reset-failed godseye-registry-tls.service || true
systemctl enable godseye-registry-tls.service
systemctl restart godseye-registry-tls.service
for attempt in {1..20}; do
  if [[ -s "$STATE/caddy/pki/authorities/local/root.crt" ]]; then
    install -m 0644 "$STATE/caddy/pki/authorities/local/root.crt" /etc/godseye/registry-ca.crt
    code=$(curl -sS --max-time 2 --cacert /etc/godseye/registry-ca.crt -o /dev/null -w '%{http_code}' https://10.20.1.10:5443/v2/ || true)
    if [[ "$code" == 401 ]]; then
      printf '%s\n' 'Registry TLS is ready; anonymous access is denied.'
      exit 0
    fi
  fi
  sleep 1
done
printf '%s\n' 'Registry TLS readiness failed.' >&2
exit 1
