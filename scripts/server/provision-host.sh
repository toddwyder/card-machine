#!/bin/sh
# Give each part of the machine its own Unix user, and keep the keys in the one account
# that serves them (PLAN 5 server-provisioning; DESIGN "Touch only your own").
#
# Run it as ubuntu from a checkout: sh scripts/server/provision-host.sh
# It is idempotent: every step either finds what it needs or makes it.
#
# What it does NOT put on the box: a GitHub login. Nothing here signs in; the machine
# posts with its two GitHub Apps and reads Linear with an API key, and `checks/no-human-login.ts`
# fails if a person's login appears in any home. That is checked again at the end.
set -eu

REPOSITORY=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
KEYS=/home/ubuntu/.config/julia-agents/keys.json
LINEAR_KEY_FILE=${LINEAR_KEY_FILE:-/home/ubuntu/.config/julia-agents/linear-api-key}
CREDSTORE=/etc/credstore.encrypted
GITCRAWL_VERSION=v0.20.0
GITCRAWL_SHA256=f9d0b3fe60e2a5eafb3e43ef8b365b5566208449fed1f3b6e01660f6b36f85c1
AGENT_USERS="card-root card-owner card-verifier card-janitor"
SERVICE_USER=card-machine
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
chmod 700 "$TMP"

say() {
  printf '%s\n' "$1"
}

# The four roles plus the service account. card-machine serves the run tools and holds the
# keys; each role gets a shell so the machine can start work inside it, and no sudo of its own.
create_users() {
  id -u "$SERVICE_USER" >/dev/null 2>&1 || sudo useradd --create-home --shell /bin/bash \
    --comment "card machine service, holds the keys" "$SERVICE_USER"
  sudo getent group card-agents >/dev/null 2>&1 || sudo groupadd card-agents
  for user in $AGENT_USERS; do
    id -u "$user" >/dev/null 2>&1 || sudo useradd --create-home --shell /bin/bash \
      --comment "card machine role $user" "$user"
    sudo usermod -aG card-agents "$user"
  done
  say "users: $SERVICE_USER and $AGENT_USERS exist; the agents share group card-agents"
}

# One rule. card-machine may start transient units as any role and stop units whose names
# begin card-, and nothing else as anyone. No role may use sudo at all.
install_sudoers() {
  # sudoers has no loops of its own, so the four roles are written out one line each.
  printf '# The card machine starts and stops run units. Written by scripts/server/provision-host.sh.\n' > "$TMP/card-machine"
  for role in root owner verifier janitor; do
    printf 'card-machine ALL=(root) NOPASSWD: /usr/bin/systemd-run --uid=card-%s --unit=card-* *\n' "$role" >> "$TMP/card-machine"
  done
  printf 'card-machine ALL=(root) NOPASSWD: /usr/bin/systemctl stop card-*\n' >> "$TMP/card-machine"
  sudo visudo -cf "$TMP/card-machine" >/dev/null
  sudo install -m 0440 -o root -g root "$TMP/card-machine" /etc/sudoers.d/card-machine
  say "sudoers: /etc/sudoers.d/card-machine lets card-machine start card-* units as each role and stop card-* units"
}

# Run output and evidence live in two places with one owner. card-janitor may create and
# delete inside them and nowhere else; the roles get traverse only, so one run cannot read
# another run's directory.
create_run_directories() {
  for directory in /srv/card-runs /srv/card-evidence; do
    sudo install -d -m 0750 -o "$SERVICE_USER" -g "$SERVICE_USER" "$directory"
    sudo setfacl -m "u:card-janitor:rwx" -m "d:u:card-janitor:rwx" "$directory"
    sudo setfacl -m "g:card-agents:--x" "$directory"
  done
  say "/srv/card-runs and /srv/card-evidence: card-machine owns them, card-janitor may write inside, agents may pass through"
}

# The service reads the checkout as every other user reads it; it needs traverse on the
# private home that holds it.
grant_checkout_traverse() {
  sudo setfacl -m "u:$SERVICE_USER:x" /home/ubuntu
  say "card-machine may pass through /home/ubuntu to reach the checkout it serves"
}

install_bun() {
  bun_path=$(command -v bun || true)
  if [ -z "$bun_path" ]; then
    say "bun: not installed for ubuntu; install it first (curl -fsSL https://bun.sh/install | bash)"
    exit 1
  fi
  sudo install -m 0755 "$bun_path" /usr/local/bin/bun
  say "bun: $(/usr/local/bin/bun --version) at /usr/local/bin/bun"
}

install_sqlite() {
  if command -v sqlite3 >/dev/null 2>&1; then
    say "sqlite3: $(sqlite3 --version | cut -d' ' -f1) already installed"
    return
  fi
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y sqlite3 >/dev/null
  say "sqlite3: $(sqlite3 --version | cut -d' ' -f1) installed"
}

# The GitHub signal provider runs `gitcrawl sync` and reads its SQLite database, so the
# release archive goes in whole and its digest is checked against the one in this file.
install_gitcrawl() {
  archive="gitcrawl_${GITCRAWL_VERSION#v}_linux_amd64.tar.gz"
  url="https://github.com/openclaw/gitcrawl/releases/download/$GITCRAWL_VERSION/$archive"
  curl -fsSL -o "$TMP/$archive" "$url"
  actual=$(sha256sum "$TMP/$archive" | cut -d' ' -f1)
  if [ "$actual" != "$GITCRAWL_SHA256" ]; then
    say "gitcrawl: $url has sha256 $actual, expected $GITCRAWL_SHA256; nothing installed"
    exit 1
  fi
  tar xzf "$TMP/$archive" -C "$TMP" ./gitcrawl
  sudo install -m 0755 "$TMP/gitcrawl" /usr/local/bin/gitcrawl
  say "gitcrawl: $(/usr/local/bin/gitcrawl --version) at /usr/local/bin/gitcrawl (sha256 verified)"
}

# systemd hands the plaintext to card-machine-mastra.service only, in
# /run/credentials/card-machine-mastra.service, readable by card-machine alone. The ciphertext
# sits in /etc/credstore.encrypted and decrypts with the host key as root.
write_credential() {
  id=$1
  plain=$2
  sudo install -d -m 0700 -o root -g root "$CREDSTORE"
  sudo systemd-creds encrypt --name="$id" --with-key=host "$plain" "$CREDSTORE/$id.cred"
  sudo chmod 0600 "$CREDSTORE/$id.cred"
  say "credential: $id"
}

write_app_keys() {
  node -e '
    const keys = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    for (const [name, field] of [["github-app-key", "GITHUB_APP_PRIVATE_KEY"], ["github-verifier-key", "GITHUB_VERIFIER_PRIVATE_KEY"]]) {
      const value = keys[field];
      if (typeof value !== "string" || value.length === 0) throw new Error(`${field} is missing`);
      require("node:fs").writeFileSync(process.argv[2] + "/" + name, value + "\n", { mode: 0o600 });
    }
  ' "$KEYS" "$TMP"
  write_credential card-machine.github-app-key "$TMP/github-app-key"
  write_credential card-machine.github-verifier-key "$TMP/github-verifier-key"
  rm -f "$TMP/github-app-key" "$TMP/github-verifier-key"
}

# A Linear API key is not derived from another secret, so it is a file the operator writes
# once and this script encrypts. Without it the machine cannot move a card, so this is loud.
write_linear_key() {
  if [ ! -f "$LINEAR_KEY_FILE" ]; then
    say "credential: card-machine.linear-token NOT written: no key at $LINEAR_KEY_FILE."
    say "  Create a Linear API key (Linear > Settings > Security & access) and save it there alone,"
    say "  then run this script again. chmod 600 the file."
    return
  fi
  write_credential card-machine.linear-token "$LINEAR_KEY_FILE"
}

# The duplicate that used to shadow the shared skill folder. Removing it is safe because the
# shared copy under /home/ubuntu/home stays; `checks/host-skills.ts` proves no name repeats.
remove_duplicate_skills() {
  for duplicate in \
    /home/ubuntu/.claude/skills/poteto-mode \
    /home/ubuntu/.claude/skills/poteto-help; do
    if [ -e "$duplicate" ]; then
      sudo rm -rf "$duplicate"
      say "removed duplicate skill $duplicate"
    fi
  done
}

check_no_login() {
  ( cd "$REPOSITORY" && node checks/no-human-login.ts )
  say "no server user holds a GitHub login or token"
}

create_users
install_sudoers
create_run_directories
grant_checkout_traverse
install_bun
install_sqlite
install_gitcrawl
write_app_keys
write_linear_key
remove_duplicate_skills
check_no_login
say "provisioned. Run the units, then pnpm run server:doctor to check the box again."
