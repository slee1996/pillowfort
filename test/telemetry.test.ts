import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { Server } from "bun";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { SDK_INFO } from "@opentelemetry/core";
import { recordRoomActivity, telemetryHealthResponse, withMcpToolTelemetry, withOperationalTelemetry, type TelemetryEnv } from "../src/telemetry";

type Attribute = { key: string; value: { stringValue?: string; intValue?: number | string } };
type WireSpan = {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  traceState?: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Attribute[];
  events?: unknown[];
  links?: unknown[];
  status?: { code?: number; message?: string };
};
type Envelope = {
  resourceSpans: {
    resource: { attributes: Attribute[] };
    scopeSpans: { scope: { name: string }; spans: WireSpan[] }[];
  }[];
};
type Received = { path: string; authorization: string | null; contentType: string | null; text: string; envelope: Envelope };

function attributes(values: Attribute[]): Record<string, string | number | undefined> {
  return Object.fromEntries(values.map(({ key, value }) => [
    key, value.intValue === undefined ? value.stringValue : Number(value.intValue),
  ]));
}

const PRIVATE = "PRIVATE-room-session-operator-message-artwork-99d5a4";
const AUTH = "Basic b3RlbDp0ZXN0LW9ubHktcGFzc3dvcmQ=";
const PARENT_TRACE = "11111111111111111111111111111111";
const PARENT_SPAN = "2222222222222222";

function loss(cause: string, scope = "pillowfort.operational", service = "pillowfort.app") {
  return { event: "telemetry.export_failed", service, scope, cause, dropped_spans: 1 };
}
let receiver: Server<undefined>;
let env: TelemetryEnv;
let received: Received[];
let pending: Promise<unknown>[];
let reply: (request: Request) => Response | Promise<Response>;
let diagnostics: string[];
let restoreWarning: () => void;
const ctx = { waitUntil(promise: Promise<unknown>) { pending.push(promise); } };

beforeEach(() => {
  received = [];
  pending = [];
  diagnostics = [];
  const warning = spyOn(console, "warn").mockImplementation(message => { diagnostics.push(String(message)); });
  restoreWarning = () => warning.mockRestore();
  reply = () => new Response("{}", { headers: { "content-type": "application/json" } });
  receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const text = await request.text();
      received.push({
        path: new URL(request.url).pathname,
        authorization: request.headers.get("authorization"),
        contentType: request.headers.get("content-type"),
        text,
        envelope: JSON.parse(text) as Envelope,
      });
      return reply(request);
    },
  });
  env = {
    OTEL_ENABLED: "true",
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${receiver.port}`,
    OTEL_EXPORTER_OTLP_HEADERS: `Authorization=${encodeURIComponent(AUTH)}`,
    OTEL_SAMPLE_RATE: "1",
    OTEL_SERVICE_VERSION: "1.1.0",
    OTEL_DEPLOYMENT_ENVIRONMENT: "test",
  };
});

afterEach(async () => {
  await Promise.allSettled(pending);
  await receiver.stop(true);
  restoreWarning();
});

describe("operational OTLP privacy boundary", () => {
  it("exports interoperable root spans without copying request, response, or parent data", async () => {
    const request = new Request(`https://app.test/api/fort-pass/checkout?room=${PRIVATE}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${PRIVATE}`, cookie: PRIVATE, "user-agent": PRIVATE,
        "cf-connecting-ip": PRIVATE, baggage: `private=${PRIVATE}`,
        traceparent: `00-${PARENT_TRACE}-${PARENT_SPAN}-01`, tracestate: `private=${PRIVATE}`,
      },
      body: JSON.stringify({ room: PRIVATE, messages: PRIVATE, artwork: PRIVATE }),
    });
    const businessResponse = new Response(PRIVATE, { status: 201, statusText: PRIVATE, headers: { "x-private": PRIVATE } });
    const response = await withOperationalTelemetry("pillowfort.app", request, env, ctx, async () => {
      expect(await request.text()).toContain(PRIVATE);
      return businessResponse;
    });
    expect(response).toBe(businessResponse);
    expect(response.bodyUsed).toBe(false);
    expect(await response.text()).toBe(PRIVATE);
    await Promise.all(pending);
    expect(received).toHaveLength(1);
    const wire = received[0];
    expect(wire.path).toBe("/v1/traces");
    expect(wire.authorization).toBe(AUTH);
    expect(wire.contentType).toBe("application/json");
    expect(wire.text).not.toContain(PRIVATE);
    expect(wire.text).not.toContain(PARENT_TRACE);
    expect(wire.text).not.toContain(PARENT_SPAN);
    expect(wire.text).not.toContain(AUTH);
    const resource = wire.envelope.resourceSpans[0];
    const resourceAttributes = attributes(resource.resource.attributes);
    expect(Object.keys(resourceAttributes).sort()).toEqual([
      "deployment.environment.name", "service.name", "service.version",
      "telemetry.sdk.language", "telemetry.sdk.name", "telemetry.sdk.version",
    ]);
    expect(resourceAttributes["service.name"]).toBe("pillowfort.app");
    expect(resourceAttributes["deployment.environment.name"]).toBe("test");
    const scope = resource.scopeSpans[0];
    expect(scope.scope.name).toBe("pillowfort.operational");
    expect(scope.spans).toHaveLength(1);
    const span = scope.spans[0];
    expect(span.name).toBe("http.server.request");
    expect(span.kind).toBe(2);
    expect(span.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(span.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(span.traceId).not.toBe("0".repeat(32));
    expect(span.spanId).not.toBe("0".repeat(16));
    expect(span.parentSpanId ?? "").toBe("");
    expect(span.traceState ?? "").toBe("");
    expect(BigInt(span.startTimeUnixNano)).toBeGreaterThan(0n);
    expect(BigInt(span.endTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(span.startTimeUnixNano));
    expect(span.events ?? []).toEqual([]);
    expect(span.links ?? []).toEqual([]);
    expect(span.status?.message ?? "").toBe("");
    expect(attributes(span.attributes)).toEqual({
      "http.request.method": "POST", "http.response.status_code": 201, "pillowfort.operation": "commerce",
    });
  });

  it("keeps aggregate counts unsampled while rejecting arbitrary activity labels", async () => {
    env.OTEL_SAMPLE_RATE = "0";
    await withOperationalTelemetry("pillowfort.app", new Request("https://app.test/"), env, ctx, () => new Response("ok"));
    recordRoomActivity(env, ctx, "room.created");
    recordRoomActivity(env, ctx, PRIVATE as Parameters<typeof recordRoomActivity>[2]);
    await Promise.all(pending);
    expect(received).toHaveLength(1);
    const wire = received[0];
    expect(wire.text).not.toContain(PRIVATE);
    expect(wire.text).not.toContain(AUTH);
    const resource = wire.envelope.resourceSpans[0];
    expect(attributes(resource.resource.attributes)["service.name"]).toBe("pillowfort.app");
    const scope = resource.scopeSpans[0];
    expect(scope.scope.name).toBe("pillowfort.volume");
    const span = scope.spans[0];
    expect(span.name).toBe("room.activity");
    expect(span.kind).toBe(1);
    expect(attributes(span.attributes)).toEqual({ "pillowfort.activity": "room.created" });
    expect(span.parentSpanId ?? "").toBe("");
    expect(span.events ?? []).toEqual([]);
    expect(span.links ?? []).toEqual([]);
  });

  it("never instruments room, websocket, internal, asset, or unknown paths", async () => {
    const paths: [Parameters<typeof withOperationalTelemetry>[0], string][] = [
      ["pillowfort.app", "/ws"], ["pillowfort.app", "/f-abcdefghij"],
      ["pillowfort.app", "/my-private-custom-room"], ["pillowfort.app", "/room/private"],
      ["pillowfort.app", "/__pillowfort/room-status"], ["pillowfort.app", "/analytics"],
      ["pillowfort.app", "/assets/main.js"], ["pillowfort.app", "/api/unknown"],
      ["pillowfort.app", "/.well-known/telemetry-health"], ["pillowfort.hosted-mcp", "/.well-known/telemetry-health"],
      ["pillowfort.hosted-mcp", "/mcp/private"],
      ["pillowfort.hosted-mcp", "/admin/keys/not-a-uuid"], ["pillowfort.hosted-mcp", "/oauth/private"],
    ];
    for (const [service, path] of paths) {
      const response = new Response(PRIVATE, { status: 404 });
      expect(await withOperationalTelemetry(service, new Request(`https://app.test${path}?private=${PRIVATE}`), env, ctx, () => response)).toBe(response);
    }
    expect(pending).toEqual([]);
    expect(received).toEqual([]);
  });

  it("classifies public, commerce, OAuth, MCP, and health traffic without exporting slugs or IDs", async () => {
    const routes: [Parameters<typeof withOperationalTelemetry>[0], string, string][] = [
      ["pillowfort.app", "/", "page"],
      ["pillowfort.app", "/api/stripe/webhook", "commerce"],
      ["pillowfort.hosted-mcp", "/mcp", "mcp"],
      ["pillowfort.hosted-mcp", "/oauth/token", "auth"],
      ["pillowfort.hosted-mcp", "/admin/keys/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", "auth"],
      ["pillowfort.hosted-mcp", "/health", "health"],
    ];
    for (const [service, path, operation] of routes) {
      await withOperationalTelemetry(service, new Request(`https://service.test${path}`), env, ctx, () => new Response(null, { status: 204 }));
      await Promise.all(pending);
      const latest = received[received.length - 1];
      const resource = latest.envelope.resourceSpans[0];
      expect(attributes(resource.resource.attributes)["service.name"]).toBe(service);
      expect(attributes(resource.scopeSpans[0].spans[0].attributes)["pillowfort.operation"]).toBe(operation);
    }
    expect(received).toHaveLength(routes.length);
    const traces = received.map(item => item.envelope.resourceSpans[0].scopeSpans[0].spans[0].traceId);
    expect(new Set(traces).size).toBe(routes.length);
    expect(JSON.stringify(received.map(item => item.envelope))).not.toContain(PRIVATE);
    expect(JSON.stringify(received.map(item => item.envelope))).not.toContain("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
  });

  it("reduces unknown methods and errors to fixed values while rethrowing the original exception", async () => {
    const error = new Error(PRIVATE);
    error.stack = PRIVATE;
    const request = new Request("https://mcp.test/mcp");
    // Bun normalizes unknown constructor methods; exercise the platform boundary explicitly.
    Object.defineProperty(request, "method", { value: "PRIVATECUSTOMMETHOD" });
    let caught: unknown;
    try {
      await withOperationalTelemetry("pillowfort.hosted-mcp", request, env, ctx, () => { throw error; });
    } catch (cause) { caught = cause; }
    expect(caught).toBe(error);
    await Promise.all(pending);
    expect(received).toHaveLength(1);
    expect(received[0].text).not.toContain(PRIVATE);
    expect(received[0].text).not.toContain("PRIVATECUSTOMMETHOD");
    const span = received[0].envelope.resourceSpans[0].scopeSpans[0].spans[0];
    expect(attributes(span.attributes)).toEqual({
      "http.request.method": "_OTHER", "http.response.status_code": 500, "pillowfort.operation": "mcp", "error.type": "internal_error",
    });
    expect(span.status?.code).toBe(2);
    expect(span.status?.message ?? "").toBe("");
    expect(span.events ?? []).toEqual([]);
  });

  it("records server failures but does not call expected 4xx client responses internal errors", async () => {
    for (const status of [401, 500, 503]) {
      await withOperationalTelemetry("pillowfort.hosted-mcp", new Request("https://mcp.test/mcp"), env, ctx, () => new Response(PRIVATE, { status }));
      await Promise.all(pending);
    }
    const spans = received.map(item => item.envelope.resourceSpans[0].scopeSpans[0].spans[0]);
    expect(attributes(spans[0].attributes)["error.type"]).toBeUndefined();
    expect(spans[0].status?.code ?? 0).toBe(0);
    expect(attributes(spans[1].attributes)["error.type"]).toBe("internal_error");
    expect(attributes(spans[1].attributes)["http.response.status_code"]).toBe(500);
    expect(spans[1].status?.code).toBe(2);
    expect(attributes(spans[2].attributes)["http.response.status_code"]).toBe(503);
    expect(spans[2].status?.code).toBe(2);
  });

  it("does no export work for disabled, unsampled, or malformed configuration", async () => {
    const invalid: Partial<TelemetryEnv>[] = [
      { OTEL_ENABLED: undefined }, { OTEL_ENABLED: "false" }, { OTEL_SAMPLE_RATE: "0" },
      { OTEL_SAMPLE_RATE: "NaN" }, { OTEL_SAMPLE_RATE: "1.1" },
      { OTEL_EXPORTER_OTLP_ENDPOINT: undefined }, { OTEL_EXPORTER_OTLP_ENDPOINT: "not a URL" },
      { OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector.example" },
      { OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318" },
      { OTEL_EXPORTER_OTLP_ENDPOINT: `http://otel:password@127.0.0.1:${receiver.port}` },
      { OTEL_EXPORTER_OTLP_ENDPOINT: `${env.OTEL_EXPORTER_OTLP_ENDPOINT}?` },
      { OTEL_EXPORTER_OTLP_ENDPOINT: `${env.OTEL_EXPORTER_OTLP_ENDPOINT}#` },
      { OTEL_EXPORTER_OTLP_HEADERS: undefined },
      { OTEL_EXPORTER_OTLP_HEADERS: "Authorization=%GG" },
      { OTEL_EXPORTER_OTLP_HEADERS: "Authorization=secret%0d%0aX-Leak:private" },
      { OTEL_EXPORTER_OTLP_HEADERS: "Authorization=one,authorization=two" },
      { OTEL_EXPORTER_OTLP_HEADERS: "Authorization=one,Content-Length=0" },
      { OTEL_SERVICE_VERSION: PRIVATE }, { OTEL_DEPLOYMENT_ENVIRONMENT: PRIVATE },
    ];
    const response = new Response(PRIVATE);
    for (const config of invalid) {
      expect(await withOperationalTelemetry("pillowfort.app", new Request("https://app.test/"), { ...env, ...config }, ctx, () => response)).toBe(response);
    }
    expect(pending).toEqual([]);
    expect(received).toEqual([]);
  });

  it("honors configuration changes on a reused environment instead of retaining old credentials or sampling", async () => {
    const request = new Request("https://app.test/");
    await withOperationalTelemetry("pillowfort.app", request, env, ctx, () => new Response("one"));
    await Promise.all(pending);
    env.OTEL_EXPORTER_OTLP_HEADERS = "Authorization=Basic%20cm90YXRlZA%3D%3D";
    await withOperationalTelemetry("pillowfort.app", request, env, ctx, () => new Response("two"));
    await Promise.all(pending);
    env.OTEL_SAMPLE_RATE = "0";
    await withOperationalTelemetry("pillowfort.app", request, env, ctx, () => new Response("three"));
    await Promise.all(pending);
    expect(received.map(item => item.authorization)).toEqual([AUTH, "Basic cm90YXRlZA=="]);
  });

  it("keeps business responses and exceptions intact when the receiver fails or redirects", async () => {
    for (const status of [503, 307]) {
      reply = () => new Response(PRIVATE, { status, headers: { location: `http://127.0.0.1:${receiver.port}/escaped` } });
      const response = new Response(PRIVATE, { status: 202 });
      expect(await withOperationalTelemetry("pillowfort.app", new Request("https://app.test/"), env, ctx, () => response)).toBe(response);
      const error = new Error(PRIVATE);
      let caught: unknown;
      try {
        await withOperationalTelemetry("pillowfort.app", new Request("https://app.test/"), env, ctx, () => { throw error; });
      } catch (cause) { caught = cause; }
      expect(caught).toBe(error);
      await Promise.all(pending);
    }
    expect(received).toHaveLength(4);
    expect(received.every(item => item.path === "/v1/traces")).toBe(true);
    expect(received.every(item => !item.text.includes(PRIVATE))).toBe(true);
  });

  it("reports fixed-content export losses without exposing receiver or business data", async () => {
    reply = () => new Response(PRIVATE, { status: 503 });
    const response = new Response(PRIVATE, { status: 202 });
    expect(await withOperationalTelemetry("pillowfort.app", new Request("https://app.test/"), env, ctx, () => response)).toBe(response);
    await Promise.all(pending);
    expect(diagnostics.map(value => JSON.parse(value))).toEqual([loss("http_status")]);
    expect(diagnostics.join("")).not.toContain(PRIVATE);
    expect(diagnostics.join("")).not.toContain(AUTH);
    expect(diagnostics.join("")).not.toContain(String(receiver.port));
  });

  it("exports all twenty burst requests through at most eight request-owned sends", async () => {
    let active = 0;
    let peak = 0;
    reply = async () => {
      active += 1;
      peak = Math.max(peak, active);
      // Integration boundary: exercise real request-owned admission against a 150ms HTTP receiver.
      await Bun.sleep(150);
      active -= 1;
      return new Response("{}");
    };
    const responses = Array.from({ length: 20 }, (_, index) => new Response(String(index), { status: 202 }));
    const results = await Promise.all(responses.map(response =>
      withOperationalTelemetry("pillowfort.app", new Request("https://app.test/"), env, ctx, () => response)));
    expect(results).toEqual(responses);
    await Promise.all(pending);
    expect(received).toHaveLength(20);
    expect(peak).toBeLessThanOrEqual(8);
    expect(diagnostics).toEqual([]);
    expect(received.every(item => new TextEncoder().encode(item.text).byteLength <= 8192)).toBe(true);
  });

  it("bounds pending admissions and reports overflow without delaying business results", async () => {
    const gate = Promise.withResolvers<void>();
    reply = async () => { await gate.promise; return new Response("{}"); };
    try {
      for (let index = 0; index < 280; index += 1) {
        const response = new Response(PRIVATE, { status: 202 });
        expect(await withOperationalTelemetry("pillowfort.app", new Request("https://app.test/"), env, ctx, () => response)).toBe(response);
      }
      expect(diagnostics.map(value => JSON.parse(value))).toEqual(
        Array.from({ length: 16 }, () => loss("admission_limit")));
    } finally {
      gate.resolve();
    }
    await Promise.all(pending);
    expect(received).toHaveLength(264);
  });

  it("expires request-owned admission timers and reports the fixed timeout cause", async () => {
    const gate = Promise.withResolvers<void>();
    reply = async () => { await gate.promise; return new Response("{}"); };
    for (let index = 0; index < 8; index += 1) {
      await withOperationalTelemetry("pillowfort.app", new Request("https://app.test/"), env, ctx, () => new Response("ok"));
    }
    const clock = spyOn(performance, "now").mockReturnValue(0);
    try {
      const response = new Response(PRIVATE);
      expect(await withOperationalTelemetry("pillowfort.app", new Request("https://app.test/"), env, ctx, () => response)).toBe(response);
      clock.mockReturnValue(5001);
      await pending[8];
      expect(diagnostics.map(value => JSON.parse(value))).toEqual([loss("admission_timeout")]);
    } finally {
      clock.mockRestore();
      gate.resolve();
    }
    await Promise.all(pending);
    expect(received).toHaveLength(8);
  });

  it("times out stalled request-owned exports and reports unhealthy without changing business responses", async () => {
    const gate = Promise.withResolvers<void>();
    reply = async () => { await gate.promise; return new Response("{}"); };
    try {
      const response = new Response(PRIVATE);
      expect(await withOperationalTelemetry("pillowfort.app", new Request("https://app.test/"), env, ctx, () => response)).toBe(response);
      const health = telemetryHealthResponse("pillowfort.app", env);
      await Promise.all(pending);
      const healthResponse = await health;
      expect(healthResponse.status).toBe(503);
      expect(await healthResponse.text()).toBe("unavailable\n");
      expect(received).toHaveLength(2);
      expect(diagnostics.map(value => JSON.parse(value)).sort((a, b) => a.scope.localeCompare(b.scope))).toEqual([
        loss("send_timeout"), loss("send_timeout", "pillowfort.telemetry"),
      ]);
      // The timeout released its slot; a later request can export normally.
      reply = () => new Response("{}");
      await withOperationalTelemetry("pillowfort.app", new Request("https://app.test/"), env, ctx, () => new Response("after timeout"));
      await Promise.all(pending);
      expect(received).toHaveLength(3);
    } finally {
      gate.resolve();
    }
  }, 6000);
});

describe("hosted MCP tool OTLP privacy boundary", () => {
  it("exports isolated, timed count and diagnostic spans while preserving a successful result", async () => {
    const result = { ok: true, data: { arguments: PRIVATE, messages: [PRIVATE], credentials: PRIVATE } };
    let calls = 0;
    const started = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(started);
    const gate = Promise.withResolvers<void>();
    try {
      const invocation = withMcpToolTelemetry(env, ctx, "session_create", async () => {
        calls += 1;
        await gate.promise;
        return result;
      });
      expect(pending).toEqual([]);
      clock.mockReturnValue(started + 250);
      gate.resolve();
      expect(await invocation).toBe(result);
    } finally {
      gate.resolve();
      clock.mockRestore();
    }
    expect(calls).toBe(1);
    await Promise.all(pending);
    expect(received).toHaveLength(2);
    const spans: WireSpan[] = [];
    const scopes: string[] = [];
    for (const wire of received) {
      expect(wire.path).toBe("/v1/traces");
      expect(wire.authorization).toBe(AUTH);
      expect(wire.contentType).toBe("application/json");
      expect(wire.text).not.toContain(PRIVATE);
      expect(wire.text).not.toContain(AUTH);
      const resource = wire.envelope.resourceSpans[0];
      expect(attributes(resource.resource.attributes)).toEqual({
        "service.name": "pillowfort.hosted-mcp",
        "service.version": "1.1.0",
        "deployment.environment.name": "test",
        "telemetry.sdk.name": SDK_INFO["telemetry.sdk.name"],
        "telemetry.sdk.language": SDK_INFO["telemetry.sdk.language"],
        "telemetry.sdk.version": SDK_INFO["telemetry.sdk.version"],
      });
      const scope = resource.scopeSpans[0];
      scopes.push(scope.scope.name);
      expect(scope.spans).toHaveLength(1);
      const span = scope.spans[0];
      spans.push(span);
      expect(span.name).toBe("mcp.tool.call");
      expect(span.kind).toBe(1);
      expect(span.parentSpanId ?? "").toBe("");
      expect(span.traceState ?? "").toBe("");
      expect(span.events ?? []).toEqual([]);
      expect(span.links ?? []).toEqual([]);
      expect(span.status?.message ?? "").toBe("");
      expect(span.status?.code ?? 0).toBe(0);
      expect(attributes(span.attributes)).toEqual({
        "pillowfort.tool": "session_create", "pillowfort.outcome": "success", "pillowfort.error": "none",
      });
      expect(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)).toBe(250_000_000n);
    }
    expect(scopes.sort()).toEqual(["pillowfort.mcp.tools", "pillowfort.mcp.tools.trace"]);
    expect(spans[0].traceId).not.toBe(spans[1].traceId);
    expect(spans[0].startTimeUnixNano).toBe(spans[1].startTimeUnixNano);
    expect(spans[0].endTimeUnixNano).toBe(spans[1].endTimeUnixNano);
  });

  it("treats returned tool failures as errors without replacing or exporting their contents", async () => {
    const result = { ok: false, error: { code: "INVALID_INPUT", message: PRIVATE, retryable: false }, data: PRIVATE };
    let calls = 0;
    expect(await withMcpToolTelemetry(env, ctx, "chat_send", async () => {
      calls += 1;
      return result;
    })).toBe(result);
    expect(calls).toBe(1);
    await Promise.all(pending);
    expect(received).toHaveLength(2);
    for (const wire of received) {
      const span = wire.envelope.resourceSpans[0].scopeSpans[0].spans[0];
      expect(attributes(span.attributes)).toEqual({
        "pillowfort.tool": "chat_send", "pillowfort.outcome": "error", "pillowfort.error": "invalid_input",
      });
      expect(span.status?.code).toBe(2);
      expect(span.status?.message ?? "").toBe("");
      expect(wire.text).not.toContain(PRIVATE);
    }
  });

  it("rethrows the original exception and records its execution duration without exception data", async () => {
    const error = new Error(PRIVATE);
    error.stack = PRIVATE;
    let calls = 0;
    let caught: unknown;
    const started = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(started);
    try {
      await withMcpToolTelemetry(env, ctx, "session_wait", async () => {
        calls += 1;
        clock.mockReturnValue(started + 500);
        throw error;
      });
    } catch (cause) { caught = cause; } finally { clock.mockRestore(); }
    expect(caught).toBe(error);
    expect(calls).toBe(1);
    await Promise.all(pending);
    expect(received).toHaveLength(2);
    for (const wire of received) {
      const span = wire.envelope.resourceSpans[0].scopeSpans[0].spans[0];
      expect(attributes(span.attributes)).toEqual({
        "pillowfort.tool": "session_wait", "pillowfort.outcome": "error", "pillowfort.error": "internal",
      });
      expect(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)).toBe(500_000_000n);
      expect(span.status?.code).toBe(2);
      expect(span.status?.message ?? "").toBe("");
      expect(span.events ?? []).toEqual([]);
      expect(wire.text).not.toContain(PRIVATE);
    }
  });

  it("classifies MCP InvalidParams using only the catalog name, never the exception message", async () => {
    env.OTEL_SAMPLE_RATE = "0";
    for (const [tool, category] of [["session_create", "invalid_input"], [PRIVATE, "unknown_tool"]]) {
      const error = new ProtocolError(ProtocolErrorCode.InvalidParams, PRIVATE, { credentials: PRIVATE });
      let caught: unknown;
      try {
        await withMcpToolTelemetry(env, ctx, tool, async () => { throw error; });
      } catch (cause) { caught = cause; }
      expect(caught).toBe(error);
      await Promise.all(pending);
      const wire = received[received.length - 1];
      const scope = wire.envelope.resourceSpans[0].scopeSpans[0];
      expect(scope.scope.name).toBe("pillowfort.mcp.tools");
      expect(attributes(scope.spans[0].attributes)).toEqual({
        "pillowfort.tool": tool === PRIVATE ? "_unknown" : tool,
        "pillowfort.outcome": "error", "pillowfort.error": category,
      });
      expect(wire.text).not.toContain(PRIVATE);
    }
    expect(received).toHaveLength(2);
  });

  it("reduces unrecognized tool names and error codes to bounded redacted labels", async () => {
    env.OTEL_SAMPLE_RATE = "0";
    for (const name of [PRIVATE, "__proto__", "toString"]) {
      const result = { ok: false, error: { code: PRIVATE, message: PRIVATE } };
      expect(await withMcpToolTelemetry(env, ctx, name, async () => result)).toBe(result);
      await Promise.all(pending);
      const wire = received[received.length - 1];
      const span = wire.envelope.resourceSpans[0].scopeSpans[0].spans[0];
      expect(attributes(span.attributes)).toEqual({
        "pillowfort.tool": "_unknown", "pillowfort.outcome": "error", "pillowfort.error": "internal",
      });
      expect(wire.text).not.toContain(PRIVATE);
      expect(wire.text).not.toContain(name);
    }
    expect(received).toHaveLength(3);
  });

  it("maps known hosted and participant error codes to a closed category vocabulary", async () => {
    env.OTEL_SAMPLE_RATE = "0";
    const cases = [
      ["INVALID_INPUT", "invalid_input"], ["invalid-input", "invalid_input"], ["SIZE_LIMIT", "invalid_input"],
      ["UNKNOWN_TOOL", "unknown_tool"], ["BUSY", "busy"], ["busy", "busy"],
      ["SESSION_LIMIT", "quota"], ["PRINCIPAL_SESSION_LIMIT", "quota"], ["SESSION_CAPACITY", "quota"],
      ["SESSION_START_RATE", "quota"], ["DAILY_SESSION_BUDGET", "quota"], ["RATE_LIMIT", "quota"],
      ["TIMEOUT", "timeout"], ["reconnecting", "connection"], ["delivery-unavailable", "connection"],
      ["SESSION_CLOSED", "session"], ["SESSION_NOT_FOUND", "session"], ["CLOSED", "session"],
      ["INTERNAL_ERROR", "internal"], ["INVALID_CAPABILITIES", "internal"], ["INVALID_LEASE", "internal"],
    ];
    for (const [code, category] of cases) {
      const result = { ok: false, error: { code, message: PRIVATE } };
      expect(await withMcpToolTelemetry(env, ctx, "session_observe", async () => result)).toBe(result);
      await Promise.all(pending);
      const wire = received[received.length - 1];
      const span = wire.envelope.resourceSpans[0].scopeSpans[0].spans[0];
      expect(attributes(span.attributes)["pillowfort.error"]).toBe(category);
      expect(attributes(span.attributes)["pillowfort.outcome"]).toBe("error");
      expect(wire.text).not.toContain(PRIVATE);
    }
    expect(received).toHaveLength(cases.length);
  });

  it("retains unsampled tool counts at zero HTTP sampling and honors reused-environment changes", async () => {
    await withMcpToolTelemetry(env, ctx, "session_list", async () => ({ ok: true }));
    await Promise.all(pending);
    env.OTEL_SAMPLE_RATE = "0";
    env.OTEL_EXPORTER_OTLP_HEADERS = "Authorization=Basic%20cm90YXRlZA%3D%3D";
    await withOperationalTelemetry("pillowfort.hosted-mcp", new Request("https://mcp.test/mcp"), env, ctx, () => new Response("ok"));
    await withMcpToolTelemetry(env, ctx, "session_list", async () => ({ ok: true }));
    recordRoomActivity(env, ctx, "room.created");
    await Promise.all(pending);
    expect(received).toHaveLength(4);
    expect(received.map(wire => wire.envelope.resourceSpans[0].scopeSpans[0].scope.name).sort()).toEqual([
      "pillowfort.mcp.tools", "pillowfort.mcp.tools", "pillowfort.mcp.tools.trace", "pillowfort.volume",
    ]);
    expect(received.filter(wire => wire.authorization === "Basic cm90YXRlZA==")).toHaveLength(2);
    env.OTEL_SAMPLE_RATE = "1";
    await withMcpToolTelemetry(env, ctx, "session_list", async () => ({ ok: true }));
    await Promise.all(pending);
    expect(received).toHaveLength(6);
  });

  it("exports one count per room transition and tool invocation during a zero-sampling burst", async () => {
    env.OTEL_SAMPLE_RATE = "0";
    await Promise.all(Array.from({ length: 20 }, async () => {
      await withOperationalTelemetry("pillowfort.app", new Request("https://app.test/"), env, ctx, () => new Response("ok"));
      recordRoomActivity(env, ctx, "member.admitted");
      const result = { ok: true, data: PRIVATE };
      expect(await withMcpToolTelemetry(env, ctx, "session_list", async () => result)).toBe(result);
    }));
    await Promise.all(pending);
    const scopes = received.map(wire => wire.envelope.resourceSpans[0].scopeSpans[0]);
    expect(scopes).toHaveLength(40);
    expect(scopes.filter(scope => scope.scope.name === "pillowfort.volume")).toHaveLength(20);
    expect(scopes.filter(scope => scope.scope.name === "pillowfort.mcp.tools")).toHaveLength(20);
    expect(scopes.every(scope => scope.spans.length === 1)).toBe(true);
    expect(diagnostics).toEqual([]);
    expect(received.every(wire => !wire.text.includes(PRIVATE))).toBe(true);
  });

  it("executes once without exporting when telemetry is disabled or its configuration is invalid", async () => {
    const configurations: Partial<TelemetryEnv>[] = [
      { OTEL_ENABLED: undefined }, { OTEL_ENABLED: "false" },
      { OTEL_SAMPLE_RATE: "NaN" }, { OTEL_EXPORTER_OTLP_ENDPOINT: "not a URL" },
      { OTEL_EXPORTER_OTLP_HEADERS: undefined }, { OTEL_EXPORTER_OTLP_HEADERS: "Authorization=%GG" },
    ];
    for (const configuration of configurations) {
      const result = { ok: true, data: PRIVATE };
      const error = new Error(PRIVATE);
      let calls = 0;
      const disabledEnv = { ...env, ...configuration };
      expect(await withMcpToolTelemetry(disabledEnv, ctx, "session_list", async () => {
        calls += 1;
        return result;
      })).toBe(result);
      let caught: unknown;
      try {
        await withMcpToolTelemetry(disabledEnv, ctx, "session_list", async () => {
          calls += 1;
          throw error;
        });
      } catch (cause) { caught = cause; }
      expect(caught).toBe(error);
      expect(calls).toBe(2);
    }
    expect(pending).toEqual([]);
    expect(received).toEqual([]);
  });

  it("does not replace tool results or errors when the exporter fails or redirects", async () => {
    for (const status of [503, 307]) {
      reply = () => new Response(PRIVATE, { status, headers: { location: `http://127.0.0.1:${receiver.port}/escaped` } });
      const result = { ok: false, error: { code: "TIMEOUT", message: PRIVATE } };
      expect(await withMcpToolTelemetry(env, ctx, "session_wait", async () => result)).toBe(result);
      const error = new Error(PRIVATE);
      let caught: unknown;
      try {
        await withMcpToolTelemetry(env, ctx, "session_wait", async () => { throw error; });
      } catch (cause) { caught = cause; }
      expect(caught).toBe(error);
      await Promise.all(pending);
    }
    expect(received).toHaveLength(8);
    expect(received.every(wire => wire.path === "/v1/traces")).toBe(true);
    expect(received.every(wire => !wire.text.includes(PRIVATE))).toBe(true);
  });

  it("never lets hostile error or result accessors change tool behavior", async () => {
    env.OTEL_SAMPLE_RATE = "0";
    const error = { get code(): string { throw new Error(PRIVATE); } };
    let caught: unknown;
    try {
      await withMcpToolTelemetry(env, ctx, "session_list", async () => { throw error; });
    } catch (cause) { caught = cause; }
    expect(caught).toBe(error);
    await Promise.all(pending);
    const result = { get ok(): boolean { throw new Error(PRIVATE); } };
    expect(await withMcpToolTelemetry(env, ctx, "session_list", async () => result)).toBe(result);
    await Promise.all(pending);
    expect(received).toHaveLength(2);
    for (const wire of received) {
      expect(attributes(wire.envelope.resourceSpans[0].scopeSpans[0].spans[0].attributes)["pillowfort.error"]).toBe("internal");
      expect(wire.text).not.toContain(PRIVATE);
    }
  });
});

describe("telemetry export health", () => {
  it("always exports exactly one fixed probe per service even with sampling zero", async () => {
    env.OTEL_SAMPLE_RATE = "0";
    for (const service of ["pillowfort.app", "pillowfort.hosted-mcp"] as const) {
      const response = await telemetryHealthResponse(service, env);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toBe("ok\n");
      const resource = received[received.length - 1].envelope.resourceSpans[0];
      expect(attributes(resource.resource.attributes)).toEqual({ "service.name": service, "deployment.environment.name": "test" });
      const scope = resource.scopeSpans[0];
      expect(scope.scope.name).toBe("pillowfort.telemetry");
      expect(scope.spans).toHaveLength(1);
      expect(scope.spans[0].name).toBe("telemetry.probe");
      expect(scope.spans[0].kind).toBe(1);
      expect(scope.spans[0].attributes ?? []).toEqual([]);
    }
    expect(received).toHaveLength(2);
    expect(pending).toEqual([]);
  });

  it("fails closed with a generic response for disabled or malformed configuration", async () => {
    for (const config of [
      { OTEL_ENABLED: "false" }, { OTEL_ENABLED: undefined },
      { OTEL_EXPORTER_OTLP_ENDPOINT: PRIVATE }, { OTEL_EXPORTER_OTLP_HEADERS: "Authorization=%GG" },
      { OTEL_SAMPLE_RATE: "NaN" }, { OTEL_DEPLOYMENT_ENVIRONMENT: PRIVATE },
    ]) {
      const response = await telemetryHealthResponse("pillowfort.app", { ...env, ...config });
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toBe("unavailable\n");
    }
    expect(received).toEqual([]);
  });

  it("awaits the real ACK and rejects non-2xx responses without redirecting credentials", async () => {
    for (const status of [401, 503, 307]) {
      reply = () => new Response(PRIVATE, { status, headers: { location: `http://127.0.0.1:${receiver.port}/escaped` } });
      const response = await telemetryHealthResponse("pillowfort.hosted-mcp", env);
      expect(response.status).toBe(503);
      expect(await response.text()).toBe("unavailable\n");
    }
    expect(received).toHaveLength(3);
    expect(received.every(item => item.path === "/v1/traces")).toBe(true);
    expect(diagnostics.map(value => JSON.parse(value))).toEqual(
      Array.from({ length: 3 }, () => loss("http_status", "pillowfort.telemetry", "pillowfort.hosted-mcp")));
  });

  it("rejects partially refused and malformed ACKs without leaking collector error content", async () => {
    for (const rejectedSpans of [1, "1"]) {
      reply = () => Response.json({ partialSuccess: { rejectedSpans, errorMessage: PRIVATE } });
      const response = await telemetryHealthResponse("pillowfort.app", env);
      expect(response.status).toBe(503);
      expect(await response.text()).toBe("unavailable\n");
    }
    for (const body of [PRIVATE, "[]", '{"partialSuccess":{"rejectedSpans":"-1"}}']) {
      reply = () => new Response(body);
      expect((await telemetryHealthResponse("pillowfort.app", env)).status).toBe(503);
    }
    expect(diagnostics.map(value => JSON.parse(value))).toEqual([
      loss("partial_rejection", "pillowfort.telemetry"), loss("partial_rejection", "pillowfort.telemetry"),
      ...Array.from({ length: 3 }, () => loss("malformed_ack", "pillowfort.telemetry")),
    ]);
    expect(diagnostics.join("")).not.toContain(PRIVATE);
    expect(received).toHaveLength(5); // No retry, including a partially accepted response.
  });

  it("accepts empty and zero-rejection OTLP ACKs", async () => {
    for (const body of ["", "{}", '{"partialSuccess":{"rejectedSpans":"0"}}']) {
      reply = () => new Response(body);
      expect((await telemetryHealthResponse("pillowfort.app", env)).status).toBe(200);
    }
    expect(diagnostics).toEqual([]);
  });

  it("cancels an oversized ACK at the byte bound without exposing its contents", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(PRIVATE.repeat(200))); },
      cancel() { cancelled = true; },
    });
    const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(new Response(body));
    try {
      const response = await telemetryHealthResponse("pillowfort.app", env);
      expect(response.status).toBe(503);
      expect(await response.text()).toBe("unavailable\n");
      expect(cancelled).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(diagnostics.map(value => JSON.parse(value))).toEqual([loss("malformed_ack", "pillowfort.telemetry")]);
      expect(diagnostics.join("")).not.toContain(PRIVATE);
    } finally {
      fetcher.mockRestore();
    }
  });

  it("cancels a malformed UTF-8 ACK that keeps its stream open", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array([0xff])); },
      cancel() { cancelled = true; },
    });
    const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(new Response(body));
    try {
      expect((await telemetryHealthResponse("pillowfort.app", env)).status).toBe(503);
      expect(cancelled).toBe(true);
      expect(diagnostics.map(value => JSON.parse(value))).toEqual([loss("malformed_ack", "pillowfort.telemetry")]);
    } finally {
      fetcher.mockRestore();
    }
  });

  it("reports transport failure without returning private error details", async () => {
    const failure = spyOn(globalThis, "fetch").mockRejectedValue(new Error(PRIVATE));
    try {
      const response = await telemetryHealthResponse("pillowfort.app", env);
      expect(response.status).toBe(503);
      expect(await response.text()).toBe("unavailable\n");
      expect(diagnostics.map(value => JSON.parse(value))).toEqual([loss("transport", "pillowfort.telemetry")]);
    } finally {
      failure.mockRestore();
    }
  });

  it("keeps observability/collector.yaml MCP tool allowlist aligned with docs/agents/tools.json", async () => {
    const collectorYaml = await Bun.file(new URL("../observability/collector.yaml", import.meta.url)).text();
    const toolsJson = await Bun.file(new URL("../docs/agents/tools.json", import.meta.url)).json() as {
      tools: Array<{ name: string }>;
    };
    const match = collectorYaml.match(/IsMatch\(span\.attributes\["pillowfort\.tool"\], "\^\(([^)]+)\)\$"\)/);
    expect(match).not.toBeNull();
    const allowed = match![1].split("|").filter((name) => name !== "_unknown").sort();
    const catalogNames = toolsJson.tools.map((tool) => tool.name).sort();
    expect(allowed).toEqual(catalogNames);
  });
});
