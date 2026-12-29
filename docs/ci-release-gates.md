# CI/CD Security Release Gates (Task 7)

This document defines what **blocks** a release versus what emits a **warning** in [.github/workflows/ci-security.yml](file:///home/vansh/edxso-devsecops-studio/.github/workflows/ci-security.yml).

| Check | Tool / Step | **BLOCK (Fails CI)** | **WARN (Non-Blocking)** | Rationale |
| --- | --- | --- | --- | --- |
| **Frontend `localhost` Gate** | `grep -rn "http://localhost:8000" frontend/` | Any match found in `frontend/` | *(none)* | Prevents Task 5 production outage caused by hardcoded local API URLs. |
| **Secret Scanning** | Gitleaks (`gitleaks/gitleaks-action@v2`) | Any secret, API key, or private key detected in commit/history | *(none)* | Prevents credential leaks into Git history or container builds. |
| **Node.js Dependency Audit** | `npm audit` (`api/` and `worker/`) | `High` or `Critical` severity vulnerabilities (`--audit-level=high`) | `Low` or `Moderate` vulnerabilities (`--audit-level=moderate` warning) | Blocks exploitable high/critical supply-chain CVEs while avoiding noise from low-risk dev advisories. |
| **Container Image Scan** | Trivy (`aquasecurity/trivy-action@v0.36.0`) on `api` & `worker` images | `CRITICAL` CVEs (`exit-code: "1"`, `severity: CRITICAL`) | `HIGH` CVEs (`exit-code: "0"`, `severity: HIGH`) | Blocks critical OS/runtime CVEs from shipping while surfacing high CVEs for scheduled patching. |
