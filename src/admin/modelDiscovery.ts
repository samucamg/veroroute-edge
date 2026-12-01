/**
 * Descoberta Unificada de Modelos Upstream (Model Discovery Pipeline)
 *
 * Concentra e padroniza a listagem de modelos para todos os provedores:
 *  - Provedores com endpoints dinâmicos (OpenAI, OpenRouter, Groq, Cerebras, Pollinations, Antigravity, Gemini);
 *  - Provedores sem endpoints públicos de listagem (Kiro, Azure sem endpoint configurado, Bedrock sem proxy)
 *    declarando explicitamente discoverySupported: false.
 */

import { ANTIGRAVITY_PUBLIC_CONFIG } from "@/config/constants";
import { getStaticCatalog } from "@/config/modelRegistry";
import { PROVIDER_REGISTRY } from "@/config/providers";
import {
  GEMINI_NATIVE_BASE_URL,
  GEMINI_OPENAI_COMPAT_BASE_URL,
  buildModelsUrl,
  extractModelIds,
  isGoogleAiStudioKey,
  normalizeProviderId,
  resolveGeminiSurface,
  stripTrailingSlashes,
} from "@/config/providerAliases";
import { getProviderCredentials } from "@/routing/keyPool";
import type { EnvBindings } from "@/types/provider";

export { GEMINI_NATIVE_BASE_URL, GEMINI_OPENAI_COMPAT_BASE_URL };

/** Resultado padronizado de uma tentativa de descoberta upstream. */
export interface DiscoveryResult {
  models: string[];
  error: string | null;
  /** "upstream" = lista real da API; "catalog" = catálogo local de fallback. */
  source: "upstream" | "catalog";
  /** Diagnóstico por tentativa (status HTTP / formato da resposta). */
  attempts?: string[];
  /** Indica explicitamente se o provedor suporta endpoint de descoberta dinâmica. */
  discoverySupported: boolean;
  /** Último status HTTP observado na tentativa upstream (quando aplicável). */
  lastHttpStatus?: number;
}

export interface DiscoverCredentials {
  apiKey?: string;
  accountId?: string;
  baseUrl?: string;
  authType?: string;
  headerName?: string;
  protocol?: string;
  env?: EnvBindings;
}

const MAX_AGY_DISCOVERY_ACCOUNTS = 5;
const MAX_KEY_DISCOVERY_RETRIES = 3;
const MAX_DISCOVERY_PAGES = 5;

function isAntigravityCredentialBlob(v: string): boolean {
  const t = (v || "").trim();
  return t.startsWith("{") || t.startsWith("1//");
}

function isRetryableAuthOrRateStatus(status?: number): boolean {
  return status === 401 || status === 403 || status === 429;
}

// ---------------------------------------------------------------------------
// Cloud Code Assist (Antigravity CLI / "agy")
// ---------------------------------------------------------------------------

const ANTIGRAVITY_FALLBACK_HOST = "https://cloudcode-pa.googleapis.com";

function orderAntigravityModels(ids: string[], payload: any): string[] {
  const available = new Set(ids);
  const ordered: string[] = [];

  const push = (id: unknown) => {
    if (typeof id !== "string") return;
    const clean = id.trim().replace(/^models\//, "").trim();
    if (!clean || /^(tab_|chat_)/i.test(clean)) return;
    if (available.has(clean) && !ordered.includes(clean)) ordered.push(clean);
  };

  const sorts = Array.isArray(payload?.agentModelSorts) ? payload.agentModelSorts : [];
  const recommended = sorts.filter(
    (sort: any) => String(sort?.displayName || "").toLowerCase() === "recommended"
  );
  const others = sorts.filter((sort: any) => !recommended.includes(sort));

  for (const sort of [...recommended, ...others]) {
    for (const group of sort?.groups || []) {
      for (const modelId of group?.modelIds || []) push(modelId);
    }
  }

  push(payload?.defaultAgentModelId);
  for (const id of [...available].sort()) push(id);

  return ordered;
}

function antigravityPayload(json: any): any {
  if (json && typeof json === "object" && json.response && typeof json.response === "object") {
    if (json.response.models || json.response.availableModels || json.response.available_models) {
      return json.response;
    }
  }
  return json;
}

export async function fetchAntigravityAvailableModels(
  accessToken: string,
  projectId?: string,
  timeoutMs = 8000,
  overrideBaseUrl?: string
): Promise<DiscoveryResult> {
  if (!accessToken) {
    return {
      models: getStaticCatalog("antigravity"),
      error: "Access token do Antigravity ausente",
      source: "catalog",
      discoverySupported: true,
      attempts: [],
    };
  }

  const project = (projectId || ANTIGRAVITY_PUBLIC_CONFIG.defaultProjectId || "").trim();
  const body = JSON.stringify(project ? { project } : {});
  const attempts: string[] = [];
  let lastError: string | null = null;
  let lastHttpStatus: number | undefined;

  const primaryHost = overrideBaseUrl && overrideBaseUrl.trim()
    ? stripTrailingSlashes(overrideBaseUrl.trim())
    : ANTIGRAVITY_PUBLIC_CONFIG.runtimeBaseUrl;
  const hosts = primaryHost === ANTIGRAVITY_FALLBACK_HOST
    ? [primaryHost]
    : [primaryHost, ANTIGRAVITY_FALLBACK_HOST];

  for (let idx = 0; idx < hosts.length; idx++) {
    const host = hosts[idx];
    const shortHost = host.replace("https://", "");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let canFallbackToNonDaily = false;
    try {
      const res = await fetch(host + ANTIGRAVITY_PUBLIC_CONFIG.fetchAvailableModelsPath, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": ANTIGRAVITY_PUBLIC_CONFIG.userAgent,
        },
        body,
        signal: controller.signal,
      });

      lastHttpStatus = res.status;
      const rawBody = await res.text().catch(() => "");

      if (!res.ok) {
        const detail = rawBody.replace(/\s+/g, " ").slice(0, 140);
        attempts.push(`${shortHost} HTTP ${res.status}${detail ? " — " + detail : ""}`);
        lastError = `Cloud Code Assist HTTP ${res.status} (${shortHost})`;
        // Nunca fazer fallback para cloudcode-pa (non-daily) em 400/401/403/429
        if (res.status >= 500) {
          canFallbackToNonDaily = true;
          continue;
        }
        break;
      }

      let json: any = null;
      try {
        json = JSON.parse(rawBody);
      } catch {
        attempts.push(`${shortHost} HTTP 200 mas resposta não-JSON: ${rawBody.replace(/\s+/g, " ").slice(0, 120)}`);
        lastError = "Cloud Code Assist devolveu resposta não-JSON";
        break;
      }

      const payload = antigravityPayload(json);
      const raw = extractModelIds(payload).filter((id) => !/^(tab_|chat_)/i.test(id));

      if (raw.length > 0) {
        const models = orderAntigravityModels(raw, payload);
        if (models.length > 0) {
          return {
            models,
            error: null,
            source: "upstream",
            discoverySupported: true,
            attempts,
            lastHttpStatus: res.status,
          };
        }
      }

      attempts.push(`${shortHost} HTTP 200 sem modelos`);
      lastError = "Cloud Code Assist respondeu sem modelos";
      break;
    } catch (err: any) {
      const detail = err?.name === "AbortError" ? `timeout ${timeoutMs}ms` : err?.message || String(err);
      attempts.push(`${shortHost} falhou — ${detail}`);
      lastError = err?.name === "AbortError" ? `Timeout ao consultar Cloud Code Assist (${timeoutMs}ms)` : detail;
      canFallbackToNonDaily = true;
    } finally {
      clearTimeout(timer);
    }

    if (!canFallbackToNonDaily) break;
  }

  return {
    models: getStaticCatalog("antigravity"),
    error: lastError || "Falha na descoberta Antigravity",
    source: "catalog",
    discoverySupported: true,
    attempts,
    lastHttpStatus,
  };
}

// ---------------------------------------------------------------------------
// Gemini (AI Studio) — OpenAI Compat & Nativo
// ---------------------------------------------------------------------------

export async function fetchGeminiOpenAICompatModels(
  baseUrl: string,
  apiKey: string,
  timeoutMs = 8000
): Promise<DiscoveryResult> {
  const url = buildModelsUrl(baseUrl || GEMINI_OPENAI_COMPAT_BASE_URL);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        Accept: "application/json",
        Authorization: apiKey ? `Bearer ${apiKey}` : "",
      },
      signal: controller.signal,
    });

    if (!res.ok) {
      const errJson: any = await res.json().catch(() => ({}));
      return {
        models: getStaticCatalog("gemini"),
        error: errJson?.error?.message || `Google OpenAI-compat HTTP ${res.status}`,
        source: "catalog",
        discoverySupported: true,
        attempts: [`${url} HTTP ${res.status}`],
        lastHttpStatus: res.status,
      };
    }

    const json: any = await res.json().catch(() => ({}));
    const models = extractModelIds(json);
    return {
      models: models.length > 0 ? models : getStaticCatalog("gemini"),
      error: models.length > 0 ? null : "Resposta da camada OpenAI-compat sem modelos",
      source: models.length > 0 ? "upstream" : "catalog",
      discoverySupported: true,
      attempts: [`${url} HTTP ${res.status} (${models.length} modelos)`],
      lastHttpStatus: res.status,
    };
  } catch (err: any) {
    return {
      models: getStaticCatalog("gemini"),
      error: err?.name === "AbortError" ? `Timeout ao consultar ${url} (${timeoutMs}ms)` : err?.message || String(err),
      source: "catalog",
      discoverySupported: true,
      attempts: [`${url} falhou`],
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGeminiWithKey(
  requestedGeminiBaseUrl: string,
  apiKey: string,
  timeoutMs: number
): Promise<DiscoveryResult> {
  const geminiUsesOpenAICompat = resolveGeminiSurface(requestedGeminiBaseUrl, apiKey) === "openai";
  const effectiveBaseUrl = geminiUsesOpenAICompat && !/\/openai(?:\/v\d+)?$/i.test(requestedGeminiBaseUrl)
    ? GEMINI_OPENAI_COMPAT_BASE_URL
    : requestedGeminiBaseUrl;

  if (geminiUsesOpenAICompat) {
    return fetchGeminiOpenAICompatModels(effectiveBaseUrl, apiKey, timeoutMs);
  }

  const collected: string[] = [];
  let pageToken: string | undefined;
  let lastHttpStatus: number | undefined;
  const baseClean = stripTrailingSlashes(effectiveBaseUrl);

  for (let page = 0; page < MAX_DISCOVERY_PAGES; page++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const qs = new URLSearchParams({ pageSize: "1000", key: apiKey });
      if (pageToken) qs.set("pageToken", pageToken);
      const res = await fetch(`${baseClean}/models?${qs.toString()}`, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      lastHttpStatus = res.status;
      if (!res.ok) break;
      const json: any = await res.json().catch(() => ({}));
      const pageModels = extractModelIds(json);
      for (const m of pageModels) {
        if (!collected.includes(m)) collected.push(m);
      }
      const next = typeof json?.nextPageToken === "string" ? json.nextPageToken.trim() : "";
      if (!next || next === pageToken) break;
      pageToken = next;
    } catch {
      break;
    } finally {
      clearTimeout(timer);
    }
  }

  if (collected.length > 0) {
    return {
      models: Array.from(new Set(collected)),
      error: null,
      source: "upstream",
      discoverySupported: true,
      lastHttpStatus,
    };
  }

  const compat = await fetchGeminiOpenAICompatModels(GEMINI_OPENAI_COMPAT_BASE_URL, apiKey, timeoutMs);
  if (compat.source === "upstream") return compat;
  return {
    ...compat,
    lastHttpStatus: compat.lastHttpStatus ?? lastHttpStatus,
  };
}

// ---------------------------------------------------------------------------
// Pipeline Centralizado: discoverModels
// ---------------------------------------------------------------------------

export async function discoverModels(
  providerId: string,
  credentials: DiscoverCredentials = {},
  timeoutMs = 8000
): Promise<DiscoveryResult> {
  const id = normalizeProviderId(providerId);
  const apiKey = credentials.apiKey?.trim() || "";
  const baseUrl = stripTrailingSlashes(credentials.baseUrl || "");
  const effectiveBaseUrl = baseUrl || PROVIDER_REGISTRY[id]?.baseUrl || "";

  // 1. Provedores sem suporte a listagem dinâmica upstream
  if (id === "cloudflare-ai" || baseUrl === "workers-ai") {
    return {
      models: getStaticCatalog("cloudflare-ai"),
      error: null,
      source: "catalog",
      discoverySupported: false,
      attempts: ["Cloudflare Workers AI opera via modelos nativos do binding env.AI."],
    };
  }

  if (id === "azure" && (!effectiveBaseUrl || effectiveBaseUrl.includes("openai.azure.com"))) {
    return {
      models: getStaticCatalog("azure"),
      error: "Azure: Configure a URL do seu recurso Azure (ex: https://seu-recurso.openai.azure.com) no campo Endpoint.",
      source: "catalog",
      discoverySupported: false,
      attempts: ["Azure sem endpoint customizado configurado."],
    };
  }

  if (id === "bedrock" && (!effectiveBaseUrl || effectiveBaseUrl.includes("amazonaws.com"))) {
    return {
      models: getStaticCatalog("bedrock"),
      error: apiKey ? null : "AWS Bedrock: Catálogo de Foundation Models disponível. Configure endpoint de proxy para testes.",
      source: "catalog",
      discoverySupported: false,
      attempts: ["AWS Bedrock requer proxy ou SigV4 para consulta dinâmica."],
    };
  }

  if (id === "kiro" && (!effectiveBaseUrl || effectiveBaseUrl.includes("amazonaws.com"))) {
    return {
      models: getStaticCatalog("kiro"),
      error: "Kiro AI: Catálogo estático (sem endpoint público de listagem dinâmica).",
      source: "catalog",
      discoverySupported: false,
      attempts: ["Kiro AI não expõe endpoint público de listagem de modelos."],
    };
  }

  // 2. Google Cloud Code Assist (Antigravity)
  if (id === "antigravity") {
    const explicitAccessToken =
      apiKey && !isAntigravityCredentialBlob(apiKey) && !isGoogleAiStudioKey(apiKey)
        ? apiKey
        : "";

    if (credentials.accountId && credentials.env) {
      const {
        resolveAntigravityAccountById,
        getValidAntigravityAccessToken,
        discoverCompanionProject,
        invalidateAntigravityAccessCache,
      } = await import("@/oauth/antigravity");

      const account = await resolveAntigravityAccountById(credentials.env, credentials.accountId);
      if (!account) {
        return {
          models: getStaticCatalog("antigravity"),
          error: `Conta Antigravity '${credentials.accountId}' não encontrada.`,
          source: "catalog",
          discoverySupported: true,
          attempts: [`Conta ${credentials.accountId} não encontrada`],
        };
      }

      const attempts: string[] = [];
      try {
        let auth = await getValidAntigravityAccessToken(credentials.env, { apiKey: account.apiKey });
        let pid = auth.projectId || account.projectId || "";
        if (!pid) {
          pid = await discoverCompanionProject(auth.accessToken).catch(() => "");
        }
        let result = await fetchAntigravityAvailableModels(auth.accessToken, pid, timeoutMs, baseUrl);
        if (result.attempts?.length) attempts.push(...result.attempts);

        if (result.source !== "upstream" && result.lastHttpStatus === 401) {
          await invalidateAntigravityAccessCache(credentials.env, account.apiKey);
          auth = await getValidAntigravityAccessToken(
            credentials.env,
            { apiKey: account.apiKey },
            { forceRefresh: true }
          );
          pid = auth.projectId || account.projectId || pid;
          result = await fetchAntigravityAvailableModels(auth.accessToken, pid, timeoutMs, baseUrl);
          if (result.attempts?.length) attempts.push(...result.attempts);
        }

        return { ...result, attempts };
      } catch (err: any) {
        const msg = err?.message || String(err);
        attempts.push(`Conta ${account.id}: ${msg}`);
        return {
          models: getStaticCatalog("antigravity"),
          error: msg,
          source: "catalog",
          discoverySupported: true,
          attempts,
        };
      }
    }

    if (explicitAccessToken) {
      const directResult = await fetchAntigravityAvailableModels(explicitAccessToken, "", timeoutMs, baseUrl);
      if (directResult.source === "upstream" && directResult.models.length > 0) {
        return directResult;
      }
      if (!credentials.env) return directResult;
    }

    if (credentials.env) {
      const {
        getValidAntigravityAccessToken,
        discoverCompanionProject,
        invalidateAntigravityAccessCache,
      } = await import("@/oauth/antigravity");

      const allAttempts: string[] = [];
      let lastError: string | null = null;
      let lastStatus: number | undefined;
      const storedCreds = await getProviderCredentials(credentials.env, "antigravity");

      if (storedCreds.length > 0) {
        const accountsToTry = storedCreds.slice(0, MAX_AGY_DISCOVERY_ACCOUNTS);
        for (const cred of accountsToTry) {
          try {
            let auth = await getValidAntigravityAccessToken(credentials.env, cred);
            let pid = auth.projectId || "";
            if (!pid) {
              pid = await discoverCompanionProject(auth.accessToken).catch(() => "");
            }
            let result = await fetchAntigravityAvailableModels(auth.accessToken, pid, timeoutMs, baseUrl);
            if (result.attempts?.length) allAttempts.push(...result.attempts);

            if (result.source !== "upstream" && result.lastHttpStatus === 401) {
              await invalidateAntigravityAccessCache(credentials.env, cred.apiKey);
              auth = await getValidAntigravityAccessToken(credentials.env, cred, { forceRefresh: true });
              pid = auth.projectId || pid;
              result = await fetchAntigravityAvailableModels(auth.accessToken, pid, timeoutMs, baseUrl);
              if (result.attempts?.length) allAttempts.push(...result.attempts);
            }

            if (result.source === "upstream" && result.models.length > 0) {
              return { ...result, attempts: allAttempts };
            }
            lastError = result.error;
            lastStatus = result.lastHttpStatus;
          } catch (err: any) {
            const msg = err?.message || String(err);
            allAttempts.push(`Falha OAuth: ${msg}`);
            lastError = msg;
          }
        }

        return {
          models: getStaticCatalog("antigravity"),
          error: lastError || "Falha na descoberta Antigravity",
          source: "catalog",
          discoverySupported: true,
          attempts: allAttempts,
          lastHttpStatus: lastStatus,
        };
      }

      if (credentials.env.ANTIGRAVITY_ACCESS_TOKEN || credentials.env.ANTIGRAVITY_REFRESH_TOKEN) {
        try {
          let auth = await getValidAntigravityAccessToken(credentials.env);
          let pid = auth.projectId || "";
          if (!pid) {
            pid = await discoverCompanionProject(auth.accessToken).catch(() => "");
          }
          let result = await fetchAntigravityAvailableModels(auth.accessToken, pid, timeoutMs, baseUrl);
          if (result.source !== "upstream" && result.lastHttpStatus === 401 && credentials.env.ANTIGRAVITY_REFRESH_TOKEN) {
            await invalidateAntigravityAccessCache(credentials.env, credentials.env.ANTIGRAVITY_REFRESH_TOKEN);
            auth = await getValidAntigravityAccessToken(credentials.env, undefined, { forceRefresh: true });
            result = await fetchAntigravityAvailableModels(auth.accessToken, auth.projectId || pid, timeoutMs, baseUrl);
          }
          return result;
        } catch (err: any) {
          return {
            models: getStaticCatalog("antigravity"),
            error: err?.message || String(err),
            source: "catalog",
            discoverySupported: true,
            attempts: [err?.message || String(err)],
          };
        }
      }
    }

    return {
      models: getStaticCatalog("antigravity"),
      error: "Antigravity: Login OAuth pendente. Para conectar sua conta Google, use a aba Antigravity OAuth.",
      source: "catalog",
      discoverySupported: true,
      attempts: ["Nenhum token OAuth ativo encontrado"],
    };
  }

  // Helper para resolver até 3 chaves em provedores baseados em chave
  const resolveCandidateKeys = async (): Promise<string[]> => {
    if (apiKey) return [apiKey];
    if (credentials.env) {
      const creds = await getProviderCredentials(credentials.env, id);
      return creds.map((c) => c.apiKey).filter(Boolean).slice(0, MAX_KEY_DISCOVERY_RETRIES);
    }
    return [];
  };

  // 3. Google Gemini (AI Studio)
  if (id === "gemini") {
    const requestedGeminiBaseUrl = baseUrl || GEMINI_NATIVE_BASE_URL;
    const keys = await resolveCandidateKeys();
    if (keys.length === 0) {
      return {
        models: getStaticCatalog("gemini"),
        error: "Catálogo oficial Gemini disponível. Digite sua chave de API para sincronizar modelos personalizados.",
        source: "catalog",
        discoverySupported: true,
      };
    }

    let lastResult: DiscoveryResult | null = null;
    for (const key of keys) {
      lastResult = await fetchGeminiWithKey(requestedGeminiBaseUrl, key, timeoutMs);
      if (lastResult.source === "upstream") return lastResult;
      if (!isRetryableAuthOrRateStatus(lastResult.lastHttpStatus)) break;
    }
    return lastResult!;
  }

  // 4. Pollinations.ai (Keyless, mas respeita endpoint customizado se alterado)
  if (id === "pollinations") {
    const defaultPollBase = stripTrailingSlashes(PROVIDER_REGISTRY.pollinations?.baseUrl || "");
    const url = baseUrl && baseUrl !== defaultPollBase && baseUrl !== "https://gen.pollinations.ai"
      ? buildModelsUrl(baseUrl)
      : "https://gen.pollinations.ai/models";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers: Record<string, string> = { Accept: "application/json" };
    if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
    try {
      const res = await fetch(url, { headers, signal: controller.signal });

      if (res.status === 429) {
        return {
          models: getStaticCatalog("pollinations"),
          error: "Pollinations: Limite de fila por IP compartilhado da Cloudflare atingido (429). Aguarde alguns instantes para retestar.",
          source: "catalog",
          discoverySupported: true,
          attempts: [`${url} HTTP 429 (Egress rate-limit Cloudflare)`],
          lastHttpStatus: 429,
        };
      }

      if (res.ok) {
        const json: any = await res.json().catch(() => []);
        const models = extractModelIds(json);
        if (models.length > 0) {
          return {
            models,
            error: null,
            source: "upstream",
            discoverySupported: true,
            lastHttpStatus: res.status,
          };
        }
      }

      return {
        models: getStaticCatalog("pollinations"),
        error: `Pollinations HTTP ${res.status}`,
        source: "catalog",
        discoverySupported: true,
        lastHttpStatus: res.status,
      };
    } catch (err: any) {
      return {
        models: getStaticCatalog("pollinations"),
        error: err?.name === "AbortError" ? "Timeout ao consultar Pollinations (8s)" : (err?.message || String(err)),
        source: "catalog",
        discoverySupported: true,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  // 5. OpenRouter (suporta chave opcional e baseUrl customizada)
  if (id === "openrouter" || id === "openrouter-free") {
    const defaultOrBase = stripTrailingSlashes(PROVIDER_REGISTRY.openrouter?.baseUrl || "");
    const url = baseUrl && baseUrl !== defaultOrBase
      ? buildModelsUrl(baseUrl)
      : "https://openrouter.ai/api/v1/models";
    const keys = await resolveCandidateKeys();
    const attemptsKeys = keys.length > 0 ? keys : [""];
    let lastResult: DiscoveryResult | null = null;

    for (const currentKey of attemptsKeys) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const headers: Record<string, string> = { Accept: "application/json" };
      if (currentKey) headers["Authorization"] = `Bearer ${currentKey}`;

      try {
        const res = await fetch(url, { headers, signal: controller.signal });
        if (res.ok) {
          const json: any = await res.json().catch(() => ({}));
          let models = extractModelIds(json);
          if (id === "openrouter-free") {
            const free = models.filter((m) => m.endsWith(":free"));
            if (free.length > 0) models = free;
          }
          if (models.length > 0) {
            return {
              models,
              error: null,
              source: "upstream",
              discoverySupported: true,
              lastHttpStatus: res.status,
            };
          }
        }
        lastResult = {
          models: getStaticCatalog("openrouter"),
          error: `OpenRouter HTTP ${res.status}`,
          source: "catalog",
          discoverySupported: true,
          lastHttpStatus: res.status,
        };
        if (!isRetryableAuthOrRateStatus(res.status)) break;
      } catch (err: any) {
        lastResult = {
          models: getStaticCatalog("openrouter"),
          error: err?.name === "AbortError" ? "Timeout ao consultar OpenRouter (8s)" : (err?.message || String(err)),
          source: "catalog",
          discoverySupported: true,
        };
        break;
      } finally {
        clearTimeout(timer);
      }
    }
    return lastResult!;
  }

  // 5.1 DeepSeek Official API (GET https://api.deepseek.com/models ou baseUrl customizada)
  if (id === "deepseek") {
    const defaultDsBase = stripTrailingSlashes(PROVIDER_REGISTRY.deepseek?.baseUrl || "");
    const url = baseUrl && baseUrl !== defaultDsBase
      ? buildModelsUrl(baseUrl)
      : "https://api.deepseek.com/models";
    const keys = await resolveCandidateKeys();
    if (keys.length === 0) {
      return {
        models: getStaticCatalog("deepseek"),
        error: "Informe sua chave DeepSeek para listar os modelos da conta",
        source: "catalog",
        discoverySupported: true,
      };
    }

    let lastResult: DiscoveryResult | null = null;
    for (const currentKey of keys) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const headers: Record<string, string> = {
        Accept: "application/json",
        Authorization: `Bearer ${currentKey}`,
      };

      try {
        const res = await fetch(url, { headers, signal: controller.signal });
        if (res.ok) {
          const json: any = await res.json().catch(() => ({}));
          const models = extractModelIds(json);
          if (models.length > 0) {
            return {
              models,
              error: null,
              source: "upstream",
              discoverySupported: true,
              lastHttpStatus: res.status,
            };
          }
        }
        lastResult = {
          models: getStaticCatalog("deepseek"),
          error: `DeepSeek HTTP ${res.status}`,
          source: "catalog",
          discoverySupported: true,
          lastHttpStatus: res.status,
        };
        if (!isRetryableAuthOrRateStatus(res.status)) break;
      } catch (err: any) {
        lastResult = {
          models: getStaticCatalog("deepseek"),
          error: err?.name === "AbortError" ? "Timeout ao consultar DeepSeek (8s)" : (err?.message || String(err)),
          source: "catalog",
          discoverySupported: true,
        };
        break;
      } finally {
        clearTimeout(timer);
      }
    }
    return lastResult!;
  }

  // 6. Generic OpenAI-compatible / Anthropic / Custom Base URL
  if (effectiveBaseUrl) {
    const isBuiltIn = Boolean(PROVIDER_REGISTRY[id]);
    const requiresKey = isBuiltIn && id !== "pollinations" && id !== "freeapikey";
    const keys = await resolveCandidateKeys();

    if (requiresKey && keys.length === 0) {
      return {
        models: getStaticCatalog(id),
        error: "Cadastre uma chave de API para habilitar testes e sincronização",
        source: "catalog",
        discoverySupported: true,
      };
    }

    const isAnthropic =
      id === "anthropic" ||
      credentials.authType === "anthropic" ||
      credentials.protocol === "anthropic" ||
      effectiveBaseUrl.toLowerCase().includes("anthropic.com");

    const attemptsKeys = keys.length > 0 ? keys : [""];
    const baseModelsUrl = buildModelsUrl(effectiveBaseUrl);
    let isBareHost = false;
    try {
      isBareHost = new URL(effectiveBaseUrl).pathname === "/";
    } catch {}

    let lastResult: DiscoveryResult | null = null;

    for (const currentKey of attemptsKeys) {
      const headers: Record<string, string> = { Accept: "application/json" };

      if (isAnthropic) {
        if (currentKey) headers["x-api-key"] = currentKey;
        headers["anthropic-version"] = "2023-06-01";
      } else if (credentials.authType === "apikey-header") {
        if (currentKey) headers[credentials.headerName || "api-key"] = currentKey;
      } else if (currentKey) {
        headers["Authorization"] = `Bearer ${currentKey}`;
      }

      if (isAnthropic) {
        const collected: string[] = [];
        let afterId: string | undefined;
        let lastStatus: number | undefined;
        let failedResult: DiscoveryResult | null = null;

        for (let page = 0; page < MAX_DISCOVERY_PAGES; page++) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const u = new URL(baseModelsUrl);
            u.searchParams.set("limit", "100");
            if (afterId) u.searchParams.set("after_id", afterId);
            const res = await fetch(u.toString(), { headers, signal: controller.signal });
            lastStatus = res.status;
            if (!res.ok) {
              if (collected.length === 0) {
                failedResult = {
                  models: getStaticCatalog(id),
                  error: `Anthropic HTTP ${res.status}`,
                  source: "catalog",
                  discoverySupported: true,
                  lastHttpStatus: res.status,
                };
              }
              break;
            }
            const json: any = await res.json().catch(() => ({}));
            const pageModels = extractModelIds(json);
            for (const m of pageModels) {
              if (!collected.includes(m)) collected.push(m);
            }
            const nextId = json?.has_more && typeof json?.last_id === "string" ? json.last_id.trim() : "";
            if (!nextId || nextId === afterId) break;
            afterId = nextId;
          } catch (err: any) {
            if (collected.length === 0) {
              failedResult = {
                models: getStaticCatalog(id),
                error: err?.name === "AbortError" ? "Timeout ao consultar upstream (8s)" : (err?.message || String(err)),
                source: "catalog",
                discoverySupported: true,
              };
            }
            break;
          } finally {
            clearTimeout(timer);
          }
        }

        if (collected.length > 0) {
          return {
            models: Array.from(new Set(collected)),
            error: null,
            source: "upstream",
            discoverySupported: true,
            lastHttpStatus: lastStatus,
          };
        }
        lastResult = failedResult ?? {
          models: getStaticCatalog(id),
          error: "Upstream respondeu sem modelos",
          source: "catalog",
          discoverySupported: true,
          lastHttpStatus: lastStatus,
        };
        if (!isRetryableAuthOrRateStatus(lastResult.lastHttpStatus)) break;
        continue;
      }

      const candidateUrls =
        isBareHost && !stripTrailingSlashes(effectiveBaseUrl).endsWith("/models")
          ? [baseModelsUrl, `${stripTrailingSlashes(effectiveBaseUrl)}/v1/models`]
          : [baseModelsUrl];

      let retryNextKey = false;
      for (let uIdx = 0; uIdx < candidateUrls.length; uIdx++) {
        const url = candidateUrls[uIdx];
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const res = await fetch(url, { headers, signal: controller.signal });
          if (res.ok) {
            const json: any = await res.json().catch(() => ({}));
            const models = extractModelIds(json);
            if (models.length > 0) {
              return {
                models,
                error: null,
                source: "upstream",
                discoverySupported: true,
                lastHttpStatus: res.status,
              };
            }
            return {
              models: getStaticCatalog(id),
              error: "Upstream respondeu sem modelos",
              source: "catalog",
              discoverySupported: true,
              lastHttpStatus: res.status,
            };
          }
          lastResult = {
            models: getStaticCatalog(id),
            error: `Upstream HTTP ${res.status}`,
            source: "catalog",
            discoverySupported: true,
            lastHttpStatus: res.status,
          };
          if (res.status === 404 && uIdx + 1 < candidateUrls.length) {
            continue;
          }
          retryNextKey = isRetryableAuthOrRateStatus(res.status);
          break;
        } catch (err: any) {
          lastResult = {
            models: getStaticCatalog(id),
            error: err?.name === "AbortError" ? "Timeout ao consultar upstream (8s)" : (err?.message || String(err)),
            source: "catalog",
            discoverySupported: true,
          };
          retryNextKey = false;
          break;
        } finally {
          clearTimeout(timer);
        }
      }
      if (!retryNextKey) break;
    }
    return lastResult!;
  }

  // 7. Fallback catálogo estático padrão
  return {
    models: getStaticCatalog(id),
    error: apiKey ? "Nenhum endpoint de descoberta disponível para este provedor" : "Cadastre uma chave de API para habilitar testes e sincronização",
    source: "catalog",
    discoverySupported: false,
  };
}
