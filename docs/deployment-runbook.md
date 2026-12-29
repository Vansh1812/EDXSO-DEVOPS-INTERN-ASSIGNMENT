# Deployment & Rollback Runbook

## 1. Prerequisites

- **Docker Engine** (24.0+) and **Docker Compose v2** (`docker compose version`)
- **Git**
- Available host ports:
  - `8080` — Edge NGINX reverse proxy (Frontend + `/api/` + `/health`)
  - `3000` — API direct access (optional / internal dev)
  - `9090` — Prometheus UI & alert evaluation
  - `3001` — Grafana dashboards

## 2. Environment Configuration

Copy `.env.example` to `.env` and replace all placeholder values before deploying:

```bash
cp .env.example .env
```

| Variable | Description | Example / Notes |
| --- | --- | --- |
| `POSTGRES_USER` | PostgreSQL username | `studio` |
| `POSTGRES_PASSWORD` | PostgreSQL password | Strong random string |
| `POSTGRES_DB` | Database name | `video_studio` |
| `DATABASE_URL` | Full Postgres connection URI | Must match user/password/db |
| `REDIS_URL` | Redis connection URI | `redis://redis:6379` |
| `JWT_SECRET` | HMAC secret for signing JWTs | Minimum 32 random chars (`openssl rand -hex 32`) |
| `JWT_EXPIRES_IN` | Token lifetime | `1h` |
| `SIMULATED_SLEEP_MS` | Worker processing delay (ms) | Empty for 30s–90s random; `3000` for fast test |
| `IMAGE_TAG` | Tag used for `api`, `worker`, `frontend` images | `latest` or release tag / git SHA |
| `GRAFANA_ADMIN_USER` | Grafana admin username | `admin` |
| `GRAFANA_ADMIN_PASSWORD` | Grafana admin password | Strong random string |

> **Security note:** `.env` is gitignored. Never commit real secrets or `.env` to version control.

## 3. First-Time Setup

1. Clone the repository and enter the project directory:
   ```bash
   git clone https://github.com/Vansh1812/EDXSO-DEVOPS-INTERN-ASSIGNMENT.git
   cd EDXSO-DEVOPS-INTERN-ASSIGNMENT
   ```
2. Create and populate `.env`:
   ```bash
   cp .env.example .env
   ```
3. Build and start the full stack:
   ```bash
   docker compose up -d --build
   ```
4. Verify all services are healthy:
   ```bash
   docker compose ps
   curl -fsS http://localhost:8080/health
   ```

## 4. Standard Deployment Steps

When deploying a new release (tagged by git commit SHA or version):

1. Fetch latest code and check out the target release:
   ```bash
   git fetch --all --tags
   git checkout <RELEASE_TAG_OR_COMMIT>
   ```
2. Set `IMAGE_TAG=<RELEASE_TAG_OR_COMMIT>` in `.env` (or pass inline) and build/deploy:
   ```bash
   IMAGE_TAG=<RELEASE_TAG_OR_COMMIT> docker compose build
   IMAGE_TAG=<RELEASE_TAG_OR_COMMIT> docker compose up -d --remove-orphans
   ```
3. Post-deploy verification:
   - Check `curl -fsS http://localhost:8080/health` returns `{"status":"ok","postgres":"up","redis":"up"}`.
   - Check `curl -fsS http://localhost:3000/metrics | head -n 20` returns Prometheus metrics.
   - Open Prometheus (`http://localhost:9090/targets`) and confirm `api` target is `UP`.
   - Open Grafana (`http://localhost:3001`) and verify the **EDXSO Studio** dashboard is receiving data.

## 5. Rollback Steps

If a deployment introduces a regression (e.g., `IncidentDetector_NoSuccessfulGenerate` or `HighJobFailureRate` fires):

### Option A: Redeploy a previously built image tag
```bash
IMAGE_TAG=<PREVIOUS_KNOWN_GOOD_TAG> docker compose up -d --no-build api worker frontend
```

### Option B: Roll back via Git commit and rebuild
1. Identify the last known-good commit:
   ```bash
   git log --oneline -n 10
   ```
2. Check out the previous commit and rebuild the application services (leaving `postgres` and `redis` data volumes untouched):
   ```bash
   git checkout <PREVIOUS_COMMIT_SHA>
   docker compose up -d --build api worker frontend edge
   ```
3. Verify recovery:
   ```bash
   curl -fsS http://localhost:8080/health
   docker compose ps
   ```
   Confirm in Grafana (`http://localhost:3001`) that error rates drop and `worker_up` is `1`.
