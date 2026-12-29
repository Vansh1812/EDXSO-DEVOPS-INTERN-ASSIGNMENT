# Security Incident Response Runbook — EDXSO DevSecOps Studio (Task 7)

Use this 6-step runbook when a security alert (`RepeatedAuthFailures`, `AbnormalAPIRequestVolume`) or suspected compromise occurs.

## 1. Triage
- **Check Alerts:** Open Prometheus (`http://localhost:9090/alerts`) and Grafana (`http://localhost:3001`) to confirm which alert fired (`RepeatedAuthFailures` or `AbnormalAPIRequestVolume`).
- **Classify Severity:**
  - `SEV-1` (Critical): Active data exfiltration, leaked secret/JWT signing key, or complete service outage.
  - `SEV-2` (High/Warning): Sustained `401/403` probing, scraping bursts, or repeated IDOR attempts.
- **Assign Roles:** Designate an Incident Commander (IC) and a Technical Lead.

## 2. Contain
- **Block / Throttle Offending Traffic:**
  - Tighten `limit_req` in [infra/nginx/default.conf](file:///home/vansh/edxso-devsecops-studio/infra/nginx/default.conf) or add IP `deny` rules and reload `edge` (`docker compose restart edge`).
- **Revoke Compromised Credentials:**
  - Rotate `JWT_SECRET` in `.env` and restart `api` (`docker compose up -d api`) to invalidate all active JWTs immediately.
  - Rotate `POSTGRES_PASSWORD` / `GRAFANA_ADMIN_PASSWORD` if DB or dashboard exposure is suspected.
- **Isolate Services:** Stop non-essential containers or remove host port bindings if active exploitation is occurring.

## 3. Preserve Evidence
- **Capture Logs Before Restarting Containers:**
  ```bash
  docker compose logs --since 1h api worker edge > /tmp/incident-logs-$(date +%Y%m%d-%H%M%S).log
  ```
- **Record DB Audit State (Read-Only):**
  ```bash
  docker compose exec postgres psql -U studio -d video_studio -c "SELECT id, user_id, status, created_at FROM jobs ORDER BY created_at DESC LIMIT 50;"
  docker compose exec postgres psql -U studio -d video_studio -c "SELECT id, user_id, job_id, type, amount, created_at FROM credit_ledger ORDER BY created_at DESC LIMIT 50;"
  ```
- **Snapshot Prometheus / Grafana Metrics:** Export alert states and request rate graphs before metrics age out.

## 4. Remediate
- Patch the root cause (e.g., fix missing RBAC/validation, add CI gate in `.github/workflows/ci-security.yml`, apply `db/rls_policies.sql`).
- Re-run security verification:
  - `python3 security/scrape_test.py` (confirm `429` enforcement)
  - `npm audit --audit-level=high` in `api/` and `worker/`
- Update [security/findings-register.md](file:///home/vansh/edxso-devsecops-studio/security/findings-register.md) with the finding and remediation evidence.

## 5. Recover
- Deploy the patched build using the standard procedure in [docs/deployment-runbook.md](file:///home/vansh/edxso-devsecops-studio/docs/deployment-runbook.md).
- Verify `/health` returns `200 OK`, `worker_up == 1`, and `RepeatedAuthFailures` / `AbnormalAPIRequestVolume` return to `INACTIVE` in Prometheus.
- Run an end-to-end synthetic check (`POST /api/auth/login` -> `POST /api/generate` -> `GET /api/jobs/:id`).

## 6. Communicate
- **Internal Update:** Notify engineering and support leads with impact scope, containment status, and ETA.
- **Customer Notification (if PII/credits affected):** Communicate transparently with affected users and execute idempotent credit reconciliation if needed (see [docs/postmortem.md](file:///home/vansh/edxso-devsecops-studio/docs/postmortem.md)).
- **Post-Incident Review:** Publish a blameless postmortem within 48 hours with prioritized (`P0`–`P2`) corrective actions.
