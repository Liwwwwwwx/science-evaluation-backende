const privateField = /(?:api[_-]?key|(?:access|refresh|auth)[_-]?token|password|secret|authorization|cookie|private[_-]?key)/i;
function redact(value, { preserveLength = false } = {}) {
  if (Array.isArray(value)) return value.map(item => redact(item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, privateField.test(key) ? '[已隐藏]' : redact(v)]));
  if (typeof value === 'string') {
    const hide = (match, prefix) => prefix + (preserveLength ? '*'.repeat(match.length - prefix.length) : '[已隐藏]');
    return value.replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, (match, prefix) => preserveLength ? hide(match, prefix) : `${prefix}[已隐藏]@`)
      .replace(/([?&](?:token|api_key|access_token|secret|password|signature|x-amz-[a-z-]+|x-goog-[a-z-]+)=)[^&#\s<>)\]"']+/gi, hide)
      .replace(/\b((?:[A-Z0-9_]*(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN)|TOKEN|PASSWORD|SECRET|AUTHORIZATION)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|(?:Bearer|Basic)\s+[^\s,;]+|[^\s,;]+)/gi, hide)
      .replace(/\b((?:set-)?cookie\s*:\s*)[^\r\n]*/gi, hide);
  }
  return value;
}

module.exports = { redact };
