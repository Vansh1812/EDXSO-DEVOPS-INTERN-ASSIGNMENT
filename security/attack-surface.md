# Attack Surface Map — EDXSO DevSecOps Studio (Task 6)

## 1. Exposed Domains, Ports & Network Topology

| Service | Host Port | Container Port | Docker Network(s) | Exposure & Purpose |
| --- | --- | --- | --- | --- |
| **Edge NGINX (`edge`)** | `:8080` | `:80` | `edge` | Public entry point serving `frontend/` and proxying `/api/` and `/health` to `api:3000` with security headers & `limit_req` |
| **Express API (`api`)** | `:3000` | `:3000` | `edge`, `backend` | REST API + `/metrics` (bound to host in local Compose; should be internal-only in production) |
| **Frontend (`frontend`)** | *(none)* | `:80` | `edge` | Static Nginx container serving `frontend/index.html`; reachable only via `edge:8080` |
| **Prometheus (`prometheus`)** | `:9090` | `:9090` | `edge` | Metrics scraper & alert evaluator (local debug port; restrict to VPN/internal in production) |
| **Grafana (`grafana`)** | `:3001` | `:3000` | `edge` | Operational dashboards (authenticated via `GRAFANA_ADMIN_USER` / `GRAFANA_ADMIN_PASSWORD`) |
| **PostgreSQL (`postgres`)** | *(none)* | `:5432` | `backend` (`internal: true`) | Relational store (`users`, `jobs`, `credit_ledger`); isolated from `edge` |
| **Redis (`redis`)** | *(none)* | `:6379` | `backend` (`internal: true`) | BullMQ queue (`video-generation`) & `worker:heartbeat`; isolated from `edge` |
| **BullMQ Worker (`worker`)** | *(none)* | *(none)* | `backend` (`internal: true`) | Background job processor; no inbound listening ports |

---

## 2. API Routes & Auth Requirements

| Method & Route | Auth | Role(s) | Rate Limit (`edge:8080`) | Purpose & Key Controls |
| --- | --- | --- | --- | --- |
| `POST /api/auth/login` | Public | `user`, `admin` | `10r/s`, `burst=20` | Verifies `bcryptjs` hash, issues HMAC JWT (`JWT_EXPIRES_IN=1h`) |
| `POST /api/generate` | JWT (`Bearer`) | `user`, `admin` | `10r/s`, `burst=20` | Requires `Idempotency-Key` (<=128 chars) & `prompt` (<=1000 chars); atomic credit `RESERVE` (`FOR UPDATE`) |
| `GET /api/jobs/:id` | JWT (`Bearer`) | `user` (owner), `admin` | `10r/s`, `burst=20` | UUID validation; enforces `job.user_id === req.user.id \|\| req.user.role === 'admin'` (`403` otherwise) |
| `GET /api/jobs` | JWT (`Bearer`) | `user`, `admin` | `10r/s`, `burst=20` | Returns up to 20 recent jobs scoped to `req.user.id` |
| `GET /api/credits` | JWT (`Bearer`) | `user`, `admin` | `10r/s`, `burst=20` | Returns `available_credits`, `reserved_credits`, and last 20 `credit_ledger` entries for `req.user.id` |
| `GET /health` | Public | Any | *(exempt)* | Checks `SELECT 1` (Postgres) and `PING` (Redis); returns `200` or `503` |
| `GET /metrics` | Public on `:3000` | Prometheus | *(not proxied by `edge`)* | Exposes `prom-client` metrics (`http_requests_total`, `bullmq_queue_*`, `worker_up`, etc.) |

---

## 3. User Roles, Data Stores & Trust Boundaries

- **User Roles:**
  - `user`: Can authenticate, enqueue jobs (`POST /api/generate`), and read only their own jobs (`GET /api/jobs/:id`, `GET /api/jobs`) and credit ledger (`GET /api/credits`).
  - `admin`: Same API capabilities plus cross-user read access on `GET /api/jobs/:id`.
- **Data Stores & Integrations:**
  - **PostgreSQL 16:** Stores `users` (salted bcrypt hashes, credit balances), `jobs`, and `credit_ledger`.
  - **Redis 7:** Stores BullMQ `video-generation` queue payloads and `worker:heartbeat` TTL key.
  - **Observability:** Prometheus scrapes `api:3000/metrics` every 15s and evaluates `infra/prometheus/alert_rules.yml`.
- **Trust Boundaries:**
  1. **Internet/Client -> Edge NGINX (`:8080`):** Untrusted input; enforces security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`) and `limit_req` (`429`).
  2. **Edge Network -> Express API (`:3000`):** Validates JWT signature (`JWT_SECRET`), input lengths, UUIDs, and row ownership.
  3. **Edge Network -> Backend Network (`internal: true`):** Only `api` bridges `edge` and `backend`. `postgres`, `redis`, and `worker` are unreachable from `edge` or the host.

---

## 4. Client-Side Visibility (Frontend Bundles & Network Traffic)

- **Verified Frontend Inspection (`frontend/index.html`):**
  - Uses relative API paths (`/api/auth/login`, `/api/generate`, `/api/jobs`, `/api/credits`) — **zero hardcoded `localhost` URLs, zero embedded secrets, and zero proprietary model prompts**.
- **Public Configuration vs. True Secrets:**
  - **Visible to any user/automated agent (Public):** HTML/JS UI code, relative `/api/*` endpoint paths, public demo instructions, HTTP status codes, and the user's own JWT in `localStorage`/headers.
  - **Must remain server-side only (True Secrets):** `JWT_SECRET`, `POSTGRES_PASSWORD` / `DATABASE_URL`, `REDIS_URL`, `GRAFANA_ADMIN_PASSWORD`, and other users' prompts/jobs/PII.
