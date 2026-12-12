// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

import { Toggle } from '../../shell/Toggle.js';
import type { SettingsPanelProps } from '../types.js';
import type { MoqxState } from './moqx.js';

/**
 * moqx settings: only whether to send a CAT. There is no relay token; set
 * the moqx URL in the Relay tab. Login, rooms and CAT minting are app UX.
 */
export function MoqxAuthPanel({ state, updateState }: SettingsPanelProps) {
  const s = state as MoqxState;
  return (
    <div className="ak-stack" style={{ gap: 12 }}>
      <div className="ak-caption" style={{ fontSize: 11 }}>
        moqx checks a C4M draft-02 CAT (verified with catapult) in SETUP, then checks every
        publish, subscribe and fetch against the token's scopes. Set the moqx URL (e.g.{' '}
        <code>https://relay.example.com:4433/moq-relay</code>) in the Relay tab. No relay
        token is needed.
      </div>

      <div
        className="ak-row-between"
        style={{ borderTop: '1px solid var(--ak-border)', paddingTop: 12 }}
      >
        <div>
          <div className="ak-heading" style={{ fontSize: 13 }}>Require C4M (CAT)</div>
          <div className="ak-subtle" style={{ fontSize: 11 }}>
            On: sign in, pick a room, and send a c4m-02 CAT. Off: connect without a CAT; a
            relay with <code>require_setup_token</code> refuses the session.
          </div>
        </div>
        <Toggle
          checked={s.catEnabled !== false}
          onChange={(next) => updateState({ catEnabled: next })}
          ariaLabel="Require C4M (CAT)"
        />
      </div>
    </div>
  );
}
