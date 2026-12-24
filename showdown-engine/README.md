# SimonCingus Showdown Engine & Team Vault

Direct Pokémon Showdown WebSocket daemon, permanent Team Vault (10 validated squads, 54/54 unique `[Gen 9 Champions] National Dex` Pokémon), mobile-first Live Calcdex (`@smogon/calc` Gen 9 Champions Stat Points), Battles & Coaching tracker, and **Local Calc-AI** zero-LLM-usage battle pilot.

## Quick Start (in any fresh session)

```bash
cd showdown-engine
npm install
SHOWDOWN_USER=SimonCingus SHOWDOWN_PASS=<password> node daemon.mjs
```

Or create a local gitignored `credentials.json`:
```json
{
  "username": "SimonCingus",
  "password": "<password>",
  "allowedOpponent": "hopintherobot"
}
```

## Pilot Modes
- **`local-ai` (default — zero LLM usage):** Automatically plays every turn locally in ~30ms using `@smogon/calc` damage calcs, speed tiers, hazards, Mega Evolution, and switching heuristics.
- **`manual` (Gem / `flash` subagent):** Toggle in the Team Vault web UI (`⚡ Local Calc-AI` / `🧠 Gem Pilot`) or run `node cli.mjs set-pilot manual`. Use `--compact` on `cli.mjs act`, `wait`, or `state` for minimal token output.
