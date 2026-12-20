#!/usr/bin/env bash
# Deploys the layer to BNB testnet (chain 97) or BNB Chain (56) and writes app/src/deployment.<network>.json.
# The tokens it creates are stand-ins with an open faucet and no value, on either network.
# Needs contracts/.env with PRIVATE_KEY and RPC_URL. Override either from the environment
# to rehearse against a fork:  RPC_URL=http://127.0.0.1:8547 PRIVATE_KEY=0x... ./deploy.sh
set -euo pipefail
cd "$(dirname "$0")"
ENV_RPC="${RPC_URL:-}"; ENV_KEY="${PRIVATE_KEY:-}"
set -a; . ./.env; set +a
RPC_URL="${ENV_RPC:-$RPC_URL}"; PRIVATE_KEY="${ENV_KEY:-$PRIVATE_KEY}"
CHAIN_ID=$(cast chain-id --rpc-url "$RPC_URL")
case "$CHAIN_ID" in
  97) NETWORK="BNB testnet"; SLUG=testnet ;;
  56) NETWORK="BNB Chain"; SLUG=mainnet ;;
  *) echo "unsupported chain $CHAIN_ID"; exit 1 ;;
esac
OUT_FILE="${OUT_FILE:-../app/src/deployment.$SLUG.json}"

FROM=$(cast wallet address --private-key "$PRIVATE_KEY")
START_BAL=$(cast balance "$FROM" --rpc-url "$RPC_URL")
START_BLOCK=$(cast block-number --rpc-url "$RPC_URL")
echo "deployer $FROM  balance $(cast from-wei "$START_BAL") BNB  chain $(cast chain-id --rpc-url "$RPC_URL")"

deploy() { # deploy <path:Contract> [constructor args...]
  local target="$1"; shift
  local out
  if [ "$#" -gt 0 ]; then
    out=$(forge create "$target" --rpc-url "$RPC_URL" --private-key "$PRIVATE_KEY" --broadcast --json --constructor-args "$@")
  else
    out=$(forge create "$target" --rpc-url "$RPC_URL" --private-key "$PRIVATE_KEY" --broadcast --json)
  fi
  echo "$out" | python -I -c "import sys,json; print(json.load(sys.stdin)['deployedTo'])"
}
send() { cast send "$@" --rpc-url "$RPC_URL" --private-key "$PRIVATE_KEY" >/dev/null; }

REGISTRY=$(deploy src/MetaRegistry.sol:MetaRegistry);              echo "MetaRegistry          $REGISTRY"
ANNOUNCER=$(deploy src/Announcer.sol:Announcer);                   echo "Announcer             $ANNOUNCER"
FACTORY=$(deploy src/StealthAccountFactory.sol:StealthAccountFactory); echo "StealthAccountFactory $FACTORY"
ROUTER=$(deploy src/SendRouter.sol:SendRouter "$ANNOUNCER");       echo "SendRouter            $ROUTER"

# Stand-in assets. No value, open faucet.
TOKENS_JSON=""
declare -A PLAIN WRAPPED
for pair in "tUSD:Test Dollar" "tAAPL:Test Apple" "tTSLA:Test Tesla" "tNVDA:Test Nvidia"; do
  sym="${pair%%:*}"; name="${pair#*:}"
  PLAIN[$sym]=$(deploy src/StockToken.sol:StockToken "$name" "$sym")
  WRAPPED[$sym]=$(deploy src/ConfidentialWrapper.sol:ConfidentialWrapper "${PLAIN[$sym]}" "Confidential $name" "c$sym")
  echo "$sym  plain ${PLAIN[$sym]}  confidential ${WRAPPED[$sym]}"
  TOKENS_JSON="$TOKENS_JSON{\"symbol\":\"$sym\",\"name\":\"$name\",\"token\":\"${PLAIN[$sym]}\",\"confidential\":\"${WRAPPED[$sym]}\"},"
done

# Agent budgets, paid in confidential test dollars.
ALLOWANCE=$(deploy src/AgentAllowance.sol:AgentAllowance "${WRAPPED[tUSD]}" "$ANNOUNCER"); echo "AgentAllowance        $ALLOWANCE"

# A test pool for the batch swap's single public trade: 200,000 tUSD against 1,000 tAAPL.
POOL=$(deploy test/MockAmm.sol:MockAmm "${PLAIN[tUSD]}" "${PLAIN[tAAPL]}"); echo "Test pool (tUSD/tAAPL) $POOL"
send "${PLAIN[tUSD]}" "mint(address,uint256)" "$POOL" 100000000000
send "${PLAIN[tUSD]}" "mint(address,uint256)" "$POOL" 100000000000
send "${PLAIN[tAAPL]}" "mint(address,uint256)" "$POOL" 1000000000
SWAP=$(deploy src/BatchSwap.sol:BatchSwap "$POOL" "[${WRAPPED[tUSD]},${WRAPPED[tAAPL]},${WRAPPED[tTSLA]},${WRAPPED[tNVDA]}]");                echo "BatchSwap             $SWAP"

END_BAL=$(cast balance "$FROM" --rpc-url "$RPC_URL")
CODE=$(python -I -c "import json; print(json.load(open('out/StealthAccount.sol/StealthAccount.json'))['bytecode']['object'])")
cat > "$OUT_FILE" <<JSON
{
  "network": "$NETWORK",
  "chainId": $(cast chain-id --rpc-url "$RPC_URL"),
  "startBlock": $START_BLOCK,
  "privateAmounts": true,
  "registry": "$REGISTRY",
  "announcer": "$ANNOUNCER",
  "factory": "$FACTORY",
  "router": "$ROUTER",
  "allowance": "$ALLOWANCE",
  "usd": "${PLAIN[tUSD]}",
  "privateUsd": "${WRAPPED[tUSD]}",
  "batchSwap": "$SWAP",
  "testPool": "$POOL",
  "tokens": [${TOKENS_JSON%,}],
  "accountCreationCode": "$CODE"
}
JSON
echo "spent $(cast from-wei $((START_BAL - END_BAL))) BNB  ->  $OUT_FILE"
