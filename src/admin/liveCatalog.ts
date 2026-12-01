/**
 * Catálogo Live Unificado de Modelos Upstream (Isolate + OMNI_CACHE)
 *
 * Mantém um snapshot consolidado sob uma única chave de KV ("live_models:catalog")
 * + cache em memória por KVNamespace (WeakMap) para evitar subrequests repetidos
 * em Cloudflare Workers, preservando fallback estático apenas quando o provedor
 * não está configurado, não suporta descoberta ou falha sem cache prévio.
 */

import { discoverModels } from "@/admin/modelDiscovery";
import type { AdminConfig, ProviderCredential } from "@/admin/store";
import { getStoredProviderCredentials } from "@/admin/store";
import type { LiveProviderModelsInput } from "@/config/modelRegistry";
import { normalizeProviderId } from "@/config/providerAliases";
import { PROVIDER_REGISTRY } from "@/config/providers";
import { environmentCredentials, getProviderCredentials } from "@/routing/keyPool";
import type { EnvBindings } from "@/types/provider";

export const LIVE_CATALOG_KV_KEY = "live_models:catalog";
export const LIVE_CATALOG_KV_TTL_SECONDS = 86400;
export const DEFAULT_LIVE_MODELS_TTL_SECONDS = 300;
const ERROR_BACKOFF_TTL_MS = 60_000;
const MAX_REFRESH_PER_INVOCATION = 6;

export interface LiveProviderModelsRecord {
  models: string[];
  source: "upstream";
  fetchedAt: string;
  freshUntil: number;
  fingerprint: string;
  lastError?: string | null;
}

export interface LiveModelsCatalogSnapshot {
  version: number;
  providers: Record<string, LiveProviderModelsRecord>;
}

export interface LiveModelsHydrationResult {
  liveModelsByProvider: Record<string, string[]>;
  forRegistry: Record<string, LiveProviderModelsInput>;
  records: Record<string, LiveProviderModelsRecord>;
  refreshedProviders: string[];
  errors: Record<string, string>;
}

let cacheByKv = new WeakMap<KVNamespace, LiveModelsCatalogSnapshot>();
let fallbackCache: LiveModelsCatalogSnapshot | null = null;

export function __resetLiveModelsCacheForTests(): void {
  cacheByKv = new WeakMap<KVNamespace, LiveModelsCatalogSnapshot>();
  fallbackCache = null;
}

function cloneSnapshot(snap: LiveModelsCatalogSnapshot): LiveModelsCatalogSnapshot {
  return {
    version: snap.version || 1,
    providers: Object.fromEntries(
      Object.entries(snap.providers || {}).map(([k, v]) => [
        k,
        {
          ...v,
          models: [...(v.models || [])],
        },
      ])
    ),
  };
}

function getIsolateSnapshot(env: EnvBindings): LiveModelsCatalogSnapshot | null {
  if (env.OMNI_CACHE) {
    return cacheByKv.get(env.OMNI_CACHE) ?? null;
  }
  return fallbackCache;
}

function setIsolateSnapshot(env: EnvBindings, snap: LiveModelsCatalogSnapshot | null): void {
  if (env.OMNI_CACHE) {
    if (snap) {
      cacheByKv.set(env.OMNI_CACHE, cloneSnapshot(snap));
    } else {
      cacheByKv.delete(env.OMNI_CACHE);
    }
    return;
  }
  fallbackCache = snap ? cloneSnapshot(snap) : null;
}

export async function computeProviderFingerprint(
  baseUrl: string,
  credentials: ProviderCredential[],
  protocol?: string
): Promise<string> {
  const payload = JSON.stringify({
    baseUrl: baseUrl || "",
    creds: credentials.map((c) => c.apiKey),
    protocol: protocol || "",
  });
  const data = new TextEncoder().encode(payload);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .substring(0, 16);
}

export async function readLiveCatalogSnapshot(
  env: EnvBindings
): Promise<LiveModelsCatalogSnapshot | null> {
  const inMem = getIsolateSnapshot(env);
  if (inMem) return cloneSnapshot(inMem);

  if (!env.OMNI_CACHE) return null;

  try {
    const raw = await env.OMNI_CACHE.get(LIVE_CATALOG_KV_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LiveModelsCatalogSnapshot>;
    if (!parsed || typeof parsed !== "object" || !parsed.providers) return null;
    const snap: LiveModelsCatalogSnapshot = {
      version: parsed.version || 1,
      providers: parsed.providers,
    };
    setIsolateSnapshot(env, snap);
    return cloneSnapshot(snap);
  } catch {
    return null;
  }
}

export async function readLiveModelsMapFromCache(
  env: EnvBindings
): Promise<Record<string, string[]>> {
  const snap = await readLiveCatalogSnapshot(env);
  if (!snap) return {};
  const map: Record<string, string[]> = {};
  for (const [pId, rec] of Object.entries(snap.providers)) {
    if (Array.isArray(rec?.models) && rec.models.length > 0) {
      map[pId] = [...rec.models];
    }
  }
  return map;
}

async function persistSnapshot(
  env: EnvBindings,
  snap: LiveModelsCatalogSnapshot,
  ctx?: { waitUntil(promise: Promise<unknown>): void }
): Promise<void> {
  setIsolateSnapshot(env, snap);
  if (!env.OMNI_CACHE) return;

  const hasEntries = Object.keys(snap.providers).length > 0;
  const op = hasEntries
    ? env.OMNI_CACHE.put(LIVE_CATALOG_KV_KEY, JSON.stringify(snap), {
        expirationTtl: LIVE_CATALOG_KV_TTL_SECONDS,
      }).catch(() => {})
    : env.OMNI_CACHE.delete(LIVE_CATALOG_KV_KEY).catch(() => {});

  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(op);
  } else {
    await op;
  }
}

export async function saveProviderLiveModels(
  env: EnvBindings,
  providerId: string,
  models: string[],
  fingerprint: string,
  ttlSeconds = DEFAULT_LIVE_MODELS_TTL_SECONDS
): Promise<LiveProviderModelsRecord> {
  const normId = normalizeProviderId(providerId);
  const cleanModels = Array.from(
    new Set(models.filter((m): m is string => typeof m === "string" && m.trim().length > 0))
  );
  const now = Date.now();
  const effectiveTtlSec = Math.max(60, ttlSeconds);
  const record: LiveProviderModelsRecord = {
    models: cleanModels,
    source: "upstream",
    fetchedAt: new Date(now).toISOString(),
    freshUntil: now + effectiveTtlSec * 1000,
    fingerprint,
    lastError: null,
  };

  const snap = (await readLiveCatalogSnapshot(env)) ?? { version: 1, providers: {} };
  snap.providers[normId] = record;
  await persistSnapshot(env, snap);
  return record;
}

export async function invalidateLiveModelsCache(
  env: EnvBindings,
  providerId?: string
): Promise<void> {
  if (!providerId) {
    setIsolateSnapshot(env, null);
    if (env.OMNI_CACHE) {
      await env.OMNI_CACHE.delete(LIVE_CATALOG_KV_KEY).catch(() => {});
    }
    return;
  }

  const normId = normalizeProviderId(providerId);
  const snap = await readLiveCatalogSnapshot(env);
  if (!snap || !snap.providers[normId]) return;
  delete snap.providers[normId];
  await persistSnapshot(env, snap);
}

function isDiscoveryCapableProvider(
  providerId: string,
  baseUrl: string,
  isCustomProvider: boolean
): boolean {
  if (isCustomProvider) return Boolean(baseUrl);
  if (providerId === "cloudflare-ai") return false;
  if (providerId === "azure" && (!baseUrl || baseUrl.includes("openai.azure.com"))) return false;
  if (providerId === "bedrock" && (!baseUrl || baseUrl.includes("amazonaws.com"))) return false;
  if (providerId === "kiro" && (!baseUrl || baseUrl.includes("amazonaws.com"))) return false;
  return Boolean(PROVIDER_REGISTRY[providerId]);
}

async function resolveConfiguredProviders(
  env: EnvBindings,
  adminCfg: AdminConfig
): Promise<Set<string>> {
  const configured = new Set<string>();

  for (const pId of Object.keys(PROVIDER_REGISTRY)) {
    if (environmentCredentials(env, pId).length > 0) {
      configured.add(pId);
    }
  }

  if (env.ANTIGRAVITY_REFRESH_TOKEN || env.ANTIGRAVITY_ACCESS_TOKEN) {
    configured.add("antigravity");
  }

  for (const cpId of Object.keys(adminCfg.customProviders || {})) {
    configured.add(cpId);
  }

  const kv = env.OMNI_KEYS;
  if (kv && typeof kv.list === "function") {
    const [credList, legacyList] = await Promise.all([
      kv.list({ prefix: "credentials_" }).catch(() => ({ keys: [] as Array<{ name: string }> })),
      kv.list({ prefix: "keys_" }).catch(() => ({ keys: [] as Array<{ name: string }> })),
    ]);
    for (const k of credList.keys || []) {
      const pId = normalizeProviderId(k.name.slice("credentials_".length));
      if (pId) configured.add(pId);
    }
    for (const k of legacyList.keys || []) {
      const pId = normalizeProviderId(k.name.slice("keys_".length));
      if (pId) configured.add(pId);
    }
  } else {
    const allKnown = Array.from(
      new Set([...Object.keys(PROVIDER_REGISTRY), ...Object.keys(adminCfg.customProviders || {})])
    );
    await Promise.all(
      allKnown.map(async (pId) => {
        const stored = await getStoredProviderCredentials(env, pId).catch(() => []);
        if (stored.length > 0) configured.add(pId);
      })
    );
  }

  return configured;
}

async function resolveEffectiveProviderCredentials(
  env: EnvBindings,
  providerId: string,
  adminCfg: AdminConfig
): Promise<ProviderCredential[]> {
  const creds = await getProviderCredentials(env, providerId);
  if (providerId === "antigravity" && creds.length === 0) {
    const fallbackToken = env.ANTIGRAVITY_REFRESH_TOKEN || env.ANTIGRAVITY_ACCESS_TOKEN;
    if (fallbackToken) return [{ apiKey: fallbackToken }];
  }
  const cpKeys = adminCfg.customProviders?.[providerId]?.apiKeys;
  if (creds.length === 0 && Array.isArray(cpKeys) && cpKeys.length > 0) {
    return cpKeys.map((k) => ({ apiKey: k.trim() })).filter((c) => Boolean(c.apiKey));
  }
  return creds;
}

export async function getLiveModelsCatalog(
  env: EnvBindings,
  adminCfg: AdminConfig,
  options: {
    forceRefresh?: boolean;
    refreshIfMissing?: boolean;
    includeKeyless?: boolean;
    ctx?: { waitUntil(promise: Promise<unknown>): void };
    timeoutMs?: number;
  } = {}
): Promise<LiveModelsHydrationResult> {
  const now = Date.now();
  const snap = (await readLiveCatalogSnapshot(env)) ?? { version: 1, providers: {} };
  const nextProviders: Record<string, LiveProviderModelsRecord> = { ...snap.providers };

  const configuredSet = await resolveConfiguredProviders(env, adminCfg);
  if (options.includeKeyless || options.forceRefresh || Boolean(snap.providers["pollinations"])) {
    configuredSet.add("pollinations");
  }

  const liveModelsByProvider: Record<string, string[]> = {};
  const forRegistry: Record<string, LiveProviderModelsInput> = {};
  const records: Record<string, LiveProviderModelsRecord> = {};
  const refreshedProviders: string[] = [];
  const errors: Record<string, string> = {};

  interface RefreshTask {
    providerId: string;
    baseUrl: string;
    authType?: string;
    headerName?: string;
    protocol?: string;
    fingerprint: string;
    existing?: LiveProviderModelsRecord;
  }

  const toRefresh: RefreshTask[] = [];
  let dirty = false;

  for (const rawId of configuredSet) {
    const pId = normalizeProviderId(rawId);
    if (adminCfg.providerStates?.[pId]?.enabled === false) continue;

    const customProv = adminCfg.customProviders?.[pId];
    const builtinProv = PROVIDER_REGISTRY[pId];
    const isCustom = Boolean(customProv) && !builtinProv;
    const baseUrl =
      adminCfg.providerBaseUrls?.[pId] ||
      (pId === "azure" ? env.AZURE_OPENAI_ENDPOINT : undefined) ||
      customProv?.baseUrl ||
      builtinProv?.baseUrl ||
      "";

    if (!isDiscoveryCapableProvider(pId, baseUrl, isCustom)) continue;

    const creds = await resolveEffectiveProviderCredentials(env, pId, adminCfg);
    const requiresCreds = !isCustom && pId !== "pollinations" && pId !== "freeapikey";
    if (requiresCreds && creds.length === 0) {
      if (nextProviders[pId]) {
        delete nextProviders[pId];
        dirty = true;
      }
      continue;
    }

    const protocol = customProv?.protocol;
    const fingerprint = await computeProviderFingerprint(baseUrl, creds, protocol);
    const existing = nextProviders[pId];
    const fingerprintMatches = Boolean(existing && existing.fingerprint === fingerprint);
    const hasModels = Boolean(existing && Array.isArray(existing.models) && existing.models.length > 0);
    const isFresh = Boolean(existing && fingerprintMatches && hasModels && existing.freshUntil > now);

    if (!options.forceRefresh && isFresh && existing) {
      records[pId] = existing;
      liveModelsByProvider[pId] = existing.models;
      forRegistry[pId] = { models: existing.models, verifiedAt: existing.fetchedAt };
      continue;
    }

    if (!options.forceRefresh && !options.refreshIfMissing) {
      if (existing && fingerprintMatches && hasModels) {
        records[pId] = existing;
        liveModelsByProvider[pId] = existing.models;
        forRegistry[pId] = { models: existing.models, verifiedAt: existing.fetchedAt };
      }
      continue;
    }

    const authType =
      (customProv ? (customProv.protocol === "anthropic" ? "anthropic" : "bearer") : builtinProv?.authType) ||
      "bearer";
    const headerName = builtinProv?.headerName;

    toRefresh.push({
      providerId: pId,
      baseUrl,
      authType,
      headerName,
      protocol,
      fingerprint,
      existing,
    });
  }

  const refreshTimeout = options.timeoutMs ?? (options.forceRefresh ? 8000 : 6000);
  const batch = toRefresh.slice(0, MAX_REFRESH_PER_INVOCATION);

  if (batch.length > 0) {
    const settled = await Promise.allSettled(
      batch.map(async (task) => {
        const discovery = await discoverModels(
          task.providerId,
          {
            baseUrl: task.baseUrl,
            authType: task.authType,
            headerName: task.headerName,
            protocol: task.protocol,
            env,
          },
          refreshTimeout
        );
        return { task, discovery };
      })
    );

    const refreshNow = Date.now();
    for (const outcome of settled) {
      if (outcome.status !== "fulfilled") continue;
      const { task, discovery } = outcome.value;
      const pId = task.providerId;

      if (discovery.source === "upstream" && discovery.models.length > 0) {
        const rec: LiveProviderModelsRecord = {
          models: Array.from(new Set(discovery.models)),
          source: "upstream",
          fetchedAt: new Date(refreshNow).toISOString(),
          freshUntil: refreshNow + DEFAULT_LIVE_MODELS_TTL_SECONDS * 1000,
          fingerprint: task.fingerprint,
          lastError: null,
        };
        nextProviders[pId] = rec;
        records[pId] = rec;
        liveModelsByProvider[pId] = rec.models;
        forRegistry[pId] = { models: rec.models, verifiedAt: rec.fetchedAt };
        refreshedProviders.push(pId);
        dirty = true;
      } else {
        const errMsg = discovery.error || "Falha na descoberta upstream";
        errors[pId] = errMsg;
        if (
          task.existing &&
          task.existing.fingerprint === task.fingerprint &&
          task.existing.models.length > 0
        ) {
          const preserved: LiveProviderModelsRecord = {
            ...task.existing,
            freshUntil: refreshNow + ERROR_BACKOFF_TTL_MS,
            lastError: errMsg,
          };
          nextProviders[pId] = preserved;
          records[pId] = preserved;
          liveModelsByProvider[pId] = preserved.models;
          forRegistry[pId] = { models: preserved.models, verifiedAt: preserved.fetchedAt };
          dirty = true;
        } else if (nextProviders[pId]) {
          delete nextProviders[pId];
          dirty = true;
        }
      }
    }
  }

  if (dirty) {
    await persistSnapshot(
      env,
      {
        version: 1,
        providers: nextProviders,
      },
      options.ctx
    );
  }

  return {
    liveModelsByProvider,
    forRegistry,
    records,
    refreshedProviders,
    errors,
  };
}
