<div align="center">

# ⚡ VeroRoute Edge — Intelligent Multi-Provider AI Router & Cloudflare Workers Gateway

<p align="center">
  <img src="assets/brand/banner-hero.webp" alt="VeroRoute Edge Banner" width="100%">
</p>

[![Cloudflare Workers](https://img.shields.io/badge/Runtime-Cloudflare_Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=F38020)](https://veroroute.24hs.eu.org/)
[![Multi-Provider Routing](https://img.shields.io/badge/Routing-Multi_Provider-8B5CF6?style=for-the-badge&logo=router&logoColor=8B5CF6)](https://veroroute.24hs.eu.org/)
[![Cascade Failover](https://img.shields.io/badge/Resilience-Cascade_Failover_%2B_CB-10B981?style=for-the-badge&logo=shield&logoColor=10B981)](https://veroroute.24hs.eu.org/)
[![Context Compression + RAG](https://img.shields.io/badge/AI-Context_Compression_%2B_RAG-F59E0B?style=for-the-badge&logo=openai&logoColor=F59E0B)](https://veroroute.24hs.eu.org/)
[![OpenAI + Anthropic + MCP](https://img.shields.io/badge/Endpoints-OpenAI_%7C_Anthropic_%7C_MCP-E11D48?style=for-the-badge&logo=fastapi&logoColor=E11D48)](https://veroroute.24hs.eu.org/)

[🇧🇷 Português](README.md) · [🇺🇸 English](#-english)

[🚀 **Test Interactive Live Simulator**](https://samucamg.github.io/veroroute-edge/) &nbsp;·&nbsp; [🌐 **Official Gateway**](https://veroroute.24hs.eu.org/) &nbsp;·&nbsp; [📦 **GitHub Repository**](https://github.com/samucamg/veroroute-edge)

</div>

---

## 🚀 What is VeroRoute Edge?

**VeroRoute Edge** is a high-performance AI router and edge proxy built natively for **Cloudflare Workers**. It acts as the ultimate hub for managing, load-balancing, failing over, and routing requests across multiple artificial intelligence providers (**OpenAI**, **Anthropic**, **Gemini**, **Antigravity**, **Cloudflare Workers AI**, and custom OpenAI-compatible APIs), delivering advanced resilience and cost-optimization features.

Featuring sophisticated routing strategies, **Cascade Failover** with Circuit Breakers, **Key Pooling**, quota sharing (`quotaShare`), response caching (`responseCache`), pipeline context compression, and integrated RAG search (**Jina Reader**, **Brave Search**, **SearXNG**, **DuckDuckGo**, **Serper**, **Tavily**), VeroRoute Edge ensures maximum uptime and cost efficiency for your AI workflows.

> ✨ **Want to test the router interactively?** Visit the [Live Interactive Simulator on GitHub Pages](https://samucamg.github.io/veroroute-edge/) to simulate failures, failover strategies, and context compression in real time.

---

## 🏛️ Architecture & Multi-Provider Flow

VeroRoute Edge intercepts requests at `/v1/chat/completions` (OpenAI), `/v1/messages` (Anthropic), and `/mcp` endpoints, applying routing policies before dispatching to the target provider.

<p align="center">
  <img src="assets/sims/multi-provider.svg" alt="Multi-Provider Architecture Flow" width="100%">
</p>

| Component | Technical Description | Supported APIs / Formats |
| :--- | :--- | :--- |
| **Edge Endpoints** | Native compatibility with OpenAI and Anthropic contracts, plus Model Context Protocol (MCP) server. | `/v1/chat/completions`, `/v1/messages`, `/mcp` |
| **Router & Strategies** | Priority routing, load balancing, cheapest cost, lowest latency, random, or failover. | `priority`, `load-balance`, `cheapest`, `lowest-latency`, `random`, `failover` |
| **Resilience & Circuit Breaker** | Automated error & timeout detection with circuit opening and cascading fallback routes. | `circuitBreaker`, `cascade.ts`, `keyPool.ts` |
| **AI Pipeline & RAG** | Automated context compression and web search integration for real-time RAG enrichment. | Jina Reader, Brave, SearXNG, DuckDuckGo, Serper, Tavily |

---

## ⚡ Confirmed Real Code Features

1. **Unified Multi-Provider Routing:** Native support for OpenAI, Anthropic Claude, Google Gemini, Antigravity OAuth, Cloudflare AI, and OpenAI-compatible endpoints.
2. **Smart Routing Strategies:**
   - `priority`: Forwards to the configured primary provider.
   - `load-balance`: Distributes load across active keys/providers.
   - `cheapest` / `lowest-latency`: Optimizes based on token cost and measured latency.
   - `failover`: Automatically routes to the next available provider upon failure.
3. **Cascade Failover & Circuit Breaker (`src/routing/cascade.ts` & `circuitBreaker.ts`):** Prevents cascading failures by opening circuits after consecutive errors and instantly switching to backup routes.
4. **Key Pooling & Quota Share (`src/routing/keyPool.ts` & `quotaShare.ts`):** Intelligent API key management with automatic rotation and time-window quota control.
5. **Context Compression Pipeline (`src/compression/`):** Shrinks long prompts before sending to the model, saving tokens and improving latency.
6. **RAG Search Dispatcher (`src/search/`):** Flexible integration with multiple search engines for context enrichment (**SearXNG**, **Jina Reader**, **Brave**, **DuckDuckGo**, **Serper**, **Tavily**).
7. **Modality Bridge & Audio/Image Adapters (`src/adapters/`):** Audio, image, and tool emulation conversion.
8. **Admin Panel & Admin API (`src/admin/`):** Full built-in web dashboard for model monitoring, metrics, and key catalog management.

---

## 🎨 Visualizations & Featured Flows

<p align="center">
  <img src="assets/brand/cascade-failover.webp" alt="Cascade Failover & Circuit Breaker Engine" width="48%">
  &nbsp;&nbsp;
  <img src="assets/brand/context-rag.webp" alt="Context Compression & RAG Integration" width="48%">
</p>

---

## 📦 Cloudflare Workers Deployment & Setup

Deploying VeroRoute Edge is straightforward and optimized for Cloudflare infrastructure.

### 1. Clone & Install Dependencies
```bash
git clone https://github.com/samucamg/veroroute-edge.git
cd veroroute-edge
npm install
```

### 2. Configure Admin Authentication Token
Securely store your admin panel and API access password:
```bash
npx wrangler secret put AUTH_TOKEN
```
*(Enter your secure password when prompted. The `keep_vars = true` setting in `wrangler.toml` ensures environment variables configured in your Cloudflare Dashboard are preserved during deploys).*

### 3. Local Development
Run the worker locally for testing:
```bash
npm run dev
```

### 4. Production Deploy to Cloudflare
```bash
npx wrangler deploy --minify
```

---

## 🛡️ Security & Gitleaks Compliance

This repository enforces strict security policies via `.gitleaks.toml` and `.github/workflows/secret-scan.yml`. No real API keys are versioned in the codebase. Always use environment variables and Cloudflare secrets (`wrangler secret put`) in production.

---

## 📄 License
Distributed under the [MIT](LICENSE) License. Developed by [Samuca / Vero Team](https://veroroute.24hs.eu.org/).
