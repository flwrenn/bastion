#!/usr/bin/env bash
set -euo pipefail

if ! command -v jq >/dev/null 2>&1; then
  echo "error: jq is required but not installed." >&2
  echo "install with: brew install jq  (macOS)  |  apt install jq  (Debian/Ubuntu)" >&2
  exit 1
fi

CONTRACTS_OUT="contracts/out"
FRONTEND_ABIS="frontend/src/lib/contracts"

mkdir -p "$FRONTEND_ABIS"

count=0

for sol_file in contracts/src/*.sol; do
  name=$(basename "$sol_file" .sol)
  artifact="$CONTRACTS_OUT/$name.sol/$name.json"

  if [ ! -f "$artifact" ]; then
    echo "warning: no artifact for $name, skipping"
    continue
  fi

  abi=$(jq '.abi' "$artifact")

  cat > "$FRONTEND_ABIS/$name.ts" <<EOF
export const ${name}Abi = ${abi} as const;
EOF

  count=$((count + 1))
  echo "exported $name"
done

echo "done: $count ABIs written to $FRONTEND_ABIS/"

# The in-browser chain (frontend/src/lib/chain) deploys this bytecode and uses the
# source map to name the Solidity line that accepted or refused an operation.
# The map's offsets are only valid against the exact source text it was compiled from.
artifacts=$(jq -n \
  --slurpfile account "$CONTRACTS_OUT/SmartAccount.sol/SmartAccount.json" \
  --slurpfile factory "$CONTRACTS_OUT/SmartAccountFactory.sol/SmartAccountFactory.json" \
  --slurpfile counter "$CONTRACTS_OUT/Counter.sol/Counter.json" \
  --slurpfile token "$CONTRACTS_OUT/FaucetToken.sol/FaucetToken.json" \
  --rawfile source contracts/src/SmartAccount.sol \
  '{
    creationCode: {
      factory: $factory[0].bytecode.object,
      counter: $counter[0].bytecode.object,
      faucetToken: $token[0].bytecode.object
    },
    smartAccount: {
      source: $source,
      sourceId: $account[0].id,
      sourceMap: $account[0].deployedBytecode.sourceMap
    }
  }')

printf 'export const artifacts = %s as const;\n' "$artifacts" > "$FRONTEND_ABIS/artifacts.ts"

echo "exported bytecode and source map"
