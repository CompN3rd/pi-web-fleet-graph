// Deliberately conservative, local extractive ranking. Never feed an entire
// transcript, a tool call, or a provider payload into the index.
const finding = /\b(?:root cause|because|resolved|fixed|requires?|workaround|configuration|configured|setup|measured|benchmark|faster|slower|passed|failed|tests?|result|solution|decision|ursache|grund|ergebnis|gelöst|behoben|benötigt|konfiguration|eingerichtet|gemessen|schneller|langsamer|bestanden|fehlgeschlagen|lösung|entscheidung)\b/iu;
const sensitive = /(?:password|passwort|credentials?|secret|token|api[ _-]?key|authorization|bearer|private key|cookie|\.env\b|https?:\/\/|[a-z]:[\\/]|\/(?:home|users|root|tmp)\/|[\w.-]+@[\w.-]+|[a-z0-9_=-]{32,})/iu;

export const safePassage = text => typeof text === "string" && text.length <= 64000 && !sensitive.test(text);

export function extractFinding(text) {
  if (!safePassage(text)) return null;
  const lines = [];
  let fenced = false;
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*(?:\x60{3}|~~~)/.test(raw)) { fenced = !fenced; continue; }
    if (fenced || /^\s*(?:>|[$#])/.test(raw)) continue;
    // Ignore assistant echoes of serialized tool results.
    if (/^\s*(?:result\s*:?\s*)?(?:\{|\[\s*[{"])/iu.test(raw)) continue;
    const line = raw.replace(/^\s*(?:[-*]|\d+\.)\s+/, "").replace(/\*\*/g, "").trim();
    if (line.length >= 16 && line.length <= 320 && finding.test(line) &&
        line.isWellFormed() && !/[\p{Cc}\u2028-\u202e\u2066-\u2069]/u.test(line)) lines.push(line);
    if (lines.join(" ").length > 400) { lines.pop(); break; }
    if (lines.length === 3) break;
  }
  if (!lines.length) return null;
  // Keep the title inside compactCard's UTF-16 bound without splitting a pair.
  const title = lines[0].slice(0, 80).replace(/[\uD800-\uDBFF]$/, "");
  return { title, summary: lines.join(" "), tags: ["automatic"] };
}
