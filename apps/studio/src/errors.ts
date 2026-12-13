/**
 * Turn a failed join (or a session that dies) into something a person can
 * act on: a short title, what happened in plain words, and the raw message
 * kept for the Details disclosure.
 */

import { RequestRejectedError } from '@moq-web/session';
import type { CatScopeView } from './cat-inspect';
import { MoatAuthError } from './moat';

export interface StudioError {
  title: string;
  body: string;
  raw: string;
}

export interface ErrorContext {
  /** True when the failure came before the session was up (SETUP or earlier). */
  duringSetup: boolean;
  /** The relay wants a C4M token (moqx or Cloudflare with C4M on). */
  catRequired: boolean;
  /** Whether a token was sent in SETUP. */
  tokenSent: boolean;
  /** Room the user tried to join, its namespace, and the namespace Studio publishes under. */
  room: string;
  roomNamespace: string;
  selfNamespace: string;
  /** Scopes of the token that was sent, if any. */
  scopes?: CatScopeView[];
}

/** REQUEST_ERROR code UNAUTHORIZED: 0x1 from draft 18 on, 0x2 before. */
function isUnauthorized(code: number, reason: string): boolean {
  return code === 1 || code === 2 || /authoriz|permit/i.test(reason);
}

/**
 * True when the relay refused one request because the token's scopes don't
 * cover it. A failed setup token (moqx `report_setup_failure_in_requests`)
 * refuses every request and is not a scope refusal.
 */
export function isScopeRefusal(err: unknown): err is RequestRejectedError {
  return err instanceof RequestRejectedError
    && isUnauthorized(err.errorCode, err.reasonPhrase)
    && !/^setup token rejected:/.test(err.reasonPhrase);
}

/** What the token actually allows for the refused kind of request. */
function grantedSummary(scopes: CatScopeView[] | undefined, publishing: boolean): string {
  if (!scopes) return '';
  const wanted = publishing ? ['PUBLISH'] : ['SUBSCRIBE_NAMESPACE', 'SUBSCRIBE'];
  const ns = [...new Set(scopes.flatMap((s) =>
    s.namespace && s.actions.some((a) => wanted.includes(a)) ? [s.namespace] : []))];
  if (ns.length === 0) {
    return publishing
      ? ' Your token does not allow publishing anywhere; it only lets you watch.'
      : ' Your token does not allow watching anywhere.';
  }
  return ` Your token only allows ${publishing ? 'publishing' : 'watching'} under ${ns.map((n) => `“${n}”`).join(', ')}.`;
}

/** The notice shown when the relay refused our PUBLISH but lets us watch. */
export function explainWatchOnly(err: RequestRejectedError, ctx: Omit<ErrorContext, 'duringSetup'>): StudioError {
  const what = err.message.split(' failed')[0] || 'PUBLISH';
  return {
    title: 'Watching only',
    body: `The relay refused ${what} on “${ctx.selfNamespace}”.${grantedSummary(ctx.scopes, true)}`
      + ' You joined as a viewer: you see and hear the room, but others can\'t see or hear you.',
    raw: err.message,
  };
}

export function explainError(err: unknown, ctx: ErrorContext): StudioError {
  const raw = err instanceof Error ? err.message : String(err);

  if (err instanceof MoatAuthError) {
    return { title: 'Signed out', body: 'Your sign-in expired. Sign in again to get a new access token.', raw };
  }

  const moat = /^moat \S+: HTTP (\d+)(?: — (.*))?$/.exec(raw);
  if (moat) {
    const [, status, detail] = moat;
    return status === '403'
      ? { title: `You can't join “${ctx.room}”`, body: `The room's access rules don't allow this account${detail ? `: ${detail}` : ''}. Rooms marked sign-in only need a Google sign-in.`, raw }
      : { title: 'Could not get an access token', body: `The token service answered HTTP ${status}${detail ? `: ${detail}` : ''}.`, raw };
  }

  // moqx with report_setup_failure_in_requests admits a session whose setup token failed and
  // refuses each request with the reason, since a browser cannot see a SETUP close reason.
  const setup = err instanceof RequestRejectedError ? /^setup token rejected: (.*)$/.exec(err.reasonPhrase) : null;
  if (setup) {
    const reason = setup[1];
    if (/^missing/.test(reason)) {
      return {
        title: 'Access token required',
        body: 'The relay only admits sessions that present an access token, and none was sent. Choose “Token for this room” (or turn on “Require C4M”) and join again.',
        raw,
      };
    }
    return {
      title: /expired/.test(reason) ? 'Your access token has expired' : 'The relay rejected your access token',
      body: `The relay checked the token sent when connecting and refused it: ${reason}. Join again to get a fresh token.`,
      raw,
    };
  }

  if (err instanceof RequestRejectedError && isUnauthorized(err.errorCode, err.reasonPhrase)) {
    const what = raw.split(' failed')[0] || 'The request';
    const publishing = /PUBLISH/.test(what) && !/SUBSCRIBE/.test(what);
    const target = publishing ? ctx.selfNamespace : ctx.roomNamespace;
    return {
      title: publishing ? `Not allowed to publish in “${ctx.room}”` : `Not allowed to watch “${ctx.room}”`,
      body: `The relay checked your access token and refused ${what} on “${target}”.${grantedSummary(ctx.scopes, publishing)} `
        + (publishing
          ? 'Join again to get a token for this room, or turn off “Publish camera and microphone” to only watch.'
          : 'Join again to get a token for this room.'),
      raw,
    };
  }

  if (/All relays failed|Opening handshake failed|ERR_QUIC|ERR_CONNECTION/i.test(raw)) {
    return {
      title: "Can't reach the relay",
      body: 'The connection to the relay could not be opened. Check the relay URL in Settings, that its UDP port is reachable, and that it has a valid TLS certificate.',
      raw,
    };
  }

  if (ctx.duringSetup && /lost|terminated|closed|reset/i.test(raw)) {
    if (!ctx.catRequired) {
      return {
        title: 'The relay closed the connection during setup',
        body: 'It did not give a reason. If this relay requires access tokens, turn on “Require C4M” in Settings › Auth and join again.',
        raw,
      };
    }
    return ctx.tokenSent
      ? {
        title: 'The relay rejected your access token',
        body: 'The relay closed the connection while checking the token in SETUP. It does not say why; usually the token has expired, was signed by a key the relay does not trust, or is for a different relay (audience). Join again to get a fresh token.',
        raw,
      }
      : {
        title: 'Access token required',
        body: 'This relay only admits sessions that present an access token in SETUP, and none was sent, so it closed the connection. Choose “Token for this room” and join again.',
        raw,
      };
  }

  if (/terminated|lost|closed/i.test(raw)) {
    return { title: 'Disconnected', body: 'The connection to the relay ended. Join again to reconnect.', raw };
  }

  return { title: 'Something went wrong', body: raw, raw };
}
