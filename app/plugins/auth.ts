import { authClient } from "vite-hub/auth/vue"

// ViteHub's Better Auth client with the options of app/auth.client.ts. Pages read it as `useNuxtApp().$auth`.
export default defineNuxtPlugin(() => ({ provide: { auth: authClient } }))
