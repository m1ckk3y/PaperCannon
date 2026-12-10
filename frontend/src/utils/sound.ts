let audioCtx: AudioContext | null = null

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return null
  if (!audioCtx) {
    try {
      audioCtx = new Ctor()
    } catch {
      return null
    }
  }
  if (audioCtx.state === 'suspended') {
    void audioCtx.resume().catch(() => {})
  }
  return audioCtx
}

function playTone(freq: number, durationMs: number, delayMs = 0, gainPeak = 0.045): void {
  const ctx = getAudioContext()
  if (!ctx) return
  try {
    const start = ctx.currentTime + delayMs / 1000
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.setValueAtTime(freq, start)
    gain.gain.setValueAtTime(0.0001, start)
    gain.gain.exponentialRampToValueAtTime(gainPeak, start + 0.015)
    gain.gain.exponentialRampToValueAtTime(0.0001, start + durationMs / 1000)
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start(start)
    osc.stop(start + durationMs / 1000 + 0.02)
  } catch {
    // Ignore autoplay/browser audio restrictions
  }
}

export function playOpportunityAlert(): void {
  playTone(880, 90, 0, 0.04)
  playTone(1174.66, 120, 95, 0.04)
}

export function playHaltAlert(): void {
  playTone(440, 140, 0, 0.05)
  playTone(330, 200, 150, 0.05)
}
