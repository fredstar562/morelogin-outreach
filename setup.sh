#!/bin/bash
# One-time setup: checks Node, installs the one dependency, creates .env, checks MoreLogin.
set -e
cd "$(dirname "$0")"
v=$(node -v 2>/dev/null | sed 's/v//; s/\..*//')
if [ -z "$v" ] || [ "$v" -lt 22 ]; then echo "Install Node 22.5 or newer first: https://nodejs.org"; exit 1; fi
[ -e node_modules/playwright-core ] || npm install --no-audit --no-fund
[ -f .env ] || { cp .env.example .env; echo "created .env (add your ANTHROPIC_API_KEY and, optionally, Google + Slack keys)"; }
if node --no-warnings src/cli.js profiles >/dev/null 2>&1; then echo "MoreLogin: OK"; else echo "MoreLogin: not reachable. Open the MoreLogin app and log in, then run: npm run profiles"; fi
echo "Done. Open this folder in Claude Code and type /outreach"
