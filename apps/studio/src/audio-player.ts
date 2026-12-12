/**
 * Plays decoded peer audio. Each peer gets its own schedule: a frame starts
 * where the previous one ended, a little ahead of the clock so network jitter
 * does not cause gaps. A peer that falls behind (or drifts too far ahead) is
 * resynced to the clock.
 *
 * Browsers only let an AudioContext start from a user gesture, so call
 * `resume()` from the click that joins the room.
 */

const LEAD_S = 0.08;
const MAX_AHEAD_S = 0.5;

interface PeerOutput {
  gain: GainNode;
  nextStart: number;
}

export class PeerAudioPlayer {
  private ctx: AudioContext | null = null;
  private readonly peers = new Map<string, PeerOutput>();

  resume(): void {
    if (typeof AudioContext === 'undefined') return;
    this.ctx ??= new AudioContext({ latencyHint: 'interactive' });
    void this.ctx.resume().catch(() => { /* needs a gesture; next join retries */ });
  }

  play(peerId: string, audio: AudioData): void {
    const ctx = this.ctx;
    try {
      if (!ctx || ctx.state !== 'running') return;
      let peer = this.peers.get(peerId);
      if (!peer) {
        const gain = ctx.createGain();
        gain.connect(ctx.destination);
        peer = { gain, nextStart: 0 };
        this.peers.set(peerId, peer);
      }
      const frames = audio.numberOfFrames;
      const channels = audio.numberOfChannels;
      const buffer = ctx.createBuffer(channels, frames, audio.sampleRate);
      for (let ch = 0; ch < channels; ch++) {
        const plane = new Float32Array(frames);
        // Ask for planar float so interleaved decoder output still splits per channel.
        audio.copyTo(plane, { planeIndex: ch, format: 'f32-planar' });
        buffer.copyToChannel(plane, ch);
      }
      const now = ctx.currentTime;
      if (peer.nextStart < now || peer.nextStart > now + MAX_AHEAD_S) peer.nextStart = now + LEAD_S;
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(peer.gain);
      source.start(peer.nextStart);
      peer.nextStart += buffer.duration;
    } finally {
      audio.close();
    }
  }

  removePeer(peerId: string): void {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    peer.gain.disconnect();
    this.peers.delete(peerId);
  }

  stop(): void {
    for (const id of [...this.peers.keys()]) this.removePeer(id);
  }
}
