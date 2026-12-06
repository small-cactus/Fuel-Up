# Local job identity

| Job | Process name | Launchd label / launcher | Schedule |
| --- | --- | --- | --- |
| Argent tools | `fuelup-argent-tool-server` | Argent shared daemon | On demand |
| Argent MCP | `fuelup-argent-mcp` | `.mcp.json` → `scripts/argent/fuelup-argent.py` | Editor managed |
| Gas-price repair | `fuelup-gas-price-repair` | `com.fuelup.repair` | Every 300 seconds |
| Price-alert delivery | `fuelup-price-alert-delivery` | `com.fuelup.price-alerts` | Every 600 seconds |

Each launcher sets `AGENT_JOB_TAG` before starting the main process. The private
local registry is `~/.config/fuelup/background-jobs.json`, keyed by purpose:
`argent-tool-server`, `argent-mcp`, `argent-cli`, `gas-price-repair`, and
`price-alert-delivery`. Values have the form
`v1:<app>:<originating-chat-id>:fuelup:<purpose>`. Recover the original owner from
installation records when retrofitting; never substitute the current chat for
an unknown origin. An absent registry entry uses `unknown` for app and chat.
Keep this registry owner-readable, outside Git, and out of requests and telemetry.

The repair and price-alert installers persist their tags in the launchd plist's
`EnvironmentVariables`. Updating an installed tag requires reloading that job
when idle; preserve its interval and all other configuration. Do not rerun the
full installers merely to rename or retag jobs: they also handle credentials.

Use `python3 scripts/argent/fuelup-argent.py …` for local Argent commands. The
existing dependency patch hook applies process names and a separate server tag
at both Argent daemon launch sites, including direct CLI use. It is idempotent
and rejects unexpected entry-point changes. No tag contains a credential.

Verify names with `ps`, Argent health with the launcher's `server status`, and
worker health with `launchctl print` plus the private worker logs. Idle workers
should have last exit code zero and their original run interval. Report only the
`AGENT_JOB_TAG` value when inspecting environment metadata, never the full
environment.
