# AI Video Generation Studio

Minimal AI Video Generation Studio with an asynchronous BullMQ job queue, PostgreSQL transactional credit ledger (zero double-charging), structured `pino` JSON logging (`request_id` + `job_id`), and a 60-second stuck-job reconciliation loop.

## Architecture & Folder Structure

- `api/` — Express API (`pg`, `bullmq`, `ioredis`, `jsonwebtoken`, `bcryptjs`, `pino`, `prom-client`)
- `worker/` — Standalone BullMQ worker (`pg`, `bullmq`, `ioredis`, `pino`) with exponential backoff retries (max 3 attempts), Redis heartbeat, and 60s stuck-job reconciliation
- `db/init.sql` — PostgreSQL schema (`users`, `jobs`, `credit_ledger`) and synthetic test seed users
- `frontend/` — Single-page HTML/JS UI served via Nginx
- `infra/nginx/default.conf` — Edge NGINX reverse proxy with security headers and `/api/` rate limiting (`limit_req_zone`)
- `infra/prometheus/` — Prometheus scrape config (`prometheus.yml`) and alert rules (`alert_rules.yml`)
- `infra/grafana/provisioning/` — Provisioned Prometheus datasource and `EDXSO Studio Operational Dashboard`
- `docs/deployment-runbook.md` — Deployment & rollback runbook
- `docker-compose.yml` — Orchestrates `postgres`, `redis`, `api`, `worker`, `frontend`, `edge`, `prometheus`, and `grafana` across isolated `edge` and `backend` networks
- `.env.example` — Environment variable placeholders

## Synthetic Seeded Users

| Email | Password | Role | Starting Credits |
| --- | --- | --- | --- |
| `userA@example.com` | `UserAPass123!` | `user` | 50 |
| `userB@example.com` | `UserBPass123!` | `user` | 50 |
| `admin@example.com` | `AdminPass123!` | `admin` | 100 |

## Setup

1. Copy the example environment file:
   ```bash
   cp .env.example .env
   ```
   *(Optional)* For fast local testing, set `SIMULATED_SLEEP_MS=2000` in `.env` (defaults to random 30000ms–90000ms).

2. Start all services:
   ```bash
   docker compose up --build -d
   ```

3. Verify health and open the UI / monitoring tools:
   - Edge Frontend UI: `http://localhost:8080`
   - API Health: `curl -s http://localhost:8080/health`
   - Prometheus: `http://localhost:9090` (Alerts: `http://localhost:9090/alerts`)
   - Grafana: `http://localhost:3001` (Default placeholder login from `.env.example`: `admin` / `changeme_grafana_password`, configurable via `GRAFANA_ADMIN_USER` and `GRAFANA_ADMIN_PASSWORD` in `.env`)

   For full deployment and rollback procedures, see [docs/deployment-runbook.md](docs/deployment-runbook.md).

## Triggering Alerts for Verification

### Trigger `WorkerDown`
```bash
docker compose stop worker
```
Wait ~60 seconds, then check `http://localhost:9090/alerts` (and the **Worker Health** panel in Grafana). Restore with:
```bash
docker compose start worker
```

### Trigger `HighJobFailureRate`
With `SIMULATED_SLEEP_MS=1000` in `.env`, submit 3 `FAIL_TEST` jobs within 2 minutes:
```bash
for i in 1 2 3; do
  curl -s -X POST http://localhost:8080/api/generate \
    -H "Authorization: Bearer $TOKEN_A" \
    -H "Idempotency-Key: alert-fail-$i" \
    -H "Content-Type: application/json" \
    -d '{"prompt":"FAIL_TEST trigger alert"}'
done
```
Once the 3 jobs exhaust their retries, `jobs_failed_total` increases by 3 and `HighJobFailureRate` fires in Prometheus (`http://localhost:9090/alerts`).

## Verification Tests (`curl`)

### 0. Login as `userA` and `userB`

```bash
TOKEN_A=$(curl -s -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"userA@example.com","password":"UserAPass123!"}' | jq -r .token)

TOKEN_B=$(curl -s -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"userB@example.com","password":"UserBPass123!"}' | jq -r .token)
```

*(If `jq` is not installed, copy the `token` string from the JSON response.)*

### (a) Happy Path

```bash
# 1. Enqueue a job (reserves 10 credits)
JOB_RESP=$(curl -s -X POST http://localhost:3000/api/generate \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Idempotency-Key: happy-path-001" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"A cinematic drone shot over misty mountains"}')
echo "$JOB_RESP"

JOB_ID=$(echo "$JOB_RESP" | jq -r .job_id)

# 2. Poll job status until completed
curl -s http://localhost:3000/api/jobs/$JOB_ID \
  -H "Authorization: Bearer $TOKEN_A"

# 3. Check credits & ledger (40 available, 0 reserved after completion, RESERVE + COMMIT entries)
curl -s http://localhost:3000/api/credits \
  -H "Authorization: Bearer $TOKEN_A"
```

### (b) Duplicate `Idempotency-Key` (No Double Charge)

```bash
# Send the exact same Idempotency-Key twice for userA
curl -s -X POST http://localhost:3000/api/generate \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Idempotency-Key: happy-path-001" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"A cinematic drone shot over misty mountains"}'

# Returns the same job_id without reserving another 10 credits.
curl -s http://localhost:3000/api/credits \
  -H "Authorization: Bearer $TOKEN_A"
```

### (c) `FAIL_TEST` Prompt (Retries + Credit Refund)

```bash
# 1. Submit a job containing FAIL_TEST
FAIL_JOB=$(curl -s -X POST http://localhost:3000/api/generate \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Idempotency-Key: fail-test-001" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"FAIL_TEST trigger retry and refund"}')
echo "$FAIL_JOB"

FAIL_JOB_ID=$(echo "$FAIL_JOB" | jq -r .job_id)

# 2. Wait for 3 attempts with exponential backoff, then check job status (status: "failed", attempts: 3)
curl -s http://localhost:3000/api/jobs/$FAIL_JOB_ID \
  -H "Authorization: Bearer $TOKEN_A"

# 3. Verify 10 credits were released back to available_credits (RELEASE entry in ledger)
curl -s http://localhost:3000/api/credits \
  -H "Authorization: Bearer $TOKEN_A"
```

### (d) Cross-User Access (403 Forbidden)

```bash
# userB attempts to read userA's job -> returns HTTP 403
curl -i -s http://localhost:3000/api/jobs/$JOB_ID \
  -H "Authorization: Bearer $TOKEN_B"
```
