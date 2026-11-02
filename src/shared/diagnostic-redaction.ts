export const REDACTED = "[redacted]";
const secretKey =
  /^(?:authorization|proxyauthorization|cookie|setcookie|password|passwd|secret|clientsecret|apikey|accesstoken|refreshtoken|idtoken|bearertoken|token|privatekey|credentials?)$/iu;

/** Diagnostic copies only. Never pass the result to execution, storage of chat content, or a model. */
export function redactDiagnostics<T>(input: T): T {
  const seen = new WeakSet<object>();
  const text = (value: string, depth: number): string => {
    if (depth < 20 && value.includes('\\"')) {
      const unescaped = value.replace(/\\"/gu, '"');
      const cleaned = text(unescaped, depth + 1);
      if (cleaned !== unescaped) return cleaned;
    }
    if (depth < 20 && (value.trimStart().startsWith("{") || value.trimStart().startsWith("["))) {
      try {
        return JSON.stringify(visit(JSON.parse(value), "", depth + 1));
      } catch {
        /* ordinary text */
      }
    }
    return value
      .replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+/giu, "[image payload omitted]")
      .replace(/-----BEGIN (?:[A-Z ]*PRIVATE KEY)-----[\s\S]*?-----END (?:[A-Z ]*PRIVATE KEY)-----/gu, REDACTED)
      .replace(/\bBearer\s+[a-z0-9._~+/-]+=*/giu, `Bearer ${REDACTED}`)
      .replace(/\b(?:sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b/giu, REDACTED)
      .replace(/\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+\b/giu, REDACTED)
      .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/giu, `$1${REDACTED}@`)
      .replace(
        /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret|secret|token)["']?\s*[=:]\s*)(?:\[redacted\]|"[^"\n]*"|'[^'\n]*'|[^\s&,;\]}]+)/giu,
        `$1${REDACTED}`,
      );
  };
  const visit = (value: unknown, key: string, depth: number): unknown => {
    if (secretKey.test(key.replace(/[_-]/gu, ""))) return REDACTED;
    if (key === "images" && Array.isArray(value)) return value.map(() => "[image payload omitted]");
    if (typeof value === "string") return text(value, depth);
    if (value === null || typeof value !== "object") return value;
    if (depth > 30 || seen.has(value)) return "[diagnostic structure omitted]";
    seen.add(value);
    const result = Array.isArray(value)
      ? value.map((item) => visit(item, "", depth + 1))
      : Object.fromEntries(Object.entries(value).map(([name, item]) => [name, visit(item, name, depth + 1)]));
    seen.delete(value);
    return result;
  };
  return visit(input, "", 0) as T;
}
