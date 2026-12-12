// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * openmoq moqx auth adapter (C4M via catapult).
 *
 * moqx needs no relay-selection token: the WebTransport URL is used as-is.
 * With `auth.enabled`, moqx verifies a CAT in SETUP AUTHORIZATION_TOKEN
 * (type 1) and checks every PUBLISH_NAMESPACE / PUBLISH / SUBSCRIBE_* /
 * FETCH / TRACK_STATUS against the token's moqt scopes, using catapult.
 *
 * catapult implements draft-ietf-moq-c4m-02 (moqt claim -65537 holding
 * `{0: scopes}`, SETUP = action 1), not the c4m-01 encoding Cloudflare reads
 * (claim 327, SETUP = 0). The adapter does not mint CATs: like Cloudflare,
 * the app owns login and rooms, and asks its token service for a CAT in the
 * profile {@link catProfileFor} returns.
 */

import type { AuthAdapter, MintContext, MintedAuthToken, ProviderState } from '../types.js';
import { MoqxAuthPanel } from './moqx-panel.js';

/**
 * Persisted state for the moqx adapter. `catEnabled` defaults to on: the
 * adapter exists for relays with `auth.enabled`; switching it off connects
 * without a CAT, which shows the relay refusing the session.
 */
export interface MoqxState extends ProviderState {
  catEnabled?: boolean;
}

export const moqxAdapter: AuthAdapter = {
  id: 'moqx-c4m',
  displayName: 'openmoq moqx (C4M)',
  description:
    'moqx verifies a C4M draft-02 CAT (catapult) in SETUP and checks each request against its moqt scopes.',
  async mintToken(ctx: MintContext): Promise<MintedAuthToken> {
    // Nothing to put on the URL; the CAT rides SETUP via connectMoqtSession({ authToken }).
    return { token: '', operations: ctx.operations };
  },
  applyToUrl(url) {
    return url;
  },
  SettingsPanel: MoqxAuthPanel,
};

/** True when the selected auth provider is moqx with CAT required. */
export function isMoqxCatEnabled(
  auth: { providerId: string | null; providerState: ProviderState } | undefined,
): boolean {
  return auth?.providerId === moqxAdapter.id && (auth.providerState as MoqxState).catEnabled !== false;
}
