# C4M authorization with an openmoq moqx relay

Studio can join rooms on an [openmoq moqx](https://github.com/openmoq/moqx) relay that has
C4M authorization turned on. moqx checks tokens with
[catapult](https://github.com/Quicr/catapult), Quicr's C++ library for Common Access Tokens.
Identity and rooms come from moat, the same as for Cloudflare. The difference is the token
encoding: moqx reads **draft-ietf-moq-c4m-02** and Cloudflare reads **c4m-01**, so Studio asks
moat for the profile that matches the relay.

For the Cloudflare credentials, see [cf-tokens.md](cf-tokens.md).

## At a glance

| # | Credential | Looks like | Issued by | Answers | Pasted into Studio? |
|---|---|---|---|---|---|
| 1 | Moat session token | opaque string | moat (`/v2/auth/guest`, `/v2/auth/google`) | "Who is this user?" | No, Studio gets it when you sign in |
| 2 | CAT, profile `c4m-02` | CBOR/COSE, shown decoded in the inspector's *Access* tab | moat (`/v2/token` with `"relay": "moqx"`), using #1 | "May this user set up a session, publish and subscribe in this room?" | No, Studio requests it when you join a room |
| 3 | moat's ES256 public key | PEM | moat operator | "Did moat sign this CAT?" | No, it goes in the moqx config |

moqx has no relay connection token. The WebTransport URL is used as-is.

## Architecture

```
┌─ Browser: Studio (apps/studio) ──────────────────────────────────────────────────────────┐
│ ┌─ UI ─────────────────────┐  ┌─ src/moat.ts ───────────┐  ┌─ src/cat-inspect.ts ──────┐ │
│ │ LoginPanel · RoomPicker  │  │ guest / Google login    │  │ decode c4m-01 / c4m-02    │ │
│ │ CatGrantPanel            │  │ listStudioRooms()       │  │ for CatGrantPanel         │ │
│ │ Settings ▸ Auth / Relay  │  │ mintCat(room, profile)  │  └───────────────────────────┘ │
│ └──────────────────────────┘  └─────────────────────────┘                                │
│     │ provider id + CAT                                                                  │
│ ┌─ @moq-web/app-kit ───────────────────────────────────────────────────────────────────┐ │
│ │ auth adapters: cloudflare-moq-rs (relay JWT in URL path) · moqx-c4m (URL unchanged)  │ │
│ │ catProfileFor(): Cloudflare → c4m-01 · moqx → c4m-02 · none → no CAT                 │ │
│ │ connectMoqtSession({ authToken })                                                    │ │
│ └──────────────────────────────────────────────────────────────────────────────────────┘ │
│     │                                                                                    │
│ ┌─ @moq-web/session ───────────────────────────────────────────────────────────────────┐ │
│ │ SETUP { AUTHORIZATION_TOKEN: alias USE_VALUE, type 1, CAT bytes }   (draft 16/18/22) │ │
│ │ then PUBLISH_NAMESPACE · PUBLISH · SUBSCRIBE_NAMESPACE · SUBSCRIBE_TRACKS ·          │ │
│ │      SUBSCRIBE · FETCH, each checked by the relay                                    │ │
│ └──────────────────────────────────────────────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────────────────────────────────────┘
        │ HTTPS / JSON                          │ WebTransport over HTTP/3 (QUIC)
        ▼                                       ▼
┌─ api.mocha-net.dev ────────────────────┐      ┌─ moqx relay (openmoq main ≥ b870ab3) ────────┐
│ Caddy: /v2/* → moat-v2 :3201           │      │ listener: QUIC + TLS, WebTransport, any path │
│ moat                                   │      │ service match: authority + path → "studio"   │
│  /v2/auth/guest, /v2/auth/google       │      │ AuthTokenVerifier (catapult), at SETUP:      │
│    (verifies the Google ID token)      │      │   COSE_Sign1 ES256, typ CAT, exp / nbf,      │
│  /v2/orgs, /v2/rooms?org=… (Postgres)  │      │   aud ∈ audiences, iss ∈ issuers,            │
│    membership + visibility check       │      │   moqt claim -65537 → granted scopes,        │
│  /v2/token {room_id, role, relay}      │      │   needs SETUP (1) if require_setup_token     │
│    relay cloudflare → c4m-01 (327)     │      │ AuthFilters, on every request:               │
│    relay moqx → c4m-02 (-65537)        │      │   action + namespace (+ track) must match    │
│  ES256 signing key                     │      │   a granted scope, else the request fails    │
└────────────────────────────────────────┘      │ relay core: namespaces, fan-out, cache       │
                                                └──────────────────────────────────────────────┘
                 │ ES256 public key, copied once by the operator
                 └──────────────────────────────► moqx auth.es256_keys (moqx never calls moat)

  Same moat and key, profile c4m-01, aud = relay UID ──► Cloudflare MoQ relay (+ relay JWT in URL)
```

The parts:

- **Studio** owns the user experience: sign-in, the room directory, and choosing the relay.
  It never makes authorization decisions. It fetches a CAT and shows what it grants.
- **app-kit** turns the selected auth provider into connection details. The Cloudflare adapter
  puts a relay JWT in the URL path. The moqx adapter changes nothing in the URL. Both providers
  have the CAT carried in SETUP, and `catProfileFor()` picks its encoding.
- **@moq-web/session** speaks MoQT. It sends the CAT once in SETUP. The token is not repeated
  per request: moqx pools the SETUP grants for the session.
- **moat** is the policy decision point. It knows users, rooms, membership and visibility, and
  turns them into signed scopes. One key and one room model serve both relays; only the
  encoding differs.
- **moqx** is the policy enforcement point. catapult checks the token's signature and claims
  once, at SETUP. moqx's auth filters then check each MoQT request against the scopes. moqx
  never calls moat: the public key in its config is the only link between them.

## The flow

```
 Operator, once
   moat signing key ──openssl ec -pubout──► moat-c4m.pub.pem ──► moqx config auth.es256_keys
   MOAT_RELAYS=…,moqx=c4m-02:moqx (moat env) ─────────────────► moqx config auth.audiences

 Studio (browser)                         moat                               moqx (catapult)
   │ Sign in (Google ID token / guest) ──►│
   │◄──────────── session token (#1) ─────│
   │ GET /v2/orgs, /v2/rooms?org=<org> ──►│  org picker, room directory
   │ POST /v2/token {room_id, role: "pubsub", relay: "moqx", profile: "c4m-02"}
   │                    Bearer #1 ───────►│  checks room visibility and membership,
   │◄──────── CAT (#2), ES256 COSE_Sign1 ─│  signs a c4m-02 CAT (aud moqx) for <room>
   │
   │ WebTransport https://<moqx>:<port>/<path> ─────────────────────────────►│ service match
   │ SETUP  AUTHORIZATION_TOKEN {alias USE_VALUE, type 1, CAT bytes} ───────►│ verify signature, typ, exp, aud;
   │                                                                         │ needs action SETUP (1)
   │ PUBLISH_NAMESPACE <room>/<me> ─────────────────────────────────────────►│ scope check: action 2
   │ PUBLISH           <room>/<me>  video|audio|timeline|catalog ────►│ scope check: action 6
   │ SUBSCRIBE_NAMESPACE <room> ────────────────────────────────────────────►│ scope check: action 3
   │ SUBSCRIBE_TRACKS  <room>/<peer> ───────────────────────────────────────►│ scope check: action 9
   │ SUBSCRIBE / FETCH <room>/<peer> <track> ───────────────────────────────►│ scope check: actions 4, 7
```

The steps, as Studio runs them:

1. **Settings → Auth → openmoq moqx (C4M).** This selects the `moqx-c4m` adapter
   (`packages/app-kit/src/auth/adapters/moqx.ts`). *Require C4M (CAT)* is on by default. The
   adapter leaves the URL alone. `catProfileFor()` (`packages/app-kit/src/auth/c4m.ts`) returns
   `c4m-02` for this adapter and `c4m-01` for Cloudflare.
2. **Settings → Relay.** Set the moqx URL and a draft moqx accepts (16, 18 or 22; see
   `moqt_versions`).
3. **Sign in** with Google or as a guest. Studio stores moat's session token. This is the same as
   the Cloudflare flow.
4. **Pick an organization, then a room.** Studio lists the selected org's rooms. A room's
   namespace is `orgs/<org>/studio/<slug>` (see [Organizations](#organizations)). Below,
   `<room>` stands for that namespace.
5. **Join** (on the room's card). `mintCat(session, room, 'c4m-02')` (`src/moat.ts`) calls
   `POST /v2/token {room_id, role: "pubsub", relay: "moqx", profile: "c4m-02"}`. moat enforces the room's
   visibility (guests: public rooms only; *sign-in only* rooms need Google) and signs a CAT.
6. Studio decodes the CAT (`src/cat-inspect.ts`, no signature check) and shows it in the
   inspector's **Access** tab: profile, `iss`, `sub`, `aud`, expiry and each scope's actions
   and namespace. This is exactly what the relay is asked to accept.
7. `connectMoqtSession({ authToken })` puts the CAT in SETUP as `AUTHORIZATION_TOKEN`: alias
   type `USE_VALUE`, token type `1`, and the CAT's raw CBOR bytes. This works the same on
   drafts 16, 18 and 22.
8. moqx verifies the CAT once at SETUP. It then checks every request against the pooled scopes.
   A request outside them is refused, while the session stays up.

## What moat puts in a c4m-02 CAT

A tagged COSE_Sign1 (CBOR tag 18) signed with ES256:

```
18([
  << {1: -7, 16: "CAT"} >>,                  / protected: alg ES256, typ CAT /
  {},                                        / no kid: catapult tries each ES256 key /
  << {
    1: "https://api.mocha-net.dev/v2",       / iss /
    2: "guest-…@moat.local",                 / sub (moat user email) /
    3: "moqx",                               / aud of relay "moqx" in MOAT_RELAYS /
    4: 1797101802,                           / exp (moat default lifetime 1 h) /
    6: 1797098202,                           / iat /
    -65537: {0: [                            / moqt: key 0 holds the scopes /
      [[1]],                                 / SETUP /
      [[2, 6],             [h'studio', h'<slug>']],   / PUBLISH_NAMESPACE, PUBLISH /
      [[3, 4, 5, 7, 8, 9], [h'studio', h'<slug>']]    / SUBSCRIBE_NAMESPACE, SUBSCRIBE,
                                                         REQUEST_UPDATE, FETCH,
                                                         TRACK_STATUS, SUBSCRIBE_TRACKS /
    ]}
  } >>,
  h'<64-byte r||s>'
])
```

- Each namespace field is an **exact** byte-string match. With no trailing `nil`, descendants
  match too, so `<room>` covers every participant's `<room>/<id>` and any track under it.
- A `subscriber`-role token drops the publish scope. A `publisher`-role token drops the
  subscribe scope.
- If a room has several namespace scopes, each one gets its own publish and subscribe entries.

### c4m-01 vs c4m-02

| | c4m-01 (Cloudflare) | c4m-02 (moqx / catapult) |
|---|---|---|
| `moqt` claim label | `327` | `-65537` (draft-02 private-use placeholder) |
| `moqt` claim value | `[scope, …]` | `{0: [scope, …]}` |
| Session admission action | `CLIENT_SETUP = 0` | `SETUP = 1` |
| `aud` | `[ "<relay>" ]` | `"<audience>"` |
| Subscriber actions moat grants | 3, 4, 7 | 3, 4, 5, 7, 8, 9 |
| Token type in SETUP | 1 | 1 |

moqx refuses a c4m-01 token. catapult does not read label 327 as a moqt claim, and moqx refuses
any claim it does not enforce rather than treating it as a broader grant. Studio's moqx flow
needs SUBSCRIBE_TRACKS (9), which c4m-01 tokens never grant.

### Checking a token with catapult

catapult's `c4m_validate` runs the same checks as moqx:

```sh
c4m_validate --token cat.b64 --key moat-c4m.pub.pem --aud moqx \
  --action publish --namespace orgs/<org>/studio/<slug>/host-abc --track video
# VALID
c4m_validate --token cat.b64 --key moat-c4m.pub.pem --aud moqx \
  --action publish --namespace orgs/<org>/studio/other-room/host-abc --track video
# INVALID
```

In the moat change, a minted c4m-02 token validated as `VALID` for SETUP, PUBLISH_NAMESPACE,
PUBLISH, SUBSCRIBE_NAMESPACE, SUBSCRIBE_TRACKS, SUBSCRIBE, FETCH and TRACK_STATUS in its room.
It was `INVALID` for another room, another namespace, a wrong `aud`, a wrong key, and PUBLISH
with a subscriber-only token.

## Organizations

Rooms are grouped by **organization** (a tenant). The user picks the org in Studio's lobby,
and Studio lists only that org's rooms. Orgs are not tied to a relay: an org's rooms can be
joined through moqx or Cloudflare, and the token request names the relay.

- **Isolation on a shared relay.** An org's rooms live under `orgs/<org>/studio/<slug>`. A
  token's scopes cover only its room's namespace, so a token for one org's room cannot publish
  or subscribe in another org's room, even on the same relay. catapult refuses an
  `orgs/acme/…` token for `orgs/globex/…`.
- **Every room has an org.** There is no default org: `POST /v2/rooms` requires `org`, and
  Studio picks the linked or last-used org, else the first one. Migration 009 moves rooms
  created before orgs into an org named `legacy`; production's old rooms were deleted instead
  (backup `/opt/moat-v2/moat_v2-before-room-wipe-*.sql`).
- **Room names** and namespace prefixes are unique per org.
- **Links.** Studio's *Share* link carries `?org=`, and Studio remembers the last org.

### Who can create what

To keep the database from being flooded once Studio is public:

| What | Who | Limit |
|---|---|---|
| Organizations | Operator only: `POST /v2/orgs` with `Authorization: Bearer $MOAT_ADMIN_TOKEN` | Without `MOAT_ADMIN_TOKEN`, nobody can create orgs. Studio has no create button. |
| Rooms | Any signed-in user, guests included | `MOAT_MAX_ROOMS_PER_USER` (default 10) per account, `MOAT_MAX_ROOMS` (default 1000) in total |
| Guest accounts | Anyone ("Continue as guest") | No limit yet. Rate-limit `/v2/auth/guest` per IP at the proxy (Caddy) if Studio is opened up widely. |

Create an org with `scripts/create-org.sh <name>` in a moat checkout (untracked; it SSHes to the
moat host and runs the request there, so the admin token never leaves it), or directly on the
moat host:

```sh
set -a; . /opt/moat-v2/moat-v2.env; set +a
curl -sS -X POST http://127.0.0.1:3201/v2/orgs \
  -H "Authorization: Bearer $MOAT_ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"acme"}'
```

Org names are 1-48 lowercase letters, digits or dashes. List orgs with `GET /v2/orgs`, and an
org's rooms with `GET /v2/rooms?org=acme`.

## Configuring moat

The moat side is on branch `c4m-02-profile` of Quicr/moat (PR #2):

- c4m-02 minting (`c5e03ab`);
- orgs and per-request relays (`f1f38ac`), with migrations 006 and 007;
- operator-only orgs and room quotas (`19f342d`), with migration 008.

`POST /v2/token` and `/v2/token/anonymous` take:

- `relay`, which decides the token profile and audience. If it's omitted, `profile` picks the
  first relay with that profile, otherwise moat uses the default relay. A request without
  either gets the same c4m-01 token as before.
- `org`, which is only needed when `room_id` is a room name rather than its id.

It is deployed at `https://api.mocha-net.dev/v2`: the `moat-v2` service on chat.mocha-net.dev,
`/opt/moat-v2`, port 3201 behind Caddy. Its issuer is `https://api.mocha-net.dev/v2` and its
public key is `/opt/moat-v2/signing-key-pub.pem`. `GET /v2/relays` lists the configured relays.

| Env | Purpose |
|---|---|
| `MOAT_C4M_PRIVATE_KEY` | ES256 signing key, used for every relay. |
| `MOAT_C4M_ISSUER` | `iss` for every token. |
| `MOAT_RELAYS` | Relays as `name=profile:audience`, default first. Deployed: `cloudflare=c4m-01:<Cloudflare relay uid>,moqx=c4m-02:moqx`. Each relay has its own audience, so a moqx token is never valid on Cloudflare, and the reverse. Unset means one relay minting c4m-01 for `MOAT_C4M_AUDIENCE`. |
| `MOAT_ADMIN_TOKEN` | Bearer token for creating orgs; unset disables it. Deployed in `/opt/moat-v2/moat-v2.env` (mode 600). |
| `MOAT_MAX_ROOMS_PER_USER` / `MOAT_MAX_ROOMS` | Room quotas (defaults 10 / 1000; 0 = unlimited). |

Export the public key for moqx from the moat host:

```sh
openssl ec -in /opt/moat-v2/signing-key.pem -pubout -out moat-c4m.pub.pem
# or copy /opt/moat-v2/signing-key-pub.pem, which already holds it
```

## Configuring moqx

This needs moqx `main` at or after `b870ab3` ("auth: use catapult for C4M tokens", #1118).

```yaml
listeners:
  main:
    udp:
      socket: { address: "::", port: 4433 }
    tls:
      cert_file: /etc/letsencrypt/live/<host>/fullchain.pem   # browsers need a real cert
      key_file:  /etc/letsencrypt/live/<host>/privkey.pem
      insecure: false               # required next to cert_file/key_file
    moqt_versions: [16, 18, 22]

service_defaults:
  cache:                            # cache and max_subscription_buffer_kb are required
    enabled: true
    max_tracks: 100
    max_groups_per_track: 3
  auth:
    max_tokens_per_message: 4
  max_subscription_buffer_kb: 51200

services:
  studio:
    match:
      - authority: { any: true }
        path: { prefix: "/" }
    auth:
      enabled: true
      token_type: 1                 # C4M CAT
      es256_keys:
        - id: "moat"
          public_key_file: /etc/moqx/moat-c4m.pub.pem
      audiences: ["moqx"]           # = the moqx relay's audience in MOAT_RELAYS. Without this, any token with aud is refused
      issuers: ["https://api.mocha-net.dev/v2"]   # optional; = MOAT_C4M_ISSUER
      require_setup_token: true     # SETUP must carry a CAT granting SETUP (1)
      allow_request_token_override: true
      strict_claims: false          # moat sends sub and iat, which strict mode refuses
```

Notes:

- moat sends no `kid`. catapult then tries every configured ES256 key, so the `id` above is
  only a label.
- Keep `strict_claims: false`. moat includes `sub` and `iat`, which are informational claims
  that strict mode refuses.
- To let viewers watch without signing in, add an `anonymous_claim`, e.g.
  `[{actions: [subscribe_namespace, subscribe_tracks, subscribe, fetch], namespace_match: {prefix: ["studio"]}}]`.
  Anonymous claims never grant SETUP, so this also needs `require_setup_token: false`.

## Running moqx

Build moqx `main` (Linux; moqx uses a prebuilt moxygen when one is published for the pin):

```sh
git clone https://github.com/openmoq/moqx.git && cd moqx
scripts/configure.sh --moxygen prebuilt-with-fallback
scripts/build.sh                 # → build/default/moqx and build/default/moqx-issuer
```

Put the files the config names in place:

```sh
mkdir -p /etc/moqx
cp moat-c4m.pub.pem /etc/moqx/                       # moat's ES256 public key
# TLS: a publicly trusted cert for browsers, e.g. Let's Encrypt for the relay host
```

Check the config, then run:

```sh
build/default/moqx validate-config --config /etc/moqx/config.yaml
build/default/moqx --config /etc/moqx/config.yaml --logtostderr
```

To see auth decisions, raise verbosity, e.g. `-v 2` or
`--vmodule "AuthFilters=4,Auth=4,MoQSession=2"` (see moqx `RUNNING.md`).

Then in Studio: **Settings → Relay** = `https://<host>:<port>/` with a draft listed in
`moqt_versions`, and **Settings → Auth** = **openmoq moqx (C4M)**.

### A dev relay without a CA certificate

For a quick test on a host without a public certificate, use a self-signed one and start
Chromium so it accepts it:

```sh
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 13 \
  -subj "/CN=<host>" -addext "subjectAltName=DNS:<host>" -keyout key.pem -out cert.pem
# Chromium's QUIC stack ignores --ignore-certificate-errors on its own; pin the key:
SPKI=$(openssl x509 -in cert.pem -pubkey -noout | openssl pkey -pubin -outform der |
       openssl dgst -sha256 -binary | base64)
# chromium --ignore-certificate-errors-spki-list=$SPKI --webtransport-developer-mode
```

### The eng-4 test relay

`https://eng-4.us-west-2.m10x.org:33446/`: moqx `main` from `~/moqx-main`, config in
`~/moqx-c4m/`, UDP 33446, restarted with `~/moqx-c4m/run.sh <config.yaml>`. It uses a Let's
Encrypt certificate (certbot standalone, HTTP-01 on TCP 80), so browsers need no flags.
certbot's timer renews it, and the deploy hook
`/etc/letsencrypt/renewal-hooks/deploy/moqx-c4m.sh` copies the new cert to
`~/moqx-c4m/le/` and restarts moqx.

## Issuing tokens with moqx-issuer

moqx ships its own issuer CLI, `moqx-issuer`. It signs c4m-02 tokens with the same encoding
moat's `c4m-02` profile uses. In this setup the two have different jobs:

| | moat | moqx-issuer |
|---|---|---|
| Who gets tokens | End users, after sign-in | Operators, test tools and service accounts |
| Policy | Rooms, membership, visibility, roles (decided per request) | Whatever the operator types on the command line |
| Key | ES256 private key on the moat host | An HMAC secret from the relay config, or its own ES256 private key |
| Used by | Studio (joining a room) | Headless publishers, the e2e harness (`MOQ_AUTH_TOKEN`), debugging |

They can run against the same relay at once. moqx accepts a token if any configured key
verifies it, so add a separate key for moqx-issuer next to moat's:

```yaml
    auth:
      enabled: true
      token_type: 1
      es256_keys:
        - id: "moat"
          public_key_file: /etc/moqx/moat-c4m.pub.pem
      hmac_keys:
        - id: "ops"                       # moqx-issuer only; keep the secret off the moat host
          secret: "<long random secret>"
      audiences: ["moqx"]
      issuers: ["https://api.mocha-net.dev/v2", "moqx-ops"]
```

With `issuers` set, every token must carry an `iss` from the list, so pass `--auth_issuer`.
With `audiences` set, every token must carry a listed `aud`, so pass `--auth_audience`.

Each flag has to match the relay config or the room:

| Flag | Must match |
|---|---|
| `--auth_service studio` | The service name under `services:` in the moqx config. moqx-issuer reads that service's `auth` block for the key. |
| `--auth_key_id ops` | An `id` under that service's `hmac_keys` (or `es256_keys`, with `--auth_private_key_file`). |
| `--auth_namespace orgs/<org>/studio/<slug>/…` | The moat room's namespace. The last field is the publisher's own name (Studio uses `host-xxxxxx`). |
| `--auth_issuer moqx-ops` | An entry in `issuers`. `moqx-ops` is just a label that marks tokens from moqx-issuer; moat's tokens use `https://api.mocha-net.dev/v2`. |
| `--auth_audience moqx` | An entry in `audiences`, the same value as the moqx relay's audience in moat's `MOAT_RELAYS`. |

A token for a headless publisher in one Studio room, with the key read from the relay config:

```sh
build/default/moqx-issuer --config /etc/moqx/config.yaml --auth_service studio \
  --auth_key_id ops \
  --auth_actions setup,publish_namespace,publish \
  --auth_namespace orgs/<org>/studio/<slug>/bot-1 \
  --auth_issuer moqx-ops --auth_audience moqx \
  --auth_ttl_seconds 3600 --auth_output base64
```

A view-only token for a whole room:

```sh
build/default/moqx-issuer --config /etc/moqx/config.yaml --auth_service studio \
  --auth_key_id ops \
  --auth_actions setup,subscribe_namespace,subscribe_tracks,subscribe,fetch \
  --auth_namespace orgs/<org>/studio/<slug> \
  --auth_issuer moqx-ops --auth_audience moqx --auth_output base64
```

Notes:

- moqx-issuer limits `publish_namespace` and track actions to *exactly* the namespace given
  (the scope ends in `nil`). `subscribe_namespace` and `subscribe_tracks` cover the namespace
  and everything under it. moat's scopes never end in `nil`, so a moat room token covers
  every participant under `orgs/<org>/studio/<slug>`. That is why the publisher example above names the
  participant's own namespace.
- `--auth_output` defaults to `base64:<token>`. Use `base64` for tools that take a bare token,
  such as the e2e harness: `MOQ_AUTH_TOKEN=<token> RUN_E2E=1 pnpm test:e2e`.
- Check any token, from either issuer, with catapult's `c4m_validate` (see above) before
  blaming the relay.
- Studio always gets its token from moat; there is no field to paste a moqx-issuer token.
  That keeps user authorization in one place: moat decides, moqx enforces.

## Seeing the token and showing authorization fail

Studio has two screens. The **lobby** is where you sign in, pick a room and join. The
**stage** shows the video tiles and a control bar, with an inspector on the right
(People · Activity · Access · Media).

The inspector's **Access** tab shows the token the relay was given:

- **Access in this room**: *Allowed* / *Not allowed* for the two requests Studio cannot work
  without, `PUBLISH studio/<room>/<you>` and `SUBSCRIBE_NAMESPACE studio/<room>`;
- **Token**: format (`c4m-02`), issuer, user (`sub`; your Google email when signed in with
  Google), audience, the relay it was sent to, and expiry;
- **Scopes**: each namespace with its actions;
- **Raw token**: the base64url CAT as sent, with *Copy*, ready for `c4m_validate`.

In the lobby, **Authorization test** (a small link under the room list) picks a deliberately wrong token for the next
join. A failed join shows an error card with a plain-language explanation; *Details* shows the
raw message, and *Token that was sent* opens the same token view as the Access tab, so you
can see why the relay refused it. Results against moqx `main` on eng-4:

| Mode | What Studio sends | Error card |
|---|---|---|
| Token for this room | moat CAT for the selected room | (joins; peers see and hear each other) |
| Token for another room | moat CAT for a different room | **Not allowed to publish in “room”**: the relay refused PUBLISH on `orgs/<org>/studio/<room>/<you>`; the token only allows publishing under the other room. Needs two rooms in the org. Raw: `PUBLISH failed: authorization token does not permit action (code 1)` |
| Subscribe-only token | moat CAT with `role: subscriber` | Joins as a viewer, with a **Watching only** notice instead of an error card: SETUP and SUBSCRIBE_NAMESPACE pass, the relay refuses Studio's first PUBLISH, and Studio publishes nothing else. You see and hear the room; nobody sees you |
| No token | no `AUTHORIZATION_TOKEN` in SETUP | **Access token required**. moqx closes the connection without a reason; the browser only sees `Connection lost`, so Studio explains it from what it sent. moqx logs `Authorization failed … reason=missing authorization token` |

### Request publish rights (a per-request token)

A viewer who joined with a subscribe-only token can publish on the same connection.
The **Watching only** notice has a **Request publish rights** button and a *pub_token
lifetime* field (seconds; default 30, at least 10).

1. Studio asks moat for a `publisher` token for the room, with
   `lifetime_secs` and `reval_secs` both set to that lifetime. The token carries
   `moqt-reval` (claim `-65538`).
2. Studio sends that token as the AUTHORIZATION_TOKEN of its own PUBLISH_NAMESPACE
   and of every PUBLISH: the event timeline, video, audio, media timeline and catalog.
   The session keeps its SETUP token; its grants still only allow watching.
3. moqx (`allow_request_token_override: true`) verifies each request's token and
   allows the request because that token covers PUBLISH. Others now see and hear the
   viewer. The Access tab's *Right now* section says what moqx currently allows and
   why, and *pub_tokens* lists each token requested with its status (Active, Refused,
   Expired at …), taken from what the relay reported.
4. When it expires, **moqx** ends the publishing, because the token carries
   `moqt-reval`. It resets the PUBLISH_NAMESPACE request stream with `EXPIRED_AUTH_TOKEN`
   and ends each PUBLISH, so the others get PUBLISH_DONE. Studio reacts to that reset:
   it stops its tracks and camera and shows **pub_token expired**. Studio keeps no
   timer of its own; the notice reflects what the relay did.

Without `moqt-reval` (a moat without `reval_secs`), moqx refuses only new requests
after `exp`, and publishing that was already accepted keeps running. The notice says
which kind of token it got.

Why a refused SETUP shows up as "Connection lost": moqx does close the session with
CLOSE_WEBTRANSPORT_SESSION (code 2, UNAUTHORIZED, empty reason). But proxygen, which moqx uses
through moxygen, sends STOP_SENDING on the WebTransport CONNECT stream in the same packet,
before the capsule. Chrome fails the session on the STOP_SENDING and never reads the capsule.
A Chrome net-log shows the order: `RST_STREAM` (setup stream), `STOP_SENDING` (CONNECT
stream, H3_NO_ERROR), then the 9-byte capsule with FIN, which arrives after the session has
already failed.

Studio handles both kinds of relay:

- **Official moqx** (closes at SETUP): the browser only sees `Connection lost`. Studio infers
  the cause from what it sent: no token gives *Access token required*, a token that was sent
  gives *The relay rejected your access token*.
- **moqx with `auth.report_setup_failure_in_requests: true`** (branch `defer-setup-rejection`):
  - The session is admitted with no grants, and every request is refused with the failure's
    code and the reason `setup token rejected: <reason>`. Anonymous claims and peer relay
    tokens don't apply to it.
  - The session is closed 5 seconds later with the usual SETUP close code.
  - Studio shows the relay's own reason; Details reads e.g.
    `PUBLISH failed: setup token rejected: missing authorization token (code 1)`.

  ```yaml
      auth:
        enabled: true
        require_setup_token: true
        report_setup_failure_in_requests: true
  ```

Room access is also enforced before any token exists: signed in as a guest, *sign-in only* rooms
are greyed out, and moat answers `403 this room requires sign-in` if asked for one. Sign in with
Google to join them.

## Which settings do I need?

Studio starts in the moqx C4M flow: on its first visit in a browser, without a shared link,
it selects the **openmoq moqx (C4M)** provider and the relay in `VITE_STUDIO_RELAY_URL`
(default: the eng-4 test relay), then leaves later Settings changes alone. In the plain mode
(no provider), the lobby offers **Use moqx with access tokens** to switch back.


| Setup | Auth provider | What you do in Studio |
|---|---|---|
| moqx, auth off | none | Type a room name, click **Go live** |
| moqx, auth on | **openmoq moqx (C4M)**, *Require C4M* on | Sign in, then click **Join** on a room (or **+ New room**) |
| moqx, auth on, demo refusal | **openmoq moqx (C4M)**, *Require C4M* off | **Go live**, and the relay refuses SETUP |
| Cloudflare | **Cloudflare moq-rs** | See [cf-tokens.md](cf-tokens.md) |

*Share* links carry the moqx provider with C4M on. A recipient signs in and gets their own CAT.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Session refused at SETUP | No CAT sent (*Require C4M* off), or the CAT lacks SETUP (1). Check that moat runs the `c4m-02-profile` build. The Access tab should show **c4m-02** and a *Connect* scope. |
| Session refused at SETUP, Access tab shows **c4m-01** | moat ignored `profile` (old moat build). It minted a Cloudflare-format token, which moqx refuses. |
| Session refused at SETUP, Access tab shows **c4m-02** | Wrong key (moqx `es256_keys` is not moat's public key), `aud` not in `audiences`, `iss` not in `issuers`, or the token expired. Run `c4m_validate` with the same key and `--aud` to see which. |
| Joined, but no peers or media | A request was refused by scope. Check that its namespace is under the room's namespace (`orgs/<org>/studio/<slug>`), and check the moqx log. |
| `moat /token: HTTP 403` | The room is *sign-in only* and you are a guest, or the room is private. When creating a room, it can also mean the room quota is reached. |
| No rooms listed | The selected org has none yet: create one. Guests can create public rooms only; sign in with Google for sign-in-only rooms. |
| "No organizations yet" | The operator has not created any; see [Who can create what](#who-can-create-what). |
| Connection fails before SETUP | TLS: browsers need a publicly trusted certificate on the moqx listener. |
