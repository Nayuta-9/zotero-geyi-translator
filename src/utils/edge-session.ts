const PAUSE_MS = 15 * 60_000

let lastFailure: string | undefined
let pausedUntil = 0

export function shouldSkipEdge(): boolean {
  if (pausedUntil === 0) return false
  if (Date.now() < pausedUntil) return true
  pausedUntil = 0
  lastFailure = undefined
  return false
}

export function rememberEdgeFallback(transferKey: string): void {
  if (shouldSkipEdge()) return
  if (lastFailure !== undefined && lastFailure !== transferKey) {
    pausedUntil = Date.now() + PAUSE_MS
    lastFailure = undefined
  } else {
    lastFailure = transferKey
  }
}

export function rememberEdgeSuccess(): void {
  lastFailure = undefined
}
