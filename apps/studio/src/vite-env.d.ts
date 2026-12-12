/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_MOAT_URL?: string;
  readonly VITE_GOOGLE_CLIENT_ID?: string;
  readonly VITE_MOAT_RELAY_CLOUDFLARE?: string;
  readonly VITE_MOAT_RELAY_MOQX?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
