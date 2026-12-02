#!/usr/bin/env bash
#
# One-time setup for zkInfer. Idempotent: safe to re-run.
#
#   npm run setup            # everything, including the test suites
#   npm run setup -- --fast  # skip tests
#   npm run setup -- --retrain  # also retrain the models (needs python3 + numpy + scikit-learn)
#
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
FAST=0
RETRAIN=0
for a in "$@"; do
  case "$a" in
    --fast) FAST=1 ;;
    --retrain) RETRAIN=1 ;;
  esac
done

bold=$'\033[1m'; dim=$'\033[2m'; red=$'\033[31m'; green=$'\033[32m'; yellow=$'\033[33m'; mag=$'\033[35m'; off=$'\033[0m'
step() { printf "\n${mag}==>${off} ${bold}%s${off}\n" "$1"; }
ok() { printf "   ${green}✔${off} %s\n" "$1"; }
warn() { printf "   ${yellow}!${off} %s\n" "$1"; }
die() { printf "   ${red}✘ %s${off}\n" "$1"; exit 1; }

# ---------------------------------------------------------------------------- toolchain
step "Checking toolchain"
command -v node >/dev/null || die "Node.js >= 20.18 is required (https://nodejs.org)"
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>20||(a===20&&b>=18)?0:1)' \
  || die "Node.js >= 20.18 is required (found $(node --version))"
ok "node $(node --version)"
command -v cargo >/dev/null || die "Rust is required: https://rustup.rs"
ok "$(cargo --version)"
command -v solana-test-validator >/dev/null || die "Solana CLI is required: https://solana.com/docs/intro/installation"
ok "$(solana --version | head -1)"
command -v cargo-build-sbf >/dev/null || die "cargo-build-sbf missing (part of the Solana CLI install)"
command -v anchor >/dev/null || die "Anchor 1.1.x is required: cargo install --git https://github.com/solana-foundation/anchor avm --force && avm install 1.1.2 && avm use 1.1.2"
ok "$(anchor --version)"

# ---------------------------------------------------------------------------- JS deps
step "Installing JavaScript dependencies"
npm install --no-audit --no-fund
ok "npm workspaces installed"

# ---------------------------------------------------------------------------- circom
step "circom compiler"
if command -v circom >/dev/null 2>&1 && circom --version | grep -qE "circom compiler 2\.(1\.(9|[1-9][0-9])|[2-9]\.)"; then
  ok "using $(circom --version)"
elif [ -x .tools/bin/circom ]; then
  ok "using .tools/bin/circom ($(.tools/bin/circom --version))"
else
  printf "   building circom 2.2.3 from source into .tools/ (one-time, ~2 min)…\n"
  cargo install --quiet --git https://github.com/iden3/circom.git --tag v2.2.3 --locked --root .tools circom
  ok "built $(.tools/bin/circom --version)"
fi

# ---------------------------------------------------------------------------- models
step "Models (Model X = digits-pro, Model Y = digits-lite)"
if [ "$RETRAIN" = 1 ] || [ ! -f artifacts/models/digits-pro.json ]; then
  command -v python3 >/dev/null || die "python3 is required to train the models"
  python3 -c "import numpy, sklearn" 2>/dev/null || python3 -m pip install --user -r ml/requirements.txt
  python3 ml/train.py
fi
npx tsx scripts/commit-models.ts
ok "weight commitments computed"

# ---------------------------------------------------------------------------- circuit
step "Circuit: compile, trusted setup, proving key"
npx tsx circuits/build.ts
ok "artifacts/circuit ready"

# ---------------------------------------------------------------------------- program
step "Solana program (Anchor)"
mkdir -p target/deploy .localnet
cp programs/zkinfer/keys/zkinfer-keypair.json target/deploy/zkinfer-keypair.json
[ -f .localnet/admin.json ] || solana-keygen new --no-bip39-passphrase --silent --force -o .localnet/admin.json >/dev/null
NO_DNA=1 anchor build
ok "target/deploy/zkinfer.so ($(du -h target/deploy/zkinfer.so | cut -f1)) + IDL"

step "Typed TypeScript client (Codama, from the IDL)"
node scripts/codegen.mjs
ok "packages/client/src/generated"

# ---------------------------------------------------------------------------- tests
if [ "$FAST" = 0 ]; then
  step "Tests"
  cargo test -p zkinfer --quiet 2>&1 | grep -E "^test result|panicked|FAILED" || true
  npx tsx --test circuits/test/circuit.test.ts 2>&1 | grep -E "^# (pass|fail)" || true
  npm run test --workspace @zkinfer/core --silent 2>&1 | grep -E "^# (pass|fail)" || true
fi

printf "\n${green}${bold}Setup complete.${off} Start everything with:\n\n    ${bold}npm run dev${off}        ${dim}# validator + provers + gateway + web app on http://localhost:5173${off}\n\n"
