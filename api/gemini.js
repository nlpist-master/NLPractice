// Gemini proxy with model fallback, tuned for chat latency.
// Streams NDJSON status lines so the browser can show which model it is waiting for:
//   {type:"trying", model}  {type:"failed", model, reason}  {type:"done", text, model}  {type:"error", error}
// GEMINI_MODEL (comma-separated) overrides both model lists.

export const config = { maxDuration: 60 };

const BASE = "https://generativelanguage.googleapis.com/v1beta/models";

// chat: Flash-Lite first for speed. feedback: full Flash first for quality, Lite as last resort.
const PROFILES = {
  chat: {
    models: ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.6-flash"],
    thinkingLevel: "minimal",
    perModelMs: 5000,
    totalMs: 15000
  },
  feedback: {
    models: ["gemini-3-flash-preview", "gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite"],
    thinkingLevel: "low",
    perModelMs: 12000,
    totalMs: 50000            // stay under maxDuration
  }
};
const NEXT_MODEL = new Set([404, 408, 429, 500, 502, 503, 504]);

// The models sometimes slip Arabic (or other) letters into Hebrew text.
// We ask them not to, and reject an answer that still has letters other than Hebrew or Latin.
const LANGUAGE_RULE = "כתוב בעברית תקנית בלבד. אסור לשלב אותיות או מילים בערבית או בשפה אחרת (מונחים מקצועיים באנגלית מותרים).";
const FOREIGN_WORD = /(?:(?![\p{Script=Hebrew}\p{Script=Latin}])\p{L}\p{M}*)+/gu;

function modelList(defaults, skip) {
  const env = (process.env.GEMINI_MODEL || "")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  const all = env.length ? env : defaults;
  // Models the browser saw failing recently are skipped, unless nothing would be left.
  const usable = all.filter((m) => !(Array.isArray(skip) && skip.includes(m)));
  return usable.length ? usable : all;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const API_KEY = process.env.GEMINI_API_KEY;
  if (!API_KEY) {
    return res.status(500).json({ error: "GEMINI_API_KEY is not configured" });
  }

  const { messages, system, task, skip } = req.body || {};
  if (!Array.isArray(messages)) {
    return res.status(400).json({ error: "messages must be an array" });
  }
  const profile = task === "feedback" ? PROFILES.feedback : PROFILES.chat;

  const contents = messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: typeof m.content === "string" ? m.content : JSON.stringify(m.content) }]
  }));
  const body = JSON.stringify({
    system_instruction: { parts: [{ text: `${system || ""}
${LANGUAGE_RULE}` }] },
    contents,
    generationConfig: { thinkingConfig: { thinkingLevel: profile.thinkingLevel } }
  });

  res.writeHead(200, {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-cache, no-transform"
  });
  const send = (event) => res.write(JSON.stringify(event) + "\n");

  const started = Date.now();
  const tried = [];
  let backup = null;           // cleaned answer, used only if no model returns a clean one

  const queue = [...modelList(profile.models, skip)];
  while (queue.length) {
    const model = queue.shift();
    const left = profile.totalMs - (Date.now() - started);
    if (left < 2000) break;

    send({ type: "trying", model });
    const fail = (reason) => {
      tried.push(`${model}: ${reason}`);
      send({ type: "failed", model, reason });
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(profile.perModelMs, left));
    try {
      const response = await fetch(`${BASE}/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY },
        body,
        signal: controller.signal
      });
      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        fail(`HTTP ${response.status}`);
        if (backup) break;
        if (NEXT_MODEL.has(response.status)) continue;
        console.error("Gemini error", tried, data?.error?.message);
        send({ type: "error", error: data?.error?.message || "Gemini API error" });
        return res.end();
      }

      const text = (data?.candidates?.[0]?.content?.parts || [])
        .filter((p) => !p.thought)
        .map((p) => p.text || "")
        .join("")
        .trim();
      if (!text) {
        fail("empty answer");
        if (backup) break;
        continue;
      }
      const cleaned = text.replace(FOREIGN_WORD, "").replace(/ {2,}/g, " ");
      if (cleaned !== text) {
        // One quick retry on the same model; a second slip is sent cleaned rather than kept waiting.
        // Not reported as "failed": the model works, so the browser shouldn't skip it next time.
        tried.push(`${model}: foreign letters`);
        if (!backup) {
          backup = { type: "done", text: cleaned, model };
          queue.unshift(model);
          continue;
        }
        console.log("Gemini: sending cleaned answer", tried);
        send({ type: "done", text: cleaned, model });
        return res.end();
      }
      console.log("Gemini:", model, `${Date.now() - started}ms`, tried);
      send({ type: "done", text, model });
      return res.end();
    } catch (error) {
      fail(error.name === "AbortError" ? "timeout" : "network error");
      if (backup) break;
    } finally {
      clearTimeout(timer);
    }
  }

  if (backup) {
    console.log("Gemini: sending cleaned answer", tried);
    send(backup);
    return res.end();
  }
  console.error("Gemini: no model answered", tried);
  send({ type: "error", error: "No Gemini model answered in time. Please try again." });
  return res.end();
}
