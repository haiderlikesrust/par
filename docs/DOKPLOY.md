# Deploy Mayday on Dokploy (zero-downtime updates)

Mayday is three processes, built from one [`Dockerfile`](../Dockerfile) with three build stages. Each runs in Dokploy as its own **Application**, which makes it a Docker Swarm service:

| Dokploy application | Build stage | What it is | Domain | Port | Volume |
|---|---|---|---|---|---|
| `web` | `web` | The Next.js site: landing, terminal, Radar, Rescue, Queue, Docs | `mayday.fast` | 3000 | `mayday-web-static` |
| `api` | `api` | The keeper's read-only API. Holds no key | `api.mayday.fast` | 8787 | `mayday-data` |
| `keeper` | `keeper` | The worker that watches holders, sends rescues and refunds, and collects fees. Holds the two wallet keys, opens no port | none | none | `mayday-data` |

Put all three in a Dokploy project of their own, `mayday`. The keeper and the API share one SQLite file on the `mayday-data` volume. There is no separate database service.

> **Parry is a separate deployment.** The older product runs from the `main` branch in the Dokploy project `parry`, with its own volumes (`parry-data`, `parry-web-static`) and its own domain. Nothing in this guide touches it. Do not point a Mayday application at a Parry volume: the keeper refuses a database from the old system, and the two must never share one.

## Why Applications and not a Compose service

A Dokploy **Docker Compose** service stops the old container and only then starts the new one, so every deploy is a gap. A Dokploy **Application** is a Swarm service, and Swarm can start the new version first and stop the old one only once the new one is healthy. The settings below turn that on.

### What happens on an update

1. **Build.** Dokploy builds the new image on the server while the old version keeps running. If the build fails, nothing changes.
2. **Start.** The new container starts next to the old one.
   - *Website and API:* both versions answer requests for a moment.
   - *Keeper:* only one keeper may own the database, so the new one waits as a **standby**. Its health check counts that as healthy.
3. **Hand-over.** Swarm stops the old container. The old keeper releases the database as it shuts down, and the standby takes over within a second. Rescues and refunds are safe across this: every payment is signed and written to the database before it is sent, and the new keeper follows anything in flight to its end without signing it again.
4. **Open pages keep working.** Their scripts stay downloadable from the shared static volume. On their next click they load the new version, because every build has its own deployment id.
5. **Rollback.** If the new version is not healthy within a minute, Swarm puts the previous one back.

## Before you start

Point DNS at the server (three `A` records to the VPS's IP): `mayday.fast`, `www.mayday.fast` and `api.mayday.fast`.

## Set up

Create the three applications in one Dokploy project. Do the keeper first: it creates the database the API reads.

**Where the code comes from.** Each application uses the **Git** provider with the repository URL and the branch `mayday`. For a public repository that needs no access to be granted. To use the **GitHub** provider instead (which deploys on every push without a webhook), first give Dokploy's GitHub app access to the repository in GitHub's settings.

### 1. `keeper`

- **Create Service → Application**, name `keeper`.
- **General → Provider:** the **Git** tab, repository URL and branch as above.
- **Build Type:** Dockerfile. **Docker File** `Dockerfile`, **Docker Context Path** `.`, **Docker Build Stage** `keeper`.
- **Environment:** paste [`deploy/dokploy.keeper.env.example`](../deploy/dokploy.keeper.env.example). For the first deploy leave `KEEPER_MODE=demo`: a public preview with sample data, labelled "Demo data", that needs no keys and no network.
- **Advanced → Volumes:** add a **Volume Mount**, volume name `mayday-data`, mount path `/app/apps/keeper/data`.
- **Domains:** none.
- Apply the zero-downtime settings below with the **keeper** health check, then **Deploy**.
- The log should end with `keeper running`.

### 2. `api`

- **Create Service → Application**, name `api`, same repository and branch.
- **Build Type:** Dockerfile, **Docker Build Stage** `api`.
- **Environment:** paste [`deploy/dokploy.api.env.example`](../deploy/dokploy.api.env.example). `KEEPER_MODE`, `NETWORK` and `BROKER_ID` must match the keeper's. **Never put a private key here.**
- **Advanced → Volumes:** the same **Volume Mount**: volume name `mayday-data`, mount path `/app/apps/keeper/data`.
- **Domains:** `api.mayday.fast`, path `/`, container port **8787**, HTTPS with Let's Encrypt.
- Apply the zero-downtime settings with the **API** health check, then **Deploy**.
- Check `https://api.mayday.fast/v1/health`. It should show `"ok": true`.

### 3. `web`

- **Create Service → Application**, name `web`, same repository and branch.
- **Build Type:** Dockerfile, **Docker Build Stage** `web`.
- **Environment:** nothing. The site's settings are public and are baked in when it is built, so they go under **Build-time Arguments**:

  | Argument | Value |
  |---|---|
  | `NEXT_PUBLIC_VENUE_NETWORK` | `testnet` (the default) or `mainnet`. A build with nothing set can never point the terminal at real money |
  | `NEXT_PUBLIC_BROKER_ID` | Your id at Orderly. Empty on the test network means Orderly's own `demo` id. Must be the same as the keeper's `BROKER_ID`, or the keeper watches accounts the site never opens |
  | `NEXT_PUBLIC_SOLANA_RPC` | The Solana RPC the browser uses. Empty means the public one, which is slow and rate limited. A browser can read this address, so use one that is safe to publish (locked to your domain) |
  | `NEXT_PUBLIC_KEEPER_URL` | Defaults to `https://api.mayday.fast` |
  | `NEXT_PUBLIC_SITE_URL` | Defaults to `https://mayday.fast` |
  | `NEXT_PUBLIC_COLLECTOR_ADDRESS` | The dev (collector) wallet's public address. The launch page, `/admin/launch`, opens only for this wallet. Empty on mainnet means the page stays shut. On mainnet the page also needs `NEXT_PUBLIC_SOLANA_RPC`: the public RPC refuses browsers |

- **Advanced → Volumes:** a **Volume Mount**, volume name `mayday-web-static`, mount path `/app/apps/web/.next/static`.
- **Domains:** `mayday.fast`, path `/`, container port **3000**, HTTPS with Let's Encrypt. Add `www.mayday.fast` the same way, then a "www to non-www" redirect under **Advanced → Redirects**.
- Apply the zero-downtime settings with the **website** health check, then **Deploy**.
- Check `https://mayday.fast/api/health`. It should show `"ok": true`.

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
  { "Test": ["CMD", "node", "-e", "const s = require('fs').statSync('/tmp/keeper.health'); process.exit(Date.now() - s.mtimeMs < 20000 ? 0 : 1)"], "Interval": 5000000000, "Timeout": 3000000000, "StartPeriod": 30000000000, "Retries": 3 }
  ```

Durations in these fields are in nanoseconds (5000000000 is 5 seconds).

### Autodeploy (optional)

With the **Git** provider a push does not deploy by itself. Either:

- add each application's **Webhook URL** (on its **Deployments** tab) as a webhook in the GitHub repository, for push events; or
- switch the three applications to the **GitHub** provider, after giving Dokploy's GitHub app access to the repository.

Until then, deploy by pressing **Deploy** on each application.

## Check an update yourself

Leave this running while you click **Deploy** on `web` or `api`. It should print only `200`:

```bash
while true; do curl -s -o /dev/null -w '%{http_code} %{time_total}s\n' https://mayday.fast/api/health; sleep 0.5; done
```

For the keeper, watch the new container's log. It shows `standby: another keeper holds this database; waiting for it to hand over`, then `active: took over from the previous keeper`.

## Go live

The first deploy is the demo. To run with real money, follow the launch checklist in [`docs/LAUNCH.md`](LAUNCH.md). In Dokploy it comes down to this:

**Before the token exists.** You can leave the demo behind as soon as the wallets and the Orderly broker id are ready. Set `KEEPER_MODE=dry-run` and everything else in **both** `keeper` and `api`, leave `TOKEN_ADDRESS` empty, and redeploy both. The site then shows no sample data, only real figures, with a banner saying the token has not launched yet. Set `COLLECTOR_ADDRESS` (the dev wallet's public address) in `keeper` too. On launch day you then change nothing in Dokploy: after launching from `/admin/launch`, press **Save to the keeper** on that page and sign the message. The keeper saves the token and its curve in `launch-mainnet.json` on the `mayday-data` volume and starts using them by itself; the API reads the same file. Setting `TOKEN_ADDRESS` and `CURVE_ADDRESS` by hand and redeploying still works, and wins over the saved file.

1. In **both** `keeper` and `api`, set `KEEPER_MODE=dry-run`, `NETWORK`, `BROKER_ID` and `PAYOUT_ADDRESS` (and `TOKEN_ADDRESS`, unless the launch page saved it for you), and redeploy. In `keeper` also set `SOLANA_RPC_URL` to a Solana RPC of your own. Let it watch for a day or two. Each mode keeps its own database file, so the demo's sample data never mixes with real data.
2. Add the private keys to `keeper` **only**, as runtime variables. Never put one in Build-time Arguments, and never in `api`:
   - `PAYOUT_PRIVATE_KEY`, the key of the wallet that holds the pools' USDC;
   - `COLLECTOR_PRIVATE_KEY`, the key of the wallet that claims and swaps the fees, if the fee collector is on. It is a different wallet from the payout wallet, on purpose.
3. Set `KEEPER_MODE=live` in both and redeploy.

Both wallets need a little SOL for transaction fees, and the keeper says in its log when either runs low.

**To stop every payment at once**, open either container's terminal in Dokploy and run `touch /app/apps/keeper/data/KILL`. It takes effect within seconds and survives updates. `rm /app/apps/keeper/data/KILL` resumes.

To use your own tier numbers, add a **File Mount** in both `keeper` and `api` with the rules as JSON, and set `RULES_CONFIG` to its path.

## Rules that keep updates seamless

- **Database changes must be additive.** Add tables and columns; do not rename or drop them in the same release as the code that stops using them. After a rollback, the previous version runs against the new schema.
- **Keeper and API on one server.** They share a file on a local volume, so this setup is for a single-node Swarm, which is what Dokploy gives you by default.
- **One keeper.** A second replica cannot help; it would only wait in standby.
- **Back up the `mayday-data` volume.** It is the only state: the pool ledger, the refund queue and every payment sent. Dokploy's volume backups can copy it to S3.
- **Never point anything else at `mayday-data` or `mayday-web-static`.**

## Local check of the images

With Docker running:

```sh
docker build --target web -t mayday-web .
docker build --target api -t mayday-api .
docker build --target keeper -t mayday-keeper .

docker volume create mayday-data
docker run -d --name mayday-keeper -v mayday-data:/app/apps/keeper/data -e KEEPER_MODE=demo mayday-keeper
docker run -d --name mayday-api -p 8787:8787 -v mayday-data:/app/apps/keeper/data -e KEEPER_MODE=demo -e CORS_ORIGINS=http://localhost:3000 mayday-api
docker run -d --name mayday-web -p 3000:3000 mayday-web
```

The website in that last image talks to `api.mayday.fast`. To point it at the local API, build it with `--build-arg NEXT_PUBLIC_KEEPER_URL=http://localhost:8787`.

Reference: [Dokploy zero downtime](https://docs.dokploy.com/docs/core/applications/zero-downtime), [Dokploy advanced settings](https://docs.dokploy.com/docs/core/applications/advanced).
