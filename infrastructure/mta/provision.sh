#!/bin/bash
# FlyttMail MTA: provision one sending host (Postfix) on Ubuntu 24.04 / Debian 12.
#
#   sudo ./provision.sh /etc/flyttmail/mta.env
#
# Idempotent: run it again after changing mta.env or these files. See README.md for the DNS,
# reverse DNS and FlyttMail settings that go with it. Secrets are never printed: the submission
# password is created on this host (only if absent) and its file path is shown.
#
# MTA_TEST_MODE=1 (for test/e2e.sh in a container): self-signed certificate, no firewall,
# fail2ban, unattended upgrades or systemd; Postfix is started directly.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
files="$here/files"
env_file="${1:-/etc/flyttmail/mta.env}"
test_mode="${MTA_TEST_MODE:-0}"

die() { echo "provision: $*" >&2; exit 1; }
say() { echo "provision: $*"; }

[ "$(id -u)" -eq 0 ] || die "run as root"
[ -r "$env_file" ] || die "settings file $env_file not found (start from mta.env.example)"
# shellcheck disable=SC1090
. "$env_file"

: "${MTA_HOSTNAME:?set MTA_HOSTNAME (the PTR name of the sending IP of this host)}"
: "${MTA_OPS_EMAIL:?set MTA_OPS_EMAIL (receives postmaster@, abuse@ and Postfix notices)}"
: "${APP_SOURCE_IPS:?set APP_SOURCE_IPS (IPv4 addresses of the FlyttMail API/worker servers)}"
INET_PROTOCOLS="${INET_PROTOCOLS:-ipv4}"
ADMIN_SSH_CIDRS="${ADMIN_SSH_CIDRS:-}"
ACME_EMAIL="${ACME_EMAIL:-}"
SUBMISSION_USER="${SUBMISSION_USER:-flyttmail}"
IP_POOLS="${IP_POOLS:-}"
HEADER_PREFIX="${HEADER_PREFIX:-Flyttmail}"

[[ "$MTA_HOSTNAME" =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$ ]] || die "MTA_HOSTNAME must be a lower-case FQDN"
[[ "$MTA_OPS_EMAIL" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] || die "MTA_OPS_EMAIL is not an address"
[[ "$INET_PROTOCOLS" =~ ^(ipv4|ipv6|all)$ ]] || die "INET_PROTOCOLS must be ipv4, ipv6 or all"
[[ "$HEADER_PREFIX" =~ ^[A-Za-z][A-Za-z0-9]{0,30}$ ]] || die "HEADER_PREFIX must be 1 to 31 letters and digits, starting with a letter (the app's HEADER_PREFIX)"
# The pool header the app adds: X-<HEADER_PREFIX>-Pool (white label), and always FlyttMail's own, so mail from an app
# that has not been renamed yet (or the prototype) is still routed and still stripped.
pool_headers="X-Flyttmail-Pool"
[ "${HEADER_PREFIX,,}" = flyttmail ] || pool_headers+=" X-${HEADER_PREFIX}-Pool"
ipv4_re='^([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?$'
for ip in $APP_SOURCE_IPS $ADMIN_SSH_CIDRS; do [[ "$ip" =~ $ipv4_re ]] || die "not an IPv4 address or CIDR: $ip"; done
[ "$test_mode" = 1 ] || [ -n "$ACME_EMAIL" ] || die "set ACME_EMAIL (account address for the Let's Encrypt certificate)"
# IP_POOLS: one entry per sending IP, "name,IPv4,HELO name[,IPv6]", separated by spaces. The names
# are FlyttMail's WARMUP_IP_POOLS; each IP's reverse DNS must be its HELO name.
fqdn_re='^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$'
pool_names=" "
for entry in $IP_POOLS; do
  IFS=, read -r p_name p_ip p_helo p_ip6 p_extra <<<"$entry"
  [[ "$p_name" =~ ^[a-z][a-z0-9-]{0,30}$ ]] || die "IP_POOLS: bad pool name in $entry (lower-case letters, digits and -, starting with a letter)"
  [[ "$p_ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die "IP_POOLS: $p_name needs an IPv4 address"
  [[ "$p_helo" =~ $fqdn_re ]] || die "IP_POOLS: $p_name needs a HELO name (a lower-case FQDN, the reverse DNS of $p_ip)"
  [ -z "$p_ip6" ] || [[ "$p_ip6" =~ ^[0-9a-f:]+$ ]] || die "IP_POOLS: $p_name: $p_ip6 is not a lower-case IPv6 address"
  [ -z "$p_extra" ] || die "IP_POOLS: too many fields in $entry"
  [[ "$pool_names" != *" $p_name "* ]] || die "IP_POOLS: $p_name is named twice"
  pool_names+="$p_name "
  if [ "$test_mode" != 1 ]; then
    ip -o addr show | grep -qF " $p_ip/" || die "IP_POOLS: $p_ip ($p_name) is not an address of this host"
    [ -z "$p_ip6" ] || ip -o addr show | grep -qF " $p_ip6/" || die "IP_POOLS: $p_ip6 ($p_name) is not an address of this host"
  fi
done

# --- Packages -------------------------------------------------------------------
export DEBIAN_FRONTEND=noninteractive
if [ "${SKIP_APT:-0}" != 1 ]; then
  echo "postfix postfix/main_mailer_type select No configuration" | debconf-set-selections
  pkgs=(postfix sasl2-bin libsasl2-modules curl ca-certificates openssl)
  [ "$test_mode" = 1 ] || pkgs+=(nftables certbot fail2ban unattended-upgrades)
  apt-get update -qq
  apt-get install -y -qq "${pkgs[@]}" >/dev/null
fi

install -d -m 0755 /etc/flyttmail /etc/postfix/flyttmail /usr/local/libexec/flyttmail
echo "$MTA_HOSTNAME" > /etc/mailname

# --- Pipe user and script ----------------------------------------------------------
id fmdsn >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin fmdsn
install -m 0755 "$files/dsn-forward" /usr/local/libexec/flyttmail/dsn-forward
if [ -e /etc/flyttmail/feedback-url ]; then
  chown root:fmdsn /etc/flyttmail/feedback-url && chmod 0640 /etc/flyttmail/feedback-url
else
  say "NOTE: /etc/flyttmail/feedback-url is missing; bounces stay queued until it is written (README step 5)"
fi

# --- TLS certificate ----------------------------------------------------------------
if [ "$test_mode" = 1 ]; then
  tls_dir=/etc/flyttmail/tls
  install -d -m 0750 "$tls_dir"
  if [ ! -s "$tls_dir/cert.pem" ]; then
    openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=$MTA_HOSTNAME" \
      -addext "subjectAltName=DNS:$MTA_HOSTNAME,IP:127.0.0.1" \
      -keyout "$tls_dir/key.pem" -out "$tls_dir/cert.pem" 2>/dev/null
    chmod 0600 "$tls_dir/key.pem"
  fi
  TLS_CERT="$tls_dir/cert.pem"; TLS_KEY="$tls_dir/key.pem"
else
  live="/etc/letsencrypt/live/$MTA_HOSTNAME"
  if [ ! -s "$live/fullchain.pem" ]; then
    certbot certonly --standalone --non-interactive --agree-tos -m "$ACME_EMAIL" -d "$MTA_HOSTNAME"
  fi
  install -d /etc/letsencrypt/renewal-hooks/deploy
  printf '#!/bin/sh\nsystemctl reload postfix\n' > /etc/letsencrypt/renewal-hooks/deploy/postfix-reload
  chmod 0755 /etc/letsencrypt/renewal-hooks/deploy/postfix-reload
  TLS_CERT="$live/fullchain.pem"; TLS_KEY="$live/privkey.pem"
fi

# --- Postfix configuration ---------------------------------------------------------
host_re="${MTA_HOSTNAME//./\\.}"
sed -e "s|@MTA_HOSTNAME@|$MTA_HOSTNAME|g" -e "s|@INET_PROTOCOLS@|$INET_PROTOCOLS|g" \
    -e "s|@TLS_CERT@|$TLS_CERT|g" -e "s|@TLS_KEY@|$TLS_KEY|g" "$files/main.cf.in" > /etc/postfix/main.cf
for f in relay_domains sender_access; do install -m 0644 "$files/$f" "/etc/postfix/flyttmail/$f"; done
sed -e "s|@MTA_HOSTNAME_RE@|$host_re|g" "$files/transport.in" > /etc/postfix/flyttmail/transport
sed -e "s|@MTA_HOSTNAME_RE@|$host_re|g" "$files/recipient_access.in" > /etc/postfix/flyttmail/recipient_access
sed -e "s|@MTA_HOSTNAME_RE@|$host_re|g" "$files/submission_header_checks.in" > /etc/postfix/flyttmail/submission_header_checks
install -m 0644 "$files/smtp_header_checks" /etc/postfix/flyttmail/smtp_header_checks
# White label: the renamed pool header is removed before delivery too.
[ "${HEADER_PREFIX,,}" = flyttmail ] || echo "/^X-${HEADER_PREFIX}-Pool:/   IGNORE" >> /etc/postfix/flyttmail/smtp_header_checks
# Local additions (e.g. test transports) survive re-provisioning.
[ -r /etc/postfix/flyttmail/transport.local ] && cat /etc/postfix/flyttmail/transport.local >> /etc/postfix/flyttmail/transport
: > /etc/postfix/flyttmail/submission_clients
for ip in $APP_SOURCE_IPS; do
  [[ "$ip" == */* ]] || ip="$ip/32"
  echo "$ip OK" >> /etc/postfix/flyttmail/submission_clients
done

# master.cf: replace the managed block, keep the distribution's own entries.
sed -i '/^# --- FlyttMail (managed by provision.sh) ---$/,/^# --- end FlyttMail ---$/d' /etc/postfix/master.cf
# IP pools: the API names the pool in X-<HEADER_PREFIX>-Pool; the submission cleanup sends the message to
# that pool's transport (FILTER), which binds to the pool's IP and says its HELO name. A pool name the
# host does not know defers the message (4xx), so a settings mismatch never sends from the wrong IP.
pool_master=""
for entry in $IP_POOLS; do
  IFS=, read -r p_name p_ip p_helo p_ip6 _ <<<"$entry"
  for h in $pool_headers; do
    echo "/^${h}:[[:space:]]*${p_name}[[:space:]]*\$/   FILTER fm-pool-${p_name}:" >> /etc/postfix/flyttmail/submission_header_checks
  done
  pool_master+="fm-pool-${p_name} unix -  -       n       -       -       smtp
  -o syslog_name=postfix/fm-pool-${p_name}
  -o smtp_bind_address=${p_ip}
  -o smtp_helo_name=${p_helo}
"
  if [ -n "$p_ip6" ]; then
    pool_master+="  -o smtp_bind_address6=${p_ip6}
"
  else
    # No IPv6 address for this pool: never fall back to the host's default IPv6 source.
    pool_master+="  -o inet_protocols=ipv4
"
  fi
done
# header_checks has no DEFER (an unknown action is only logged, and the mail would go out from the
# default IP); REJECT with a 4.x.x status answers 451, so the API keeps the email and retries it.
for h in $pool_headers; do
  echo "/^${h}:/   REJECT 4.3.0 unknown IP pool on this MTA (IP_POOLS)" >> /etc/postfix/flyttmail/submission_header_checks
done
{ sed '$d' "$files/master.cf.append"; printf '%s' "$pool_master"; tail -n 1 "$files/master.cf.append"; } >> /etc/postfix/master.cf
# Test only (test/e2e.sh): pool mail goes to the test receiver instead of the recipient domain's MX.
if [ "$test_mode" = 1 ] && [ -n "${POOL_TEST_NEXTHOP:-}" ]; then postconf -e "default_filter_nexthop = $POOL_TEST_NEXTHOP"; fi

# Ops aliases.
touch /etc/aliases
sed -i -E '/^(root|postmaster|abuse|fbl):/d' /etc/aliases
# fbl must exist locally to be accepted; transport_maps sends it to the pipe, which forwards
# anything that is not a complaint report (e.g. a provider's sign-up confirmation) to root.
printf 'postmaster: root\nabuse: root\nfbl: root\nroot: %s\n' "$MTA_OPS_EMAIL" >> /etc/aliases
newaliases

# --- SASL (submission login) -------------------------------------------------------
install -d -m 0755 /etc/postfix/sasl
install -m 0644 "$files/smtpd.conf" /etc/postfix/sasl/smtpd.conf
pw_file=/etc/flyttmail/submission-password
if [ ! -s "$pw_file" ]; then
  (umask 077; openssl rand -base64 48 | tr -d '/+=\n' | cut -c1-40 > "$pw_file")
fi
chmod 0600 "$pw_file"
sasldb=/etc/postfix/flyttmail/sasldb2
saslpasswd2 -p -c -f "$sasldb" -u "$MTA_HOSTNAME" "$SUBMISSION_USER" < "$pw_file"
chown root:postfix "$sasldb" && chmod 0640 "$sasldb"

postfix check

# --- Host hardening ----------------------------------------------------------------
if [ "$test_mode" != 1 ]; then
  ssh_rule='tcp dport 22 accept comment "ssh"'
  if [ -n "$ADMIN_SSH_CIDRS" ]; then ssh_rule="tcp dport 22 ip saddr { ${ADMIN_SSH_CIDRS// /, } } accept comment \"ssh: admins only\""; fi
  sed -e "s|@APP_SOURCE_IPS_NFT@|${APP_SOURCE_IPS// /, }|" -e "s|@SSH_RULE@|$ssh_rule|" "$files/nftables.conf.in" > /etc/nftables.conf
  nft -c -f /etc/nftables.conf
  systemctl enable --now nftables >/dev/null && nft -f /etc/nftables.conf
  install -m 0644 "$files/fail2ban-flyttmail.conf" /etc/fail2ban/jail.d/flyttmail.conf
  systemctl enable --now fail2ban >/dev/null && systemctl reload fail2ban
  printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' > /etc/apt/apt.conf.d/20auto-upgrades
  systemctl enable --now postfix >/dev/null
  systemctl restart postfix
else
  if postfix status >/dev/null 2>&1; then postfix reload >/dev/null 2>&1; else postfix start >/dev/null 2>&1; fi
fi

say "done: $MTA_HOSTNAME"
say "submission: port 587, user ${SUBMISSION_USER}@${MTA_HOSTNAME}, password in $pw_file (root only)"
say "next: README.md steps 4-6 (DNS, FlyttMail settings, feedback URL)"
