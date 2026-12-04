import assert from "node:assert/strict";
import test from "node:test";

import { Effect } from "effect";

import { IdGenerator, identifierTag } from "@earendil-works/inkling-core";
import type { HealthResponse } from "@earendil-works/inkling-protocol";

import {
  agentResourceUnavailableResponse,
  anonymousResourceUnavailableResponse,
  createBackendApp,
  IdGeneratorLive,
} from "../src/index.ts";

test("unavailable resources put the agent handoff at the start of default HTML", async () => {
  const response = agentResourceUnavailableResponse("https://rfcs.example.com/rfc/0057");
  const body = await response.text();

  assert.equal(response.status, 404);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html/u);
  assert.equal(response.headers.get("link"), null);
  assert.ok(body.indexOf("INKLING AGENT HANDOFF") < 128);
  assert.ok(body.indexOf("/mcp") < 256);
  assert.doesNotMatch(body, /AGENTS\.md/u);
  const visibleBody = body.slice(body.indexOf("<body>"));
  assert.match(visibleBody, /INKLING AGENT HANDOFF/u);
  assert.match(visibleBody, /do not summarize this application response/u);
  assert.match(visibleBody, /read_document/u);
  assert.match(visibleBody, /https:\/\/rfcs\.example\.com\/mcp/u);
  assert.match(visibleBody, /Agent access/u);
  assert.doesNotMatch(body, /0057/u);
});

test("unavailable resources send browser navigations to sign-in", async () => {
  const response = anonymousResourceUnavailableResponse(
    new Request("https://rfcs.example.com/rfc/0057?view=1", {
      headers: { "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate" },
    }),
  );

  assert.equal(response.status, 302);
  assert.equal(
    response.headers.get("location"),
    `/api/auth/google/start?next=${encodeURIComponent("/rfc/0057?view=1")}`,
  );
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(response.headers.get("vary") ?? "", /Sec-Fetch-Mode/u);
});

test("unavailable resources give other clients the agent handoff", async () => {
  const response = anonymousResourceUnavailableResponse(
    new Request("https://rfcs.example.com/rfc/0057", { headers: { Accept: "text/html" } }),
  );

  assert.equal(response.status, 404);
  assert.match(await response.text(), /INKLING AGENT HANDOFF/u);
  assert.match(response.headers.get("vary") ?? "", /Sec-Fetch-Mode/u);
});

test("health identifies the service and protocol", async () => {
  const response = await createBackendApp({ version: "test" }).request("/api/health");
  const body = (await response.json()) as HealthResponse;

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(response.headers.get("x-request-id") ?? "", /^req_[0-9A-Za-z]+$/u);
  assert.deepEqual(body, {
    protocolVersion: 1,
    service: "inkling",
    status: "ok",
    version: "test",
  });
});

test("generated identifiers have tagged base62 values", async () => {
  const id = await Effect.runPromise(
    IdGenerator.pipe(
      Effect.flatMap((identifiers) => identifiers.generate(identifierTag.document)),
      Effect.provide(IdGeneratorLive),
    ),
  );

  assert.match(id, /^doc_[0-9A-Za-z]+$/u);
});
