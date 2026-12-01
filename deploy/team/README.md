# Team deployment

The team web build uses GitHub App sign-in and limits access to the private repositories configured on the server. This branch also includes the custom Local Review panel and its server-side review engine.

1. Configure the site origin and allowed repository names and numeric IDs in `server.mjs`. Mirror the repository names in `packages/app/src/team/repository.ts`.
2. Set the local and optional CLIProxy model service URLs in `review-engine.mjs`. Keep model and GitHub credentials on the server. The systemd unit names the files it loads from `/etc/pulls-review-team/`.
3. Build the SPA with `pnpm -F @pulls.review/app run build:team`. Serve `packages/app/dist-team` behind the Nginx example, with `server.mjs` listening on loopback. Configure your TLS paths and GitHub App callback accordingly.

Run the backend tests with `node --test deploy/team/*.test.mjs`.
