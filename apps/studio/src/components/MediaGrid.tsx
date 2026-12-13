// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

import { useEffect, useRef, type CSSProperties } from 'react';

export interface MediaTile {
  peerId: string;
  isSelf: boolean;
  displayName?: string;
}

interface MediaGridProps {
  tiles: MediaTile[];
  localStream: MediaStream | undefined;
  peerVideoFrames: Map<string, VideoFrame>;
  muted: boolean;
  videoOff: boolean;
  /** Currently-rewound peer (only one at a time). */
  dvrPeer?: string | null;
  onToggleDvr?: (peerId: string) => void;
}

/**
 * The stage's video tiles. Local tile uses `<video srcObject>`; remote tiles
 * paint `VideoFrame` objects into `<canvas>`. Controls live in the stage's
 * control bar, not here.
 */
export function MediaGrid({
  tiles,
  localStream,
  peerVideoFrames,
  muted,
  videoOff,
  dvrPeer,
  onToggleDvr,
}: MediaGridProps) {
  const localRef = useRef<HTMLVideoElement | null>(null);
  const canvasRefs = useRef<Map<string, HTMLCanvasElement>>(new Map());

  useEffect(() => {
    const el = localRef.current;
    if (!el) return;
    if (localStream && el.srcObject !== localStream) el.srcObject = localStream;
    if (!localStream && el.srcObject) el.srcObject = null;
  }, [localStream, tiles.length]);

  useEffect(() => {
    for (const [peerId, frame] of peerVideoFrames) {
      const canvas = canvasRefs.current.get(peerId);
      if (!canvas) continue;
      if (canvas.width !== frame.displayWidth) canvas.width = frame.displayWidth;
      if (canvas.height !== frame.displayHeight) canvas.height = frame.displayHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;
      try { ctx.drawImage(frame, 0, 0, canvas.width, canvas.height); }
      catch { /* frame may have closed on rapid updates */ }
    }
  }, [peerVideoFrames]);

  if (tiles.length === 0) {
    return (
      <div className="st-tiles">
        <div className="st-tile-empty" style={{ position: 'static' }}>Waiting for someone to join…</div>
      </div>
    );
  }

  const cols = tiles.length === 1 ? 1 : tiles.length <= 4 ? 2 : 3;
  const rows = Math.ceil(tiles.length / cols);
  // --st-cols / --st-rows let the stage cap the grid's width so its 16:9 rows fit the window.
  const gridStyle = { gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, '--st-cols': cols, '--st-rows': rows } as CSSProperties;
  return (
    <div className="st-tiles" style={gridStyle}>
      {tiles.map((t) => {
        const hasPicture = t.isSelf ? !videoOff && !!localStream : peerVideoFrames.has(t.peerId);
        return (
          <div key={t.peerId} className="st-tile">
            {t.isSelf ? (
              <video
                ref={(el) => { localRef.current = el; if (el && localStream && el.srcObject !== localStream) el.srcObject = localStream; }}
                autoPlay
                muted
                playsInline
                style={{ display: hasPicture ? 'block' : 'none', transform: 'scaleX(-1)' }}
              />
            ) : (
              <canvas
                ref={(el) => {
                  if (el) canvasRefs.current.set(t.peerId, el);
                  else canvasRefs.current.delete(t.peerId);
                }}
                style={{ display: hasPicture ? 'block' : 'none' }}
              />
            )}
            {!hasPicture ? (
              <div className="st-tile-empty">{t.isSelf ? 'Camera off' : 'Connecting…'}</div>
            ) : null}
            <div className="st-tile-name">
              {t.isSelf ? `You${muted ? ' · muted' : ''}` : (t.displayName ?? t.peerId)}
            </div>
            {!t.isSelf && onToggleDvr && peerVideoFrames.has(t.peerId) ? (
              <button
                className={`st-tile-action${dvrPeer === t.peerId ? ' on' : ''}`}
                onClick={() => onToggleDvr(t.peerId)}
                title={dvrPeer === t.peerId ? 'Return to live' : 'Rewind this stream'}
              >
                {dvrPeer === t.peerId ? 'Back to live' : 'Rewind'}
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
