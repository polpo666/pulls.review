# Team deployment

The team SPA uses GitHub App sign-in and restricts access to the private repositories configured on the server. The API runs the upstream AI analysis with server-managed models. The browser sends the selected PR, head and model to the team API and displays the original summary and file groups.

1. Configure the site origin and allowed repository names and numeric IDs in `server.mjs`. Mirror the repository names in `packages/app/src/team/repository.ts`.
2. Set the local and optional CLIProxy model service URLs in `ai-models.mjs`. The systemd unit names the credentials it loads from `/etc/pulls-review-team/`. Set the App callback to the site's `/auth/callback`.
3. Install the workspace dependencies and build the SPA with `pnpm -F @pulls.review/app run build:team`.
4. On Node.js 24, build the model runtime with `node deploy/team/build-native-ai.mjs . /path/to/release/native-ai-runtime.mjs`. Place `server.mjs` and `ai-models.mjs` next to the generated module.
5. Serve `packages/app/dist-team` using the included Nginx example. Set the site's TLS and root paths, and point the systemd service at the release directory.

Run backend tests with `node --test deploy/team/*.test.mjs`.

## LAN access

The default deployment uses GitHub OAuth. LAN mode grants everyone at the trusted network ingress read-only access to the configured repositories through the GitHub App.

1. Set the actual site, TLS paths, and trusted source ranges in `nginx.lan.conf`. Exclude hosts that can forward untrusted traffic. Use the LAN configuration in place of the OAuth/Nginx configuration for the site.
2. Generate a 32-byte random hex value. As root, save it in `/etc/pulls-review-team/lan-gateway-secret` and configure Nginx to send the same value using `proxy_set_header X-Pulls-Review-Access` in `/etc/nginx/pulls-review-team-lan-header.conf`. Restrict both files to root, and keep the team API bound to loopback.
3. Install `lan-access.service.conf` as a systemd drop-in for the team service. Test the Nginx configuration, restart the team service, and reload Nginx. Verify a login-free read from a trusted client and a denied request from outside the network allowlist.
