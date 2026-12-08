export const HTML_PREVIEW_SANDBOX = "allow-scripts allow-forms"

export const HTML_PREVIEW_CSP = [
  `sandbox ${HTML_PREVIEW_SANDBOX}`,
  "default-src 'none'",
  "script-src https: 'unsafe-inline' 'unsafe-eval'",
  "style-src https: 'unsafe-inline'",
  "img-src https: data: blob:",
  "font-src https: data:",
  "connect-src 'none'",
  "media-src https: data: blob:",
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join("; ")
