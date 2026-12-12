// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

import { registerAuthAdapter } from './registry.js';
import { cloudflareAdapter } from './adapters/cloudflare.js';
import { moqxAdapter } from './adapters/moqx.js';

// Register built-in adapters at module load. Additional adapters can be
// registered by app code via `registerAuthAdapter` before opening a session.
registerAuthAdapter(cloudflareAdapter);
registerAuthAdapter(moqxAdapter);

export type {
  AuthAdapter,
  AuthOperation,
  MintContext,
  MintedAuthToken,
  ProviderState,
  SettingsPanelProps,
} from './types.js';
export { registerAuthAdapter, getAuthAdapter, listAuthAdapters } from './registry.js';
export { cloudflareAdapter, parseCloudflareJwt, isCloudflareCatEnabled } from './adapters/cloudflare.js';
export type { CloudflareState, CloudflareCachedToken } from './adapters/cloudflare.js';
export { moqxAdapter, isMoqxCatEnabled } from './adapters/moqx.js';
export type { MoqxState } from './adapters/moqx.js';
export { catProfileFor } from './c4m.js';
export type { CatProfile } from './c4m.js';
