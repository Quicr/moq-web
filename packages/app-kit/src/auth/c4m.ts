// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

import type { ProviderState } from './types.js';
import { isCloudflareCatEnabled } from './adapters/cloudflare.js';
import { isMoqxCatEnabled } from './adapters/moqx.js';

/**
 * CAT encoding a relay verifies. Relays track different C4M drafts:
 * - `c4m-01`: moqt claim 327 as a bare scope array, SETUP = action 0 (Cloudflare).
 * - `c4m-02`: moqt claim -65537 as `{0: scopes}`, SETUP = action 1 (moqx / catapult).
 */
export type CatProfile = 'c4m-01' | 'c4m-02';

/** The CAT profile the selected auth provider needs, or null when no CAT is required. */
export function catProfileFor(
  auth: { providerId: string | null; providerState: ProviderState } | undefined,
): CatProfile | null {
  if (isCloudflareCatEnabled(auth)) return 'c4m-01';
  if (isMoqxCatEnabled(auth)) return 'c4m-02';
  return null;
}
