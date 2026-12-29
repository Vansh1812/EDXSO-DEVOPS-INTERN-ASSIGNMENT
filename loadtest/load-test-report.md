# Load Test Report — EDXSO DevSecOps Studio (Task 4)

## 1. Test Environment

| Component | Configuration |
| --- | --- |
| **Orchestration** | Docker Compose (`postgres:16-alpine`, `redis:7-alpine`, `api`, `worker`, `frontend`, `edge`, `prometheus`, `grafana`) |
| **Runner** | `grafana/k6` via Docker (`--network host`) |
| **Target Endpoint** | `POST http://localhost:8080/api/generate` (via NGINX edge reverse proxy) |
| **Load Profile** | `loadtest/k6_generate.js`: `50` concurrent VUs for `30s`, `0.2s` think time per iteration |
| **NGINX Rate Limit** | `limit_req_zone $binary_remote_addr zone=api_limit:10m rate=10r/s;` + `limit_req zone=api_limit burst=20 nodelay;` (`limit_req_status 429;`) |
| **Worker Concurrency** | BullMQ `concurrency: 5` in `worker/src/index.js` |
| **Worker Processing Time** | Override `SIMULATED_SLEEP_MS=1000` in `.env` so the BullMQ queue drains cleanly during local testing (default is random `30000ms–90000ms`) |

---

## 2. Baseline Run ("Before" — `results-before.json`)

**Command:**
```bash
docker run --rm --network host \
  --user "$(id -u):$(id -g)" \
  -v "$(pwd)/loadtest:/loadtest" \
  grafana/k6 run --summary-export=/loadtest/results-before.json /loadtest/k6_generate.js
```

| Metric | Source | Measured Value |
| --- | --- | --- |
| **Throughput (`http_reqs`)** | `results-before.json` (`metrics.http_reqs.rate`) | `241.23 req/s` (`7,354` total requests) |
| **p95 Response Time (`http_req_duration`)** | `results-before.json` (`metrics.http_req_duration.p(95)`) | `9.90 ms` (`max: 265.27 ms`) |
| **Job Creation p95 (`generate_job_latency_ms`)** | `results-before.json` (`metrics.generate_job_latency_ms.p(95)`) | `9.79 ms` (`avg: 2.73 ms`) |
| **Successful `202` Jobs (`generate_success_202`)** | `results-before.json` | `0` |
| **Insufficient Credits (`generate_insufficient_credits_402`)** | `results-before.json` (`metrics.generate_insufficient_credits_402.count`) | `320` (`4.35%` of generate calls) |
| **429 Rate-Limit Count (`generate_rate_limit_429`)** | `results-before.json` (`metrics.generate_rate_limit_429.count`) | `7,031` (`230.63 /s`, `95.65%` of generate calls) |
| **k6 `http_req_failed` Rate** | `results-before.json` (`metrics.http_req_failed.value`) | `99.96%` (`7,351` non-2xx out of `7,354`) |
| **Peak Queue Waiting Count (`bullmq_queue_waiting`)** | Prometheus / Grafana | `Not recorded in JSON export` |

### What Broke First
- **NGINX Edge Rate Limiter (`429`):** With 50 concurrent VUs from a single host IP, `infra/nginx/default.conf` (`rate=10r/s`, `burst=20 nodelay`) rejected `7,031` of `7,351` `POST /api/generate` requests (`95.65%`) at the edge with HTTP `429`.
- **Exhausted Seeded Credits (`402`):** The `320` requests that passed the NGINX rate limiter hit `402 Insufficient credits` because the seeded synthetic users had already spent their initial 200 credits.

---

## 3. Change Applied Between Runs

- **Credit Top-Up:** Synthetic test user credits (`userA@example.com`, `userB@example.com`, `admin@example.com`) were topped up in PostgreSQL so requests passing NGINX could enqueue jobs (`202 Accepted`) instead of returning `402`.
- **NGINX / Worker Config:** `infra/nginx/default.conf` (`rate=10r/s burst=20 nodelay`) and `worker/src/index.js` (`concurrency: 5`) remained unchanged during the `results-after.json` run.

---

## 4. Second Run ("After" — `results-after.json`)

**Command:**
```bash
docker run --rm --network host \
  --user "$(id -u):$(id -g)" \
  -v "$(pwd)/loadtest:/loadtest" \
  grafana/k6 run --summary-export=/loadtest/results-after.json /loadtest/k6_generate.js
```

| Metric | Before (`results-before.json`) | After (`results-after.json`) | Delta |
| --- | --- | --- | --- |
| **Throughput (`http_reqs`)** | `241.23 req/s` (`7,354`) | `242.36 req/s` (`7,379`) | `+1.13 req/s` |
| **p95 Response Time (`http_req_duration`)** | `9.90 ms` | `11.33 ms` (`182.84 ms` on `2xx`) | `+1.43 ms` |
| **Job Creation p95 (`generate_job_latency_ms`)** | `9.79 ms` | `11.14 ms` | `+1.35 ms` |
| **Successful `202` Jobs (`generate_success_202`)** | `0` | `320` (`10.51 /s`) | `+320` |
| **Insufficient Credits (`402`)** | `320` | `0` | `-320` |
| **429 Rate-Limit Responses** | `7,031` (`230.63 /s`) | `7,056` (`231.75 /s`) | `+25` |
| **k6 `http_req_failed` Rate** | `99.96%` (`7,351 / 7,354`) | `95.62%` (`7,056 / 7,379`) | `-4.34 pp` |

---

## 5. Conclusions & Next Steps
- **Summary of Findings:** Topping up synthetic user credits eliminated all `402` responses and produced `320` successful `202 Accepted` job creations (`10.51 /s`, matching the NGINX `10r/s` + `burst=20` ceiling over 30s, with `p95 = 182.84 ms` for `2xx` responses). The remaining `7,056` requests (`95.66%`) were still throttled by NGINX's single-IP `10r/s` rate limit.
- **Next Tuning Step:** To benchmark higher API/worker throughput, increase `rate` and `burst` in `infra/nginx/default.conf` (or key rate limits by JWT user ID rather than `$binary_remote_addr` behind NAT) and scale BullMQ `concurrency` in `worker/src/index.js`.
