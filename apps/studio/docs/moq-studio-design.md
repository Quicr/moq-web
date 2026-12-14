# How Studio uses MoQ

Studio is a multi-party room. Every participant both publishes (camera, mic, chat events) and
subscribes (to everyone else). It has no server of its own: rooms, presence, media, chat, DVR
and access control are all built from MoQT primitives on a plain relay.

This doc shows how the namespace and track names are laid out, and how each MoQT message
(`SUBSCRIBE_NAMESPACE`, `PUBLISH_NAMESPACE`, `PUBLISH`, `SUBSCRIBE_TRACKS`, `SUBSCRIBE`,
`FETCH`) uses that layout.

Code: [`src/moqt.ts`](../src/moqt.ts) (`openStudioBroadcast`). Auth details:
[moqx-c4m.md](moqx-c4m.md) and [cf-tokens.md](cf-tokens.md).

---

## 1. The naming in one picture

```
                         namespace tuple                                track names
  ┌──────────────────────────────────────────────────────────┐   ┌──────────────────┐
   orgs ─ acme ─ studio ─ standup ─ host-7f3a                 ──► video
   ╰──────────── room prefix ────╯   ╰─ peer ─╯                   audio
                                                                   timeline
                                                                   mediatimeline
                                                                   catalog
```

| Name | Value | Built at |
|---|---|---|
| **room prefix** | `studio/<roomId>` (open relay) or `orgs/<org>/studio/<slug>` (moat room) | `moqt.ts` `roomPrefix`; moat `namespace_prefix` |
| **peer namespace** | `<room prefix>/<selfId>`: one extra tuple field per participant | `moqt.ts` `selfNamespace` |
| **track** | a fixed name under the peer namespace | `VIDEO_TRACK`, `AUDIO_TRACK`, `EVENT_TRACK`, `MEDIA_TIMELINE_TRACK`, `CATALOG_TRACK_NAME` |

A full track name is **(namespace tuple, track name)**, for example
`(orgs, acme, studio, standup, host-7f3a) : video`.

### The tree a relay sees for one room

```
orgs/acme/studio/standup                   ◄── room prefix: everyone SUBSCRIBE_NAMESPACEs this
│
├── host-7f3a                              ◄── peer namespace: host-7f3a PUBLISH_NAMESPACEs this
│   ├── timeline        (chat / events, JSON objects)
│   ├── video           (H.264, 720p, 1 group per GOP)
│   ├── audio           (Opus, datagrams)
│   ├── mediatimeline   (keyframe group → PTS index, feeds DVR)
│   └── catalog         (MSF catalog: lists the tracks above)
│
├── guest-19c2
│   ├── timeline
│   ├── video
│   ├── audio
│   ├── mediatimeline
│   └── catalog
│
└── viewer-b001                            ◄── watch-only peer: nothing published,
                                               so no namespace and no tracks here
```

### Why it's shaped like this

| Choice | Why |
|---|---|
| Room = a **namespace prefix**, not a track | One `SUBSCRIBE_NAMESPACE(room)` finds every participant, now and later. No room server or presence service. |
| Peer = **exactly one field deeper** | Studio treats a `NAMESPACE` event of length `len(room)+1` as a person. Anything deeper or shallower is ignored (`peerIdFromNs`). |
| Peer id is the **last field** | `NAMESPACE_DONE` for `<room>/<id>` tells us who left without a lookup. |
| **Fixed** track names | A subscriber can route an incoming `PUBLISH` by name alone: `catalog`, `timeline`, `mediatimeline`, or media. In pull mode it can `SUBSCRIBE` by name without reading the catalog first. |
| Tracks are per peer, not per room | Each participant owns its own sequence numbers and groups, so no two publishers ever write into the same track. |
| Org rooms under `orgs/<org>/…` | One CAT scope (a namespace prefix) covers the whole room for one tenant, and nothing outside it. |

---

## 2. Who sends which message

```
                       ┌─────────────────────────── Studio peer ───────────────────────────┐
                       │                                                                   │
   as a PUBLISHER      │  PUBLISH           <room>/<me> : timeline|video|audio|           │
                       │                                  mediatimeline|catalog           │
                       │  PUBLISH_NAMESPACE <room>/<me>                                    │
                       │                                                                   │
   as a SUBSCRIBER     │  SUBSCRIBE_NAMESPACE <room>              (once, finds peers)     │
                       │  SUBSCRIBE_TRACKS    <room>/<peer>       (per peer, push mode)   │
                       │  SUBSCRIBE           <room>/<peer> : <t> (per track, pull mode)  │
                       │  FETCH               <room>/<peer> : video (DVR, on demand)      │
                       └───────────────────────────────────────────────────────────────────┘
```

| Message | Namespace / track | How many | Purpose in Studio |
|---|---|---|---|
| `SUBSCRIBE_NAMESPACE` | `<room>` | 1 per session | Presence: relay sends `NAMESPACE` / `NAMESPACE_DONE` as peers come and go |
| `PUBLISH` | `<room>/<me>` + each track | 5 (2 if no camera) | Registers each track with the relay, before anyone asks |
| `PUBLISH_NAMESPACE` | `<room>/<me>` | 1 | "I'm here." Becomes a `NAMESPACE` event for every room subscriber |
| `SUBSCRIBE_TRACKS` | `<room>/<peer>` | 1 per peer | "Push me all of this peer's tracks." Relay answers with a `PUBLISH` per track |
| `SUBSCRIBE` | `<room>/<peer>` : `<track>` | 5 per peer (pull mode only) | Fallback where the relay won't push (Cloudflare) |
| `FETCH` | `<room>/<peer>` : `video` | on demand | DVR: get past groups of a peer's video |

---

## 3. Joining a room, start to finish

```mermaid
sequenceDiagram
    autonumber
    participant S as Studio (me)
    participant M as moat
    participant R as Relay
    participant P as Peers already in the room

    S->>M: POST /v2/token {room, role: pubsub}
    M-->>S: CAT (scopes on room prefix)

    S->>R: WebTransport + SETUP (AUTHORIZATION_TOKEN = CAT)
    R-->>S: SETUP ok

    Note over S,R: ① find people
    S->>R: SUBSCRIBE_NAMESPACE  <room>
    R-->>S: NAMESPACE <room>/peerA, NAMESPACE <room>/peerB …

    Note over S,R: ② register my tracks (BEFORE announcing)
    S->>R: PUBLISH <room>/me : timeline
    S->>R: PUBLISH <room>/me : video
    S->>R: PUBLISH <room>/me : audio
    S->>R: PUBLISH <room>/me : mediatimeline
    S->>R: PUBLISH <room>/me : catalog  (+ first catalog object)

    Note over S,R: ③ announce me
    S->>R: PUBLISH_NAMESPACE <room>/me
    R-->>P: NAMESPACE <room>/me

    Note over S,P: ④ each side pulls the other's tracks
    S->>R: SUBSCRIBE_TRACKS <room>/peerA
    R-->>S: PUBLISH peerA:timeline, :video, :audio, :mediatimeline, :catalog
    P->>R: SUBSCRIBE_TRACKS <room>/me
    R-->>P: PUBLISH me:timeline, :video, :audio, :mediatimeline, :catalog
```

### Why PUBLISH comes before PUBLISH_NAMESPACE

```
  WRONG ORDER                                    STUDIO'S ORDER
  ───────────                                    ──────────────
  me    PUBLISH_NAMESPACE <room>/me              me    PUBLISH  …/timeline
  peer    ◄─ NAMESPACE                           me    PUBLISH  …/video  …/audio  …/catalog
  peer  SUBSCRIBE_TRACKS <room>/me               me    PUBLISH_NAMESPACE <room>/me
  relay   creates subscription for …/video       peer    ◄─ NAMESPACE
  me    PUBLISH …/video                          peer  SUBSCRIBE_TRACKS <room>/me
  relay   ✗ DUPLICATE_SUBSCRIPTION (0x19)        relay   ✓ tracks already exist, pushes PUBLISHes
```

When a peer sees the namespace, every track under it already exists.

### The first PUBLISH also checks permissions

The `timeline` PUBLISH is sent first, and it decides which way the join goes:

```
                         PUBLISH <room>/me : timeline
                                     │
                 ┌───────────────────┼─────────────────────────┐
                 ▼                   ▼                         ▼
               OK              refused on scope            other error
                 │          AND SUBSCRIBE_NAMESPACE was OK      │
                 │                   │                         ▼
                 ▼                   ▼                     join fails
       publish the rest:      WATCH-ONLY: stay in the room,
       video, audio,          publish nothing, no announce
       mediatimeline,         (StudioBroadcast.watchOnly)
       catalog, announce             │
                                     ▼
                             "Request publish rights" → pub_token (§8)
```

---

## 4. Finding people: SUBSCRIBE_NAMESPACE → NAMESPACE → SUBSCRIBE_TRACKS

Two subscriptions with two separate jobs:

```
 SUBSCRIBE_NAMESPACE <room>                  SUBSCRIBE_TRACKS <room>/<peer>
 ─────────────────────────                   ────────────────────────────────
 one per session                             one per peer
 carries only NAMESPACE /                    relay answers with one PUBLISH per
   NAMESPACE_DONE  (who is here)               track the peer has (what they send)
 never carries PUBLISH                       each PUBLISH = a new subscription id
```

```
  relay                                 Studio (moqt.ts)
  ─────                                 ────────────────
  NAMESPACE <room>/peerA ─────────────► 'namespace-announced'
                                          len == len(room)+1 ?  peerId != me ?
                                          peers.set(peerA) → onPeerJoined → roster
                                          mediaSession.subscribeTracks(<room>/peerA)
                         ◄───────────── SUBSCRIBE_TRACKS <room>/peerA

  PUBLISH peerA : catalog ────────────► 'incoming-publish' ─┐
  PUBLISH peerA : timeline ───────────► 'incoming-publish' ─┤  route by track name
  PUBLISH peerA : mediatimeline ──────► 'incoming-publish' ─┤  (table below)
  PUBLISH peerA : video ──────────────► 'incoming-publish' ─┤
  PUBLISH peerA : audio ──────────────► 'incoming-publish' ─┘

  NAMESPACE_DONE <room>/peerA ────────► 'namespace-done'
                                          releasePeer: unsubscribe everything for peerA
                                          onPeerLeft → roster
```

### Routing an incoming PUBLISH by track name

| Track name | Handler | Ends up in |
|---|---|---|
| `catalog` | `msfSession.followCatalog(subId)` (also fills the current group on draft ≥ 22) | `onPeerCatalog` → `peerCatalogs[peer]` → the peer's tile shows if the catalog has `video` |
| `mediatimeline` | `setSubscriptionCallback` → `decodeMediaTimelineEntry` | `onPeerMediaTimeline` → group→PTS index for DVR |
| `timeline` (or anything containing `timeline`) | `setSubscriptionCallback` → `parseTimelineEvent` | `onEvent` → Activity feed |
| `video` / `audio` | `MediaSession.handleIncomingPublish` builds a decode pipeline using the `MEDIA_CONFIG` registered on `subscribeTracks` | `video-frame` / `audio-data` → `subIdToPeer` → that peer's tile and audio mixer |

Every PUBLISH gets its own subscription id. `subIdToPeer` maps it back to a person:

```
  subIdToPeer
  ┌────────┬────────┐
  │ subId  │ peer   │      video-frame {subscriptionId: 41} ──► peerA's <canvas>
  ├────────┼────────┤      audio-data  {subscriptionId: 42} ──► peerA's audio
  │   41   │ peerA  │
  │   42   │ peerA  │
  │   57   │ peerB  │
  └────────┴────────┘
```

### Self-filtering

The room prefix also matches **my own** namespace, so a room subscriber would receive its own
announcement and tracks. Studio drops them in three places:

```
  NAMESPACE <room>/me        → peerIdFromNs() returns undefined for selfId
  PUBLISH   <room>/me : *    → incoming-publish returns early on selfNamespace
  media pipeline             → mediaSession.setOwnNamespacePrefix(selfNamespace)
```

### Push mode vs pull mode

Some relays accept `SUBSCRIBE_TRACKS` but never push the PUBLISHes (Cloudflare's draft-18
relay). There Studio subscribes to each track itself. Fixed track names make that possible.

```
  PUSH (moqx, most relays)                     PULL (Cloudflare)
  ────────────────────────                     ─────────────────
  NAMESPACE <room>/peer                        NAMESPACE <room>/peer
     │                                            │
     ▼                                            ├─► SUBSCRIBE peer : catalog        (MSFSession)
  SUBSCRIBE_TRACKS <room>/peer                    ├─► SUBSCRIBE peer : video          (MediaSession)
     │                                            ├─► SUBSCRIBE peer : audio          (MediaSession)
     ▼                                            ├─► SUBSCRIBE peer : timeline       (filter latest)
  relay pushes 5× PUBLISH                         └─► SUBSCRIBE peer : mediatimeline  (filter latest)
  1 request per peer                           5 requests per peer
  picks up tracks added later                  only the 5 known names
```

---

## 5. What's inside each track (groups and objects)

```
 video         group = one GOP (keyframe every 1 s)        stream delivery
 ┌─ g0 ──────────────────┐┌─ g1 ──────────────────┐┌─ g2 ─────
 │ o0=IDR o1 o2 … o29    ││ o0=IDR o1 o2 … o29    ││ o0=IDR …
 └───────────────────────┘└───────────────────────┘└──────────

 audio         Opus frames                                 datagram delivery
 · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · ·

 mediatimeline one object per video keyframe               stream delivery
 ┌ g0/o0 ───────────────────┐┌ g1/o0 ───────────────────┐
 │{mediaPTS, groupId:0,     ││{mediaPTS, groupId:1,     │   ◄── "video group N starts at PTS X"
 │ objectId:0, wallclock}   ││ objectId:0, wallclock}   │
 └──────────────────────────┘└──────────────────────────┘

 timeline      one group per event, object 0               stream delivery
 ┌ g0/o0 ─────────────────────────────┐┌ g1/o0 ──────────────────────┐
 │ MSF EventTimelineEntry              ││ {t, data:{kind:'meta',       │
 │ {t, data:{kind:'join', label:'…'}}  ││          label:'muted'}}     │
 └─────────────────────────────────────┘└─────────────────────────────┘

 catalog       full catalog at object 0, deltas after it   stream delivery
 ┌ g0 ───────────────────────────────────────┐┌ g1 ──────────
 │ o0=FULL   o1=Δ audio.isLive=false  o2=Δ … ││ o0=FULL …       ◄── republished every 2 s
 └───────────────────────────────────────────┘└──────────
```

### The catalog ties the tracks together

```json
{
  "tracks": [
    { "name": "video",         "packaging": "loc", "codec": "avc1.42E01E", "width": 1280, "height": 720, "framerate": 30 },
    { "name": "audio",         "packaging": "loc", "codec": "opus", "samplerate": 48000 },
    { "name": "timeline",      "packaging": "eventtimeline", "eventType": "studio-timeline" },
    { "name": "mediatimeline", "packaging": "mediatimeline", "depends": ["video"] }
  ]
}
```

- **The tile appears when the catalog does.** `App.tsx` only draws a tile for a peer whose
  catalog lists a `video` track. A viewer who isn't publishing has no catalog, so no tile.
- **Mute and camera-off are catalog deltas.** `setLocalMuted` sends
  `Δ update(audio, {isLive: false})`. No separate signalling track is needed.
- **Late joiners.** On draft 18 a SUBSCRIBE starts at the next group and the relay doesn't
  replay older ones. The fix that tolerates a relay without FETCH is to republish the full
  catalog every **2 s** (`republishIntervalMs: 2000`), so a late joiner gets it on the next
  tick. On draft ≥ 22, `followCatalog` / `subscribeCatalog` also ask for a fill of the current
  group, so the catalog arrives right away.

```
  t=0s        t=2s        t=4s        t=6s
  FULL ──────►FULL ──────►FULL ──────►FULL         publisher heartbeat
                    ▲
                    │ late joiner SUBSCRIBEs at 3.1 s
                    └──── gets FULL at t=4s (draft 18)
                    └──── gets FULL now via current-group fill (draft ≥ 22)
```

---

## 6. FETCH: per-peer DVR

Live viewing uses SUBSCRIBE. Scrubbing back through a peer's video uses FETCH, with
`mediatimeline` as the index that turns a seek time into a group range.

```
  mediatimeline (subscribed live)               DVR panel (PeerDvrPanel.tsx)
  ┌────────┬──────────┐                         ┌─────────────────────────────────┐
  │ group  │ PTS (ms) │                         │  ◄◄  ▶  ►►   ●───────────○ LIVE │
  ├────────┼──────────┤    user seeks to 12.4s  │        position 12.4s           │
  │  10    │ 10 000   │   ───────────────────►  └─────────────────────────────────┘
  │  11    │ 11 000   │          │
  │  12    │ 12 000   │ ◄────────┘ lookup: group 12 covers 12.0–13.0s
  │  13    │ 13 000   │
  └────────┴──────────┘
                │
                ▼  useSawtoothFetch: fetch a few GOPs ahead, then refill
     FETCH <room>/<peer> : video  {startGroup:12, startObject:0, endGroup:15, endObject:0}
                │
                ▼
     objects ──► pushObject(data, group, object, ptsUs) ──► SubscribePipeline (policy 'vod')
                                                               └─► DVR <canvas>
```

```
  buffered ahead
     ▲      ╱│      ╱│      ╱│            sawtooth: FETCH a window, play it down,
     │    ╱  │    ╱  │    ╱  │            FETCH the next window before it runs dry
     │  ╱    │  ╱    │  ╱    │
     │╱      │╱      │╱      │
     └──────────────────────────► time
       FETCH   FETCH   FETCH
```

- The live SUBSCRIBE keeps running. DVR decodes into its own canvas through a separate
  pipeline, and "Return to live" just closes it.
- FETCH needs the relay to cache the peer's groups. A relay that drops FETCH (the Akamai
  relay ends the session) gives no DVR. Live calls still work, since nothing on the live path
  uses FETCH.

---

## 7. Leaving, and publishing that ends

```
  peer closes tab / leaves                     relay withdraws MY namespace
  ────────────────────────                     ───────────────────────────
  relay ─► NAMESPACE_DONE <room>/peer          relay resets PUBLISH_NAMESPACE <room>/me
             │                                   (e.g. EXPIRED_AUTH_TOKEN)
             ▼                                        │
  releasePeer:                                        ▼
    unsubscribe SUBSCRIBE_TRACKS id            stopPublishing:
    unsubscribe pull-mode SUBSCRIBEs             unpublish video, audio,
    unsubscribe catalog                          timeline, mediatimeline, catalog
    drop subIdToPeer entries                     stop camera + mic
  onPeerLeft → tile and roster entry go        onPublishingEnded → "watching again"
```

---

## 8. Access control follows the namespace tree

The namespace layout is also the authorization model. moat signs a CAT whose scopes are
**(actions, namespace prefix)** pairs, and the relay checks each MoQT request against them.
Because a room is a prefix, one scope covers every participant and every track in it.

```
  CAT scopes (c4m-02, role "pubsub")                      what they cover
  ──────────────────────────────────                      ───────────────
  [ SETUP ]                                               opening the session
  [ PUBLISH_NAMESPACE, PUBLISH ]          orgs/acme/studio/standup  ──┐
  [ SUBSCRIBE_NAMESPACE, SUBSCRIBE,       orgs/acme/studio/standup  ──┤ prefix match: covers
    REQUEST_UPDATE, FETCH,                                            │ standup/host-7f3a/video
    TRACK_STATUS, SUBSCRIBE_TRACKS ]                                  │ standup/guest-19c2/catalog
                                                                      │ … everything below
                                                                      └ but NOT orgs/acme/studio/retro
```

Each Studio request checked against the scope it needs:

| Request | Namespace checked | Needs action | `pubsub` | `subscriber` | `publisher` |
|---|---|---|:-:|:-:|:-:|
| SETUP | — | SETUP | ✓ | ✓ | ✓ |
| SUBSCRIBE_NAMESPACE | `<room>` | SUBSCRIBE_NAMESPACE | ✓ | ✓ | ✗ |
| PUBLISH | `<room>/<me>` : track | PUBLISH | ✓ | ✗ → watch-only | ✓ |
| PUBLISH_NAMESPACE | `<room>/<me>` | PUBLISH_NAMESPACE | ✓ | ✗ | ✓ |
| SUBSCRIBE_TRACKS | `<room>/<peer>` | SUBSCRIBE_TRACKS | ✓ | ✓ | ✗ |
| SUBSCRIBE | `<room>/<peer>` : track | SUBSCRIBE | ✓ | ✓ | ✗ |
| FETCH | `<room>/<peer>` : video | FETCH | ✓ | ✓ | ✗ |

### From watching to publishing with a per-request token

A viewer whose session CAT is `subscriber` can ask moat for a short-lived `publisher` CAT
(a **pub_token**). It rides on each publishing request, not on SETUP, so the session's own
grants never change.

```mermaid
sequenceDiagram
    participant S as Studio (watch-only)
    participant M as moat
    participant R as moqx

    Note over S,R: session CAT = subscriber, so watching works
    S->>M: POST /v2/token {role: publisher, lifetime 30s, moqt-reval 30s}
    M-->>S: pub_token
    S->>R: PUBLISH <room>/me : timeline       [authToken = pub_token]
    S->>R: PUBLISH …/video, …/audio, …/mediatimeline, …/catalog   [pub_token]
    S->>R: PUBLISH_NAMESPACE <room>/me        [pub_token]
    R-->>S: all OK, so peers now see me
    Note over R: 30 s later the token expires (moqt-reval)
    R-->>S: reset PUBLISH_NAMESPACE (EXPIRED_AUTH_TOKEN), end each PUBLISH
    Note over S: stopPublishing(), back to watch-only
```

---

## 9. Draft differences that touch this design

| | Draft 16 | Draft 18 | Draft 22 |
|---|---|---|---|
| Find peers | no SUBSCRIBE_NAMESPACE, so only announcements | SUBSCRIBE_NAMESPACE → NAMESPACE events | same |
| Get a peer's tracks | SUBSCRIBE per track (pull mode) only: `subscribeTracks()` throws before draft 18 | SUBSCRIBE_TRACKS (push), or SUBSCRIBE per track (pull) | same |
| Late-joiner catalog | republish heartbeat | republish heartbeat (no joining FETCH) | heartbeat + current-group fill |
| Token in SETUP | `AUTHORIZATION_TOKEN`, USE_VALUE, type 1 | same | same |
| Expiry reset code | — | `EXPIRED_AUTH_TOKEN` on the request stream | same |

---

## 10. Code map

| Concept | Where |
|---|---|
| Room prefix, self namespace, track names | `src/moqt.ts`: `roomPrefix`, `selfNamespace`, `*_TRACK` constants |
| SUBSCRIBE_NAMESPACE | `mediaSession.subscribeNamespace(roomPrefix, MEDIA_CONFIG)` |
| PUBLISH order, then PUBLISH_NAMESPACE | `publishEventTrack`, `publishRest`, `session.announceNamespace` |
| Watch-only decision | `isScopeRefusal` (`src/errors.ts`) + `roomAnswer` |
| NAMESPACE → SUBSCRIBE_TRACKS | `session.on('namespace-announced')` → `mediaSession.subscribeTracks` |
| Pull mode | `subscribePeerTracks` (`pullPeerTracks` = Cloudflare) |
| Track routing | `session.on('incoming-publish')` |
| Catalog heartbeat / deltas | `new MSFSession(…, { republishIntervalMs: 2000 })`, `setLocalMuted`, `setLocalVideoOff` |
| FETCH for DVR | `startPeerDvr` → `session.fetch(ns, 'video', range)`; `src/components/PeerDvrPanel.tsx` |
| pub_token upgrade | `StudioBroadcast.upgrade`; `requestPublish` in `src/App.tsx` |
| Room namespaces from moat | `src/moat.ts` `listStudioRooms` (`namespace_prefix`) |
| CAT scope decoding | `src/cat-inspect.ts` |
