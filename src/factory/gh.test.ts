import { expect, test } from "bun:test";
import { type GhResponse, isRateLimited, parseIncluded, rateLimitWaitMs } from "./gh.ts";

const NOW = 1_795_000_000_000;

function res(status: number, headers: Record<string, string> = {}, body = ""): GhResponse {
  return { status, headers, body };
}

test("only real rate limits are retried; a permission 403 fails at once", () => {
  expect(isRateLimited(res(429))).toBe(true);
  expect(isRateLimited(res(403, { "retry-after": "30" }))).toBe(true);
  expect(isRateLimited(res(403, { "x-ratelimit-remaining": "0" }))).toBe(true);
  expect(isRateLimited(res(403, {}, '{"message":"You have exceeded a secondary rate limit."}'))).toBe(true);
  expect(isRateLimited(res(403, { "x-ratelimit-remaining": "4990" }, '{"message":"Resource not accessible by integration"}'))).toBe(false);
  expect(isRateLimited(res(502))).toBe(false);
});

test("waits follow retry-after, then the primary reset, then a doubling minute", () => {
  expect(rateLimitWaitMs(res(403, { "retry-after": "7" }), 3, NOW)).toBe(7000);
  const resetIn90s = String(Math.floor(NOW / 1000) + 90);
  expect(rateLimitWaitMs(res(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": resetIn90s }), 0, NOW)).toBe(91_000);
  // A secondary limit without retry-after: at least a minute, then exponential backoff.
  expect(rateLimitWaitMs(res(403), 0, NOW)).toBe(60_000);
  expect(rateLimitWaitMs(res(403), 2, NOW)).toBe(240_000);
});

test("gh api --include output splits into status, lower-case headers and body", () => {
  const parsed = parseIncluded("HTTP/2.0 422 Unprocessable Entity\r\nRetry-After: 5\r\nX-Github-Request-Id: x\r\n\r\n{\"message\":\"x\"}");
  expect(parsed.status).toBe(422);
  expect(parsed.headers["retry-after"]).toBe("5");
  expect(parsed.body).toBe('{"message":"x"}');
  expect(parseIncluded("gh: connection refused").status).toBe(0);
});
