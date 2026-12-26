import { fileURLToPath } from "node:url"
import evlog from "evlog/nitro/v3"
import type { NuxtConfig } from "nuxt/schema"
import { env, typesafeEnv } from "vite-hub/env"
import { deployment, type Host } from "./scripts/deployment.ts"
import { DRIZZLE_PARAMS, URL_QUERY } from "./server/utils/log-text.ts"
import { MCP_INSTRUCTIONS, MCP_SERVER_INFO } from "./server/mcp/info.ts"

const target = deployment()
// `nuxt dev` runs as a Node host whatever the target: local SQLite, KV files, inline syncs. It needs no Cloudflare
// account. Build with FINANCE_HOST to check a host's output.
const dev = process.argv.includes("dev")
const host: Host = dev ? "node" : target.host
const email = target.email
// The public demo (FINANCE_DEMO=1): a fictional, read-only household and no sign-up. It has no Queue, so a Cloudflare account can
// hold it beside a private instance (one queue per name); its people's syncs run inline from the daily Schedule.
const demo = target.demo
const queue = host === "cloudflare" && !demo
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url))
const worker = process.env.CLOUDFLARE_WORKER_NAME || "vitehub-finance"

/**
 * One structured "wide event" per request (evlog): who called, what they did, how long it took, and why it failed.
 * Syncs, the daily Schedule, and browser errors (/api/_evlog/ingest) are events of their own. Workers Logs indexes
 * objects passed to the console field by field, so Cloudflare gets objects; Node gets JSON lines on stdout. See
 * "Logs and errors" in AGENTS.md.
 */
const EVLOG = {
  env: { service: worker },
  stringify: host !== "cloudflare",
  exclude: ["/_nuxt/**", "/_fonts/**", "/favicon.svg", "/__nuxt_error", "/api/_nuxt_icon/**"],
  redact: {
    // Built-in masks (emails, IBANs, card numbers, bearer tokens, JWTs, and keys ending in password, secret, or token)
    // plus ViteHub Finance's own: submitted exchange keys, sealed credentials, PEM keys, fin_ API keys, the query
    // of any URL in any field (`path` is already the bare pathname; error messages and stacks may hold a full URL), and
    // the bound values a failed Drizzle query lists after `params:` (transaction text, names).
    paths: ["**.key", "**.secret", "**.privateKey", "**.credentials", "**.apiKey"],
    patterns: [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, /\bfin_[A-Za-z0-9_-]{8,}/g, URL_QUERY, DRIZZLE_PARAMS],
  },
}

/**
 * ViteHub per host. Cloudflare gets a Queue (one sync per message, retried on failure), except public builds; Node syncs
 * inline from the same daily Schedule. Everything else (Database, KV, Auth, Email) is the same code on both.
 */
const VITEHUB: Record<Host, NonNullable<NuxtConfig["vitehub"]>> = {
  cloudflare: {
    host: "cloudflare",
    database: {
      driver: "cloudflare",
      databaseName: process.env.CLOUDFLARE_D1_DATABASE_NAME || "vitehub-finance",
      // A Cloudflare build fails without it (DATABASE_MISSING_D1_RESOURCE); `nuxt prepare` doesn't need it.
      databaseId: process.env.CLOUDFLARE_D1_DATABASE_ID,
      // `pnpm deploy` (`nitro deploy --prebuilt`) applies pending migrations before the Worker deploys.
      migrateOnDeploy: true,
    },
    kv: true,
    // Nitro's cache (server/utils/fx.ts) lives in the KV store, under `nitro-cache:`.
    cache: { driver: "kv" },
    // Caps client error reports (server/handlers/client-errors.ts) with a Workers Rate Limiting binding.
    rateLimit: true,
    schedule: true,
    // server/queues/sync.ts turns Queue on by itself, so public builds turn it off.
    queue: queue ? { driver: "cloudflare" } : false,
  },
  node: {
    host: "node",
    database: {
      connection: {
        url: env({ source: env.source("FINANCE_DATABASE_URL"), default: "file:.data/finance.db" }),
      },
      // The server applies pending migrations before it answers.
      migrateOnStart: true,
    },
    kv: { driver: "fs-lite", base: ".data/kv" },
    cache: { driver: "kv" },
    // Counted in memory, per server process.
    rateLimit: true,
    // An in-process cron.
    schedule: true,
    // Syncs run inline (server/dispatch/inline.ts), not from server/queues/sync.ts.
    queue: false,
  },
}

const EMAIL = {
  resend: {
    driver: "resend" as const,
    options: { apiKey: env({ secret: true, source: env.source("RESEND_API_KEY") }) },
  },
  cloudflare: { driver: "cloudflare" as const },
}

export default defineNuxtConfig({
  modules: ["@nuxt/ui", "@vueuse/nuxt", "vite-hub/nuxt"],

  vitehub: {
    ...VITEHUB[host],
    auth: true,
    // Added to ViteHub's default headers (nosniff, Referrer-Policy, HSTS) on pages, API routes and static files. The CSP
    // only stops framing, `<base>` rewrites, and plugins: the SPA, Nuxt UI, the OAuth consent page, and passkeys load
    // scripts and styles the CSP doesn't restrict.
    security: {
      headers: {
        "Content-Security-Policy": "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
        "X-Frame-Options": "DENY",
      },
    },
    // /mcp, one file per tool in server/mcp/tools. ViteHub answers the OAuth discovery documents.
    mcp: {
      instructions: MCP_INSTRUCTIONS,
      serverInfo: {
        ...MCP_SERVER_INFO,
        description: "Household finance: accounts, holdings and staking, transactions, recurring payments, spending, and a cash-flow forecast.",
        websiteUrl: "/",
        icons: [{ src: "/favicon.svg", mimeType: "image/svg+xml", sizes: ["any"] }],
      },
    },
    // Builds take signed calls from the hosted ViteHub Console (console.vitehub.dev) and the CLI: each caller's public key
    // is a VITEHUB_CONSOLE_KEY_<NAME> variable on the host. `nuxt dev` answers `vitehub` commands from this machine.
    console: true,
    // The origin signed Console calls name. A Node server can't trust its Host header, so it needs this.
    ...(target.domain ? { publicUrl: `https://${target.domain}` } : {}),
    // Without a provider, the log driver prints each message and `email.canSend` is false (server/auth.ts).
    email: email ? EMAIL[email] : { driver: "log" },
    env: {
      server: {
        auth: {
          secret: env({ secret: true, source: env.source("BETTER_AUTH_SECRET") }),
        },
        finance: {
          // Emails allowed to create an account, comma-separated. Empty lets anyone sign up. Invited people always may.
          // A public build (FINANCE_DEMO=1) ignores it.
          allowedEmails: env({ secret: true, source: env.source("FINANCE_ALLOWED_EMAILS"), optional: true }),
          // Encrypts bank sessions and exchange keys at rest (AES-GCM). Any long random string; changing it disconnects
          // every connection.
          encryptionKey: env({ secret: true, source: env.source("FINANCE_ENCRYPTION_KEY") }),
          // The sender for invitations and reminders, when the build has Email.
          emailFrom: env({ source: env.source("FINANCE_EMAIL_FROM"), default: "ViteHub Finance <finance@example.com>" }),
          // Optional. Where people write about their data; /privacy shows it (server/api/legal.get.ts) and omits the line when empty.
          contactEmail: env({ source: env.source("FINANCE_CONTACT_EMAIL"), default: "" }),
          // Optional, for hosts built without FINANCE_DOMAIN (a Node server): the public origin links in emails use,
          // like https://finance.example.com. Unset, they use the first origin someone connected from.
          origin: env({ source: env.source("FINANCE_ORIGIN"), default: "" }),
        },
        // Enable Banking (enablebanking.com): PSD2 access to EU banks. A restricted app is free for your own accounts.
        enableBanking: {
          appId: env({ source: env.source("ENABLE_BANKING_APP_ID"), default: "" }),
          privateKey: env({ secret: true, source: env.source("ENABLE_BANKING_PRIVATE_KEY"), optional: true }),
        },
        // Optional. A CoinGecko demo key raises the price API's rate limit.
        coingecko: {
          apiKey: env({ secret: true, source: env.source("COINGECKO_API_KEY"), optional: true }),
        },
        // Optional. The server's own route for AI categories: Jev (typesafe.ai) categorizes what the rules didn't
        // (server/utils/ai-categorize.ts). Each group sits where ViteHub's AI gateway presets read it
        // (env.server.<preset>.<field>); server/utils/ai-gateway.ts uses the first one set: Cloudflare AI Gateway, TypeSafe,
        // then Vercel AI Gateway. Households without their own key use it.
        typesafe: typesafeEnv(),
        vercel: {
          apiKey: env({ secret: true, source: env.source("AI_GATEWAY_API_KEY"), optional: true }),
        },
        cloudflare: {
          // The TypeSafe key that the gateway forwards is typesafe.apiKey.
          accountId: env({ source: env.source("CLOUDFLARE_ACCOUNT_ID"), default: "" }),
          gatewayId: env({ source: env.source("CLOUDFLARE_AI_GATEWAY_ID"), default: "" }),
          token: env({ secret: true, source: env.source("CLOUDFLARE_AI_GATEWAY_TOKEN"), optional: true }),
          slug: env({ source: env.source("CLOUDFLARE_AI_GATEWAY_SLUG"), default: "typesafe" }),
        },
      },
    },
  },

  alias: {
    // How a sync request reaches the sync: a Queue message on Cloudflare, a direct call elsewhere (and in public builds).
    "#dispatch": here(`./server/dispatch/${queue ? "queue" : "inline"}.ts`),
  },

  ssr: false,
  devtools: { enabled: false },
  compatibilityDate: "2026-10-01",

  css: ["@fontsource-variable/geist", "@fontsource-variable/geist-mono", "~/assets/css/main.css"],

  runtimeConfig: {
    // Where links in emails point (server/utils/connections.ts `knownOrigin`). Empty without FINANCE_DOMAIN.
    origin: target.domain ? `https://${target.domain}` : "",
    public: { email: Boolean(email), host, demo },
  },

  routeRules: {
    "/api/**": { headers: { "cache-control": "private, no-store" } },
    // A short address for the setup guide.
    "/setup": { redirect: "/docs/guides/setup" },
  },

  serverHandlers: [
    // Browser errors, sent by evlog's client transport (app/plugins/errors.client.ts) to its default endpoint.
    { route: "/api/_evlog/ingest", method: "POST" as const, handler: here("./server/handlers/client-errors.ts"), lazy: true },
  ],

  app: {
    head: {
      htmlAttrs: { lang: "en" },
      title: "ViteHub Finance",
      meta: [
        { name: "color-scheme", content: "light dark" },
        { name: "robots", content: "noindex" },
      ],
      link: [{ rel: "icon", href: "/favicon.svg", type: "image/svg+xml" }],
    },
  },

  ui: {
    colorMode: true,
    // Geist is self-hosted from Fontsource (see `css`).
    fonts: false,
    // Comark UI renders Markdown; Nuxt UI supplies the docs navigation and page layout.
    prose: false,
    content: true,
    theme: { colors: ["primary", "secondary", "success", "info", "warning", "error", "neutral"] },
  },

  icon: {
    provider: "none",
    // Brand marks Simple Icons doesn't have (Nimiq, Kraken, the brokers), as `i-finance-<file>`.
    customCollections: [{ prefix: "finance", dir: "./app/assets/icons" }],
    clientBundle: {
      scan: true,
      // Nuxt UI's own icons and the ones picked at runtime (category and account kinds): the scanner reads
      // templates, not app.config or data.
      icons: [
        ...[
          "arrow-down",
          "arrow-left",
          "arrow-right",
          "arrow-up",
          "arrow-up-right",
          "check",
          "chevron-down",
          "chevron-left",
          "chevron-right",
          "chevrons-left",
          "chevrons-right",
          "chevron-up",
          "circle-alert",
          "circle-check",
          "circle-x",
          "copy",
          "copy-check",
          "ellipsis",
          "eye",
          "eye-off",
          "file",
          "grip-vertical",
          "hash",
          "info",
          "lightbulb",
          "loader-circle",
          "menu",
          "minus",
          "monitor",
          "moon",
          "panel-left-close",
          "panel-left-open",
          "plus",
          "rotate-ccw",
          "search",
          "sparkles",
          "square",
          "sun",
          "triangle-alert",
          "upload",
          "x",
          // Navigation (app/utils/navigation.ts).
          "layout-dashboard",
          "bell",
          "badge-percent",
          "trending-down",
          "chart-pie",
          "sliders-horizontal",
          "archive",
          "undo-2",
          "coins",
          "settings",
          "book-open",
          "wallet-cards",
          // Account kinds (shared/accounts.ts).
          "landmark",
          "piggy-bank",
          "credit-card",
          "trending-up",
          "bitcoin",
          "wallet",
          "hand-coins",
          "box",
          // Categories (shared/categories.ts).
          "shopping-cart",
          "utensils",
          "house",
          "zap",
          "car",
          "heart-pulse",
          "plane",
          "film",
          "shirt",
          "repeat",
          "gift",
          "graduation-cap",
          "receipt",
          "banknote",
          "briefcase",
          "arrow-left-right",
          "circle-help",
          "baby",
          "dog",
          "dumbbell",
          "smartphone",
          // Goals (shared/goals.ts).
          "target",
          "umbrella",
          "palmtree",
          "key-round",
          "pencil-line",
          "bike",
        ].map((name) => `lucide:${name}`),
        // Our own brand marks (app/assets/icons), named in shared/banks.ts and InstitutionMark.
        ...["coinbase", "degiro", "ibkr", "kraken", "myinvestor", "nimiq", "scalable-capital", "trade-republic"].map((name) => `finance:${name}`),
        // Bank marks (shared/banks.ts).
        ...["stripe", "revolut", "n26", "wise", "bunq", "monzo", "caixabank", "starlingbank", "deutschebank", "commerzbank", "barclays", "hsbc", "paypal", "klarna", "sparkasse"].map(
          (name) => `simple-icons:${name}`,
        ),
      ],
    },
  },

  nitro: {
    // A Node host serves the files as built, so they ship pre-compressed (.br, .gz) and a browser takes the one it
    // accepts. Cloudflare compresses at its edge, and Workers assets have a file count limit.
    compressPublicAssets: host === "node" && { brotli: true, gzip: true },
    plugins: [here("./server/observability.ts")],
    modules: [evlog(EVLOG)],
    cloudflare: {
      wrangler: {
        name: worker,
        // Workers Logs keeps every console line: evlog's events, which already cover each request, the Schedule, and
        // Queue batches, without queries. Invocation logs stay off: they record each request's full URL, so a bank's
        // redirect (`/api/connect/callback?code=…`) would keep its authorization code for days.
        observability: { enabled: true, head_sampling_rate: 1, logs: { enabled: true, invocation_logs: false } },
        placement: { mode: "smart" },
        // The sync Queue (server/queues/sync.ts): ViteHub generates its producer and consumer as the package name plus
        // queue--<hex of "sync">, binding QUEUE_73796E63. This only tunes the consumer: up to five syncs per
        // batch, and none waits for a batch to fill (Cloudflare holds one for 5 s by default).
        ...(queue ? { queues: { consumers: [{ queue: "vitehub-finance-queue--73796e63", max_batch_size: 5, max_batch_timeout: 0, max_retries: 3 }] } } : {}),
        ...(target.domain ? { routes: [{ pattern: target.domain, custom_domain: true }], workers_dev: false } : {}),
      },
    },
  },

  experimental: {
    typescriptPlugin: true,
    // The dashboard shows links to nearly every page. Fetch a route when someone hovers or focuses its link.
    defaults: { nuxtLink: { prefetchOn: { visibility: false, interaction: true } } },
  },

  typescript: {
    strict: true,
    typeCheck: false,
    tsConfig: {
      compilerOptions: {
        noUncheckedIndexedAccess: true,
        noFallthroughCasesInSwitch: true,
      },
    },
  },

  hooks: {
    "build:manifest"(manifest) {
      // The SPA shell otherwise hints every lazy page and language before we know which ones the visitor needs.
      for (const chunk of Object.values(manifest)) chunk.prefetch = false
    },
    "components:extend": function (components) {
      // Nuxt UI enables prose with its navigation. Comark UI owns the Markdown components.
      for (let index = components.length - 1; index >= 0; index--) {
        if (components[index]?.filePath.includes("@nuxt/ui/dist/runtime/components/prose/")) components.splice(index, 1)
      }
    },
  },

  vite: {
    define: { __VUE_I18N_LEGACY_API__: false, __INTLIFY_PROD_DEVTOOLS__: false },
  },
})
