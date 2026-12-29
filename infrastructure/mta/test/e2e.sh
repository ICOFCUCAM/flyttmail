#!/bin/bash
# End-to-end test of the MTA set-up on this machine (root, Ubuntu 24.04 / Debian 12, no systemd
# needed). It provisions Postfix with MTA_TEST_MODE=1, runs the FlyttMail prototype against it,
# and a fake recipient server (sink.ts) on 127.0.0.1:2526 that *.inbox.test mail is routed to.
#
#   sudo infrastructure/mta/test/e2e.sh            # after npm install (DKIM is checked with the prototype's mailauth)
#
# Changes this machine's Postfix configuration: run it in a throw-away container or VM only.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
work="$(mktemp -d /tmp/fm-mta-e2e.XXXXXX)"
api_port=3998
api="http://127.0.0.1:$api_port"
pass=0; fail=0
ok()  { echo "ok   - $*"; pass=$((pass + 1)); }
bad() { echo "FAIL - $*"; fail=$((fail + 1)); }
check() { local name="$1"; shift; if "$@"; then ok "$name"; else bad "$name"; fi; }

[ "$(id -u)" -eq 0 ] || { echo "run as root (in a throw-away container)"; exit 2; }
command -v swaks >/dev/null || apt-get install -y -qq swaks >/dev/null

cleanup() {
  [ -n "${api_pid:-}" ] && kill "$api_pid" 2>/dev/null
  [ -n "${sink_pid:-}" ] && kill "$sink_pid" 2>/dev/null
  postfix stop >/dev/null 2>&1
}
trap cleanup EXIT

# --- 1. Provision ------------------------------------------------------------------
cat > "$work/mta.env" <<EOF
MTA_HOSTNAME=mta.flyttmail.test
MTA_OPS_EMAIL=ops@ops.inbox.test
APP_SOURCE_IPS="127.0.0.1"
INET_PROTOCOLS=ipv4
IP_POOLS="ip1,127.0.0.2,mta1.flyttmail.test ip2,127.0.0.3,mta2.flyttmail.test"
HEADER_PREFIX=Acmemail
EOF
mkdir -p /etc/postfix/flyttmail
echo '/@([a-z0-9-]+\.)*inbox\.test$/   smtp:[127.0.0.1]:2526' > /etc/postfix/flyttmail/transport.local
MTA_TEST_MODE=1 POOL_TEST_NEXTHOP='[127.0.0.1]:2526' SKIP_APT="${SKIP_APT:-0}" "$repo/infrastructure/mta/provision.sh" "$work/mta.env" || { echo "provision failed"; exit 1; }
check "postfix is running" postfix status
user="flyttmail@mta.flyttmail.test"
pw="$(cat /etc/flyttmail/submission-password)"

# --- 2. Sink and API -----------------------------------------------------------------
SINK_DIR="$work/sink" DKIM_TXT_FILE="$work/dkim.txt" \
  node --disable-warning=ExperimentalWarning "$here/sink.ts" > "$work/sink.log" 2>&1 &
sink_pid=$!

cd "$repo/prototype"
export DATABASE_PATH="$work/api.db" OUTBOX_DIR="$work/outbox" PORT=$api_port HOST=127.0.0.1 PUBLIC_URL="$api"
export SIGNING_SECRET="$(openssl rand -hex 32)" ADMIN_TOKEN="$(openssl rand -hex 32)" ALLOW_UNVERIFIED_DOMAINS=true
export DELIVERY_PROVIDERS=smtp SMTP_HOST=127.0.0.1 SMTP_PORT=587 SMTP_USER="$user" SMTP_PASS="$pw"
# Two sending IPs, each warmed up on its own; the MTA sends from the one the API names.
export WARMUP_PROVIDERS=smtp WARMUP_IP_POOLS=ip1,ip2
export SMTP_REQUIRE_TLS=true SMTP_CA_FILE=/etc/flyttmail/tls/cert.pem SMTP_DSN=true HELO_HOSTNAME=api.flyttmail.test WORKER_INTERVAL_MS=300
# FlyttMail's own DKIM key (second signature), generated as an operator would.
node --disable-warning=ExperimentalWarning src/cli.ts dkim-keygen mail.flyttmail.test fm1 "$work/platform-dkim.pem" | sed -n 's/^Publish:  \([^ ]*\)  TXT  "\(.*\)"$/\1 \2/p' > "$work/platform-dkim.txt"
export PLATFORM_DKIM_DOMAIN=mail.flyttmail.test PLATFORM_DKIM_SELECTOR=fm1 PLATFORM_DKIM_PRIVATE_KEY_FILE="$work/platform-dkim.pem"
key="$(node --disable-warning=ExperimentalWarning src/cli.ts create-account "E2E AB" business | sed -n 's/^API key (shown once): //p')"
node --disable-warning=ExperimentalWarning src/index.ts > "$work/api.log" 2>&1 &
api_pid=$!
for _ in $(seq 1 50); do curl -sf "$api/health" >/dev/null && break; sleep 0.2; done
check "API is up" curl -sf "$api/health" -o /dev/null

# Feedback URL for the pipe (the secret token stays in this root-only file).
curl -sf -H "authorization: Bearer $ADMIN_TOKEN" "$api/admin/feedback-url" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).mta_feedback_url))' > /etc/flyttmail/feedback-url
chown root:fmdsn /etc/flyttmail/feedback-url; chmod 0640 /etc/flyttmail/feedback-url
check "feedback URL written" test -s /etc/flyttmail/feedback-url

call() { curl -s -H "authorization: Bearer $key" -H 'content-type: application/json' "$@"; }
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=new Function("o","return "+process.argv[1])(JSON.parse(s));console.log(typeof v==="string"?v:JSON.stringify(v))})' "$1"; }
call -X POST "$api/v1/domains" -d '{"name":"acme.test"}' > "$work/domain.json"
json 'o.records.filter(r=>r.purpose==="dkim").map(r=>r.name+" "+r.value)[0]' < "$work/domain.json" > "$work/dkim.txt"
cat "$work/platform-dkim.txt" >> "$work/dkim.txt"

# --- 3. Delivery through Postfix -------------------------------------------------------
id_ok="$(call -X POST "$api/v1/emails" -d '{"from":"Acme <hello@acme.test>","to":"ok@inbox.test","subject":"e2e ok","text":"hello"}' | json o.id)"
id_gone="$(call -X POST "$api/v1/emails" -d '{"from":"hello@acme.test","to":"gone@inbox.test","subject":"e2e gone","text":"hello"}' | json o.id)"
status() { call "$api/v1/emails/$1" | json o.status; }
wait_status() { for _ in $(seq 1 60); do [ "$(status "$1")" = "$2" ] && return 0; postqueue -f >/dev/null 2>&1; sleep 1; done; return 1; }
check "accepted mail becomes delivered (Postfix 'relayed' DSN → pipe → API)" wait_status "$id_ok" delivered
check "550 at the recipient becomes bounced (Postfix 'failed' DSN → pipe → API)" wait_status "$id_gone" bounced
check "the bounced address is suppressed" sh -c "curl -s -H 'authorization: Bearer $key' $api/v1/suppressions | grep -q '\"gone@inbox.test\"'"

meta="$(cat "$work"/sink/msg-*.eml.json 2>/dev/null | grep '"ok@inbox.test"' | head -n1)"
check "recipient server got the message" test -n "$meta"
check "envelope sender is the VERP return path" sh -c "echo '$meta' | grep -q '\"mailFrom\":\"bounce+$id_ok@bounces.acme.test\"'"
check "MTA → recipient used STARTTLS" sh -c "echo '$meta' | grep -q '\"tls\":true'"
eml="$(grep -l "^Subject: e2e ok" "$work"/sink/msg-*.eml | head -n1)"
check "API server address removed from Received headers" sh -c "! grep -qi 'ESMTPSA' '$eml'"
dkim="$(echo "$meta" | json o.dkim)"
if [ "$dkim" = "pass (d=acme.test), pass (d=mail.flyttmail.test)" ]; then ok "both DKIM signatures survive the MTA: $dkim"; else bad "DKIM: $dkim"; fi
# The worker may take the two emails in either order; each must leave from its own pool's IP with
# that pool's HELO name, and the two from different pools (each pool had the most room in turn).
ok_from="$(echo "$meta" | sed -n 's/.*"remote":"\([^"]*\)","helo":"\([^"]*\)".*/\1 \2/p')"
gone_from="$(sed -n 's/^rcpt gone@inbox.test from \(.*\) helo \(.*\)$/\1 \2/p' "$work/sink.log" | head -n1)"
pool_pair() { [ "$1" = "127.0.0.2 mta1.flyttmail.test" ] || [ "$1" = "127.0.0.3 mta2.flyttmail.test" ]; }
if pool_pair "$ok_from" && pool_pair "$gone_from"; then ok "IP pools: each email left from its pool's IP with that pool's HELO name ($ok_from; $gone_from)"
else bad "IP pools: sent from '$ok_from' and '$gone_from'"; fi
check "IP pools: the two emails used different pools" test -n "$ok_from" -a "$ok_from" != "$gone_from"
check "IP pools: the pool header is removed before delivery" sh -c "! grep -qi '^X-Flyttmail-Pool' '$eml'"

# --- 4. What the MTA must refuse ----------------------------------------------------------
sw() { swaks --server 127.0.0.1 --helo e2e.test --timeout 10 --suppress-data "$@" </dev/null 2>&1; }
r="$(sw --port 25 --from a@x.test --to someone@example.com)"
check "port 25: no relaying to other domains" grep -q "Relay access denied" <<<"$r"
r="$(sw --port 25 --from a@x.test --to random@bounces.acme.test)"
check "port 25: only bounce+<id> addresses on bounce domains" grep -qE "<\*\* 554 5\.7\.1 .*Access denied" <<<"$r"
r="$(sw --port 25 --from '<>' --to postmaster@mta.flyttmail.test)"
check "port 25: postmaster@ the MTA host is accepted" grep -qE "<- +250 2\.0\.0 Ok: queued" <<<"$r"
r="$(sw --port 25 --from '<>' --to "bounce+em_doesnotexist@bounces.acme.test")"
check "port 25: a bounce for an unknown email is accepted (and ignored by the API)" grep -qE "<- +250 2\.0\.0 Ok: queued" <<<"$r"
# Message ids of the new stack (services/delivery-worker) are UUIDs; the MTA takes both kinds.
uuid=0b9f7c1e-4d2a-4f6b-9c3e-7a1d2e3f4a5b
r="$(sw --port 25 --from '<>' --to "bounce+$uuid@bounces.acme.test")"
check "port 25: a bounce for a new-stack (UUID) message id is accepted and piped" grep -qE "<- +250 2\.0\.0 Ok: queued" <<<"$r"
r="$(sw --port 25 --from '<>' --to "bounce+${uuid}x@bounces.acme.test")"
check "port 25: a malformed id is refused" grep -qE "<\*\* 554 5\.7\.1 .*Access denied" <<<"$r"
r="$(sw --port 587 --from "bounce+em_x@bounces.acme.test" --to someone@example.com)"
check "port 587: nothing without STARTTLS" grep -qE "<\*\* 530 5\.7\.0 Must issue a STARTTLS" <<<"$r"
r="$(sw --port 587 --tls --auth PLAIN --auth-user "$user" --auth-password wrong-password --from "bounce+em_x@bounces.acme.test" --to someone@example.com)"
check "port 587: wrong password is refused" grep -q "535" <<<"$r"
r="$(sw --port 587 --tls --auth PLAIN --auth-user "$user" --auth-password "$pw" --from ceo@acme.test --to someone@example.com)"
check "port 587: sender that is not a VERP return path is refused" grep -q "Sender address rejected" <<<"$r"
r="$(sw --port 587 --tls --auth PLAIN --auth-user "$user" --auth-password "$pw" --from "bounce+$uuid@bounces.acme.test" --to uuid@inbox.test)"
# Over TLS, swaks marks server lines "<~" instead of "<-".
check "port 587: a new-stack (UUID) VERP return path is accepted" grep -qE "<~ +250 2\.0\.0 Ok: queued" <<<"$r"
r="$(sw --port 587 --tls --auth PLAIN --auth-user "$user" --auth-password "$pw" --from "bounce+em_x@bounces.acme.test" --to someone@inbox.test --header 'X-Flyttmail-Pool: ip9')"
check "port 587: a pool this MTA does not have is deferred (4xx), never sent from another IP" grep -qE "(<\*\*|<~\*) +451 4\.3\.0 unknown IP pool" <<<"$r"
# White label (HEADER_PREFIX=Acmemail): the renamed pool header routes the same way and is removed before delivery;
# FlyttMail's own name keeps working (the prototype above sent with it).
r="$(sw --port 587 --tls --auth PLAIN --auth-user "$user" --auth-password "$pw" --from "bounce+em_x@bounces.acme.test" --to someone@inbox.test --header 'X-Acmemail-Pool: ip9')"
check "white label: an unknown pool in X-Acmemail-Pool is deferred too" grep -qE "(<\*\*|<~\*) +451 4\.3\.0 unknown IP pool" <<<"$r"
r="$(sw --port 587 --tls --auth PLAIN --auth-user "$user" --auth-password "$pw" --from "bounce+em_x@bounces.acme.test" --to white@inbox.test --header 'X-Acmemail-Pool: ip2' --header 'Subject: e2e white label')"
check "white label: X-Acmemail-Pool is accepted" grep -qE "<~ +250 2\.0\.0 Ok: queued" <<<"$r"
white() { for _ in $(seq 1 30); do f="$(grep -l '^Subject: e2e white label' "$work"/sink/msg-*.eml 2>/dev/null | head -n1)"; [ -n "$f" ] && return 0; postqueue -f >/dev/null 2>&1; sleep 1; done; return 1; }
check "white label: the message reaches the recipient server" white
wl="$(grep -l '^Subject: e2e white label' "$work"/sink/msg-*.eml 2>/dev/null | head -n1)"
check "white label: it left from pool ip2's address with its HELO name" grep -q '^rcpt white@inbox.test from 127.0.0.3 helo mta2.flyttmail.test$' "$work/sink.log"
check "white label: the renamed pool header is removed before delivery" sh -c "[ -n '$wl' ] && ! grep -qi '^X-Acmemail-Pool' '$wl'"
other_ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
if [ -n "$other_ip" ] && [ "$other_ip" != 127.0.0.1 ]; then
  r="$(swaks --server "$other_ip" --port 587 --tls --auth PLAIN --auth-user "$user" --auth-password "$pw" --helo e2e.test --from "bounce+em_x@bounces.acme.test" --to someone@example.com --suppress-data </dev/null 2>&1)"
  check "port 587: a server not on APP_SOURCE_IPS is refused even with the password" grep -q "Client host rejected" <<<"$r"
fi

# --- 5. Complaints (ARF) to the feedback-loop address ------------------------------------------
cat > "$work/arf.eml" <<ARF
From: feedback@arf.inbox.test
To: fbl@mta.flyttmail.test
Subject: complaint
MIME-Version: 1.0
Content-Type: multipart/report; report-type=feedback-report; boundary="FBL"

--FBL
Content-Type: text/plain

This is an email abuse report.
--FBL
Content-Type: message/feedback-report

Feedback-Type: abuse
User-Agent: E2E-FBL/1.0
Version: 1
Original-Rcpt-To: ok@inbox.test

--FBL
Content-Type: message/rfc822

X-Flyttmail-Id: $id_ok
To: ok@inbox.test
Subject: e2e ok

hello
--FBL--
ARF
r="$(swaks --server 127.0.0.1 --port 25 --helo arf.inbox.test --from '<>' --to fbl@mta.flyttmail.test --data "@$work/arf.eml" </dev/null 2>&1)"
check "port 25: fbl@ the MTA host is accepted" grep -qE "<- +250 2\.0\.0 Ok: queued" <<<"$r"
complained() { for _ in $(seq 1 30); do call "$api/v1/suppressions" | grep -q '"email":"ok@inbox.test","reason":"complaint"' && return 0; postqueue -f >/dev/null 2>&1; sleep 1; done; return 1; }
check "complaint report → pipe → API: recipient suppressed for complaint" complained
check "the complaint report itself is not forwarded to ops" sh -c "! grep -l 'Feedback-Type: abuse' \$(grep -l '\"ops@ops.inbox.test\"' $work/sink/msg-*.eml.json | sed 's/\\.json\$//') >/dev/null 2>&1"
sw --port 25 --from confirm@fbl.inbox.test --to fbl@mta.flyttmail.test --header 'Subject: Please confirm your feedback loop' >/dev/null
forwarded() { for _ in $(seq 1 30); do grep -l '^Subject: Please confirm your feedback loop' $(grep -l '"ops@ops.inbox.test"' "$work"/sink/msg-*.eml.json 2>/dev/null | sed 's/\.json$//') >/dev/null 2>&1 && return 0; postqueue -f >/dev/null 2>&1; sleep 1; done; return 1; }
check "non-report mail to fbl@ is forwarded to the ops mailbox" forwarded

# Postfix must have handed every DSN to the API: nothing left in the queue for bounces.*.
sleep 2; postqueue -f >/dev/null 2>&1; sleep 2
check "no bounce or report stuck in the Postfix queue" sh -c "! postqueue -p | grep -qE '@bounces\.|fbl@'"

echo "# pass $pass"
echo "# fail $fail"
echo "# logs: $work"
[ "$fail" -eq 0 ]
