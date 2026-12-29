import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';

// Custom metrics for Task 4 load testing
const generateLatency = new Trend('generate_job_latency_ms', true);
const generateFailures = new Counter('generate_http_failures');
const rateLimit429Count = new Counter('generate_rate_limit_429');
const generateSuccessCount = new Counter('generate_success_202');
const insufficientCredits402Count = new Counter('generate_insufficient_credits_402');

const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';

const TEST_USERS = [
  { email: 'userA@example.com', password: 'UserAPass123!' },
  { email: 'userB@example.com', password: 'UserBPass123!' },
  { email: 'admin@example.com', password: 'AdminPass123!' },
];

const PROMPTS = [
  'A cinematic drone shot over misty pine mountains at sunrise',
  'Time-lapse of neon city traffic in Tokyo during light rain',
  'Slow motion ocean waves crashing against volcanic basalt cliffs',
  'Futuristic orbital station rotating above a blue planet',
  'Cozy coffee shop interior with steam rising from a ceramic mug',
];

export const options = {
  vus: Number(__ENV.K6_VUS || 50),
  duration: __ENV.K6_DURATION || '30s',
  thresholds: {
    http_req_duration: ['p(95)<2000'],
    generate_http_failures: ['count<50'],
  },
};

// Authenticate synthetic test users once in setup() and reuse JWTs across VUs
export function setup() {
  const tokens = [];

  for (const user of TEST_USERS) {
    const res = http.post(
      `${BASE_URL}/api/auth/login`,
      JSON.stringify({ email: user.email, password: user.password }),
      { headers: { 'Content-Type': 'application/json' } }
    );

    const ok = check(res, {
      'setup login status is 200': (r) => r.status === 200,
      'setup login returned token': (r) => {
        try {
          return Boolean(r.json('token'));
        } catch (_) {
          return false;
        }
      },
    });

    if (ok) {
      tokens.push(res.json('token'));
    } else {
      console.error(`Failed to authenticate ${user.email}: status=${res.status} body=${res.body}`);
    }
  }

  if (tokens.length === 0) {
    throw new Error('No synthetic users could be authenticated in setup()');
  }

  return { tokens };
}

export default function (data) {
  const token = data.tokens[(__VU - 1) % data.tokens.length];
  const prompt = PROMPTS[(__VU + __ITER) % PROMPTS.length];
  const idempotencyKey = `k6-vu${__VU}-iter${__ITER}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const res = http.post(
    `${BASE_URL}/api/generate`,
    JSON.stringify({ prompt }),
    {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'Idempotency-Key': idempotencyKey,
      },
    }
  );

  generateLatency.add(res.timings.duration);

  if (res.status === 202) {
    generateSuccessCount.add(1);
  } else if (res.status === 429) {
    rateLimit429Count.add(1);
    generateFailures.add(1);
  } else if (res.status === 402) {
    insufficientCredits402Count.add(1);
  } else {
    generateFailures.add(1);
  }

  check(res, {
    'generate status is 202 (or 402 if credits exhausted)': (r) => r.status === 202 || r.status === 402,
    'not rate limited (429)': (r) => r.status !== 429,
  });

  sleep(0.2);
}
