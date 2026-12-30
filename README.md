# AI Video Generation Studio

Minimal AI Video Generation Studio with an asynchronous BullMQ job queue, PostgreSQL transactional credit ledger (zero double-charging), structured `pino` JSON logging (`request_id` + `job_id`), and a 60-second stuck-job reconciliation loop.

# Demo Video
https://drive.google.com/file/d/1JevrZbwuX0_CAv6GK8WLpysrTvxCh5AU/view?usp=sharing

## Architecture & Folder Structure

### System Architecture
![System Architecture](docs/architecture.svg)

### Security Architecture
![Security Architecture](docs/security-architecture.svg)

- `api/` — Express API (`pg`, `bullmq`, `ioredis`, `jsonwebtoken`, `bcryptjs`, `pino`, `prom-client`)
- `worker/` — Standalone BullMQ worker (`pg`, `bullmq`, `ioredis`, `pino`) with exponential backoff retries (max 3 attempts), Redis heartbeat, and 60s stuck-job reconciliation
- `db/init.sql` — PostgreSQL schema (`users`, `jobs`, `credit_ledger`) and synthetic test seed users
- `frontend/` — Single-page HTML/JS UI served via Nginx
- `infra/nginx/default.conf` — Edge NGINX reverse proxy with security headers and `/api/` rate limiting (`limit_req_zone`)
- `infra/prometheus/` — Prometheus scrape config (`prometheus.yml`) and alert rules (`alert_rules.yml`)
- `infra/grafana/provisioning/` — Provisioned Prometheus datasource and `EDXSO Studio Operational Dashboard`
- `docs/deployment-runbook.md` — Deployment & rollback runbook
- `docs/postmortem.md` — Blameless incident postmortem for the Friday `localhost:8000/api` outage & SQL credit refund plan
- `loadtest/` — k6 load test script (`k6_generate.js`) and before/after performance report (`load-test-report.md`)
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

## Load Testing (`k6` — Task 4)

- **Test script:** [loadtest/k6_generate.js](loadtest/k6_generate.js) (50 concurrent virtual users against the Docker Compose stack, running via `grafana/k6`).
- **Raw summary exports:** [loadtest/results-before.json](loadtest/results-before.json) and [loadtest/results-after.json](loadtest/results-after.json).
- **Load test report:** [loadtest/load-test-report.md](loadtest/load-test-report.md).

> **Worker Drain Tip:** Before running local load tests, set `SIMULATED_SLEEP_MS=1000` in `.env` and restart the stack (`docker compose up -d`) so the BullMQ worker drains the queue cleanly instead of sleeping 30–90 seconds per job.
>
> **Credits Tip:** Seeded synthetic users start with 200 total credits (20 jobs at 10 credits each). For sustained 50-VU runs without `402 Insufficient credits`, top up synthetic user credits in Postgres:
> ```bash
> docker compose exec postgres psql -U studio -d video_studio -c "UPDATE users SET available_credits = 100000 WHERE email IN ('userA@example.com','userB@example.com','admin@example.com');"
> ```

### Commands Used (`grafana/k6`)

**Baseline ("Before"):**
```bash
docker run --rm --network host \
  --user "$(id -u):$(id -g)" \
  -v "$(pwd)/loadtest:/loadtest" \
  grafana/k6 run --summary-export=/loadtest/results-before.json /loadtest/k6_generate.js
```

**After Credit Top-Up / Re-run ("After"):**
```bash
docker run --rm --network host \
  --user "$(id -u):$(id -g)" \
  -v "$(pwd)/loadtest:/loadtest" \
  grafana/k6 run --summary-export=/loadtest/results-after.json /loadtest/k6_generate.js
```

### Measured Summary (`results-before.json` vs `results-after.json`)

| Metric | Before (`results-before.json`) | After (`results-after.json`) |
| --- | --- | --- |
| **Throughput (`http_reqs`)** | `241.23 req/s` (`7,354` total) | `242.36 req/s` (`7,379` total) |
| **p95 Response Time (`http_req_duration`)** | `9.90 ms` | `11.33 ms` (`182.84 ms` for `2xx` responses) |
| **Job Creation p95 (`generate_job_latency_ms`)** | `9.79 ms` | `11.14 ms` |
| **Successful `202` Jobs (`generate_success_202`)** | `0` (`320` returned `402` — credits exhausted) | `320` (`10.51 /s`) |
| **NGINX `429` Rate-Limited (`generate_rate_limit_429`)** | `7,031` (`230.63 /s`, `95.65%` of generate calls) | `7,056` (`231.75 /s`, `95.66%` of generate calls) |

## Incident Postmortem (Task 5)

See [docs/postmortem.md](docs/postmortem.md) for the blameless Friday incident postmortem (`localhost:8000/api` misconfiguration, 4h 5m outage `10:05`–`14:10 IST`, 312 failed generations), detection gap analysis, idempotent SQL credit reconciliation plan (`jobs` + `credit_ledger`), and 6 prioritized corrective actions (`CA-1`–`CA-6`).

## Application Security & IP Protection (Task 6)

- **Attack Surface Map:** [security/attack-surface.md](security/attack-surface.md)
- **Findings Register:** [security/findings-register.md](security/findings-register.md)
- **PostgreSQL RLS & Least-Privilege Role:** [db/rls_policies.sql](db/rls_policies.sql)
- **Controlled Scraping / Rate-Limit Test (Python stdlib):**
  ```bash
  python3 security/scrape_test.py
  ```

## DevSecOps CI/CD & Security Alerts (Task 7)

- **CI Security Workflow:** [.github/workflows/ci-security.yml](.github/workflows/ci-security.yml) (frontend `localhost:8000` check, Gitleaks, `npm audit`, Trivy image scan)
- **CI Release Gates (Block vs. Warn):** [docs/ci-release-gates.md](docs/ci-release-gates.md)
- **Security Alerts:** `RepeatedAuthFailures` and `AbnormalAPIRequestVolume` in [infra/prometheus/alert_rules.yml](infra/prometheus/alert_rules.yml)
- **Incident Response Runbook (6-Step):** [docs/incident-response-runbook.md](docs/incident-response-runbook.md)

- ## Closing Question: Assessing & Mitigating Unauthorized / AI Browser Agent Access
> *"If an AI browser agent or an unauthorized user interacts with a web application, how would you determine what they can see, what they can access, what they can extract and what controls would reduce that risk?"*

1. **What they can see (Surface & Client Exposure):**
   Inspect the frontend bundle (`frontend/`), browser DevTools (Network, Application/LocalStorage, Console), and unauthenticated routes. Anything shipped to the browser—static HTML/JS, public API paths, client-side config, and DOM text—must be treated as **public**. True secrets (API keys, DB credentials, signing secrets, internal URLs) must never appear in client code or bundles.

2. **What they can access (Authentication & Authorization):**
   Test every API endpoint across three states: unauthenticated, authenticated as a standard user (`userA`), and cross-user (`userA` attempting to access `userB`'s job IDs or ledger entries). Map which routes return `401`/`403` versus `200`, and verify enforcement at both the API layer (RBAC/JWT checks) and database layer (PostgreSQL Row-Level Security).

3. **What they can extract (Data Harvesting & Rate):**
   Run controlled, authorized burst tests against your own demo endpoints (e.g., `security/scrape_test.py`) to observe pagination limits, error verbosity, and response volume. Check whether automated requests trigger edge rate limits (`429 Too Many Requests`) or leak internal stack traces, PII, or proprietary metadata.

4. **Controls that reduce the risk (Defense-in-Depth):**
   - **Edge layer:** NGINX `limit_req` rate limiting (`429`), strict security headers, and hiding internal services (`/metrics`, Redis, Postgres) from public networks.
   - **Application layer:** Server-side JWT validation, strict object-level authorization (`403 Forbidden` on cross-user access), `Idempotency-Key` enforcement, minimal error responses, and structured audit logs (`pino` with `X-Request-Id`).
   - **Data layer:** Least-privilege database roles and PostgreSQL RLS policies on `jobs` and `credit_ledger`.
   - **CI/CD & Observability:** Automated Gitleaks secret scanning, Trivy dependency/image scans, a build check blocking hardcoded `localhost` URLs in frontend bundles, and Prometheus alerts (`RepeatedAuthFailures`, `AbnormalAPIRequestVolume`) to detect abuse quickly.
