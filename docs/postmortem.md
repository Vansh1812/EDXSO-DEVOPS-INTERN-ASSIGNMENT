# Blameless Incident Postmortem: Production Frontend Misconfiguration (`localhost:8000/api`)

| Field | Details |
| --- | --- |
| **Incident ID** | `INC-2026-FRI-001` |
| **Date** | Friday (Reference Scenario) |
| **Duration** | **4 hours 5 minutes** (`10:05 IST` – `14:10 IST`) |
| **Severity** | **SEV-1 (Critical)** — 100% of video generation attempts failed for all users |
| **Status** | Mitigated via manual rollback; credit reconciliation & preventive controls documented below |
| **Author** | Platform & DevSecOps Engineering |

---

## 1. Executive Summary

On Friday morning at `10:05 IST`, a new version of the frontend application was deployed manually to production. The deployed frontend bundle contained a hardcoded local development API base URL (`http://localhost:8000/api`) instead of the production relative path (`/api`). As a result, every user click on **Generate Video** failed in the browser, while user sign-ups continued to function and **312 video generation attempts failed** with user credits still deducted/unreconciled.

Because the misrouted requests went to the end-user's own `localhost:8000` rather than our production edge NGINX and Express API, server-side HTTP 5xx alerts did not fire. The engineering team remained unaware of the outage for **2 hours and 20 minutes** until the first customer complaint arrived via WhatsApp at `12:40 IST`. A developer identified the `http://localhost:8000/api` misconfiguration at `13:30 IST`, and the previous working frontend version was manually restored at `14:10 IST`—ending a **4-hour 5-minute** customer-facing outage.

---

## 2. Customer & Business Impact

- **Outage Duration:** `10:05 IST` to `14:10 IST` (**4 hours, 5 minutes**).
- **Failed Generations:** **312** video generation attempts failed during the incident window.
- **Financial / Credit Impact:** Credits were deducted for affected attempts and were **not automatically refunded** at the time of rollback (`14:10 IST`), requiring an idempotent SQL reconciliation against `jobs` and `credit_ledger`.
- **Sign-Up / Onboarding Impact:** New users continued signing up (`10:20 IST` onward), only to hit immediate failures on their first core product action ("Generate Video").
- **Trust & Support Impact:** Customers experienced silent or confusing client-side failures with deducted credits, eroding trust and forcing support/engineering to triage reactive WhatsApp complaints instead of catching the regression via telemetry.

---

## 3. Timeline (All Times in IST)

| Time (IST) | Event |
| --- | --- |
| **10:05** | New frontend version is built and deployed manually to production on a Friday morning without an automated CI/CD gate or post-deploy smoke test. |
| **10:20** | Monitoring/logs show user sign-ups continue normally, but every **Generate Video** click fails; affected users still have credits deducted. No automated alert fires. |
| **12:40** | **First external signal (2h 20m after impact):** A customer reports via WhatsApp that video generation is failing and credits are missing. |
| **12:55** | Support escalates the WhatsApp report to engineering; on-call begins inspecting API and worker logs, which show no incoming `/api/generate` errors. |
| **13:30** | Developer reproduces the issue in a browser DevTools network trace and discovers the production frontend bundle is calling `http://localhost:8000/api`. |
| **13:45** | Team locates the previous known-good frontend build/commit and prepares a manual rollback. |
| **14:10** | Old frontend version is restored manually. Video generation traffic recovers immediately. Post-incident count confirms **312 failed generations** with credits not yet refunded. |

---

## 4. Root Cause & Contributing Factors

In keeping with a **blameless postmortem**, we treat human actions as symptoms of missing guardrails, not the root cause.

### Root Cause
The production frontend bundle was built and deployed with a local development API URL (`http://localhost:8000/api`) instead of the production reverse-proxy path (`/api`).

### Contributing Factors
1. **No Build-Time Environment Validation:** Nothing in the frontend build pipeline failed when `localhost` or `127.0.0.1` appeared in a production bundle.
2. **Manual Friday Deployment Process:** Deploying manually bypassed repeatable CI/CD artifact promotion, peer review of the exact deployed artifact, and automated pre-release checks.
3. **Lack of Automated Post-Deploy Smoke / Canary Tests:** There was no synthetic check executing a real browser/API journey (login -> `POST /api/generate` -> poll `/api/jobs/:id`) immediately after deployment.
4. **Telemetry Blind Spot (Client vs. Server):** Requests to `http://localhost:8000/api` never reached our NGINX edge proxy (`infra/nginx/default.conf`) or Express API (`api/src/index.js`), so server-side HTTP 5xx counters remained near zero.
5. **No Zero-Throughput Anomaly Alerting:** While sign-ups continued, `POST /api/generate` traffic dropped to zero without triggering an alert.
6. **Unreconciled Credit Deductions:** Credits deducted during the failed flow were not automatically released when client-side or downstream failures occurred, leaving 312 jobs/deductions needing manual SQL reconciliation.

---

## 5. Detection Gap Analysis (Why It Took 2h 20m to Notice)

Waiting **2 hours and 20 minutes** (`10:20 IST` to `12:40 IST`) for a customer WhatsApp message exposed three observability gaps:

1. **Server-Side Bias in Alerting:** Traditional `status_code=~"5.."` alerts only measure requests that *reach* the backend. When a frontend bug breaks routing before the network call leaves the user's machine (`localhost:8000`), backend 5xx rates stay at `0%`.
2. **Missing Business-Flow Heartbeat (`NoSuccessfulGenerate`):** Sign-ups (`POST /api/auth/...`) were still arriving, masking the outage in aggregate traffic graphs. We lacked an alert correlating **active site/POST traffic** with **zero successful `POST /api/generate` responses**.
3. **No Real-User Monitoring (RUM) or Synthetic Browser Checks:** Client-side `TypeError: Failed to fetch` / `ERR_CONNECTION_REFUSED` errors in user browsers were not captured by any frontend error tracker, and no synthetic Playwright/curl canary ran post-deploy.

---

## 6. SQL Reconciliation & Idempotent Credit Refund Plan

Our PostgreSQL schema (`db/init.sql`) tracks state across three tables:
- `users (id, email, available_credits, reserved_credits, ...)`
- `jobs (id, user_id, idempotency_key, status, prompt, error_message, attempts, created_at, updated_at)`
- `credit_ledger (id, user_id, job_id, type, amount, created_at)` where `type IN ('RESERVE', 'COMMIT', 'RELEASE')`

To identify all affected users from the Friday incident window (`10:05 IST`–`14:10 IST`, i.e., `04:35 UTC`–`08:40 UTC`) and refund credits **idempotently** (preventing double-refunds if the script is run more than once):

### Step 1: Dry-Run Audit — Identify Affected Users & Unrefunded Jobs

```sql
-- Inspect jobs created during the incident window that have a RESERVE
-- entry but no corresponding RELEASE entry in credit_ledger.
SELECT
    j.id            AS job_id,
    j.user_id,
    u.email,
    j.status,
    j.created_at,
    cl_res.amount   AS reserved_amount,
    u.available_credits,
    u.reserved_credits
FROM jobs j
JOIN users u
  ON u.id = j.user_id
JOIN credit_ledger cl_res
  ON cl_res.job_id = j.id
 AND cl_res.type = 'RESERVE'
WHERE j.created_at >= '2026-01-02 04:35:00+00'  -- 10:05 IST (adjust date to incident date)
  AND j.created_at <= '2026-01-02 08:40:00+00'  -- 14:10 IST
  AND j.status IN ('queued', 'processing', 'failed')
  AND NOT EXISTS (
      SELECT 1
      FROM credit_ledger cl_rel
      WHERE cl_rel.job_id = j.id
        AND cl_rel.type = 'RELEASE'
  )
ORDER BY j.created_at ASC;
```

### Step 2: Idempotent Transactional Refund

This `DO` block locks each eligible job (`FOR UPDATE`), verifies **again** that no `RELEASE` ledger entry exists for that `job_id`, marks non-terminal jobs as `failed`, adjusts `users.reserved_credits` / `users.available_credits`, and inserts a `RELEASE` audit row in `credit_ledger`. Re-running it is a safe no-op.

```sql
BEGIN;

DO $$
DECLARE
    rec RECORD;
    v_refunded_count INTEGER := 0;
BEGIN
    FOR rec IN
        SELECT
            j.id        AS job_id,
            j.user_id   AS user_id,
            j.status    AS job_status,
            cl.amount   AS refund_amount
        FROM jobs j
        JOIN credit_ledger cl
          ON cl.job_id = j.id
         AND cl.type = 'RESERVE'
        WHERE j.created_at >= '2026-01-02 04:35:00+00'  -- 10:05 IST (adjust date)
          AND j.created_at <= '2026-01-02 08:40:00+00'  -- 14:10 IST
          AND j.status IN ('queued', 'processing', 'failed')
          AND NOT EXISTS (
              SELECT 1
              FROM credit_ledger rel
              WHERE rel.job_id = j.id
                AND rel.type = 'RELEASE'
          )
        FOR UPDATE OF j
    LOOP
        -- 1. Mark job failed if still queued/processing
        IF rec.job_status IN ('queued', 'processing') THEN
            UPDATE jobs
            SET status = 'failed',
                error_message = 'Refunded: INC-2026-FRI-001 frontend misconfiguration',
                updated_at = NOW()
            WHERE id = rec.job_id;
        END IF;

        -- 2. Move credits from reserved_credits (if still reserved) back to available_credits
        UPDATE users
        SET available_credits = available_credits + rec.refund_amount,
            reserved_credits  = GREATEST(reserved_credits - rec.refund_amount, 0)
        WHERE id = rec.user_id;

        -- 3. Record idempotent RELEASE entry in credit_ledger
        INSERT INTO credit_ledger (user_id, job_id, type, amount)
        VALUES (rec.user_id, rec.job_id, 'RELEASE', rec.refund_amount);

        v_refunded_count := v_refunded_count + 1;
    END LOOP;

    RAISE NOTICE 'Idempotent refund complete. Jobs refunded: %', v_refunded_count;
END $$;

COMMIT;
```

### Step 3: Post-Reconciliation Verification

```sql
-- Verify zero double-refunds (every job has at most 1 RELEASE)
SELECT job_id, COUNT(*) AS release_count
FROM credit_ledger
WHERE type = 'RELEASE'
GROUP BY job_id
HAVING COUNT(*) > 1;

-- Verify ledger balance matches users.reserved_credits
SELECT
    u.id,
    u.email,
    u.reserved_credits,
    COALESCE(SUM(CASE WHEN cl.type = 'RESERVE' THEN cl.amount ELSE 0 END), 0)
      - COALESCE(SUM(CASE WHEN cl.type IN ('COMMIT', 'RELEASE') THEN cl.amount ELSE 0 END), 0)
      AS ledger_net_reserved
FROM users u
LEFT JOIN credit_ledger cl ON cl.user_id = u.id
GROUP BY u.id, u.email, u.reserved_credits
HAVING u.reserved_credits <> (
    COALESCE(SUM(CASE WHEN cl.type = 'RESERVE' THEN cl.amount ELSE 0 END), 0)
      - COALESCE(SUM(CASE WHEN cl.type IN ('COMMIT', 'RELEASE') THEN cl.amount ELSE 0 END), 0)
);
```

---

## 7. Corrective Actions (Action Items)

| ID | Priority | Action Item | Owner Role | Target Timeline |
| --- | --- | --- | --- | --- |
| **CA-1** | **P0** | **CI Build-Time `localhost` Gate:** Add a CI check on the built `frontend/` bundle that fails the build if `localhost:` or `127.0.0.1` is present in production assets (`grep -rnE "localhost:|127\.0\.0\.1" frontend/dist` or `frontend/index.html`). | Frontend / DevSecOps Engineer | Within 48 hours |
| **CA-2** | **P0** | **Prometheus `IncidentDetector_NoSuccessfulGenerate` Alert (<5 min):** Alert when `rate(http_requests_total{route="/api/generate",status_code=~"2.."}[2m]) == 0` while `rate(http_requests_total{method="POST"}[2m]) > 0` for `1m` (fires in **~3 minutes**), routed to PagerDuty/Slack/WhatsApp on-call. *(Implemented in `infra/prometheus/alert_rules.yml`.)* | SRE / Platform Engineer | Completed / Immediate |
| **CA-3** | **P1** | **Automated Post-Deploy Canary / Smoke Test:** Run an automated smoke test after every deploy (via `curl` or headless browser) that logs in as a synthetic user, calls `POST /api/generate`, and verifies `202` + job completion before marking the deploy healthy. | DevSecOps / QA Engineer | Within 1 week |
| **CA-4** | **P1** | **Deployment & Rollback Policy:** Prohibit unreviewed manual Friday production deployments; require tagged immutable images (`IMAGE_TAG=<git-sha>`) and automated rollback per `docs/deployment-runbook.md` if canary or `IncidentDetector_NoSuccessfulGenerate` triggers within 10 minutes of deploy. | Engineering Lead / SRE | Within 1 week |
| **CA-5** | **P2** | **Frontend Error Telemetry (RUM) & Startup Config Check:** Capture unhandled `fetch()` network errors in production and add a `/health` pre-flight check on page load so misconfigured API base URLs surface immediately in monitoring. | Frontend Engineer | Within 2 weeks |
| **CA-6** | **P2** | **Automated Ledger Reconciliation Audit:** Schedule a daily read-only SQL check verifying `users.reserved_credits` matches `credit_ledger` net open reserves, alerting if any discrepancy or un-released failed job is detected. | Backend / Data Engineer | Within 2 weeks |

---

## 8. Prevention & Shortening Controls Summary

- **Would have prevented the incident:** CI `localhost` bundle check (**CA-1**), immutable CI/CD deployments replacing manual Friday deploys (**CA-4**), and automated post-deploy smoke tests (**CA-3**).
- **Would have shortened detection from 2h 20m to <5 minutes:** `IncidentDetector_NoSuccessfulGenerate` (**CA-2**) firing in ~3 minutes when `POST` traffic (e.g., sign-ups) continues while successful `/api/generate` drops to zero, paired with frontend RUM network error alerting (**CA-5**).
