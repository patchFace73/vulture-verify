// Clipboard writes need the user's click. When the text is only known after a
// request (a new random address or TOTP fetch), start the write inside the click
// with a ClipboardItem whose content is a promise; fall back to writing afterwards.
export async function writeClipboard(text) {
  if (typeof text !== 'string' && window.ClipboardItem && navigator.clipboard?.write) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then(value => new Blob([value], { type: 'text/plain' })) })])
      return true
    } catch {
      /* Browser may expose ClipboardItem without Promise item support; fall through. */
    }
  }
  try {
    await navigator.clipboard.writeText(await text)
    return true
  } catch {
    return false
  }
}
