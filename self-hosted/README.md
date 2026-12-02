# Self-hosted Gmail backend

This is the Gmail backend for the self-hosted Bonobo Senate dev backend (`https://dev-site.bonobo-senate.com`). It runs the same Convex code as the cloud backend, in Docker on this PC. The cloud Gmail backend (`kindhearted-mallard-511`) is not touched.

| What | Value |
| --- | --- |
| Backend ports (this PC only) | `127.0.0.1:3230` (API), `127.0.0.1:3231` (HTTP actions) |
| Public hosts (Cloudflare tunnel `bonobo-gmail-dev`) | `https://dev-gmail-api.bonobo-senate.com`, `https://dev-gmail-site.bonobo-senate.com` |
| Docker volume | `bonobo-gmail-convex-data` |
| Secrets file | `.env.self-hosted.local` in the repo root (ignored by git) |

The page finds this backend through `src/hosts.json`, by the host it runs in. One published plugin version serves both hosts.

## Start and stop

Run from the repo root:

```powershell
docker compose -f self-hosted/docker-compose.yml --env-file .env.self-hosted.local up -d
docker compose -f self-hosted/docker-compose.yml --env-file .env.self-hosted.local down
```

`down` keeps the data volume. Check the hosts with `curl https://dev-gmail-api.bonobo-senate.com/version`.

## Deploy the Convex code

```powershell
vp env exec pnpm exec convex deploy --env-file .env.self-hosted.local -y
```

Use `deploy`, not `dev --once`. `convex dev` rewrites `.env.local` with the self-hosted URLs and drops `CONVEX_DEPLOYMENT`, so the next plain command no longer targets the cloud backend.

## Environment

Set with `convex env set --env-file .env.self-hosted.local`. The values live in `.env.self-hosted.local`:

- `PRESS_HTTP_URL`: `https://dev-site.bonobo-senate.com`.
- `PRESS_GMAIL_SERVICE_SECRET`: the exchange secret of the `gmail` service registration on the self-hosted Bonobo Senate backend. Rotating the registration shows a new secret once; set it here again at once.
- `GMAIL_PLUGIN_ENCRYPTION_KEY`: its own key, not the cloud one.
- `GMAIL_OAUTH_CLIENT_ID`, `GMAIL_OAUTH_CLIENT_SECRET`, `GMAIL_MAX_CONNECTED_ACCOUNTS`, `GMAIL_BACKFILL_MAX_DAYS`: the same values as the cloud backend. The OAuth client lists `https://dev-gmail-site.bonobo-senate.com/oauth/google/callback` as a second redirect URI.
- No `GMAIL_PUSH_TOPIC` or `GMAIL_PUSH_TOKEN`. The cloud topic pushes to the cloud backend, so this backend would get nothing and the cloud backend would get mail events of local accounts. Sync polls instead.

After the self-hosted Bonobo Senate data is replaced with a fresh cloud export, its service registrations hold the cloud secret hashes. The re-sync script in the Bonobo Senate repo (`packages/app/convex-self-hosted/`) rotates the registration, sets the new secret here, and empties this backend.

