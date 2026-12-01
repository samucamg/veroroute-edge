import { Hono } from "hono";
import { cors } from "hono/cors";
import { listAllAvailableModels } from "./config/modelRegistry";
import { formatAnthropicToOpenAI, createOpenAIToAnthropicTransformStream } from "./adapters/anthropic";
import { applyContextCompression } from "./compression/pipeline";
import { applyModalityBridge } from "./modality/bridge";
import { dispatchWithCascade } from "./routing/cascade";
import { augmentRequestWithWebSearch, dispatchSearch } from "./search/dispatcher";
import { fetchWithJinaReader } from "./search/jina";
import { handleGenerateImages, handleEditImages } from "./adapters/images";
import { handleAudioSpeech, handleAudioTranscriptions, handleAudioTranslations } from "./adapters/audio";
import {
  discoverCompanionProject,
  exchangeAntigravityCode,
  fetchGoogleUserEmail,
  getAntigravityAuthUrl,
  refreshAntigravityToken,
  upsertAntigravityAccount,
} from "./oauth/antigravity";
import { ANTIGRAVITY_PUBLIC_CONFIG } from "./config/constants";
import { executeMcpTool, handleMcpSse, MCP_TOOLS_LIST } from "./mcp/server";
import { renderDashboardHtml } from "./ui/dashboard";
import { adminRouter } from "./admin/routes";
import { APP_VERSION, APP_COMMIT_SHA, UPSTREAM_REPO_URL, UPSTREAM_AUTHOR } from "./config/version";
import {
  extractBearer,
  getAuthSetupState,
  maskSecret,
  resolvePrincipal,
  unauthorized,
  forbidden,
  isModelAllowed,
  recordVirtualKeyUse,
} from "./admin/auth";
import { buildEffectiveCombos, getAdminConfig, getAntigravityOAuthCredentials, invalidateCache, mutateAdminConfig } from "./admin/store";
import { getLiveModelsCatalog, invalidateLiveModelsCache } from "./admin/liveCatalog";
import type { AnthropicMessagesRequest } from "./types/anthropic";
import type { ChatCompletionRequest } from "./types/openai";
import type { EnvBindings } from "./types/provider";
import type { SearchRequest } from "./types/search";

type Variables = { principal: import("./admin/auth").AuthPrincipal };
const app = new Hono<{ Bindings: EnvBindings; Variables: Variables }>();

function safeExecutionCtx(c: { readonly executionCtx: { waitUntil(promise: Promise<unknown>): void } }): { waitUntil(promise: Promise<unknown>): void } | undefined {
  try {
    return c.executionCtx as unknown as { waitUntil(promise: Promise<unknown>): void };
  } catch {
    return undefined;
  }
}

// B4: Restrict admin & auth-bootstrap CORS to same-origin (dashboard only)
app.use("/api/admin/*", async (c, next) => {
  const origin = c.req.header("Origin") || "";
  const host = c.req.header("Host") || "";
  // Allow if same origin or no origin (non-browser / curl)
  const allowed = !origin || origin.includes(host) || origin === "null";
  if (c.req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": allowed ? origin || "*" : "",
        "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Max-Age": "86400",
      },
    });
  }
  await next();
  if (allowed && origin) {
    c.header("Access-Control-Allow-Origin", origin);
  }
});

app.use("/api/auth/*", async (c, next) => {
  const origin = c.req.header("Origin") || "";
  const host = c.req.header("Host") || "";
  const allowed = !origin || (host ? origin.includes(host) : false) || origin === "null";
  if (c.req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": allowed ? origin || "*" : "",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400",
      },
    });
  }
  await next();
  if (allowed && origin) {
    c.header("Access-Control-Allow-Origin", origin);
  }
});

// ---------------------------------------------------------------------------
// CORS — required for browser clients and IDEs
// ---------------------------------------------------------------------------
app.use(
  "*",
  cors({
    origin: "*",
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowHeaders: ["*"],
    exposeHeaders: ["*"],
  })
);

// ---------------------------------------------------------------------------
// AUTH MIDDLEWARE — /v1/* routes
// Requires AUTH_TOKEN to be configured (fail-closed). Virtual keys respected.
// Sets c.set("principal", ...) for downstream enforcement.
// ---------------------------------------------------------------------------
app.use("/v1/*", async (c, next) => {
  const token = extractBearer(c);
  const principal = await resolvePrincipal(c, token);
  if (!principal) return unauthorized();
  c.set("principal", principal);
  // Record usage non-blocking
  // recordVirtualKeyUse — no-op (counters moved to DO/Analytics)
  return next();
});

// ---------------------------------------------------------------------------
// AUTH MIDDLEWARE — /api/oauth/antigravity/* (admin-only, Bearer required)
// /callback is exempt from auth because Google redirects the browser there.
// /authorize and /import require the admin Bearer.
// ---------------------------------------------------------------------------
app.use("/api/oauth/antigravity/authorize", async (c, next) => {
  const principal = await resolvePrincipal(c, extractBearer(c));
  if (!principal || principal.kind !== "master") return unauthorized();
  return next();
});

app.use("/api/oauth/antigravity/import", async (c, next) => {
  const principal = await resolvePrincipal(c, extractBearer(c));
  if (!principal || principal.kind !== "master") return unauthorized();
  return next();
});

// ---------------------------------------------------------------------------
// AUTH MIDDLEWARE — /api/mcp/* (requires ENABLE_MCP_SERVER + Bearer)
// ---------------------------------------------------------------------------
app.use("/api/mcp/*", async (c, next) => {
  if (c.env.ENABLE_MCP_SERVER !== "true") {
    return c.json({ error: { message: "Servidor MCP desabilitado. Defina ENABLE_MCP_SERVER=true para habilitar." } }, 404);
  }
  const principal = await resolvePrincipal(c, extractBearer(c));
  if (!principal) return unauthorized();
  return next();
});

// ---------------------------------------------------------------------------
// VS Code token alias: /api/v1/vscode/:token/* → /v1/...
// ---------------------------------------------------------------------------
app.all("/api/v1/vscode/:token/*", async (c) => {
  const path = c.req.path.replace(/^\/api\/v1\/vscode\/[^\/]+/, "/v1");
  const url = new URL(c.req.url);
  url.pathname = path;
  const newReq = new Request(url.toString(), c.req.raw);
  return app.fetch(newReq, c.env, safeExecutionCtx(c) as any);
});

// ---------------------------------------------------------------------------
// Upstream & Version headers on all responses
// ---------------------------------------------------------------------------
app.use("*", async (c, next) => {
  await next();
  c.header("X-VeroRoute-Version", APP_VERSION);
  c.header("X-VeroRoute-Commit", APP_COMMIT_SHA);
  c.header("X-VeroRoute-Upstream", UPSTREAM_REPO_URL);
});

// ---------------------------------------------------------------------------
// ROOT — Dashboard
// ---------------------------------------------------------------------------
app.get("/", (c) => c.html(renderDashboardHtml()));

// ---------------------------------------------------------------------------
// Health check (public — status, version and upstream origin)
// ---------------------------------------------------------------------------
app.get("/health", (c) =>
  c.json({
    status: "ok",
    engine: "veroroute-edge",
    version: APP_VERSION,
    commit: APP_COMMIT_SHA,
    upstream: UPSTREAM_REPO_URL,
    author: UPSTREAM_AUTHOR,
    architecture: "Cloudflare Workers Serverless",
    timestamp: new Date().toISOString(),
  })
);

// ---------------------------------------------------------------------------
// First-Run Setup — status & one-time bootstrap into KV (when no AUTH_TOKEN exists)
// ---------------------------------------------------------------------------
app.get("/api/auth/status", async (c) => {
  const state = await getAuthSetupState(c.env);
  return c.json({
    ok: true,
    configured: state.configured,
    needsSetup: !state.configured,
    canBootstrap: !state.configured && state.hasKV,
  });
});

app.post("/api/auth/bootstrap", async (c) => {
  const origin = c.req.header("Origin") || "";
  const host =
    c.req.header("Host") ||
    (() => {
      try {
        return new URL(c.req.url).host;
      } catch {
        return "";
      }
    })();
  if (origin && origin !== "null") {
    let sameOrigin = false;
    if (host) {
      try {
        sameOrigin = new URL(origin).host === host;
      } catch {
        sameOrigin = origin.includes(host);
      }
    }
    if (!sameOrigin) {
      return c.json(
        { error: { message: "Requisição cross-origin não permitida para bootstrap.", type: "forbidden" } },
        403
      );
    }
  }

  if (!c.env.OMNI_KEYS) {
    return c.json(
      {
        error: {
          message:
            "Namespace KV OMNI_KEYS não vinculado. Configure a variável AUTH_TOKEN manualmente em Settings → Variables and Secrets no Cloudflare Dashboard e clique em Deploy.",
          type: "kv_unavailable",
        },
      },
      503
    );
  }

  invalidateCache();
  const state = await getAuthSetupState(c.env);
  if (state.configured) {
    return c.json(
      {
        error: {
          message:
            "Instância já configurada. Faça login com seu AUTH_TOKEN atual ou altere a senha na aba Administração.",
          type: "already_configured",
        },
      },
      403
    );
  }

  const body = (await c.req.json().catch(() => ({}))) as { token?: unknown };
  const token = typeof body.token === "string" ? body.token.trim() : "";
  if (token.length < 4) {
    return c.json(
      { error: { message: "A senha deve ter pelo menos 4 caracteres.", type: "validation" } },
      400
    );
  }

  try {
    await mutateAdminConfig(c.env, (cfg) => {
      if ((cfg.authToken && cfg.authToken.trim()) || (c.env.AUTH_TOKEN && c.env.AUTH_TOKEN.trim())) {
        throw new Error("ALREADY_CONFIGURED");
      }
      cfg.authToken = token;
    });
  } catch (err: unknown) {
    if (err instanceof Error && err.message === "ALREADY_CONFIGURED") {
      return c.json(
        {
          error: {
            message:
              "Instância já configurada. Faça login com seu AUTH_TOKEN atual ou altere a senha na aba Administração.",
            type: "already_configured",
          },
        },
        403
      );
    }
    throw err;
  }

  return c.json({
    ok: true,
    preview: maskSecret(token),
    message: "Senha do administrador criada e salva no KV com sucesso.",
  });
});

// ---------------------------------------------------------------------------
// GET /v1/models — A-8: includes dynamic combos from admin config
// ---------------------------------------------------------------------------
app.get("/v1/models", async (c) => {
  const adminCfg = await getAdminConfig(c.env);
  const ctx = safeExecutionCtx(c);
  const forceRefresh = c.req.query("refresh") === "1" || c.req.query("live") === "1";
  const liveCatalog = await getLiveModelsCatalog(c.env, adminCfg, {
    forceRefresh,
    refreshIfMissing: true,
    includeKeyless: forceRefresh,
    ctx,
  });

  const effectiveCombos = buildEffectiveCombos(adminCfg, liveCatalog.forRegistry);
  const comboModels = Object.values(effectiveCombos)
    .filter((cb) => cb.enabled)
    .map((cb) => ({
      id: cb.id,
      object: "model",
      created: 1710000000,
      owned_by: "veroroute-combos",
      description: cb.description,
    }));

  const activeModels = listAllAvailableModels(adminCfg, liveCatalog.forRegistry).map((m) => ({
    id: m.modelId,
    object: "model",
    created: 1710000000,
    owned_by: m.owned_by || m.providerId,
    permission: [],
    root: m.modelId,
    parent: null,
    source: m.source,
    ...(m.verifiedAt ? { verified_at: m.verifiedAt } : {}),
    pricing: m.pricing,
    context_length: m.context_length,
    capabilities: m.capabilities,
  }));

  return c.json({ object: "list", data: [...comboModels, ...activeModels] });
});

// ---------------------------------------------------------------------------
// POST /v1/chat/completions
// ---------------------------------------------------------------------------
app.post("/v1/chat/completions", async (c) => {
  try {
    let body = (await c.req.json()) as ChatCompletionRequest;

    // A-2: enforce allowedModels for virtual keys
    const principal = c.get("principal") as import("./admin/auth").AuthPrincipal | null | undefined;
    if (principal && body.model && !isModelAllowed(principal, body.model)) {
      return forbidden(body.model);
    }

    if (c.env.ENABLE_MODALITY_BRIDGE !== "false") {
      body = await applyModalityBridge(body, c.env);
    }
    body = await augmentRequestWithWebSearch(body, c.env);
    if (c.env.ENABLE_CONTEXT_COMPRESSION !== "false") {
      body = applyContextCompression(body, body.output_style || c.env.DEFAULT_OUTPUT_STYLE);
    }
    const _keyId = (c.get("principal") as { id: string } | null)?.id;
    return await dispatchWithCascade(body, c.env, safeExecutionCtx(c) as any, c.get('principal') as any);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return new Response(
      JSON.stringify({ error: { message: msg, type: "internal_error" } }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
});

// ---------------------------------------------------------------------------
// POST /v1/messages (Anthropic native)
// ---------------------------------------------------------------------------
app.post("/v1/messages", async (c) => {
  try {
    const body = (await c.req.json()) as AnthropicMessagesRequest;
    const openAIBody = formatAnthropicToOpenAI(body);
    const stream = body.stream ?? false;
    const _princId = (c.get("principal") as { id: string } | null)?.id;
    const response = await dispatchWithCascade(openAIBody, c.env, safeExecutionCtx(c) as any, c.get('principal') as any);
    if (stream) {
      const transformer = createOpenAIToAnthropicTransformStream(body.model);
      const outStream = response.body ? response.body.pipeThrough(transformer) : null;
      return new Response(outStream, {
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
      });
    }
    const data = (await response.json()) as Record<string, unknown>;
    return c.json(data);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return c.json({ type: "error", error: { type: "api_error", message: msg } }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /v1/responses (partial OpenAI Responses API compatibility)
// ---------------------------------------------------------------------------
app.post("/v1/responses", async (c) => {
  const body = (await c.req.json()) as Record<string, unknown>;
  const chatReq: ChatCompletionRequest = {
    model: body.model as string,
    messages: body.input ? [{ role: "user", content: body.input as string }] : (body.messages as ChatCompletionRequest["messages"]) || [],
    temperature: body.temperature as number | undefined,
    max_tokens: (body.max_output_tokens as number | undefined) || (body.max_tokens as number | undefined),
    stream: body.stream as boolean | undefined,
  };
  const _rspKeyId = (c.get("principal") as { id: string } | null)?.id;
  return dispatchWithCascade(chatReq, c.env, safeExecutionCtx(c) as any, c.get('principal') as any);
});

// ---------------------------------------------------------------------------
// POST /v1/search
// ---------------------------------------------------------------------------
app.post("/v1/search", async (c) => {
  try {
    const body = (await c.req.json()) as SearchRequest;
    if (!body.query) return c.json({ error: { message: "Parâmetro 'query' é obrigatório" } }, 400);
    return c.json(await dispatchSearch(body, c.env));
  } catch (err: unknown) {
    return c.json({ error: { message: err instanceof Error ? err.message : String(err) } }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /v1/web/fetch
// ---------------------------------------------------------------------------
app.post("/v1/web/fetch", async (c) => {
  try {
    const body = (await c.req.json()) as { url: string };
    if (!body.url) return c.json({ error: { message: "Parâmetro 'url' é obrigatório" } }, 400);
    return c.json(await fetchWithJinaReader(body.url));
  } catch (err: unknown) {
    return c.json({ error: { message: err instanceof Error ? err.message : String(err) } }, 500);
  }
});

// ---------------------------------------------------------------------------
// Images & Audio
// ---------------------------------------------------------------------------
app.post("/v1/images/generations", handleGenerateImages);
app.post("/v1/images/edits", handleEditImages);
app.post("/v1/audio/speech", handleAudioSpeech);
app.post("/v1/audio/transcriptions", handleAudioTranscriptions);
app.post("/v1/audio/translations", handleAudioTranslations);

// ---------------------------------------------------------------------------
// OAuth — Antigravity / Google Cloud Code Assist
// /authorize and /import are protected by admin middleware above.
// /callback is public (Google browser redirect) but validates state nonce.
// ---------------------------------------------------------------------------
app.get("/api/oauth/antigravity/authorize", async (c) => {
  const redirectUri = "http://127.0.0.1:443/callback";
  const { clientId } = await getAntigravityOAuthCredentials(c.env);

  // Generate a one-time state nonce (M-5) scoped to this worker isolate session
  const state = crypto.randomUUID();
  if (c.env.OMNI_KEYS) {
    // Store with 10-minute TTL so stale states auto-expire
    await c.env.OMNI_KEYS.put(`oauth_state:${state}`, "1", { expirationTtl: 600 });
  }

  const authUrl = getAntigravityAuthUrl(redirectUri, state, clientId);
  return c.redirect(authUrl);
});

app.get("/api/oauth/antigravity/callback", async (c) => {
  const code = c.req.query("code");
  const state = c.req.query("state");

  if (!code) return c.text("Código de autorização não fornecido pelo Google.", 400);

  // Validate and consume the state nonce (M-5)
  if (c.env.OMNI_KEYS) {
    if (!state) return c.text("Parâmetro state ausente — possível ataque CSRF.", 400);
    const stored = await c.env.OMNI_KEYS.get(`oauth_state:${state}`);
    if (!stored) return c.text("State inválido ou expirado. Inicie o fluxo novamente.", 400);
    await c.env.OMNI_KEYS.delete(`oauth_state:${state}`);
  }

  if (!c.env.OMNI_KEYS) {
    // A-10: explicit error when KV unavailable
    return c.text("OMNI_KEYS não configurado — não é possível persistir tokens OAuth.", 503);
  }

  const redirectUri = "http://127.0.0.1:443/callback";

  try {
    const { clientId, clientSecret } = await getAntigravityOAuthCredentials(c.env);
    const tokens = await exchangeAntigravityCode(code, redirectUri, clientId, clientSecret);
    
    // Suporte a Multi-Contas: Salvamos no pool sem duplicar refresh_token ou email
    await upsertAntigravityAccount(c.env, {
      refreshToken: tokens.refresh_token,
      projectId: tokens.project_id || "",
      email: tokens.email || "",
    });
    await invalidateLiveModelsCache(c.env, "antigravity");

    return c.html(`<html><body style="font-family:sans-serif;background:#0b0f19;color:#fff;padding:2rem;text-align:center">
      <h2 style="color:#10b981">✅ Conta Google Conectada com Sucesso!</h2>
      <p style="color:#94a3b8;margin:1rem 0">${tokens.email ? `Conta: <b>${tokens.email}</b> · ` : ""}Projeto GCP: <code>${tokens.project_id ?? "auto"}</code></p>
      <a href="/" style="color:#38bdf8">⬅ Voltar ao Dashboard</a>
    </body></html>`);
  } catch (err: unknown) {
    return c.text(`Erro na troca de token: ${err instanceof Error ? err.message : String(err)}`, 500);
  }
});

app.post("/api/oauth/antigravity/import", async (c) => {
  const body = (await c.req.json()) as { token: string };
  if (!body.token) return c.json({ ok: false, error: "Token vazio" }, 400);

  const inputStr = body.token.trim();
  
  // Se parece com uma URL do localhost com code=...
  if (inputStr.includes("code=") || inputStr.startsWith("http")) {
    try {
      const url = new URL(inputStr.startsWith("http") ? inputStr : `http://dummy?${inputStr}`);
      const code = url.searchParams.get("code") || inputStr;
      const redirectUri = "http://127.0.0.1:443/callback";
      const { clientId, clientSecret } = await getAntigravityOAuthCredentials(c.env);
      const tokens = await exchangeAntigravityCode(code, redirectUri, clientId, clientSecret);
      
      await upsertAntigravityAccount(c.env, {
        refreshToken: tokens.refresh_token,
        projectId: tokens.project_id || "",
        email: tokens.email || "",
      });
      await invalidateLiveModelsCache(c.env, "antigravity");

      return c.json({ ok: true, message: `Autenticado com sucesso!${tokens.email ? ` Conta: ${tokens.email} ·` : ""} Projeto: ${tokens.project_id || "auto"}` });
    } catch (err: unknown) {
      return c.json({ ok: false, error: `Falha na troca de código: ${err instanceof Error ? err.message : String(err)}` }, 400);
    }
  }

  let refreshToken = inputStr;
  let projectId = "";
  let email = "";

  if (refreshToken.startsWith("{")) {
    try {
      const parsed = JSON.parse(refreshToken) as Record<string, string>;
      refreshToken = parsed.refresh_token || parsed.token || "";
      projectId = parsed.project_id || parsed.cloudaicompanionProject || "";
      email = parsed.email || "";
    } catch { /* not JSON — use as-is */ }
  }

  if (!refreshToken) {
    return c.json({ ok: false, error: "refresh_token ausente ou inválido" }, 400);
  }

  try {
    const { clientId, clientSecret } = await getAntigravityOAuthCredentials(c.env);
    const renewed = await refreshAntigravityToken(refreshToken, clientId, clientSecret);
    if (!projectId) {
      projectId = await discoverCompanionProject(renewed.access_token).catch(() => "");
    }
    if (!email) {
      email = await fetchGoogleUserEmail(renewed.access_token).catch(() => "");
    }
    if (!projectId) {
      projectId = ANTIGRAVITY_PUBLIC_CONFIG.defaultProjectId;
    }
  } catch (err: unknown) {
    return c.json(
      { ok: false, error: `Refresh token inválido ou recusado pelo Google: ${err instanceof Error ? err.message : String(err)}` },
      400
    );
  }

  await upsertAntigravityAccount(c.env, { refreshToken, projectId, email });
  await invalidateLiveModelsCache(c.env, "antigravity");
  
  return c.json({ ok: true, message: `Credenciais do Antigravity validadas e salvas no pool.${email ? ` Conta: ${email} ·` : ""} Projeto: ${projectId}` });
});

// ---------------------------------------------------------------------------
// MCP Server — protected by middleware above (ENABLE_MCP_SERVER + Bearer)
// ---------------------------------------------------------------------------
app.get("/api/mcp/sse", (c) => handleMcpSse(c.env));

app.post("/api/mcp/messages", async (c) => {
  const body = (await c.req.json()) as { method: string; id: unknown; params?: { name: string; arguments: Record<string, unknown> } };
  if (body.method === "tools/list") {
    return c.json({ jsonrpc: "2.0", id: body.id, result: { tools: MCP_TOOLS_LIST } });
  }
  if (body.method === "tools/call") {
    try {
      const res = await executeMcpTool(body.params!.name, body.params!.arguments, c.env);
      return c.json({ jsonrpc: "2.0", id: body.id, result: res });
    } catch (e: unknown) {
      return c.json({ jsonrpc: "2.0", id: body.id, error: { message: e instanceof Error ? e.message : String(e) } }, 500);
    }
  }
  return c.json({ jsonrpc: "2.0", id: body.id, result: {} });
});

// ---------------------------------------------------------------------------
// Admin API
// ---------------------------------------------------------------------------
app.route("/api/admin", adminRouter);

export default app;