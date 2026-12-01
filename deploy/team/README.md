# Team deployment

The team SPA uses GitHub App sign-in and restricts access to the private repositories configured on the server. The API runs the upstream AI analysis with server-managed models. The browser sends the selected PR, head and model to the team API and displays the original summary and file groups.

1. Configure the site origin and allowed repository names and numeric IDs in `server.mjs`. Mirror the repository names in `packages/app/src/team/repository.ts`.
2. Set the local and optional CLIProxy model service URLs in `ai-models.mjs`. The systemd unit names the credentials it loads from `/etc/pulls-review-team/`. Set the App callback to the site's `/auth/callback`.
3. Install the workspace dependencies and build the SPA with `pnpm -F @pulls.review/app run build:team`.
4. On Node.js 24, build the model runtime with `node deploy/team/build-native-ai.mjs . /path/to/release/native-ai-runtime.mjs`. Place `server.mjs` and `ai-models.mjs` next to the generated module.
5. Serve `packages/app/dist-team` using the included Nginx example. Set the site's TLS and root paths, and point the systemd service at the release directory.

Run backend tests with `node --test deploy/team/*.test.mjs`.
