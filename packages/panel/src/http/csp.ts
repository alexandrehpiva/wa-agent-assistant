/**
 * The Content-Security-Policy of the main application (spec 3.1): everything comes from the panel's own origin;
 * the only blob and data sources are images (a pasted or picked photo is previewed from a `blob:` URL) and the audio
 * player; the view frame is framed from the same origin and carries its own, stricter policy (`FRAME_CSP`), which the
 * server never overrides.
 */
export const APP_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "font-src 'self'",
  "frame-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");
