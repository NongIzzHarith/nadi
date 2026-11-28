#!/bin/bash
# Keeps the Nadi server and its Cloudflare tunnel alive; restarts either if it exits.
cd "$(dirname "$0")"
export NADI_MCP_KEY=$(cat .mcp_key)
( while true; do node server.mjs >> server.log 2>&1; echo "server exited, restarting" >> server.log; sleep 1; done ) &
while true; do cloudflared tunnel --no-autoupdate --url http://localhost:8787 > tunnel.log 2>&1; sleep 2; done
