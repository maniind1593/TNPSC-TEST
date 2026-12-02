import { createHash } from "node:crypto";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const GEMINI_KEY = process.env.GEMINI_API_KEY;
const OPENAI_KEY = process.env.OPENAI_API_KEY;

const json = (res, status, body) => res.status(status).json(body);
const hash = (value) => createHash("sha256").update(String(value)).digest("hex");
const indiaDate = () => new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
}).format(new Date());

async function db(path, options = {}) {
  if (!SUPABASE_URL || !SERVICE_KEY) throw new Error("Supabase server environment is not configured");
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`Database request failed (${response.status}): ${raw.slice(0, 500)}`);
  return raw ? JSON.parse(raw) : null;
}

const poolPlan = (exam) => exam === "group1"
  ? [{ section: "gs", count: 88 }, { section: "aptitude", count: 12 }]
  : [{ section: "gs", count: 38 }, { section: "language", count: 50 }, { section: "aptitude", count: 12 }];

function buildPrompt(exam, language, plan) {
  const level = exam === "group1" ? "Degree standard General Studies; SSLC standard aptitude" :
    exam === "group2" ? "Degree standard General Studies; SSLC standard language and aptitude" :
    "SSLC standard General Studies, General Tamil and aptitude";
  const languageNote = language === "english"
    ? "For the language section, create General English questions. Provide both Tamil and English question text where natural; the language question itself must be English."
    : "For the language section, create General Tamil questions. Provide Tamil and English question text.";
  return `Create a high-quality TNPSC practice question bank in valid JSON only.
Exam: ${exam}. Language: ${language}. Standard: ${level}.
Generate exactly ${plan.reduce((n,x)=>n+x.count,0)} original multiple-choice questions with this section distribution: ${JSON.stringify(plan)}.
${languageNote}
Each item must have: section ("gs", "language", or "aptitude"), question_ta, question_en, options (array of exactly 4 objects each with ta and en strings), answer_index (0-3), explanation_ta, explanation_en.
Rules: factual and unambiguous; one correct answer; plausible distractors; no repeated questions; avoid current-affairs facts unless date-stamped and verifiable; no trick wording; explanations should teach the concept. Return exactly {"questions":[...]} with no markdown.`;
}

async function askGemini(prompt) {
  if (!GEMINI_KEY) throw new Error("GEMINI_API_KEY is missing");
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent?key=${GEMINI_KEY}`;
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: "application/json", temperature: 0.35, maxOutputTokens: 8192 } })
      });
      const data = await r.json();
      if (r.ok) return data.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "";
      const error = new Error(data.error?.message || "Gemini request failed");
      if (![429, 500, 502, 503, 504].includes(r.status)) throw error;
      lastError = error;
    } catch (error) {
      lastError = error;
      if (!/fetch failed|network|timeout/i.test(error.message) && !/high demand|overload|temporarily unavailable/i.test(error.message)) throw error;
    }
    if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1000 * (2 ** attempt)));
  }
  throw lastError || new Error("Gemini request failed after retries");
}

async function askOpenAI(prompt) {
  if (!OPENAI_KEY) throw new Error("OPENAI_API_KEY is missing");
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${OPENAI_KEY}` },
    body: JSON.stringify({ model: "gpt-4.1-mini", temperature: 0.35, max_completion_tokens: 8192, response_format: { type: "json_object" }, messages: [{ role: "user", content: prompt }] })
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error?.message || "OpenAI request failed");
  return data.choices?.[0]?.message?.content || "";
}

function parseQuestionResponse(raw, expected) {
  const cleaned = String(raw || "").replace(/^\uFEFF/, "").replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const parsed = JSON.parse(cleaned);
  if (!Array.isArray(parsed.questions) || parsed.questions.length !== expected) {
    throw new Error(`AI returned ${parsed.questions?.length ?? 0} questions; expected ${expected}`);
  }
  return parsed.questions;
}

async function requestQuestionBatch(prompt, expected) {
  let geminiError;
  try {
    const raw = await askGemini(prompt);
    return { questions: parseQuestionResponse(raw, expected), provider: "gemini" };
  } catch (error) {
    geminiError = error;
  }
  try {
    const raw = await askOpenAI(prompt);
    return { questions: parseQuestionResponse(raw, expected), provider: "openai" };
  } catch (openaiError) {
    throw new Error(`AI batch failed (expected ${expected}). Gemini: ${geminiError.message}; OpenAI: ${openaiError.message}`);
  }
}

async function generateQuestions(exam, language) {
  const plan = poolPlan(exam);
  const rows = [];
  const providers = new Set();
  const counts = Object.fromEntries(plan.map(p => [p.section, 0]));

  // Smaller batches avoid provider output-token limits truncating a 100-question response.
  for (const sectionPlan of plan) {
    for (let remaining = sectionPlan.count; remaining > 0; ) {
      const batchCount = Math.min(20, remaining);
      const batchPlan = [{ section: sectionPlan.section, count: batchCount }];
      const prompt = buildPrompt(exam, language, batchPlan);
      const batch = await requestQuestionBatch(prompt, batchCount);
      providers.add(batch.provider);

      for (const q of batch.questions) {
        if (q.section !== sectionPlan.section) throw new Error(`AI returned wrong section; expected ${sectionPlan.section}`);
        if (typeof q.question_ta !== "string" || !q.question_ta.trim() ||
            typeof q.question_en !== "string" || !q.question_en.trim() ||
            !Array.isArray(q.options) || q.options.length !== 4 ||
            !Number.isInteger(q.answer_index) || q.answer_index < 0 || q.answer_index > 3 ||
            typeof q.explanation_ta !== "string" || !q.explanation_ta.trim() ||
            typeof q.explanation_en !== "string" || !q.explanation_en.trim()) {
          throw new Error("AI returned an invalid question structure");
        }
        const opts = q.options.map(o => ({ ta: String(o?.ta || "").trim(), en: String(o?.en || "").trim() }));
        if (opts.some(o => !o.ta || !o.en)) throw new Error("Each option must include Tamil and English text");
        counts[q.section]++;
        const fingerprint = hash(`${exam}|${language}|${q.question_ta.trim().toLowerCase().replace(/\s+/g, " ")}|${q.question_en.trim().toLowerCase().replace(/\s+/g, " ")}`);
        rows.push({
          exam, language, section: q.section,
          question_ta: q.question_ta.trim(), question_en: q.question_en.trim(),
          options: opts, answer_index: q.answer_index,
          explanation_ta: q.explanation_ta.trim(), explanation_en: q.explanation_en.trim(),
          fingerprint
        });
      }
      remaining -= batchCount;
    }
  }

  if (rows.length !== 100) throw new Error(`AI generated ${rows.length} questions; expected 100`);
  for (const p of plan) if (counts[p.section] !== p.count) throw new Error(`AI section count mismatch for ${p.section}`);

  await db("daily_quiz_questions?on_conflict=exam,language,fingerprint", {
    method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=minimal" }, body: JSON.stringify(rows)
  });
  return { provider: [...providers].join("+"), generated: rows.length };
}

async function ensurePool(exam, language) {
  const filters = `exam=eq.${exam}&language=eq.${language}&reserved_set_id=is.null&select=id`;
  let rows = await db(`daily_quiz_questions?${filters}`);
  if (rows.length < 40) {
    await generateQuestions(exam, language);
    rows = await db(`daily_quiz_questions?${filters}`);
  }
  if (rows.length < 40) throw new Error("Not enough unused questions in the pool");
}

async function getToday(exam, language) {
  const date = indiaDate();
  await ensurePool(exam, language);
  const claimed = await db("rpc/daily_quiz_claim_set", {
    method: "POST", body: JSON.stringify({ p_exam: exam, p_language: language, p_quiz_date: date })
  });
  const ids = claimed.question_ids || [];
  const questions = await db(`daily_quiz_questions?id=in.(${ids.join(",")})&select=id,section,subject,question_ta,question_en,options`);
  const ordered = ids.map(id => questions.find(q => q.id === id)).filter(Boolean);
  if (ordered.length !== 40) throw new Error("Daily question set could not be loaded");
  return { date, set_id: claimed.set_id, exam, language, questions: ordered };
}

async function submit(body) {
  const { set_id, participant_id, answers } = body;
  if (!set_id || !participant_id || !Array.isArray(answers) || answers.length !== 40 ||
      answers.some(a => !Number.isInteger(a) || a < 0 || a > 3)) {
    throw new Error("set_id, participant_id and 40 valid answers are required");
  }
  const sets = await db(`daily_quiz_sets?id=eq.${encodeURIComponent(set_id)}&select=id,question_ids`);
  if (!sets.length) throw new Error("Daily quiz set not found");
  const ids = sets[0].question_ids;
  const qs = await db(`daily_quiz_questions?id=in.(${ids.join(",")})&select=id,answer_index,explanation_ta,explanation_en,options,question_ta,question_en`);
  const ordered = ids.map(id => qs.find(q => q.id === id));
  if (ordered.some(q => !q)) throw new Error("Question set is incomplete");
  const score = ordered.reduce((n, q, i) => n + (answers[i] === q.answer_index ? 1 : 0), 0);
  const participantHash = hash(participant_id);
  const attempt = await db("daily_quiz_attempts", {
    method: "POST", headers: { Prefer: "return=representation" },
    body: JSON.stringify({ set_id, participant_hash: participantHash, answers, score })
  });
  const review = ordered.map((q, i) => ({
    question_ta: q.question_ta, question_en: q.question_en,
    options: q.options, selected: answers[i], correct: q.answer_index,
    explanation_ta: q.explanation_ta, explanation_en: q.explanation_en
  }));
  return { submitted: true, score, total: 40, review, attempt_id: attempt?.[0]?.id || null };
}

export default async function handler(req, res) {
  if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
  try {
    const body = req.body || {};
    if (body.action === "today") {
      const exam = body.exam;
      const language = body.language || "tamil";
      if (!["group1", "group2", "group4"].includes(exam) ||
          !["tamil", "english"].includes(language) || (exam !== "group2" && language !== "tamil")) {
        return json(res, 400, { error: "Invalid exam or language" });
      }
      return json(res, 200, await getToday(exam, language));
    }
    if (body.action === "submit") return json(res, 200, await submit(body));
    return json(res, 400, { error: "Unknown action" });
  } catch (error) {
    const message = String(error.message || "Unexpected server error");
    const status = message.includes("QUESTION_POOL_LOW") ? 503 : 500;
    return json(res, status, { error: message });
  }
}
