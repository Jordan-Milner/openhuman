// Nango ↔ Composio adapter.
//
// Translates a subset of Composio's `/agent-integrations/composio/execute`
// payloads into Nango Proxy API calls against the underlying provider
// (Gmail today; Calendar / Drive / Slack / etc. as we extend).
//
// Why this exists:
//   - User does not want Composio (or tinyhumansai) to see their data.
//   - Nango runs locally in Docker, holds the OAuth tokens, and exposes
//     a single proxy endpoint per provider. Going Nango-direct keeps the
//     data on the user's machine and the only 3rd party in the path is
//     the integration source itself (Google, Slack, …).
//
// Wire shape expected by OpenHuman:
//   POST /agent-integrations/composio/execute
//   body: { "tool": "GMAIL_FETCH_EMAILS", "arguments": { ...action args... } }
//   response: { successful, data, error?, markdownFormatted?, costUsd }

import https from "node:https";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

// ── Env loading ────────────────────────────────────────────────────
// Loaded once at module import. Adapter env lives next to the running
// Nango docker-compose so the user can rotate the secret without
// touching this repo.
const ADAPTER_ENV_PATH = path.join(
  process.env.HOME || "",
  "nango-local",
  ".adapter-env",
);
function loadAdapterEnv() {
  try {
    const text = fs.readFileSync(ADAPTER_ENV_PATH, "utf8");
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq < 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      if (!process.env[key]) process.env[key] = val;
    }
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.warn(`[nango-adapter] failed to load ${ADAPTER_ENV_PATH}: ${err.message}`);
    }
  }
}
loadAdapterEnv();

const NANGO_BASE_URL = process.env.NANGO_SERVER_URL || "http://localhost:3003";
const NANGO_SECRET_KEY = process.env.NANGO_SECRET_KEY || "";

// Single Gmail connection — Nango's connections table tells us which
// connection-id to use per toolkit. We resolve it lazily from the
// in-memory cache; first call populates the cache from Nango's
// /connection API.
const TOOLKIT_TO_PROVIDER_KEY = {
  gmail: "google-mail",
  googlemail: "google-mail",
  google_mail: "google-mail",
};

// Per-provider connection cache. `null` until resolved; one-shot resolve
// per process so the per-page ingest loop doesn't pay for repeat lookups.
const connectionCache = new Map();
async function getConnectionId(toolkit) {
  const cacheKey = toolkit.toLowerCase();
  if (connectionCache.has(cacheKey)) return connectionCache.get(cacheKey);
  const providerKey = TOOLKIT_TO_PROVIDER_KEY[cacheKey];
  if (!providerKey) {
    throw new Error(`[nango-adapter] unmapped toolkit: ${toolkit}`);
  }
  const list = await nangoApi("GET", "/connection");
  // Nango's /connection returns `{ connections: [{ connection_id, provider_config_key, ... }] }`
  const conns = list?.connections || [];
  const match = conns.find((c) => c.provider_config_key === providerKey);
  if (!match) {
    throw new Error(
      `[nango-adapter] no Nango connection found for provider_config_key=${providerKey}`,
    );
  }
  const id = match.connection_id;
  connectionCache.set(cacheKey, { connectionId: id, providerConfigKey: providerKey });
  return connectionCache.get(cacheKey);
}

// ── HTTP helpers ──────────────────────────────────────────────────

function nangoApi(method, pathSuffix, body) {
  return jsonRequest({
    base: NANGO_BASE_URL,
    method,
    path: pathSuffix,
    headers: {
      Authorization: `Bearer ${NANGO_SECRET_KEY}`,
      "Content-Type": "application/json",
    },
    body,
  });
}

function nangoProxy(method, gmailPath, connection, body) {
  return jsonRequest({
    base: NANGO_BASE_URL,
    method,
    path: `/proxy${gmailPath}`,
    headers: {
      Authorization: `Bearer ${NANGO_SECRET_KEY}`,
      "Provider-Config-Key": connection.providerConfigKey,
      "Connection-Id": connection.connectionId,
      "Content-Type": "application/json",
    },
    body,
  });
}

function jsonRequest({ base, method, path: pathSuffix, headers, body }) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathSuffix, base);
    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request(
      {
        host: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        method,
        path: url.pathname + url.search,
        headers,
        timeout: 30_000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = { _raw: text };
          }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
          } else {
            const err = new Error(
              `${method} ${pathSuffix} → HTTP ${res.statusCode}: ${text.slice(0, 200)}`,
            );
            err.statusCode = res.statusCode;
            err.body = parsed;
            reject(err);
          }
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timeout")));
    if (body) {
      req.write(typeof body === "string" ? body : JSON.stringify(body));
    }
    req.end();
  });
}

// ── Action handlers ────────────────────────────────────────────────

async function gmailFetchEmails(args = {}) {
  const conn = await getConnectionId("gmail");

  // List recent message IDs first — Gmail's list endpoint only returns
  // IDs; the full payload requires a follow-up GET per message.
  const params = new URLSearchParams();
  // OpenHuman sends `max_results` (snake_case) and `query` (Gmail
  // search syntax: `after:1234567890` for incremental sync).
  if (args.max_results) params.set("maxResults", String(args.max_results));
  if (args.query) params.set("q", String(args.query));
  if (args.page_token) params.set("pageToken", String(args.page_token));
  // We only want primary inbox by default — match Composio behaviour.
  if (!args.label_ids && !params.has("labelIds")) {
    params.set("labelIds", "INBOX");
  }

  const listResp = await nangoProxy(
    "GET",
    `/gmail/v1/users/me/messages?${params.toString()}`,
    conn,
  );
  const messageStubs = Array.isArray(listResp?.messages) ? listResp.messages : [];

  // Fetch each in parallel — Gmail tolerates ~10-25 concurrent requests
  // per user. The default page_size is 25 so this is a single batch.
  const fullMessages = await Promise.all(
    messageStubs.map(async ({ id }) => {
      try {
        return await nangoProxy(
          "GET",
          `/gmail/v1/users/me/messages/${id}?format=full`,
          conn,
        );
      } catch (err) {
        console.warn(`[nango-adapter] gmail fetch ${id}: ${err.message}`);
        return null;
      }
    }),
  );

  // Reshape each Gmail message into the bespoke Composio envelope that
  // OpenHuman's `reshape_message()` post-processor expects (see
  // `src/openhuman/composio/providers/gmail/post_process.rs`).
  // Composio adds non-Gmail top-level fields (`messageId`, `sender`,
  // `subject`, `to`, `messageTimestamp`, `messageText`) that the slim
  // envelope's `from`/`subject`/`date`/`markdown` are derived from.
  // Without these the ingest pipeline sees a null date, returns None
  // from `raw_to_email_message`, and the chunk count is 0.
  const enriched = fullMessages
    .filter((m) => m && m.id)
    .map((m) => {
      const subject = headerValue(m, "Subject") || "";
      const sender = headerValue(m, "From") || "";
      const to = headerValue(m, "To") || "";
      const cc = headerValue(m, "Cc") || "";
      // internalDate is epoch ms (as a string). The slim envelope's
      // `date` field is fed verbatim to `parse_message_date`, which
      // accepts numeric strings as epoch ms.
      const messageTimestamp = typeof m.internalDate === "string" ? m.internalDate : "";
      return {
        ...m,
        messageId: m.id,
        threadId: m.threadId,
        labelIds: m.labelIds || [],
        subject,
        sender,
        to,
        cc,
        messageTimestamp,
        messageText: extractPlainText(m),
      };
    });

  return {
    successful: true,
    data: {
      messages: enriched,
      nextPageToken: listResp?.nextPageToken,
      resultSizeEstimate: listResp?.resultSizeEstimate ?? enriched.length,
    },
    costUsd: 0,
  };
}

// Pick a value out of Gmail's `payload.headers[]` by name
// (case-insensitive). Composio normalizes Subject/From/To/Date this way
// so OpenHuman's post-processor can read them as top-level slim-envelope
// fields without diving into the MIME tree.
function headerValue(msg, name) {
  const headers = msg?.payload?.headers;
  if (!Array.isArray(headers)) return "";
  const wanted = name.toLowerCase();
  for (const h of headers) {
    if (h?.name && h.name.toLowerCase() === wanted && typeof h.value === "string") {
      return h.value;
    }
  }
  return "";
}

// Walk Gmail's MIME tree under `payload.parts[]` and return the first
// `text/plain` body found, base64url-decoded. Falls back to the HTML
// part stripped of tags if no plain text exists; falls back to "" if
// neither is present (rare).
function extractPlainText(msg) {
  const payload = msg.payload || {};

  // Single-part message — body is right on payload.
  if (payload.body?.data && !payload.parts) {
    return decodeBase64Url(payload.body.data);
  }

  // Multipart — DFS preferring text/plain over text/html.
  const stack = [payload];
  let htmlFallback = null;
  while (stack.length) {
    const node = stack.pop();
    const mime = (node.mimeType || "").toLowerCase();
    if (mime === "text/plain" && node.body?.data) {
      return decodeBase64Url(node.body.data);
    }
    if (mime === "text/html" && node.body?.data && !htmlFallback) {
      htmlFallback = stripHtml(decodeBase64Url(node.body.data));
    }
    if (Array.isArray(node.parts)) {
      // Preserve order with unshift so plain-text parts win in
      // typical MIME layouts (plain first, html second).
      for (let i = node.parts.length - 1; i >= 0; i--) {
        stack.push(node.parts[i]);
      }
    }
  }
  return htmlFallback || "";
}

function decodeBase64Url(s) {
  // Gmail returns base64url (RFC 4648 §5): `-_` instead of `+/`, no padding.
  const normalized = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  try {
    return Buffer.from(normalized + pad, "base64").toString("utf8");
  } catch {
    return "";
  }
}

function stripHtml(html) {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ── Public entry ──────────────────────────────────────────────────

const ACTION_HANDLERS = {
  GMAIL_FETCH_EMAILS: gmailFetchEmails,
};

export function isHandled(action) {
  return Object.prototype.hasOwnProperty.call(ACTION_HANDLERS, action);
}

export async function executeAction(action, args) {
  if (!NANGO_SECRET_KEY) {
    return {
      successful: false,
      error: "[nango-adapter] NANGO_SECRET_KEY not set — check ~/nango-local/.adapter-env",
    };
  }
  const handler = ACTION_HANDLERS[action];
  if (!handler) {
    return {
      successful: false,
      error: `[nango-adapter] action not implemented yet: ${action}`,
    };
  }
  try {
    return await handler(args || {});
  } catch (err) {
    return {
      successful: false,
      error: `[nango-adapter] ${action} failed: ${err.message}`,
    };
  }
}
