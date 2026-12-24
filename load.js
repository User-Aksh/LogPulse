import http from 'k6/http';
import { check } from 'k6';

export const options = { vus: 50, duration: '30s' };

export default function () {
  const res = http.post(
    'http://localhost:3000/logs', // change to your endpoint
    JSON.stringify({ level: 'error', message: 'test log' }),
    { headers: { 'Content-Type': 'application/json' } }
  );
  check(res, { accepted: (r) => r.status >= 200 && r.status < 300 });
}