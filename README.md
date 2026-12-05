<div align="center">

# ⚡ VeroRoute Edge — Roteador Multi-Provedor Inteligente de IA & Gateway Cloudflare Workers

<p align="center">
  <img src="assets/brand/banner-hero.webp" alt="VeroRoute Edge Banner" width="100%">
</p>

[![Cloudflare Workers](https://img.shields.io/badge/Runtime-Cloudflare_Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=F38020)](https://veroroute.24hs.eu.org/)
[![Multi-Provider Routing](https://img.shields.io/badge/Routing-Multi_Provider-8B5CF6?style=for-the-badge&logo=router&logoColor=8B5CF6)](https://veroroute.24hs.eu.org/)
[![Cascade Failover](https://img.shields.io/badge/Resilience-Cascade_Failover_%2B_CB-10B981?style=for-the-badge&logo=shield&logoColor=10B981)](https://veroroute.24hs.eu.org/)
[![Context Compression + RAG](https://img.shields.io/badge/AI-Context_Compression_%2B_RAG-F59E0B?style=for-the-badge&logo=openai&logoColor=F59E0B)](https://veroroute.24hs.eu.org/)
[![OpenAI + Anthropic + MCP](https://img.shields.io/badge/Endpoints-OpenAI_%7C_Anthropic_%7C_MCP-E11D48?style=for-the-badge&logo=fastapi&logoColor=E11D48)](https://veroroute.24hs.eu.org/)

[🇧🇷 Português](#-português) · [🇺🇸 English](README-en.md)

[🚀 **Testar Simulador Interativo ao Vivo**](https://samucamg.github.io/veroroute-edge/) &nbsp;·&nbsp; [🌐 **Gateway Oficial**](https://veroroute.24hs.eu.org/) &nbsp;·&nbsp; [📦 **Repositório GitHub**](https://github.com/samucamg/veroroute-edge)

</div>

---

## 🚀 O que é o VeroRoute Edge?

O **VeroRoute Edge** é um roteador de IA de alta performance e proxy edge construído nativamente para **Cloudflare Workers**. Ele atua como o hub definitivo para gerenciar, balancear, failover e rotear requisições entre múltiplos provedores de inteligência artificial (**OpenAI**, **Anthropic**, **Gemini**, **Antigravity**, **Cloudflare Workers AI**, além de provedores customizados OpenAI-compatíveis), entregando recursos avançados de resiliência e otimização.

Com suporte a estratégias de roteamento sofisticadas, **Cascade Failover** com Circuit Breaker, **Key Pooling**, compartilhamento de cotas (`quotaShare`), cache de respostas (`responseCache`), compressão de contexto por pipeline e busca RAG integrada (**Jina Reader**, **Brave Search**, **SearXNG**, **DuckDuckGo**, **Serper**, **Tavily**), o VeroRoute Edge garante máxima disponibilidade e eficiência de custos para suas aplicações.

> ✨ **Quer testar o roteador interativamente?** Acesse o [Simulador Interativo ao Vivo no GitHub Pages](https://samucamg.github.io/veroroute-edge/) para simular falhas, estratégias de failover e compressão em tempo real.

---

## 🏛️ Arquitetura & Fluxo Multi-Provedor

O VeroRoute Edgeintercepta requisições nos endpoints `/v1/chat/completions` (OpenAI), `/v1/messages` (Anthropic) e `/mcp`, aplicando políticas de roteamento antes de despachar para o provedor de destino.

<p align="center">
  <img src="assets/sims/multi-provider.svg" alt="Multi-Provider Architecture Flow" width="100%">
</p>

| Componente | Descrição Técnica | Suporte de APIs / Formatos |
| :--- | :--- | :--- |
| **Endpoints Edge** | Compatibilidade nativa com contratos OpenAI e Anthropic, além de servidor Model Context Protocol (MCP). | `/v1/chat/completions`, `/v1/messages`, `/mcp` |
| **Roteador & Estratégias** | Roteamento por prioridade, load-balance, menor custo, menor latência, aleatório ou failover. | `priority`, `load-balance`, `cheapest`, `lowest-latency`, `random`, `failover` |
| **Resiliência & Circuit Breaker** | Detecção automática de erros e timeouts com abertura de circuito e cascata para provedores de reserva. | `circuitBreaker`, `cascade.ts`, `keyPool.ts` |
| **Pipeline de IA & RAG** | Compressão automática de contexto e integração com buscadores web para busca em tempo real. | Jina Reader, Brave, SearXNG, DuckDuckGo, Serper, Tavily |

---

## ⚡ Funcionalidades Reais Confirmadas no Código

1. **Roteamento Multi-Provedor Unificado:** Suporte nativo para OpenAI, Anthropic Claude, Google Gemini, Antigravity OAuth, Cloudflare AI e endpoints OpenAI-compatíveis.
2. **Estratégias de Roteamento Inteligentes:** 
   - `priority`: Encaminha para o provedor primário configurado.
   - `load-balance`: Distribui a carga entre chaves/provedores ativos.
   - `cheapest` / `lowest-latency`: Otimiza com base em custo por token e latência medida.
   - `failover`: Roteia para o próximo disponível em caso de indisponibilidade.
3. **Cascade Failover & Circuit Breaker (`src/routing/cascade.ts` & `circuitBreaker.ts`):** Protege contra falhas em cadeia, abrindo o circuito após reiterações de erro e chaveando instantaneamente para rotas de backup.
4. **Key Pooling & Quota Share (`src/routing/keyPool.ts` & `quotaShare.ts`):** Gerenciamento inteligente de chaves de API com rotação automática e controle de cotas por janela de tempo.
5. **Context Compression Pipeline (`src/compression/`):** Reduz o tamanho de prompts longos antes de enviar ao modelo, economizando tokens e melhorando o tempo de resposta.
6. **RAG Search Dispatcher (`src/search/`):** Integração flexível com múltiplos motores de busca para enriquecimento de contexto (**SearXNG**, **Jina Reader**, **Brave**, **DuckDuckGo**, **Serper**, **Tavily**).
7. **Modality Bridge & Audio/Image Adapters (`src/adapters/`):** Conversão e adaptação de áudio, imagens e ferramentas (tool emulation).
8. **Painel Administrativo & Admin API (`src/admin/`):** Painel web completo integrado para monitoramento de modelos, métricas e catálogo de chaves.

---

## 🎨 Visualizações & Fluxos em Destaque

<p align="center">
  <img src="assets/brand/cascade-failover.webp" alt="Cascade Failover & Circuit Breaker Engine" width="48%">
  &nbsp;&nbsp;
  <img src="assets/brand/context-rag.webp" alt="Context Compression & RAG Integration" width="48%">
</p>

---

## 📦 Deploy & Configuração Oficial no Cloudflare Workers

O deploy do VeroRoute Edge é direto e otimizado para a infraestrutura Cloudflare.

### 1. Clonar e Instalar Dependências
```bash
git clone https://github.com/samucamg/veroroute-edge.git
cd veroroute-edge
npm install
```

### 2. Configurar o Token de Autenticação de Admin
Defina o segredo de acesso ao painel e Admin API de forma segura:
```bash
npx wrangler secret put AUTH_TOKEN
```
*(Insira sua senha segura quando solicitado. O parâmetro `keep_vars = true` no `wrangler.toml` garante que variáveis de ambiente configuradas no Dashboard não sejam apagadas em novos deploys).*

### 3. Desenvolvimento Local
Para testar e desenvolver localmente na sua máquina:
```bash
npm run dev
```

### 4. Deploy em Produção na Cloudflare
```bash
npx wrangler deploy --minify
```

---

## 🛡️ Segurança & Conformidade Gitleaks

Este repositório possui políticas estritas de segurança via `.gitleaks.toml` e `.github/workflows/secret-scan.yml`. Nenhuma chave de API real está versionada no código. Utilize sempre variáveis de ambiente e segredos do Cloudflare (`wrangler secret put`) em produção.

---

## 📄 Licença
Distribuído sob a licença [MIT](LICENSE). Desenvolvido por [Samuca / Equipe Vero](https://veroroute.24hs.eu.org/).
