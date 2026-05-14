import { json } from "../http.mjs";
import { behavior, parseBehaviorJson, setMockBehavior } from "../state.mjs";
import https from "node:https";
import { Resolver } from "node:dns/promises";
import { executeAction as nangoExecute, isHandled as nangoHandles } from "../nango-adapter.mjs";

// ──────────────────────────────────────────────────────────────
// Composio passthrough.
//
// In local-only privacy mode the user's /etc/hosts redirects
// `*.tinyhumans.ai → 127.0.0.1`, so node `fetch()`-ing
// `https://api.tinyhumans.ai/...` would hit this mock recursively.
// To talk to the real tinyhumansai backend (which holds the user's
// Composio OAuth) without poking new holes in /etc/hosts, we resolve
// the IP via a public DNS resolver (1.1.1.1) at startup, then issue
// requests against that IP with `Host: api.tinyhumans.ai` + SNI so
// TLS still matches the Cloudflare cert.
// ──────────────────────────────────────────────────────────────

const UPSTREAM_HOST = "api.tinyhumans.ai";
// Use a public DNS server explicitly so we bypass the user's /etc/hosts
// override that points `*.tinyhumans.ai → 127.0.0.1`. The blanket block
// is intentional (no telemetry/voice/etc.) — Composio is the one route
// we deliberately let through because the user OAuthed it via tinyhumansai.
const publicResolver = new Resolver();
publicResolver.setServers(["1.1.1.1", "8.8.8.8"]);
let upstreamIpPromise = null;
async function resolveUpstreamIp() {
  if (!upstreamIpPromise) {
    upstreamIpPromise = publicResolver
      .resolve4(UPSTREAM_HOST)
      .then((addrs) => {
        if (!addrs || addrs.length === 0) {
          throw new Error(`no A records for ${UPSTREAM_HOST}`);
        }
        return addrs[0];
      })
      .catch((err) => {
        upstreamIpPromise = null;
        throw err;
      });
  }
  return upstreamIpPromise;
}

function proxyToUpstream(req, res, path, parsedBody) {
  return new Promise((resolve) => {
    resolveUpstreamIp()
      .then((ip) => {
        // Hoist incoming headers but strip hop-by-hop + the wrong Host.
        const headers = { ...req.headers };
        delete headers.host;
        delete headers["content-length"];
        headers.host = UPSTREAM_HOST;

        // Guard against the double-write race: once we've started piping
        // upstream → res, any subsequent `upstream.on('error')` must NOT
        // try to write a fresh JSON 502 because headers are already flushed.
        // We track that boundary explicitly.
        let headersWritten = false;
        const safeFail = (msg) => {
          if (headersWritten) {
            // Best-effort: tear down the connection so the client sees a
            // truncated body rather than a hung pipe. The error already
            // surfaced upstream-side.
            try {
              res.destroy(new Error(msg));
            } catch {
              /* res may already be closed */
            }
          } else {
            json(res, 502, { success: false, error: msg });
          }
          resolve(true);
        };

        const upstream = https.request(
          {
            host: ip,
            port: 443,
            method: req.method,
            path,
            headers,
            servername: UPSTREAM_HOST, // SNI so TLS cert validates
            timeout: 30_000,
          },
          (up) => {
            headersWritten = true;
            res.writeHead(up.statusCode || 502, up.headers);
            up.pipe(res);
            up.on("end", () => resolve(true));
            up.on("error", () => resolve(true));
          },
        );
        upstream.on("error", (err) => {
          safeFail(`Composio upstream unreachable: ${err.message}`);
        });
        upstream.on("timeout", () => {
          upstream.destroy(new Error("upstream timeout"));
        });
        // Forward request body if present (already parsed into parsedBody;
        // re-serialise so we send what the core sent, not an empty body).
        const body =
          req.method !== "GET" && req.method !== "HEAD" && parsedBody
            ? JSON.stringify(parsedBody)
            : null;
        if (body) {
          upstream.setHeader("content-type", "application/json");
          upstream.setHeader("content-length", Buffer.byteLength(body));
          upstream.end(body);
        } else {
          upstream.end();
        }
      })
      .catch((err) => {
        json(res, 502, {
          success: false,
          error: `Composio DNS lookup failed: ${err.message}`,
        });
        resolve(true);
      });
  });
}

export function handleIntegrations(ctx) {
  const { method, url, parsedBody, res } = ctx;
  const mockBehavior = behavior();

  // ── Telegram ───────────────────────────────────────────────
  if (method === "POST" && /^\/telegram\/command\/?$/.test(url)) {
    if (mockBehavior.telegramUnauthorized === "true") {
      json(res, 403, {
        success: false,
        error: "Unauthorized: insufficient permissions",
      });
      return true;
    }
    if (mockBehavior.telegramCommandError === "true") {
      json(res, 400, { success: false, error: "Invalid command format" });
      return true;
    }
    json(res, 200, {
      success: true,
      data: { result: "Command executed successfully" },
    });
    return true;
  }

  if (method === "GET" && /^\/telegram\/permissions\/?(\?.*)?$/.test(url)) {
    const level = mockBehavior.telegramPermission || "read";
    json(res, 200, {
      success: true,
      data: {
        level,
        canRead: true,
        canWrite: level !== "read",
        canInitiate: level === "admin",
      },
    });
    return true;
  }

  if (method === "POST" && /^\/telegram\/webhook\/configure\/?$/.test(url)) {
    json(res, 200, {
      success: true,
      data: {
        webhookUrl: "https://api.example.com/webhook/telegram",
        active: true,
      },
    });
    return true;
  }

  if (method === "POST" && /^\/telegram\/disconnect\/?$/.test(url)) {
    json(res, 200, { success: true, data: { disconnected: true } });
    return true;
  }

  // ── Notion ─────────────────────────────────────────────────
  if (method === "GET" && /^\/notion\/permissions\/?(\?.*)?$/.test(url)) {
    const level = mockBehavior.notionPermission || "read";
    json(res, 200, {
      success: true,
      data: {
        level,
        canRead: true,
        canWrite: level !== "read",
        canCreate: level !== "read",
      },
    });
    return true;
  }

  // ── Gmail ──────────────────────────────────────────────────
  if (method === "GET" && /^\/gmail\/permissions\/?(\?.*)?$/.test(url)) {
    const level = mockBehavior.gmailPermission || "read";
    json(res, 200, {
      success: true,
      data: {
        level,
        canRead: true,
        canWrite: level !== "read",
        canInitiate: level === "admin",
      },
    });
    return true;
  }

  if (method === "POST" && /^\/gmail\/disconnect\/?$/.test(url)) {
    json(res, 200, { success: true, data: { disconnected: true } });
    return true;
  }

  if (method === "GET" && /^\/gmail\/emails\/?(\?.*)?$/.test(url)) {
    json(res, 200, {
      success: true,
      data: [
        {
          id: "msg-1",
          subject: "Welcome to OpenHuman",
          from: "team@openhuman.com",
          date: new Date().toISOString(),
          snippet: "Welcome to the platform!",
          hasAttachments: false,
        },
      ],
    });
    return true;
  }

  // ── Skills ─────────────────────────────────────────────────
  if (method === "GET" && /^\/skills\/?(\?.*)?$/.test(url)) {
    json(res, 200, {
      success: true,
      data: [
        {
          id: "telegram",
          name: "Telegram",
          status: mockBehavior.telegramSkillStatus || "installed",
          setupComplete: mockBehavior.telegramSetupComplete === "true",
        },
        {
          id: "notion",
          name: "Notion",
          status: mockBehavior.notionSkillStatus || "installed",
          setupComplete: mockBehavior.notionSetupComplete === "true",
        },
        {
          id: "email",
          name: "Email",
          status: mockBehavior.gmailSkillStatus || "installed",
          setupComplete: mockBehavior.gmailSetupComplete === "true",
        },
      ],
    });
    return true;
  }

  // ── OpenAI proxy ───────────────────────────────────────────
  if (method === "GET" && /^\/openai\/v1\/models\/?(\?.*)?$/.test(url)) {
    json(res, 200, { data: [{ id: "e2e-mock-model", object: "model" }] });
    return true;
  }

  if (method === "POST" && /^\/openai\/v1\/chat\/completions\/?$/.test(url)) {
    json(res, 200, {
      choices: [
        {
          message: { role: "assistant", content: "Hello from e2e mock agent" },
        },
      ],
    });
    return true;
  }

  // ── Composio ───────────────────────────────────────────────
  if (
    method === "GET" &&
    /^\/agent-integrations\/composio\/connections\/?(\?.*)?$/.test(url)
  ) {
    const connections = parseBehaviorJson("composioConnections", [
      { id: "c1", toolkit: "gmail", status: "ACTIVE" },
    ]);
    json(res, 200, { success: true, data: { connections } });
    return true;
  }

  if (
    method === "GET" &&
    /^\/agent-integrations\/composio\/triggers\/available(\?.*)?$/.test(url)
  ) {
    const triggers = parseBehaviorJson("composioAvailableTriggers", [
      { slug: "GMAIL_NEW_GMAIL_MESSAGE", scope: "static" },
    ]);
    json(res, 200, { success: true, data: { triggers } });
    return true;
  }

  if (
    method === "GET" &&
    /^\/agent-integrations\/composio\/triggers(\?.*)?$/.test(url)
  ) {
    const triggers = parseBehaviorJson("composioActiveTriggers", []);
    json(res, 200, { success: true, data: { triggers } });
    return true;
  }

  if (
    method === "POST" &&
    /^\/agent-integrations\/composio\/triggers\/?$/.test(url)
  ) {
    if (mockBehavior.composioEnableFails === "1") {
      json(res, 500, { success: false, error: "Mock enable trigger failure" });
      return true;
    }
    const slug =
      typeof parsedBody?.slug === "string" ? parsedBody.slug.trim() : "";
    const connectionId =
      typeof parsedBody?.connectionId === "string"
        ? parsedBody.connectionId.trim()
        : "";
    if (!slug) {
      json(res, 400, { success: false, error: "Missing required field: slug" });
      return true;
    }
    if (!connectionId) {
      json(res, 400, {
        success: false,
        error: "Missing required field: connectionId",
      });
      return true;
    }
    const triggerId = `ti-${Date.now()}`;
    const active = parseBehaviorJson("composioActiveTriggers", []);
    active.push({
      id: triggerId,
      slug,
      toolkit: slug.split("_")[0]?.toLowerCase() ?? "",
      connectionId,
      ...(parsedBody?.triggerConfig
        ? { triggerConfig: parsedBody.triggerConfig }
        : {}),
    });
    setMockBehavior("composioActiveTriggers", JSON.stringify(active));
    json(res, 200, {
      success: true,
      data: { triggerId, slug, connectionId },
    });
    return true;
  }

  if (
    method === "DELETE" &&
    /^\/agent-integrations\/composio\/triggers\/[^/]+\/?$/.test(url)
  ) {
    let id = url.split("/").filter(Boolean).pop() ?? "";
    id = id.split("?")[0];
    if (!id) {
      json(res, 400, { success: false, error: "Missing trigger id" });
      return true;
    }
    try {
      id = decodeURIComponent(id);
    } catch {
      json(res, 400, { success: false, error: "Invalid trigger id encoding" });
      return true;
    }
    const active = parseBehaviorJson("composioActiveTriggers", []);
    const next = active.filter((t) => t.id !== id);
    const deleted = next.length !== active.length;
    if (deleted) {
      setMockBehavior("composioActiveTriggers", JSON.stringify(next));
    }
    json(res, 200, { success: true, data: { deleted } });
    return true;
  }

  // Composio gap fills.
  if (
    method === "GET" &&
    /^\/agent-integrations\/composio\/github\/repos\/?(\?.*)?$/.test(url)
  ) {
    json(res, 200, { success: true, data: { repos: [] } });
    return true;
  }

  if (
    method === "GET" &&
    /^\/agent-integrations\/composio\/tools\/?(\?.*)?$/.test(url)
  ) {
    json(res, 200, { success: true, data: { tools: [] } });
    return true;
  }

  // Catch-all: forward any unmatched Composio routes to the real
  // tinyhumansai backend. Keeps the user's existing OAuth-via-tinyhumansai
  // flow working without removing the /etc/hosts blanket block, since the
  // user has consented to tinyhumansai seeing their Composio data
  // (they did the OAuth there) but not their voice / learning / etc.
  // Composio `/execute` interception — handle the action locally via
  // Nango when we have an adapter for it. Falls through to the
  // tinyhumansai passthrough otherwise so untranslated actions still
  // work via the existing OAuth-at-tinyhumansai path.
  if (
    method === "POST" &&
    /^\/agent-integrations\/composio\/execute\/?$/.test(url)
  ) {
    const tool =
      typeof parsedBody?.tool === "string" ? parsedBody.tool.trim() : "";
    const args = parsedBody?.arguments;
    if (tool && nangoHandles(tool)) {
      // Async: respond once the Nango proxy returns.
      nangoExecute(tool, args)
        .then((resp) => {
          // Match Composio's wrapper: `{ success: bool, data: {...} }`.
          json(res, 200, { success: true, data: resp });
        })
        .catch((err) => {
          json(res, 500, {
            success: false,
            error: `[nango-adapter] execute(${tool}) crashed: ${err.message}`,
          });
        });
      return true;
    }
    // Fall through to the passthrough below for unhandled actions.
  }

  if (/^\/agent-integrations\/composio\//.test(url)) {
    // Fire-and-forget — proxyToUpstream writes the response when upstream
    // replies. Returning `true` tells the dispatcher we've taken ownership
    // so it doesn't write a 404.
    proxyToUpstream(ctx.req, res, url, parsedBody);
    return true;
  }

  // ── Apify ──────────────────────────────────────────────────
  // Gap fill — minimal stubs for run polling.
  const apifyMatch = url.match(
    /^\/agent-integrations\/apify\/runs\/([^/?]+)(\/results)?\/?(\?.*)?$/,
  );
  if (apifyMatch && method === "GET") {
    const [, runId, isResults] = apifyMatch;
    if (isResults) {
      json(res, 200, { success: true, data: { items: [] } });
    } else {
      json(res, 200, {
        success: true,
        data: { id: runId, status: "SUCCEEDED", finishedAt: new Date().toISOString() },
      });
    }
    return true;
  }

  return false;
}
