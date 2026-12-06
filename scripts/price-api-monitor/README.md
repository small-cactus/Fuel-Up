# Nearby-price outage monitor

Install on a signed-in Mac with Node and an authenticated Codex CLI using `npm run price-monitor:install`. The installer copies the worker into `~/Library/Application Support/FuelUpPriceAPIMonitor` and registers the login LaunchAgent `com.fuelup.price-api-monitor`. Run the installer again after updating the worker. The Mac must be awake, online and logged in to observe failures and reach Codex.

The LaunchAgent carries a local `AGENT_JOB_TAG` identifying its originating Codex chat. Reinstalls preserve that owner. When upgrading an older, untagged installation, set `FUELUP_MONITOR_ORIGIN_CHAT_ID` to the verified originating chat ID. The installer uses `unknown` if the origin is unavailable. Repair and delivery-test processes get their own purpose tags.

The resident worker makes one read roughly every 15 seconds against the actual nearby-price Edge Function, using the app’s region, 20-second timeout, public key and a fixed two-mile Clearwater search. Healthy empty results are valid. Timeouts, HTTP errors and unusable responses count as failures. A successful read or a long gap between samples breaks an unconfirmed streak. No requests go directly to price providers.

After consecutive failed observations span more than 60 seconds, the worker saves the incident locally and immediately starts a Codex CLI repair session in the Fuel Up checkout. The session checks other locations and distinguishes local network trouble from a production fault before making a repair. Probing continues during diagnosis. A healthy observation rearms the alert. Delivery failures retry with backoff up to 15 minutes and trigger a Mac notification on the third failure.

Inspect `state.json` in the installation directory for the latest observation (Unix milliseconds), pending incidents and last delivery. Each incident has a private session log and final report. Use `launchctl print "gui/$(id -u)/com.fuelup.price-api-monitor"` to check the resident process. To uninstall, boot out that label and remove its plist from `~/Library/LaunchAgents`. The support directory holds the incident history.
