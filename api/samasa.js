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

async function handleGeminiRequest(type, payload) {
  const geminiKey = process.env.GEMINI_API_KEY;
  if (!geminiKey) {
    console.error("Missing GEMINI_API_KEY");
    return "ERROR: GEMINI_API_KEY not configured in Vercel Environment Variables.";
  }

  const prompt = getPaninianSystemPrompt() + "\n\n" + buildUserPrompt(type, payload);

  const models = [
    "gemini-2.5-flash",
    "gemini-2.0-flash",
    "gemini-2.0-flash-lite",
    "gemini-flash-latest"
  ];

  const deadline = Date.now() + 48000;
  let lastError = "";

  for (const model of models) {
    const remaining = deadline - Date.now();
    if (remaining < 4000) {
      console.log(`Stopping fallback loop; only ${remaining}ms left`);
      break;
    }

    const timeoutMs = Math.min(18000, remaining);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`;

    const generationConfig = { temperature: 0.2 };
    if (model.includes("2.5-flash")) {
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
        return extractGeminiText(responseText);
      }

      lastError = `ERROR (${model} - ${response.status}): ${responseText.slice(0, 300)}`;
      console.error(lastError);

      if (![503, 429, 404, 400].includes(response.status)) {
        break;
      }
    } catch (err) {
      const elapsed = Date.now() - startedAt;
      const reason = err.name === "AbortError" ? `timeout after ${timeoutMs}ms` : err.message;
      lastError = `ERROR (${model}): ${reason}`;
      console.error(`[${model}] ${reason} (elapsed=${elapsed}ms)`);
    } finally {
      clearTimeout(timer);
    }
  }

  return lastError || "ERROR: All Gemini models failed or timed out.";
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
