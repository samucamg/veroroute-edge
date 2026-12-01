import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { __resetLiveModelsCacheForTests, LIVE_CATALOG_KV_KEY } from "@/admin/liveCatalog";
import { discoverModels, fetchAntigravityAvailableModels } from "@/admin/modelDiscovery";
import { invalidateCache, type AdminConfig } from "@/admin/store";
import { ANTIGRAVITY_PUBLIC_CONFIG } from "@/config/constants";
import { getStaticCatalog, STATIC_PROVIDER_CATALOGS } from "@/config/modelRegistry";
import { buildModelsUrl } from "@/config/providerAliases";
import { PROVIDER_REGISTRY } from "@/config/providers";
import { antigravityAccessCacheKey } from "@/oauth/antigravity";
import { dispatchWithCascade } from "@/routing/cascade";
import { __resetKeyPoolStateForTests } from "@/routing/keyPool";
import type { EnvBindings } from "@/types/provider";

const MASTER_TOKEN = "master-live-discovery-secret-token";

interface KvPutCall {
  key: string;
  value: string;
  options?: { expirationTtl?: number };
}

function createMockKv(initial: Record<string, string> = {}) {
  const store: Record<string, string> = { ...initial };
  const puts: KvPutCall[] = [];
  const deletes: string[] = [];

  const kv = {
    get: async (key: string) => store[key] ?? null,
    put: async (key: string, value: string, options?: { expirationTtl?: number }) => {
      store[key] = value;
      puts.push({ key, value, options });
    },
    delete: async (key: string) => {
      delete store[key];
      deletes.push(key);
    },
    list: async (opts?: { prefix?: string }) => {
      const prefix = opts?.prefix ?? "";
      const keys = Object.keys(store)
        .filter((k) => k.startsWith(prefix))
        .map((name) => ({ name }));
      return { keys, list_complete: true, cursor: "" };
    },
  } as unknown as KVNamespace;

  return { kv, store, puts, deletes };
}

function createTestEnv(options: {
  antigravityAccounts?: Array<{
    refresh_token: string;
    project_id?: string;
    email?: string;
  }>;
  extraKeys?: Record<string, string>;
  adminOverrides?: Partial<AdminConfig>;
} = {}) {
  const keysInit: Record<string, string> = {};
  const adminCfg: Partial<AdminConfig> = {
    version: 3,
    _seq: 1,
    _deletedDefaultCombos: [],
    providerStates: {},
    customProviders: {},
    modelStates: {},
    customModels: {},
    removedModels: {},
    searchConfig: { activeProvider: "auto" },
    virtualKeys: {},
    combos: {},
    authToken: MASTER_TOKEN,
    ...(options.adminOverrides ?? {}),
  };
  keysInit["admin:config"] = JSON.stringify(adminCfg);

  if (options.antigravityAccounts && options.antigravityAccounts.length > 0) {
    const creds = options.antigravityAccounts.map((acc) => ({
      apiKey: JSON.stringify({
        refresh_token: acc.refresh_token,
        project_id: acc.project_id ?? "proj-test-1",
        email: acc.email ?? "user@example.com",
        connected_at: "2026-12-01T00:00:00.000Z",
      }),
    }));
    keysInit["credentials_antigravity"] = JSON.stringify(creds);
  }

  const keysKv = createMockKv(keysInit);
  const cacheKv = createMockKv();

  const env: EnvBindings = {
    AUTH_TOKEN: MASTER_TOKEN,
    OMNI_KEYS: keysKv.kv,
    OMNI_CACHE: cacheKv.kv,
    ...(options.extraKeys ?? {}),
  };

  return { env, keysKv, cacheKv };
}

describe("Live Model Discovery & Antigravity Parity", () => {
  beforeEach(() => {
    invalidateCache();
    __resetLiveModelsCacheForTests();
    __resetKeyPoolStateForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("1. Antigravity RPC usa URL/UA/headers corretos, unwrapping de response/map, strip models/ e rejeita tab_*/chat_*", async () => {
    const seenRequests: Array<{ url: string; headers: Headers; body: any }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        seenRequests.push({ url, headers, body });

        return new Response(
          JSON.stringify({
            response: {
              models: {
                "models/gemini-4-hydrogen-high": { displayName: "Hydrogen High" },
                "gemini-5-live-only": { displayName: "Live Only" },
                tab_autocomplete: { displayName: "Tab" },
                chat_internal: { displayName: "Chat" },
              },
              agentModelSorts: [
                {
                  displayName: "Recommended",
                  groups: [{ modelIds: ["gemini-5-live-only", "tab_autocomplete"] }],
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      })
    );

    const res = await fetchAntigravityAvailableModels("ya29.real-access", "proj-123");
    expect(res.source).toBe("upstream");
    expect(res.error).toBeNull();
    expect(res.models).toEqual(["gemini-5-live-only", "gemini-4-hydrogen-high"]);
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0].url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels");
    expect(seenRequests[0].headers.get("Authorization")).toBe("Bearer ya29.real-access");
    expect(seenRequests[0].headers.get("User-Agent")).toBe(ANTIGRAVITY_PUBLIC_CONFIG.userAgent);
    expect(seenRequests[0].headers.get("Accept")).toBe("application/json");
    expect(seenRequests[0].body).toEqual({ project: "proj-123" });

    // Resposta com apenas tab_* / chat_* deve ser rejeitada (fallback para catalog, nunca source="upstream" com [])
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            models: {
              tab_only_model: {},
              chat_only_model: {},
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
    );

    const tabOnlyRes = await fetchAntigravityAvailableModels("ya29.real-access", "proj-123");
    expect(tabOnlyRes.source).toBe("catalog");
    expect(tabOnlyRes.models.length).toBeGreaterThan(0);
  });

  it("2. Bust de agy_access_* em 401 com forceRefresh e failover multi-conta quando conta #1 retorna invalid_grant (nunca envia JSON/1// como Bearer)", async () => {
    const rt1 = "1//refresh-account-1-invalid";
    const rt2 = "1//refresh-account-2-valid";
    const { env, cacheKv } = createTestEnv({
      antigravityAccounts: [
        { refresh_token: rt1, project_id: "proj-1", email: "acc1@example.com" },
        { refresh_token: rt2, project_id: "proj-2", email: "acc2@example.com" },
      ],
    });

    // Pré-popula agy_access_* obsoleto para conta 2 e testa também 401 -> forceRefresh
    const staleKey2 = await antigravityAccessCacheKey(rt2);
    cacheKv.store[staleKey2] = "ya29.stale-cached-token";

    const bearersSent: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url === ANTIGRAVITY_PUBLIC_CONFIG.tokenUrl) {
          const params = new URLSearchParams(String(init?.body || ""));
          const rt = params.get("refresh_token");
          if (rt === rt1) {
            return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
          }
          if (rt === rt2) {
            return new Response(
              JSON.stringify({ access_token: "ya29.fresh-acc2-token", expires_in: 3600 }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
        }
        if (url.endsWith("/v1internal:fetchAvailableModels")) {
          const auth = headers.get("Authorization") || "";
          bearersSent.push(auth);
          if (auth === "Bearer ya29.stale-cached-token") {
            return new Response(JSON.stringify({ error: { message: "UNAUTHENTICATED" } }), { status: 401 });
          }
          if (auth === "Bearer ya29.fresh-acc2-token") {
            return new Response(
              JSON.stringify({ models: { "gemini-live-acc2": {} } }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
        }
        return new Response("unexpected", { status: 500 });
      })
    );

    const res = await discoverModels("antigravity", { env });
    expect(res.source).toBe("upstream");
    expect(res.models).toEqual(["gemini-live-acc2"]);
    for (const b of bearersSent) {
      expect(b).not.toContain("1//");
      expect(b).not.toContain("{");
    }
    expect(bearersSent).toEqual(["Bearer ya29.stale-cached-token", "Bearer ya29.fresh-acc2-token"]);
    expect(cacheKv.deletes).toContain(staleKey2);
    expect(cacheKv.store[staleKey2]).toBe("ya29.fresh-acc2-token");
  });

  it("3. POST /api/admin/providers/antigravity/fetch-models retorna apenas upstream + custom sem poluição estática e grava live_models:catalog com TTL >= 60", async () => {
    const rt = "1//refresh-fetch-models";
    const { env, cacheKv } = createTestEnv({
      antigravityAccounts: [{ refresh_token: rt, project_id: "proj-fetch", email: "f@example.com" }],
      adminOverrides: {
        customModels: { antigravity: ["my-custom-agy-model"] },
      },
    });
    const ck = await antigravityAccessCacheKey(rt);
    cacheKv.store[ck] = "ya29.valid-fetch";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/v1internal:fetchAvailableModels")) {
          return new Response(
            JSON.stringify({ models: ["models/live-alpha-1", "live-beta-2"] }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("not found", { status: 404 });
      })
    );

    const res = await app.request(
      "/api/admin/providers/antigravity/fetch-models",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${MASTER_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      },
      env
    );

    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.hasUpstream).toBe(true);
    expect(data.source).toBe("upstream");
    expect(data.models).toEqual(["live-alpha-1", "live-beta-2", "my-custom-agy-model"]);
    expect(data.activeModels).toEqual(["live-alpha-1", "live-beta-2", "my-custom-agy-model"]);
    expect(data.models).not.toContain("gpt-oss-120b-medium");
    expect(data.models).not.toContain("gemini-3.5-flash-lite");

    const catalogPut = cacheKv.puts.find((item) => item.key === LIVE_CATALOG_KV_KEY);
    expect(catalogPut).toBeDefined();
    expect(catalogPut!.options?.expirationTtl).toBeGreaterThanOrEqual(60);
  });

  it("4. GET /v1/models, /api/admin/config e /api/admin/models hidratam modelos live, reutilizam cache quente e ?refresh=1 força novo fetch", async () => {
    const rt = "1//refresh-hydration";
    const { env, cacheKv } = createTestEnv({
      antigravityAccounts: [{ refresh_token: rt, project_id: "proj-h", email: "h@example.com" }],
    });
    const ck = await antigravityAccessCacheKey(rt);
    cacheKv.store[ck] = "ya29.valid-hydration";

    let version = 1;
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/v1internal:fetchAvailableModels")) {
        return new Response(
          JSON.stringify({
            models: version === 1 ? ["agy-live-v1"] : ["agy-live-v2"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("unexpected", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchSpy);

    const r1 = await app.request("/v1/models", { headers: { Authorization: `Bearer ${MASTER_TOKEN}` } }, env);
    expect(r1.status).toBe(200);
    const j1 = (await r1.json()) as any;
    const agy1 = j1.data.filter((m: any) => String(m.owned_by || "").includes("Antigravity"));
    expect(agy1.map((m: any) => m.id)).toEqual(["agy-live-v1"]);
    expect(agy1[0].source).toBe("upstream");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const rCfg = await app.request(
      "/api/admin/config",
      { headers: { Authorization: `Bearer ${MASTER_TOKEN}` } },
      env
    );
    const jCfg = (await rCfg.json()) as any;
    const agyProv = jCfg.providers.find((p: any) => p.id === "antigravity");
    expect(agyProv.models).toEqual(["agy-live-v1"]);
    expect(agyProv.modelSource).toBe("upstream");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const rAdminModels = await app.request(
      "/api/admin/models?q=agy-live",
      { headers: { Authorization: `Bearer ${MASTER_TOKEN}` } },
      env
    );
    const jAdminModels = (await rAdminModels.json()) as any;
    expect(jAdminModels.models.map((m: any) => m.id)).toEqual(["agy-live-v1"]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    version = 2;
    const rRefresh = await app.request("/v1/models?refresh=1", { headers: { Authorization: `Bearer ${MASTER_TOKEN}` } }, env);
    const jRefresh = (await rRefresh.json()) as any;
    const agy2 = jRefresh.data.filter((m: any) => String(m.owned_by || "").includes("Antigravity"));
    expect(agy2.map((m: any) => m.id)).toEqual(["agy-live-v2"]);
    expect(fetchSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("5. Invalidação de cache ao remover conta Antigravity, alterar chaves ou endpoint de provedor", async () => {
    const rt = "1//refresh-invalidate";
    const { env, cacheKv } = createTestEnv({
      antigravityAccounts: [{ refresh_token: rt, project_id: "proj-inv", email: "inv@example.com" }],
    });
    const ck = await antigravityAccessCacheKey(rt);
    cacheKv.store[ck] = "ya29.valid-inv";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/v1internal:fetchAvailableModels")) {
          return new Response(JSON.stringify({ models: ["agy-before-delete"] }), { status: 200 });
        }
        if (url.includes("api.groq.com/openai/v1/models") || url.includes("custom-groq.example/v1/models")) {
          return new Response(JSON.stringify({ data: [{ id: "groq-live-model" }] }), { status: 200 });
        }
        return new Response("unexpected", { status: 500 });
      })
    );

    await app.request("/v1/models", { headers: { Authorization: `Bearer ${MASTER_TOKEN}` } }, env);
    expect(JSON.parse(cacheKv.store[LIVE_CATALOG_KV_KEY]).providers.antigravity.models).toEqual(["agy-before-delete"]);

    const delAgy = await app.request(
      "/api/admin/antigravity/accounts",
      {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${MASTER_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ all: true }),
      },
      env
    );
    expect(delAgy.status).toBe(200);
    const snapAfterAgyDel = cacheKv.store[LIVE_CATALOG_KV_KEY]
      ? JSON.parse(cacheKv.store[LIVE_CATALOG_KV_KEY])
      : { providers: {} };
    expect(snapAfterAgyDel.providers.antigravity).toBeUndefined();

    await app.request(
      "/api/admin/providers/groq/keys",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${MASTER_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ keys: ["gsk_test_1"] }),
      },
      env
    );
    await app.request("/v1/models", { headers: { Authorization: `Bearer ${MASTER_TOKEN}` } }, env);
    expect(JSON.parse(cacheKv.store[LIVE_CATALOG_KV_KEY]).providers.groq.models).toEqual(["groq-live-model"]);

    await app.request(
      "/api/admin/providers/groq/endpoint",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${MASTER_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ baseUrl: "https://custom-groq.example/v1" }),
      },
      env
    );
    const snapAfterEndpoint = cacheKv.store[LIVE_CATALOG_KV_KEY]
      ? JSON.parse(cacheKv.store[LIVE_CATALOG_KV_KEY])
      : { providers: {} };
    expect(snapAfterEndpoint.providers.groq).toBeUndefined();

    await app.request("/v1/models", { headers: { Authorization: `Bearer ${MASTER_TOKEN}` } }, env);
    expect(JSON.parse(cacheKv.store[LIVE_CATALOG_KV_KEY]).providers.groq.models).toEqual(["groq-live-model"]);

    await app.request(
      "/api/admin/providers/groq/keys",
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${MASTER_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
      env
    );
    const snapAfterDelKeys = cacheKv.store[LIVE_CATALOG_KV_KEY]
      ? JSON.parse(cacheKv.store[LIVE_CATALOG_KV_KEY])
      : { providers: {} };
    expect(snapAfterDelKeys.providers.groq).toBeUndefined();
  });

  it("6. POST /api/admin/antigravity/accounts/:id/discover descobre modelos da conta específica e salva snapshot por conta", async () => {
    const rt1 = "1//refresh-acc-one";
    const rt2 = "1//refresh-acc-two";
    const { env, cacheKv } = createTestEnv({
      antigravityAccounts: [
        { refresh_token: rt1, project_id: "proj-1", email: "one@example.com" },
        { refresh_token: rt2, project_id: "proj-2", email: "two@example.com" },
      ],
    });
    cacheKv.store[await antigravityAccessCacheKey(rt1)] = "ya29.tok-one";
    cacheKv.store[await antigravityAccessCacheKey(rt2)] = "ya29.tok-two";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const auth = new Headers(init?.headers).get("Authorization");
        if (url.endsWith("/v1internal:fetchAvailableModels")) {
          if (auth === "Bearer ya29.tok-two") {
            return new Response(JSON.stringify({ models: ["acc2-exclusive-model"] }), { status: 200 });
          }
          return new Response(JSON.stringify({ models: ["acc1-model"] }), { status: 200 });
        }
        return new Response("unexpected", { status: 500 });
      })
    );

    const statusRes = await app.request(
      "/api/admin/antigravity/status",
      { headers: { Authorization: `Bearer ${MASTER_TOKEN}` } },
      env
    );
    const statusJson = (await statusRes.json()) as any;
    const acc2 = statusJson.accounts.find((a: any) => a.email === "two@example.com");
    expect(acc2).toBeDefined();

    const discRes = await app.request(
      `/api/admin/antigravity/accounts/${acc2.id}/discover`,
      { method: "POST", headers: { Authorization: `Bearer ${MASTER_TOKEN}` } },
      env
    );
    expect(discRes.status).toBe(200);
    const discJson = (await discRes.json()) as any;
    expect(discJson.hasUpstream).toBe(true);
    expect(discJson.accountId).toBe(acc2.id);
    expect(discJson.models).toEqual(["acc2-exclusive-model"]);
    expect(cacheKv.store[`agy_models_${acc2.id}`]).toBeDefined();

    const statusRes2 = await app.request(
      "/api/admin/antigravity/status",
      { headers: { Authorization: `Bearer ${MASTER_TOKEN}` } },
      env
    );
    const statusJson2 = (await statusRes2.json()) as any;
    const acc2After = statusJson2.accounts.find((a: any) => a.id === acc2.id);
    expect(acc2After.modelsCount).toBe(1);
    expect(acc2After.models).toEqual(["acc2-exclusive-model"]);
  });

  it("7. dispatchWithCascade / POST /v1/chat/completions roteia modelo live-only (prefixado e sem prefixo) e mantém 0 fetch extras quando estático já bate", async () => {
    const rt = "1//refresh-cascade";
    const { env, cacheKv } = createTestEnv({
      antigravityAccounts: [{ refresh_token: rt, project_id: "proj-c", email: "c@example.com" }],
      extraKeys: { GEMINI_API_KEYS: "AIzaSTATIC_TEST" },
    });
    cacheKv.store[await antigravityAccessCacheKey(rt)] = "ya29.tok-cascade";

    const calledUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calledUrls.push(url);
        if (url.endsWith("/v1internal:fetchAvailableModels")) {
          return new Response(JSON.stringify({ models: ["brand-new-live-model"] }), { status: 200 });
        }
        if (url.endsWith("/v1internal:generateContent")) {
          return new Response(
            JSON.stringify({
              response: {
                candidates: [{ content: { parts: [{ text: "routed-live" }] }, finishReason: "STOP" }],
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.includes("generativelanguage.googleapis.com")) {
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: "routed-static" }] }, finishReason: "STOP" }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("unexpected", { status: 500 });
      })
    );

    const staticRes = await dispatchWithCascade(
      { model: "gemini/gemini-3.8-flash", messages: [{ role: "user", content: "ping" }] },
      env
    );
    expect(staticRes.status).toBe(200);
    expect(calledUrls.filter((u) => u.includes("fetchAvailableModels"))).toHaveLength(0);

    calledUrls.length = 0;
    const prefixedRes = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${MASTER_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "antigravity/brand-new-live-model",
          messages: [{ role: "user", content: "hi" }],
        }),
      },
      env
    );
    expect(prefixedRes.status).toBe(200);
    const prefixedJson = (await prefixedRes.json()) as any;
    expect(prefixedJson.choices[0].message.content).toBe("routed-live");
    expect(calledUrls.filter((u) => u.includes("fetchAvailableModels"))).toHaveLength(1);

    calledUrls.length = 0;
    const unprefixedRes = await dispatchWithCascade(
      { model: "brand-new-live-model", messages: [{ role: "user", content: "hi again" }] },
      env
    );
    expect(unprefixedRes.status).toBe(200);
    expect(calledUrls.filter((u) => u.includes("fetchAvailableModels"))).toHaveLength(0);
  });

  it("8. Preserva last-known-good em 503 transitório com mesmo fingerprint, faz fallback estático quando frio+falha, e kiro discoverySupported=false", async () => {
    const rt = "1//refresh-lkg";
    const { env, cacheKv } = createTestEnv({
      antigravityAccounts: [{ refresh_token: rt, project_id: "proj-lkg", email: "lkg@example.com" }],
    });
    cacheKv.store[await antigravityAccessCacheKey(rt)] = "ya29.tok-lkg";

    let shouldFail = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/v1internal:fetchAvailableModels")) {
          if (shouldFail) {
            return new Response("upstream unavailable", { status: 503 });
          }
          return new Response(JSON.stringify({ models: ["agy-lkg-model"] }), { status: 200 });
        }
        return new Response("unexpected", { status: 500 });
      })
    );

    await app.request("/v1/models", { headers: { Authorization: `Bearer ${MASTER_TOKEN}` } }, env);

    shouldFail = true;
    const lkgRes = await app.request("/v1/models?refresh=1", { headers: { Authorization: `Bearer ${MASTER_TOKEN}` } }, env);
    const lkgJson = (await lkgRes.json()) as any;
    const agyLkg = lkgJson.data.filter((m: any) => String(m.owned_by || "").includes("Antigravity"));
    expect(agyLkg.map((m: any) => m.id)).toEqual(["agy-lkg-model"]);
    expect(agyLkg[0].source).toBe("upstream");

    __resetLiveModelsCacheForTests();
    delete cacheKv.store[LIVE_CATALOG_KV_KEY];
    const coldFailRes = await app.request("/v1/models", { headers: { Authorization: `Bearer ${MASTER_TOKEN}` } }, env);
    const coldFailJson = (await coldFailRes.json()) as any;
    const agyCold = coldFailJson.data.filter((m: any) => String(m.owned_by || "").includes("Antigravity"));
    expect(agyCold.some((m: any) => m.id === "gemini-4-hydrogen-high" && m.source === "static")).toBe(true);

    const kiroRes = await discoverModels("kiro", { env });
    expect(kiroRes.discoverySupported).toBe(false);
    expect(kiroRes.source).toBe("catalog");
  });

  it("9. Gemini AI Studio usa pageSize=1000 e segue nextPageToken entre páginas sem truncar", async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        const u = new URL(url);
        const pageToken = u.searchParams.get("pageToken");
        expect(u.searchParams.get("pageSize")).toBe("1000");
        expect(u.searchParams.get("key")).toBe("AIzaPAGINATION_KEY");

        if (!pageToken) {
          return new Response(
            JSON.stringify({
              models: [{ name: "models/gemini-2.5-flash" }, { name: "models/gemini-2.5-pro" }],
              nextPageToken: "page-2-tok",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (pageToken === "page-2-tok") {
          return new Response(
            JSON.stringify({
              models: [{ name: "models/gemini-2.5-pro" }, { name: "models/gemma-3-27b-it" }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("unexpected", { status: 500 });
      })
    );

    const res = await discoverModels("gemini", { apiKey: "AIzaPAGINATION_KEY" });
    expect(res.source).toBe("upstream");
    expect(res.models).toEqual(["gemini-2.5-flash", "gemini-2.5-pro", "gemma-3-27b-it"]);
    expect(requestedUrls).toHaveLength(2);
  });

  it("10. Anthropic e Anthropic-compatible enviam x-api-key + anthropic-version (nunca Bearer) e seguem has_more/after_id", async () => {
    const seen: Array<{ url: string; apiKeyHeader: string | null; versionHeader: string | null; authHeader: string | null }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        seen.push({
          url,
          apiKeyHeader: headers.get("x-api-key"),
          versionHeader: headers.get("anthropic-version"),
          authHeader: headers.get("Authorization"),
        });
        const u = new URL(url);
        expect(u.searchParams.get("limit")).toBe("100");
        const after = u.searchParams.get("after_id");
        if (!after) {
          return new Response(
            JSON.stringify({
              data: [{ id: "claude-sonnet-4-20250514" }],
              has_more: true,
              last_id: "claude-sonnet-4-20250514",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (after === "claude-sonnet-4-20250514") {
          return new Response(
            JSON.stringify({
              data: [{ id: "claude-3-7-sonnet-20250219" }],
              has_more: false,
              last_id: "claude-3-7-sonnet-20250219",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("unexpected", { status: 500 });
      })
    );

    const builtinRes = await discoverModels("anthropic", { apiKey: "sk-ant-test-123" });
    expect(builtinRes.source).toBe("upstream");
    expect(builtinRes.models).toEqual(["claude-sonnet-4-20250514", "claude-3-7-sonnet-20250219"]);
    expect(seen).toHaveLength(2);
    expect(seen[0].url).toBe("https://api.anthropic.com/v1/models?limit=100");
    expect(seen[1].url).toBe("https://api.anthropic.com/v1/models?limit=100&after_id=claude-sonnet-4-20250514");
    for (const req of seen) {
      expect(req.apiKeyHeader).toBe("sk-ant-test-123");
      expect(req.versionHeader).toBe("2023-06-01");
      expect(req.authHeader).toBeNull();
    }

    // Custom provider detectado via baseUrl contendo anthropic.com mesmo sem authType explícito
    seen.length = 0;
    const compatRes = await discoverModels("custom-claude-proxy", {
      apiKey: "sk-ant-proxy-456",
      baseUrl: "https://api.anthropic.com/v1/messages",
    });
    expect(compatRes.source).toBe("upstream");
    expect(compatRes.models).toEqual(["claude-sonnet-4-20250514", "claude-3-7-sonnet-20250219"]);
    expect(seen[0].authHeader).toBeNull();
    expect(seen[0].apiKeyHeader).toBe("sk-ant-proxy-456");
  });

  it("11. buildModelsUrl normaliza /v1, /v1/, /chat/completions, /v1/chat/completions e host bare com fallback /v1/models", async () => {
    expect(buildModelsUrl("https://api.openai.com/v1")).toBe("https://api.openai.com/v1/models");
    expect(buildModelsUrl("https://api.openai.com/v1/")).toBe("https://api.openai.com/v1/models");
    expect(buildModelsUrl("https://api.openai.com/v1/chat/completions")).toBe("https://api.openai.com/v1/models");
    expect(buildModelsUrl("https://proxy.example.com/chat/completions")).toBe("https://proxy.example.com/models");
    expect(buildModelsUrl("https://api.anthropic.com/v1/messages")).toBe("https://api.anthropic.com/v1/models");
    expect(buildModelsUrl("https://bare.example.com")).toBe("https://bare.example.com/models");

    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url === "https://bare.example.com/models") {
          return new Response("not found", { status: 404 });
        }
        if (url === "https://bare.example.com/v1/models") {
          return new Response(JSON.stringify({ data: [{ id: "bare-v1-model" }] }), { status: 200 });
        }
        return new Response("unexpected", { status: 500 });
      })
    );

    const bareRes = await discoverModels("my-bare-openai", {
      apiKey: "sk-bare-123",
      baseUrl: "https://bare.example.com",
    });
    expect(bareRes.source).toBe("upstream");
    expect(bareRes.models).toEqual(["bare-v1-model"]);
    expect(calls).toEqual(["https://bare.example.com/models", "https://bare.example.com/v1/models"]);
  });

  it("12. Catálogos estáticos não contêm os modelos inventados removidos e incluem anthropic nativo", () => {
    expect(PROVIDER_REGISTRY.anthropic).toBeDefined();
    expect(PROVIDER_REGISTRY.anthropic.authType).toBe("anthropic");
    expect(PROVIDER_REGISTRY.anthropic.baseUrl).toBe("https://api.anthropic.com/v1");

    const allStatic = [
      ...Object.values(PROVIDER_REGISTRY).flatMap((p) => p.models || []),
      ...Object.values(STATIC_PROVIDER_CATALOGS).flat(),
      ...getStaticCatalog("deepseek"),
      ...getStaticCatalog("cerebras"),
      ...getStaticCatalog("gemini"),
    ];
    expect(allStatic).not.toContain("deepseek-flash");
    expect(allStatic).not.toContain("deepseek-v4-pro");
    expect(allStatic).not.toContain("qwen-3.8-27b");
    expect(allStatic).not.toContain("qwen/qwen3.8-flash");
    expect(PROVIDER_REGISTRY.gemini.models).not.toContain("gemini-3.8-pro");
    expect(getStaticCatalog("gemini")).not.toContain("gemini-3.8-pro");
  });
});
