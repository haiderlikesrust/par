# Deploy Parry on Dokploy (zero-downtime updates)

Parry is three processes, built from one [`Dockerfile`](../Dockerfile) with three build stages. Each runs in Dokploy as its own **Application**, which makes it a Docker Swarm service:

| Dokploy application | Build stage | What it is | Domain | Port | Volume |
|---|---|---|---|---|---|
| `web` | `web` | The Next.js site: landing, terminal, Shield, Queue, Docs | `useparry.trade` | 3000 | `parry-web-static` |
| `api` | `api` | The keeper's read-only API. Holds no key | `api.useparry.trade` | 8787 | `parry-data` |
| `keeper` | `keeper` | The worker that watches holders and sends rescues and refunds. Holds the payout key, opens no port | none | none | `parry-data` |

All three live in the Dokploy project `parry` (Dokploy shows them as `parry-web-…`, `parry-api-…` and `parry-keeper-…`). The keeper and the API share one SQLite file on the `parry-data` volume. There is no separate database service.

This is the setup that is running now. The steps below are how it was built, for when it has to be rebuilt or copied.

## Why Applications and not a Compose service

A Dokploy **Docker Compose** service stops the old container and only then starts the new one, so every deploy is a gap. A Dokploy **Application** is a Swarm service, and Swarm can start the new version first and stop the old one only once the new one is healthy. The settings below turn that on.

### What happens on an update

1. **Build.** Dokploy builds the new image on the server while the old version keeps running. If the build fails, nothing changes.
2. **Start.** The new container starts next to the old one.
   - *Website and API:* both versions answer requests for a moment.
   - *Keeper:* only one keeper may own the database, so the new one waits as a **standby**. Its health check counts that as healthy.
3. **Hand-over.** Swarm stops the old container. The old keeper releases the database as it shuts down, and the standby takes over within a second. Rescues and refunds are safe across this: every transfer is written to the database before it is sent, and the new keeper resumes anything in flight.
4. **Open pages keep working.** Their scripts stay downloadable from the shared static volume. On their next click they load the new version, because every build has its own deployment id.
5. **Rollback.** If the new version is not healthy within a minute, Swarm puts the previous one back.

## Before you start

Point DNS at the server (three `A` records to the VPS's IP): `useparry.trade`, `www.useparry.trade` and `api.useparry.trade`.

## Set up

Create the three applications in one Dokploy project. Do the keeper first: it creates the database the API reads.

**Where the code comes from.** The repository is public, so each application uses the **Git** provider with the URL `https://github.com/haiderlikesrust/par.git` and branch `main`. That needs no access to be granted. To use the **GitHub** provider instead (which deploys on every push without a webhook), first give Dokploy's GitHub app access to the `par` repository in GitHub's settings.

### 1. `keeper`

- **Create Service → Application**, name `keeper`.
- **General → Provider:** the **Git** tab, repository URL and branch as above.
- **Build Type:** Dockerfile. **Docker File** `Dockerfile`, **Docker Context Path** `.`, **Docker Build Stage** `keeper`.
- **Environment:** paste [`deploy/dokploy.keeper.env.example`](../deploy/dokploy.keeper.env.example). For the first deploy leave `KEEPER_MODE=demo`: a public preview with sample data, labelled "Demo data", that needs no keys.
- **Advanced → Volumes:** add a **Volume Mount**, volume name `parry-data`, mount path `/app/apps/keeper/data`.
- **Domains:** none.
- Apply the zero-downtime settings below with the **keeper** health check, then **Deploy**.
- The log should end with `keeper running`.

### 2. `api`

- **Create Service → Application**, name `api`, same repository and branch.
- **Build Type:** Dockerfile, **Docker Build Stage** `api`.
- **Environment:** paste [`deploy/dokploy.api.env.example`](../deploy/dokploy.api.env.example). `KEEPER_MODE` and `NETWORK` must match the keeper's. **Never put `PAYOUT_PRIVATE_KEY` here.**
- **Advanced → Volumes:** the same **Volume Mount**: volume name `parry-data`, mount path `/app/apps/keeper/data`.
- **Domains:** `api.useparry.trade`, path `/`, container port **8787**, HTTPS with Let's Encrypt.
- Apply the zero-downtime settings with the **API** health check, then **Deploy**.
- Check `https://api.useparry.trade/v1/health`. It should show `"ok": true`.

### 3. `web`

- **Create Service → Application**, name `web`, same repository and branch.
- **Build Type:** Dockerfile, **Docker Build Stage** `web`.
- **Environment:** nothing. The site's settings are public and are baked in when it is built; the defaults in the `Dockerfile` already point at `useparry.trade` and `api.useparry.trade`. To change one, add it under **Build-time Arguments** (for example `NEXT_PUBLIC_HL_NETWORK=testnet`).
- **Advanced → Volumes:** a **Volume Mount**, volume name `parry-web-static`, mount path `/app/apps/web/.next/static`.
- **Domains:** `useparry.trade`, path `/`, container port **3000**, HTTPS with Let's Encrypt. Add `www.useparry.trade` the same way, then a "www to non-www" redirect under **Advanced → Redirects**.
- Apply the zero-downtime settings with the **website** health check, then **Deploy**.
- Check `https://useparry.trade/api/health`. It should show `"ok": true`.

### Zero-downtime settings (all three)

In **Advanced → Cluster Settings**:

- **Replicas:** `1`. A second keeper would only sit in standby, and one website and one API are plenty.
- **Swarm Settings → Update Config** and **Rollback Config.** Newer Dokploy versions show these as a form, older ones as JSON. The values are the same:

  | Field | Update Config | Rollback Config |
  |---|---|---|
  | Parallelism | `1` | `1` |
  | Delay | `0` | `0` |
  | Failure Action | Rollback | Pause |
  | Monitor | `60000000000` | `60000000000` |
  | Max Failure Ratio | `0` | `0` |
  | Order | **Start First** | **Start First** |

  ```json
  { "Parallelism": 1, "Delay": 0, "FailureAction": "rollback", "Monitor": 60000000000, "MaxFailureRatio": 0, "Order": "start-first" }
  ```
  ```json
  { "Parallelism": 1, "Delay": 0, "FailureAction": "pause", "Monitor": 60000000000, "MaxFailureRatio": 0, "Order": "start-first" }
  ```
- **Swarm Settings → Health Check:** optional. Each image already carries its own health check, and Swarm uses it. These are the same checks, if you want them visible in Dokploy too.

  Website:
  ```json
  { "Test": ["CMD", "node", "-e", "fetch('http://127.0.0.1:3000/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"], "Interval": 5000000000, "Timeout": 3000000000, "StartPeriod": 60000000000, "Retries": 3 }
  ```
  API:
  ```json
  { "Test": ["CMD", "node", "-e", "fetch('http://127.0.0.1:8787/v1/health').then(r => process.exit(r.status === 200 || r.status === 503 ? 0 : 1), () => process.exit(1))"], "Interval": 5000000000, "Timeout": 3000000000, "StartPeriod": 30000000000, "Retries": 3 }
  ```
  Keeper:
  ```json
  { "Test": ["CMD", "node", "-e", "const s = require('fs').statSync('/tmp/parry-keeper.health'); process.exit(Date.now() - s.mtimeMs < 20000 ? 0 : 1)"], "Interval": 5000000000, "Timeout": 3000000000, "StartPeriod": 30000000000, "Retries": 3 }
  ```

Durations in these fields are in nanoseconds (5000000000 is 5 seconds).

### Autodeploy (optional)

With the **Git** provider a push does not deploy by itself. Either:

- add each application's **Webhook URL** (on its **Deployments** tab) as a webhook in the GitHub repository, for push events; or
- switch the three applications to the **GitHub** provider, after giving Dokploy's GitHub app access to the repository.

Until then, deploy by pressing **Deploy** on each application.

## Check an update yourself

Leave this running while you click **Deploy** on `parry-web` or `parry-api`. It should print only `200`:

```bash
while true; do curl -s -o /dev/null -w '%{http_code} %{time_total}s\n' https://useparry.trade/api/health; sleep 0.5; done
```

For the keeper, watch the new container's log. It shows `standby: another keeper holds this database; waiting for it to hand over`, then `active: took over from the previous keeper`.

## Go live

The first deploy is the demo. To run with real money, follow the launch checklist in the [README](../README.md), then in Dokploy:

**Before the token exists.** You can leave the demo behind as soon as the wallets are ready. Set `KEEPER_MODE=live` (or `dry-run`) and everything else in **both** `parry-keeper` and `parry-api`, leave `TOKEN_ADDRESS` empty, and redeploy both. The site then shows no sample data, only real figures, with a banner saying `$PARRY` has not launched yet. The keeper log says `token not launched yet`. On launch day, set `TOKEN_ADDRESS` in both and redeploy: nothing else changes.

1. In **both** `parry-keeper` and `parry-api`, set `KEEPER_MODE=dry-run`, `TOKEN_ADDRESS` and `PAYOUT_ADDRESS`, and redeploy. The pool details and the site's Buy link follow from the token address. Let it watch for a day or two. Each mode keeps its own database file, so the demo's sample data never mixes with real data.
2. Add `PAYOUT_PRIVATE_KEY` to `parry-keeper` **only**. It is a runtime variable; never put it in Build-time Arguments.
3. Set `KEEPER_MODE=live` in both and redeploy.

**To stop every transfer at once**, open either container's terminal in Dokploy and run `touch /app/apps/keeper/data/KILL`. It takes effect within seconds and survives updates. `rm /app/apps/keeper/data/KILL` resumes.

To use your own tier numbers, add a **File Mount** in both `parry-keeper` and `parry-api` with the rules as JSON, and set `PARRY_CONFIG` to its path.

## Rules that keep updates seamless

- **Database changes must be additive.** Add tables and columns; do not rename or drop them in the same release as the code that stops using them. After a rollback, the previous version runs against the new schema.
- **Keeper and API on one server.** They share a file on a local volume, so this setup is for a single-node Swarm, which is what Dokploy gives you by default.
- **One keeper.** A second replica cannot help; it would only wait in standby.
- **Back up the `parry-data` volume.** It is the only state: the pool ledger, the refund queue and every transfer sent. Dokploy's volume backups can copy it to S3.
- **Never point anything else at `parry-data` or `parry-web-static`.**

## Local check of the images

With Docker running:

```sh
docker build --target web -t parry-web .
docker build --target api -t parry-api .
docker build --target keeper -t parry-keeper .

docker volume create parry-data
docker run -d --name parry-keeper -v parry-data:/app/apps/keeper/data -e KEEPER_MODE=demo parry-keeper
docker run -d --name parry-api -p 8787:8787 -v parry-data:/app/apps/keeper/data -e KEEPER_MODE=demo -e CORS_ORIGINS=http://localhost:3000 parry-api
docker run -d --name parry-web -p 3000:3000 parry-web
```

The website in that last image talks to `api.useparry.trade`. To point it at the local API, build it with `--build-arg NEXT_PUBLIC_KEEPER_URL=http://localhost:8787`.

Reference: [Dokploy zero downtime](https://docs.dokploy.com/docs/core/applications/zero-downtime), [Dokploy advanced settings](https://docs.dokploy.com/docs/core/applications/advanced).
