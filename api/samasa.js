const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
let cachedModels = null;
let cachedAt = 0;

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  let requestData;
  try {
    requestData = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
  } catch (err) {
    return res.status(400).json({ error: "Invalid JSON payload" });
  }

  const { action, payload } = requestData || {};
  let result;

  if (action === "Combine") {
    result = await handleGeminiRequest("combine", payload);
  } else if (action === "Split") {
    result = await handleGeminiRequest("split", payload);
  } else {
    result = { error: "Unknown action: " + action };
  }

  return res.status(200).json({ result });
};

async function discoverModels(geminiKey) {
  if (cachedModels && cachedModels.length > 0 && Date.now() - cachedAt < CACHE_TTL_MS) {
    return cachedModels;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models?pageSize=100&key=${geminiKey}`;
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      console.error(`[ListModels] status=${response.status}`);
      return ["gemini-flash-latest"];
    }

    const data = await response.json();
    const excludePattern = /(embedding|imagen|veo|lyria|tts|audio|transcribe|aqa|robotics|computer-use|live|dialog|image|deep-research|bisect|learnlm|customtools)/i;

    const candidates = (data.models || [])
      .filter((m) => {
        const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
        const id = (m.name || "").replace(/^models\//, "");
        return methods.includes("generateContent") && /^gemini-/i.test(id) && !excludePattern.test(id);
      })
      .map((m) => (m.name || "").replace(/^models\//, ""));

    const scoreModel = (id) => {
      let score = 0;
      if (/flash/i.test(id)) score += 1000;
      else if (/pro/i.test(id)) score += 200;

      if (/lite/i.test(id)) score -= 5;
      if (/latest$/i.test(id)) score += 30;
      if (/(preview|exp)/i.test(id)) score -= 100;
      if (/thinking/i.test(id)) score -= 200;

      const vMatch = id.match(/gemini-(\d+(?:\.\d+)?)/i);
      if (vMatch) score += parseFloat(vMatch[1]) * 10;

      return score;
    };

    const sorted = Array.from(new Set(candidates)).sort((a, b) => scoreModel(b) - scoreModel(a));
    if (sorted.length > 0) {
      cachedModels = sorted.slice(0, 8);
      cachedAt = Date.now();
      console.log("[ListModels] Using models:", JSON.stringify(cachedModels));
      return cachedModels;
    }
  } catch (err) {
    console.error("[ListModels] failed:", err.message);
  } finally {
    clearTimeout(timer);
  }

  return ["gemini-flash-latest"];
}

async function callModel(model, prompt, geminiKey, timeoutMs) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`;
  const generationConfig = { temperature: 0.2 };
  if (/2\.5-flash/i.test(model) && !/lite/i.test(model)) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig
      }),
      signal: controller.signal
    });

    const elapsed = Date.now() - startedAt;
    const responseText = await response.text();
    console.log(`[${model}] status=${response.status} elapsed=${elapsed}ms`);

    if (response.ok) {
      return { ok: true, text: extractGeminiText(responseText) };
    }

    const errMsg = `ERROR (${model} - ${response.status}): ${responseText.slice(0, 300)}`;
    console.error(errMsg);
    return { ok: false, status: response.status, error: errMsg };
  } catch (err) {
    const elapsed = Date.now() - startedAt;
    const reason = err.name === "AbortError" ? `timeout after ${timeoutMs}ms` : err.message;
    const errMsg = `ERROR (${model}): ${reason}`;
    console.error(`[${model}] ${reason} (elapsed=${elapsed}ms)`);
    return { ok: false, status: 0, error: errMsg };
  } finally {
    clearTimeout(timer);
  }
}

async function handleGeminiRequest(type, payload) {
  const geminiKey = process.env.GEMINI_API_KEY;
  if (!geminiKey) {
    console.error("Missing GEMINI_API_KEY");
    return "ERROR: GEMINI_API_KEY not configured in Vercel Environment Variables.";
  }

  const prompt = getPaninianSystemPrompt() + "\n\n" + buildUserPrompt(type, payload);
  const deadline = Date.now() + 50000;
  const models = await discoverModels(geminiKey);
  const retryable = [];
  let lastError = "";

  for (const model of models) {
    const remaining = deadline - Date.now();
    if (remaining < 4000) break;

    const res = await callModel(model, prompt, geminiKey, Math.min(18000, remaining));
    if (res.ok) return res.text;

    lastError = res.error;
    if (res.status === 503 || res.status === 429) {
      retryable.push(model);
    } else if (res.status === 404 || res.status === 400 || res.status === 0) {
      continue;
    } else {
      break;
    }
  }

  // Brief retry on overloaded models if time remains
  if (retryable.length > 0 && deadline - Date.now() > 8000) {
    await new Promise((r) => setTimeout(r, 1500));
    for (const model of retryable.slice(0, 2)) {
      const remaining = deadline - Date.now();
      if (remaining < 4000) break;

      const res = await callModel(model, prompt, geminiKey, Math.min(15000, remaining));
      if (res.ok) return res.text;
      lastError = res.error;
    }
  }

  return lastError || "ERROR: All available Gemini models failed or timed out.";
}

function extractGeminiText(responseBody) {
  try {
    const parsed = JSON.parse(responseBody);
    const text = parsed?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (text) {
      return text.replace(/```html|```xml|```/gi, "").trim();
    }
    return "ERROR: Unexpected response format from Gemini API";
  } catch (err) {
    return "ERROR: Failed to parse Gemini response: " + err.message;
  }
}

function getPaninianSystemPrompt() {
  return `You are an expert Pāṇinian Sanskrit grammarian specializing in Samāsa (compounds) per Aṣṭādhyāyī.

CRITICAL FORMATTING RULE:
You MUST wrap your entire response strictly inside <sanskrit> and <english> tags. Do NOT write anything outside these tags. Do NOT use Markdown (\`\`\`, **, ###). Use only clean HTML inside the tags.

Format each derivation step using this exact HTML structure:
<div class="step-row"><span class="arrow">→</span> <span class="prakriya-word">WORD_OR_STAGE</span> <span class="sutra-box">(<span class="sutra-name">SŪTRA_NAME</span> <span class="sutra-num">SŪTRA_NUMBER</span>)</span> — brief explanation</div>

REQUIRED OUTPUT STRUCTURE:
<sanskrit>
<div class="step-row"><strong>समासप्रकारः:</strong> [Samāsa Type in Sanskrit]</div>
<div class="step-row"><strong>लौकिक-विग्रहः:</strong> <span class="prakriya-word">[Laukika Vigraha]</span></div>
<div class="step-row"><strong>अलौकिक-विग्रहः:</strong> <span class="prakriya-word">[Alaukika Vigraha]</span></div>
<div class="step-row"><span class="arrow">→</span> <span class="prakriya-word">[Step 1]</span> <span class="sutra-box">(<span class="sutra-name">[Sūtra]</span> <span class="sutra-num">[Num]</span>)</span></div>
<div class="step-row"><span class="arrow">→</span> <span class="prakriya-word">[Final Samasta-pada]</span></div>
</sanskrit>

<english>
<div class="step-row"><strong>Compound Type:</strong> [Samāsa Type in English]</div>
<div class="step-row"><strong>Vigraha:</strong> <span class="prakriya-word">[Vigraha with English meaning]</span></div>
<div class="step-row"><span class="arrow">→</span> <span class="prakriya-word">[Step 1]</span> <span class="sutra-box">(<span class="sutra-name">[Sūtra]</span> <span class="sutra-num">[Num]</span>)</span> — [Brief English explanation]</div>
<div class="step-row"><span class="arrow">→</span> <span class="prakriya-word">[Final Result]</span></div>
</english>

Keep the derivation concise, accurate, and strictly Pāṇinian.`;
}

function buildUserPrompt(type, payload) {
  if (type === "combine") {
    const purva = payload?.purva || "";
    const uttara = payload?.uttara || "";
    const vivaksha = payload?.vivaksha || "";
    return `COMBINE (Samāsa Generation):\nPūrvapada: ${purva}\nUttarapada: ${uttara}\nVivakṣā: ${vivaksha || "Not specified"}\n\nProvide the step-by-step Pāṇinian derivation strictly inside <sanskrit> and <english> HTML tags.`;
  } else if (type === "split") {
    const word = payload?.word || "";
    const vivaksha = payload?.vivaksha || "";
    return `SPLIT (Vigraha Analysis):\nSamasta-pada: ${word}\nVivakṣā: ${vivaksha || "Not specified"}\n\nProvide the step-by-step Pāṇinian Vigraha analysis strictly inside <sanskrit> and <english> HTML tags.`;
  }
  return "";
}
