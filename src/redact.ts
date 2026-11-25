// Credentials never reach a log line. Every message that may contain a URL
// (config sources, marketplace entries, git output) goes through here.

/**
 * Remove the userinfo (`user:password@`) from every `scheme://` URL in `text`.
 * The authority ends at the first `/`, `?`, `#` or whitespace; everything up to
 * its **last** `@` is userinfo, so a password that itself contains `@` is
 * removed whole.
 */
export function redactUrls(text: string): string {
  return text.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#\s]*)/g, (_match, scheme: string, authority: string) => {
    const at = authority.lastIndexOf("@")
    return at === -1 ? scheme + authority : scheme + authority.slice(at + 1)
  })
}
