/**
 * Low-latency raw PCM (s16le, 48 kHz stereo) playback for scrcpy audio forwarding.
 * Uses Web Audio AudioBufferSourceNode scheduling with a small jitter buffer.
 */
export class MirrorAudioPlayer {
  private ctx: AudioContext | null = null;
  private nextPlayTime = 0;
  private muted = false;
  private disposed = false;

  private ensureContext(): AudioContext | null {
    if (this.disposed) return null;
    if (!this.ctx) {
      try {
        const Ctor =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Ctor) return null;
        this.ctx = new Ctor({ sampleRate: 48000 });
      } catch {
        try {
          const Ctor =
            window.AudioContext ||
            (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
          this.ctx = Ctor ? new Ctor() : null;
        } catch {
          return null;
        }
      }
    }
    return this.ctx;
  }

  resume(): void {
    const ctx = this.ensureContext();
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) this.nextPlayTime = 0;
  }

  isMuted(): boolean {
    return this.muted;
  }

  pushPcm(bytes: Uint8Array): void {
    if (this.disposed || this.muted || bytes.byteLength < 4) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    // 2 channels * 2 bytes/sample = 4 bytes per stereo frame.
    const frames = Math.floor(bytes.byteLength / 4);
    if (frames <= 0) return;
    // Copy to an aligned buffer so Int16Array is always valid even for subarray offsets.
    const aligned = new Uint8Array(frames * 4);
    aligned.set(bytes.subarray(0, frames * 4));
    const samples = new Int16Array(aligned.buffer, aligned.byteOffset, frames * 2);
    let buffer: AudioBuffer;
    try {
      buffer = ctx.createBuffer(2, frames, 48000);
    } catch {
      return;
    }
    const left = buffer.getChannelData(0);
    const right = buffer.getChannelData(1);
    for (let i = 0; i < frames; i++) {
      left[i] = samples[i * 2] / 32768;
      right[i] = samples[i * 2 + 1] / 32768;
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    const now = ctx.currentTime;
    // 80 ms jitter buffer; reset if we fell behind or accumulated too much latency.
    if (this.nextPlayTime < now + 0.03 || this.nextPlayTime > now + 0.7) {
      this.nextPlayTime = now + 0.08;
    }
    try {
      source.start(this.nextPlayTime);
      this.nextPlayTime += buffer.duration;
    } catch {
      // Context may be closing during teardown.
    }
  }

  dispose(): void {
    this.disposed = true;
    this.nextPlayTime = 0;
    if (this.ctx) {
      const ctx = this.ctx;
      this.ctx = null;
      void ctx.close().catch(() => {});
    }
  }
}
