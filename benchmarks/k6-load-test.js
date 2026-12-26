/* global __ENV */
import http from "k6/http";
import { check } from "k6";

export const options = {
  stages: [
    { duration: "15s", target: 50 },
    { duration: "30s", target: 200 },
    { duration: "30s", target: 500 },
    { duration: "15s", target: 0 }
  ],
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<250", "p(99)<500"]
  }
};

const BASE_URL = __ENV.FEDERIS_BASE_URL || "http://localhost:4000";
const SCENARIO = __ENV.FEDERIS_K6_SCENARIO || "health";

export default function () {
  if (SCENARIO === "governed-chat") {
    const payload = JSON.stringify({
      model: __ENV.FEDERIS_MODEL || "federis-secure-mini",
      messages: [{ role: "user", content: "Summarize quarterly risk for jane@example.com." }]
    });
    const res = http.post(`${BASE_URL}/v1/chat/completions`, payload, {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${__ENV.FEDERIS_API_KEY || "local-demo-key"}`,
        "x-federis-user-id": __ENV.FEDERIS_USER_ID || "admin-fc28dc13"
      }
    });
    check(res, { "status is 200": (r) => r.status === 200 });
    return;
  }

  const res = http.get(`${BASE_URL}/health/ready`);
  check(res, { "status is 200": (r) => r.status === 200 });
}
