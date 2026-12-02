#!/usr/bin/env bash
# Diagnose a zkInfer checkout: toolchain versions, build artifacts and ports.
cd "$(dirname "$0")/.."
green=$'\033[32m'; red=$'\033[31m'; yellow=$'\033[33m'; off=$'\033[0m'
check() { if eval "$2" >/dev/null 2>&1; then printf "  ${green}✔${off} %-34s %s\n" "$1" "$(eval "$3" 2>/dev/null | head -1)"; else printf "  ${red}✘${off} %-34s %s\n" "$1" "$4"; fi; }

echo "Toolchain"
check "node >= 20.18" "node -e 'const [a,b]=process.versions.node.split(\".\").map(Number);process.exit(a>20||(a===20&&b>=18)?0:1)'" "node --version" "install Node 22 LTS"
check "rust / cargo" "command -v cargo" "cargo --version" "https://rustup.rs"
check "solana-test-validator" "command -v solana-test-validator" "solana --version" "install the Solana CLI"
check "cargo-build-sbf" "command -v cargo-build-sbf" "cargo-build-sbf --version" "install the Solana CLI"
check "anchor" "command -v anchor" "anchor --version" "avm install 1.1.2 && avm use 1.1.2"
check "circom" "command -v circom || test -x .tools/bin/circom" "(command -v circom >/dev/null && circom --version) || .tools/bin/circom --version" "npm run setup builds it"
check "python3 (optional, retraining)" "python3 -c 'import numpy, sklearn'" "python3 --version" "pip install -r ml/requirements.txt"

echo "Artifacts"
check "node_modules" "test -d node_modules/@solana/kit" "echo installed" "npm install"
check "models + commitments" "grep -q commitment artifacts/models/digits-pro.json" "ls artifacts/models | tr '\n' ' '" "npm run train"
check "circuit proving key" "test -f artifacts/circuit/zkinfer_mlp_final.zkey" "du -h artifacts/circuit/zkinfer_mlp_final.zkey | cut -f1" "npm run circuits"
check "program binary" "test -f target/deploy/zkinfer.so" "du -h target/deploy/zkinfer.so | cut -f1" "npm run program:build"
check "generated client" "test -f packages/client/src/generated/index.ts" "echo ok" "npm run codegen"

echo "Ports (should be free before npm run dev, or used by zkInfer)"
for p in 8899 8900 9900 8787 8801 8802 5173; do
  if lsof -nP -iTCP:$p -sTCP:LISTEN >/dev/null 2>&1; then printf "  ${yellow}•${off} %-6s in use by %s\n" "$p" "$(lsof -nP -iTCP:$p -sTCP:LISTEN | awk 'NR==2{print $1" (pid "$2")"}')"; else printf "  ${green}✔${off} %-6s free\n" "$p"; fi
done
