/**
 * The two protocol eras a server has to serve today. The SDK client defaults
 * to the 2025 handshake, so a test that does not ask for 2026-07-28 never
 * exercises it.
 */
export const ERAS = [
  { era: "2026-07-28", mode: { pin: "2026-07-28" }, negotiated: "2026-07-28" },
  { era: "the 2025 handshake", mode: "legacy", negotiated: "2025-11-25" },
] as const;
