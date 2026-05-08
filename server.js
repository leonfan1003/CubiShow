const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const fsp = require("fs/promises");
const OpenCC = require("opencc-js");
const { SpeechClient } = require("@google-cloud/speech").v2;
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = Number(process.env.PORT || 3000);
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GOOGLE_APPLICATION_CREDENTIALS = process.env.GOOGLE_APPLICATION_CREDENTIALS || "";
const STT_RECOGNIZER = process.env.STT_RECOGNIZER || "";
const STT_ENDPOINT = process.env.STT_ENDPOINT || "";
const PUBLIC_DIR = path.join(__dirname, "public");
const AUDIO_DIR = path.join(PUBLIC_DIR, "audio");
const DATA_DIR = path.join(__dirname, "data");
const LAST_SHOW_FILE = path.join(DATA_DIR, "last-show.json");
const AUDIO_CACHE_FILE = path.join(DATA_DIR, "audio-cache.json");

const SCRIPT_MODEL = "gemini-3-pro-preview";
const TTS_MODEL = "gemini-2.5-pro-preview-tts";
const TTS_FALLBACK_MODELS = ["gemini-2.5-flash-preview-tts"];
const SAMPLE_RATE = 24000;
const SAMPLE_WIDTH = 2;
const CHANNEL_COUNT = 1;
const INTER_LINE_PAUSE_MS = 500;
const CUBI_SEGMENT_TAIL_MS = 500;
const INDIVIDUAL_FALLBACK_PAUSE_MS = 600;
const FINAL_SEGMENT_END_PADDING_MS = 500;
const FINAL_SEGMENT_START_SHIFT_MS = 500;
const MATCH_TYPE_END_TRIM_MS = {
  exact: 20,
  "clause-sequence": 90,
  fuzzy: 150,
  fallback: 180,
  default: 70
};
const AUDIO_PIPELINE_VERSION = 24;
const SCRIPT_TEMPERATURE = 1.6;
const CUBI_NAME = "Syscom Cubi";
const GEMINI_MAX_RETRIES = 3;
const GEMINI_SCRIPT_TIMEOUT_MS = Number(process.env.GEMINI_SCRIPT_TIMEOUT_MS || 40000);
const GEMINI_TTS_TIMEOUT_MS = Number(process.env.GEMINI_TTS_TIMEOUT_MS || 70000);
const STT_LOCATION = process.env.STT_LOCATION || "asia-northeast1";
const STT_LANGUAGE_CODE = "cmn-Hant-TW";
const STT_MODEL = "chirp_2";
const VOICE_BY_SPEAKER = {
  [CUBI_NAME]: "Leda"
};
const toTraditionalChinese = OpenCC.Converter({ from: "cn", to: "tw" });

let latestShow = null;
let audioCache = {};
let googleAccessTokenCache = null;
let speechClientCache = null;

app.use(express.static(PUBLIC_DIR));
app.use(express.json({ limit: "2mb" }));

async function ensureDirectories() {
  await Promise.all([
    fsp.mkdir(PUBLIC_DIR, { recursive: true }),
    fsp.mkdir(AUDIO_DIR, { recursive: true }),
    fsp.mkdir(DATA_DIR, { recursive: true }),
    fsp.mkdir(path.join(PUBLIC_DIR, "media"), { recursive: true })
  ]);
}

async function loadAudioCache() {
  try {
    const raw = await fsp.readFile(AUDIO_CACHE_FILE, "utf8");
    audioCache = JSON.parse(raw);
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.error("Failed to load audio cache:", error);
    }
    audioCache = {};
  }
}

async function saveAudioCache() {
  await fsp.writeFile(AUDIO_CACHE_FILE, JSON.stringify(audioCache, null, 2));
}

async function loadGoogleCredentials() {
  if (!GOOGLE_APPLICATION_CREDENTIALS) {
    throw new Error("Missing GOOGLE_APPLICATION_CREDENTIALS environment variable.");
  }

  const raw = await fsp.readFile(GOOGLE_APPLICATION_CREDENTIALS, "utf8");
  return JSON.parse(raw);
}

async function getGoogleProjectId() {
  const credentials = await loadGoogleCredentials();
  if (!credentials.project_id) {
    throw new Error("Service account JSON is missing project_id.");
  }
  return credentials.project_id;
}

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

async function getGoogleAccessToken() {
  if (googleAccessTokenCache && googleAccessTokenCache.expiresAt > Date.now() + 60_000) {
    return googleAccessTokenCache.accessToken;
  }

  const credentials = await loadGoogleCredentials();
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const claimSet = {
    iss: credentials.client_email,
    scope: "https://www.googleapis.com/auth/cloud-platform",
    aud: credentials.token_uri || "https://oauth2.googleapis.com/token",
    exp: now + 3600,
    iat: now
  };

  const unsignedJwt = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(claimSet))}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(unsignedJwt);
  signer.end();
  const signature = signer.sign(credentials.private_key, "base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
  const assertion = `${unsignedJwt}.${signature}`;

  const response = await fetch(credentials.token_uri || "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion
    }).toString()
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload?.error_description || payload?.error || "Failed to obtain Google access token.");
  }

  googleAccessTokenCache = {
    accessToken: payload.access_token,
    expiresAt: Date.now() + Number(payload.expires_in || 3600) * 1000
  };

  return googleAccessTokenCache.accessToken;
}

function buildGeminiUrl(model) {
  return `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatElapsedMs(ms) {
  return `${(ms / 1000).toFixed(2)}s`;
}

function isRetryableGeminiError(message, status) {
  const text = String(message || "");
  return (
    status >= 500 ||
    text.includes("internal error") ||
    text.includes("Internal error") ||
    text.includes("temporarily unavailable") ||
    text.includes("overloaded")
  );
}

async function callGemini(model, body) {
  if (!GEMINI_API_KEY) {
    throw new Error("Missing GEMINI_API_KEY environment variable.");
  }

  let lastError = null;

  for (let attempt = 1; attempt <= GEMINI_MAX_RETRIES; attempt += 1) {
    const startedAt = Date.now();
    const controller = new AbortController();
    const timeoutMs = model.includes("tts") ? GEMINI_TTS_TIMEOUT_MS : GEMINI_SCRIPT_TIMEOUT_MS;
    const timeoutId = timeoutMs
      ? setTimeout(() => controller.abort(new Error(`Gemini request timed out after ${timeoutMs}ms.`)), timeoutMs)
      : null;

    let response;
    try {
      response = await fetch(buildGeminiUrl(model), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": GEMINI_API_KEY
        },
        body: JSON.stringify(body),
        signal: controller.signal
      });
    } catch (error) {
      if (timeoutId) clearTimeout(timeoutId);
      lastError = error instanceof Error ? error : new Error(String(error));
      const waitMs = attempt * 1200;
      if (attempt === GEMINI_MAX_RETRIES) {
        throw lastError;
      }
      console.warn(
        `Gemini ${model} attempt ${attempt} failed in ${formatElapsedMs(Date.now() - startedAt)} with transport error: ${lastError.message}. Retrying in ${waitMs}ms.`
      );
      await sleep(waitMs);
      continue;
    }
    if (timeoutId) clearTimeout(timeoutId);

    const payload = await response.json().catch(() => ({}));
    if (response.ok) {
      console.log(
        `[Gemini] ${model} attempt ${attempt} ok in ${formatElapsedMs(Date.now() - startedAt)}`
      );
      return payload;
    }

    const message =
      payload?.error?.message ||
      `Gemini request failed with status ${response.status}.`;

    lastError = new Error(message);

    if (!isRetryableGeminiError(message, response.status) || attempt === GEMINI_MAX_RETRIES) {
      throw lastError;
    }

    const waitMs = attempt * 1200;
    console.warn(
      `Gemini ${model} attempt ${attempt} failed in ${formatElapsedMs(Date.now() - startedAt)} with retryable error. Retrying in ${waitMs}ms.`
    );
    await sleep(waitMs);
  }

  throw lastError || new Error("Gemini request failed.");
}

function parseQuotaError(error) {
  const message = String(error?.message || "");
  if (!message.includes("Quota exceeded") && !message.includes("RESOURCE_EXHAUSTED")) {
    return null;
  }

  const retryMatch = message.match(/retry in\s+([0-9.]+)s/i);
  return {
    retryAfterSeconds: retryMatch ? Math.ceil(Number(retryMatch[1])) : 60,
    message
  };
}

function parseGoogleDurationToMs(durationText) {
  if (!durationText) return 0;

  if (typeof durationText === "number") {
    return Math.round(durationText * 1000);
  }

  if (typeof durationText === "string") {
    return Math.round(Number(durationText.replace("s", "")) * 1000);
  }

  if (typeof durationText === "object") {
    const secondsRaw = durationText.seconds ?? durationText._seconds ?? 0;
    const nanosRaw = durationText.nanos ?? durationText._nanos ?? 0;
    const seconds = Number(secondsRaw || 0);
    const nanos = Number(nanosRaw || 0);
    return Math.round(seconds * 1000 + nanos / 1_000_000);
  }

  return 0;
}

function normalizeChineseDisplay(text) {
  return toTraditionalChinese(String(text || ""));
}

function buildRecognizerPath(projectId) {
  if (!STT_RECOGNIZER) {
    throw new Error("Missing STT_RECOGNIZER environment variable for Speech-to-Text v2.");
  }

  if (STT_RECOGNIZER.startsWith("projects/")) {
    return STT_RECOGNIZER;
  }

  return `projects/${projectId}/locations/${STT_LOCATION}/recognizers/${STT_RECOGNIZER}`;
}

function getSpeechEndpointHost() {
  if (STT_ENDPOINT) {
    return STT_ENDPOINT.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  }

  if (STT_LOCATION === "global") {
    return "speech.googleapis.com";
  }

  return `${STT_LOCATION}-speech.googleapis.com`;
}

function getSpeechClient() {
  const endpoint = getSpeechEndpointHost();
  if (speechClientCache?.endpoint === endpoint) {
    return speechClientCache.client;
  }

  const client = new SpeechClient({
    apiEndpoint: endpoint
  });
  speechClientCache = {
    endpoint,
    client
  };
  return client;
}

function normalizeForAlignment(text) {
  return String(text || "")
    .replace(/[，。！？、；：,.!?;:\s]/g, "")
    .trim();
}

function splitIntoClauses(text) {
  return String(text || "")
    .split(/[，。！？、；：,.!?;:]/)
    .map((part) => normalizeForAlignment(part))
    .filter(Boolean);
}

function extractSttWords(results) {
  return results.flatMap((result) =>
    (result?.alternatives?.[0]?.words || []).map((word) => {
      const displayWord = normalizeChineseDisplay(word.word || "");
      return {
        displayWord,
        alignmentWord: normalizeForAlignment(displayWord),
        startMs: parseGoogleDurationToMs(word.startTime || word.startOffset),
        endMs: parseGoogleDurationToMs(word.endTime || word.endOffset),
        confidence: typeof word.confidence === "number" ? word.confidence : null
      };
    })
  );
}

function buildRawTranscript(results) {
  return results
    .map((result) => normalizeChineseDisplay(result?.alternatives?.[0]?.transcript || ""))
    .filter(Boolean)
    .join("\n");
}

function buildTranscriptTimeline(words) {
  let transcript = "";
  const charTimeline = [];

  words.forEach((word, wordIndex) => {
    const normalizedWord = word.alignmentWord;
    if (!normalizedWord) {
      return;
    }

    for (const char of normalizedWord) {
      transcript += char;
      charTimeline.push({ startMs: word.startMs, endMs: word.endMs, wordIndex });
    }
  });

  return { transcript, charTimeline };
}

function levenshteinDistance(a, b) {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const dp = Array.from({ length: rows }, () => new Array(cols).fill(0));

  for (let i = 0; i < rows; i += 1) dp[i][0] = i;
  for (let j = 0; j < cols; j += 1) dp[0][j] = j;

  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
    }
  }

  return dp[a.length][b.length];
}

function scoreSubstringMatch(target, candidate) {
  if (!target || !candidate) {
    return Infinity;
  }

  const distance = levenshteinDistance(target, candidate);
  const lengthPenalty = Math.abs(target.length - candidate.length) * 0.15;
  return distance + lengthPenalty;
}

function findBestFuzzyMatch(transcript, target, searchCursor) {
  const targetLength = target.length;
  const minLength = Math.max(1, Math.floor(targetLength * 0.65));
  const maxLength = Math.min(transcript.length, Math.ceil(targetLength * 1.45));
  const maxStart = Math.max(searchCursor, transcript.length - minLength);
  const lookahead = Math.min(transcript.length, searchCursor + Math.max(80, targetLength * 6));

  let best = null;

  for (let start = searchCursor; start <= maxStart && start < lookahead; start += 1) {
    for (let length = minLength; length <= maxLength; length += 1) {
      const end = start + length;
      if (end > transcript.length) {
        break;
      }

      const candidate = transcript.slice(start, end);
      const score = scoreSubstringMatch(target, candidate);
      if (!best || score < best.score) {
        best = { start, end, score };
      }
    }
  }

  if (!best) {
    return null;
  }

  const normalizedScore = best.score / Math.max(1, targetLength);
  if (normalizedScore > 0.6) {
    return null;
  }

  return best;
}

function findClauseSequenceMatch(transcript, clauses, searchCursor) {
  if (!clauses.length) {
    return null;
  }

  const matches = [];
  let cursor = searchCursor;

  for (const clause of clauses) {
    let exactStart = transcript.indexOf(clause, cursor);
    if (exactStart === -1 && cursor > 0) {
      exactStart = transcript.indexOf(clause);
    }

    if (exactStart !== -1) {
      matches.push({
        start: exactStart,
        end: exactStart + clause.length
      });
      cursor = exactStart + clause.length;
      continue;
    }

    const fuzzy = findBestFuzzyMatch(transcript, clause, cursor);
    if (!fuzzy) {
      return null;
    }

    matches.push({
      start: fuzzy.start,
      end: fuzzy.end
    });
    cursor = fuzzy.end;
  }

  return {
    start: matches[0].start,
    end: matches[matches.length - 1].end
  };
}

function fallbackSegmentByProportion(line, totalLineChars, totalTranscriptChars, cursorChar, totalDurationMs, isLastLine) {
  const normalizedLength = Math.max(1, normalizeForAlignment(getSpeechText(line)).length);
  const remainingChars = Math.max(0, totalTranscriptChars - cursorChar);
  const proportionalChars = Math.max(1, Math.round((normalizedLength / Math.max(1, totalLineChars)) * totalTranscriptChars));
  const segmentChars = isLastLine ? remainingChars : Math.min(remainingChars, proportionalChars);
  const startRatio = totalTranscriptChars === 0 ? 0 : cursorChar / totalTranscriptChars;
  const endRatio = totalTranscriptChars === 0 ? 1 : (cursorChar + segmentChars) / totalTranscriptChars;

  return {
    startMs: Math.round(startRatio * totalDurationMs),
    endMs: Math.max(Math.round(endRatio * totalDurationMs), Math.round(startRatio * totalDurationMs) + 700),
    nextCursor: cursorChar + segmentChars
  };
}

function getExpectedMinDurationMs(text) {
  const normalizedLength = normalizeForAlignment(text).length;
  return Math.max(1200, normalizedLength * 95);
}

function getSpeechText(line) {
  return String(line?.spokenText || line?.text || "").trim();
}

function validateSttAlignment(lines, transcript, matches, segments) {
  const normalizedScript = normalizeForAlignment(lines.map((line) => getSpeechText(line)).join(""));
  const normalizedTranscript = normalizeForAlignment(transcript);
  const warnings = [];

  if (!normalizedTranscript) {
    return { ok: false, reason: "STT transcript is empty." };
  }

  const distance = levenshteinDistance(normalizedScript, normalizedTranscript);
  const transcriptErrorRate = distance / Math.max(1, normalizedScript.length);
  if (transcriptErrorRate > 0.45) {
    warnings.push(`STT transcript diverged from script (error rate ${transcriptErrorRate.toFixed(2)}).`);
  }

  const fuzzyLikeCount = matches.filter((match) => ["fuzzy", "fallback"].includes(match?.type)).length;
  if (fuzzyLikeCount > 0) {
    warnings.push(`Low-confidence segment matches detected (${fuzzyLikeCount}/${lines.length}).`);
  }

  const unresolvedCount = matches.filter((match) => match?.type === "fallback" || match?.repairedWithFallback).length;
  if (unresolvedCount > 0) {
    return {
      ok: false,
      reason: `STT did not cover all scripted lines (${unresolvedCount}/${lines.length} unresolved).`,
      warnings
    };
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const segment = segments[index];
    if (!segment) {
      return { ok: false, reason: `Missing segment for line ${index + 1}.` };
    }

    const actualDurationMs = segment.endMs - segment.startMs;
    const speechText = getSpeechText(line);
    const normalizedLength = normalizeForAlignment(speechText).length;
    const expectedMinMs = getExpectedMinDurationMs(speechText);

    if (actualDurationMs < expectedMinMs * 0.55) {
      warnings.push(
        `Line ${index + 1} duration looks short (${actualDurationMs}ms for ${normalizedLength} chars).`
      );
    }
  }

  return { ok: true, warnings };
}

function buildScriptSchema() {
  return {
    type: "object",
    properties: {
      title: { type: "string" },
      openingNote: { type: "string" },
      lines: {
        type: "array",
        minItems: 3,
        maxItems: 5,
        items: {
          type: "object",
          properties: {
            text: { type: "string" },
            emotion: {
              type: "string",
              enum: ["warm", "excited", "confident", "calm", "curious"]
            },
            visualCue: {
              type: "string",
              enum: ["cubi-focus", "dual-shot"]
            }
          },
          required: ["text", "emotion", "visualCue"],
          additionalProperties: false
        }
      }
    },
    required: ["title", "openingNote", "lines"],
    additionalProperties: false
  };
}

async function generateScript(topic) {
  const prompt = [
    "你是展演導演兼數位人口播編劇。",
    `請針對主題「${topic}」產生一段由 ${CUBI_NAME} 單獨發言的展演稿。`,
    `${CUBI_NAME} 是凌群電腦的數位人，口吻要像現場親自介紹產品、回應問題或帶觀眾理解重點。`,
    "使用繁體中文，總共 3 到 5 段。",
    "每一段都由 Syscom Cubi 自己說，不要出現主持人，不要出現其他角色。",
    "第一段適合作為開場招呼或主題引入。",
    "中間段落負責介紹功能、回答提問或解釋亮點。",
    "最後一段要有簡潔的收束或引導下一步。",
    "每段不宜過長，要保留自然口語節奏，適合單人站台介紹。",
    "visualCue 請使用 cubi-focus 或 dual-shot。",
    "emotion 請使用 warm、excited、confident、calm 或 curious。"
  ].join("\n");

  const payload = await callGemini(SCRIPT_MODEL, {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: SCRIPT_TEMPERATURE,
      responseMimeType: "application/json",
      responseJsonSchema: buildScriptSchema()
    }
  });

  const text = payload?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    throw new Error("Gemini did not return structured script data.");
  }

  const parsed = JSON.parse(text);
  parsed.lines = parsed.lines.map((line, index) => ({
    id: `line-${index + 1}`,
    speaker: CUBI_NAME,
    text: String(line.text || "").trim(),
    spokenText: String(line.text || "").trim(),
    isCubiSpeaking: true,
    emotion: line.emotion,
    visualCue: line.visualCue
  }));

  return parsed;
}

function createWavBufferFromPcm(pcmBuffer) {
  const byteRate = SAMPLE_RATE * CHANNEL_COUNT * SAMPLE_WIDTH;
  const blockAlign = CHANNEL_COUNT * SAMPLE_WIDTH;
  const header = Buffer.alloc(44);

  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(CHANNEL_COUNT, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(SAMPLE_WIDTH * 8, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcmBuffer.length, 40);

  return Buffer.concat([header, pcmBuffer]);
}

function estimateDurationMsFromPcm(byteLength) {
  const samples = byteLength / SAMPLE_WIDTH / CHANNEL_COUNT;
  return Math.max(400, Math.round((samples / SAMPLE_RATE) * 1000));
}

function createAudioCacheKey(lines) {
  return JSON.stringify({
    version: AUDIO_PIPELINE_VERSION,
    speaker: CUBI_NAME,
    lines: lines.map((line) => ({
      text: getSpeechText(line),
      emotion: line.emotion
    })),
    voice: VOICE_BY_SPEAKER[CUBI_NAME] || "Leda",
    model: TTS_MODEL
  });
}

function buildMasterTtsPrompt(lines, promptVariant = "natural") {
  const joinedLines = lines
    .map((line) => {
      const text = getSpeechText(line);
      return /[。！？]$/.test(text) ? text : `${text}。`;
    })
    .join("\n\n……\n\n");

  const baseInstructions = [
    "你正在替舞台展演錄製數位人的單人口播語音。",
    `角色只有 ${CUBI_NAME}。`,
    `以下全部都是 ${CUBI_NAME} 自己的介紹、說明或回答內容。`,
    "你要朗讀多段彼此分開的單人口播，聲線必須前後一致。",
    "請使用台灣中文、台灣國語的自然口吻朗讀。",
    "避免中國大陸口音，避免中國大陸常見用語與語感。",
    "語氣沉穩、自信、富有科技感，像在展演現場進行產品介紹與回答問題的數位人。",
    "下面每一行都是獨立段落。",
    "每讀完一行後，都要完整收尾，明顯停頓，再開始下一行。",
    "換到下一行之前，請先停住，不要把下一行的第一個字提前黏到上一行句尾。",
    "段落與段落之間請保留大約 2.2 到 2.8 秒的自然安靜停頓，不要連讀，不要搶拍。",
    "每一行開頭都要像重新起一句話，節奏清楚分段。",
    "看到單獨一行的『……』時，不要朗讀它，只把它當成一個明顯停頓。",
    "請只朗讀真正的台詞內容，不要朗讀分段符號、不要朗讀『……』、不要朗讀任何說明。",
    "不要加前言、不要加結語、不要改寫內容。"
  ];

  const strictInstructions = promptVariant === "strict" ? [
    `你必須完整朗讀以下全部 ${lines.length} 段台詞，任何一段都不能省略。`,
    "如果你漏掉任一段、提早結束、或只念出前半段，就算失敗。",
    "請從第一段依序朗讀到最後一段，全部段落都朗讀完之後才能結束錄音。",
    "每段都只朗讀一次，不可合併，不可跳段。"
  ] : [];

  return [...baseInstructions, ...strictInstructions, joinedLines].join("\n");
}

function buildSingleLineTtsPrompt(line) {
  const text = getSpeechText(line);
  const normalizedText = /[。！？]$/.test(text) ? text : `${text}。`;

  return [
    "你正在替舞台展演錄製一段數位人的單句口播語音。",
    `角色是 ${CUBI_NAME}。`,
    "這是一段單人介紹或單人回答，不是對話接話。",
    "請使用台灣中文、台灣國語，自然、流暢、連續地朗讀下面這一句。",
    "不要一個字一個字分開念，不要刻意逐字停頓，不要像機器人報字。",
    "保留自然口條、自然連音與正常句子節奏。",
    "不要加前言、不要加結語、不要改寫內容、不要省略內容。",
    normalizedText
  ].join("\n");
}

function shouldRetryWithStrictPrompt(errorMessage) {
  const message = String(errorMessage || "");
  return (
    message.includes("did not cover all scripted lines") ||
    message.includes("STT transcript is empty")
  );
}

async function createMasterAudioCandidate(lines, promptVariant) {
  const ttsModelsToTry = [TTS_MODEL, ...TTS_FALLBACK_MODELS];
  let base64Audio = null;
  let selectedTtsModel = TTS_MODEL;
  let lastTtsError = null;

  for (const modelName of ttsModelsToTry) {
    try {
      const ttsStartedAt = Date.now();
      const payload = await callGemini(modelName, {
        contents: [{ parts: [{ text: buildMasterTtsPrompt(lines, promptVariant) }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: VOICE_BY_SPEAKER[CUBI_NAME] || "Leda"
              }
            }
          }
        }
      });

      base64Audio =
        payload?.candidates?.[0]?.content?.parts?.find((part) => part.inlineData)?.inlineData?.data;

      if (base64Audio) {
        selectedTtsModel = modelName;
        console.log(
          `[TTS] ${modelName} (${promptVariant}) produced audio in ${formatElapsedMs(Date.now() - ttsStartedAt)}`
        );
        break;
      }

      lastTtsError = new Error(`No audio returned from ${modelName}.`);
      console.warn(`TTS model ${modelName} returned no audio.`);
    } catch (error) {
      lastTtsError = error;
      console.warn(`TTS model ${modelName} failed: ${error.message}`);
    }
  }

  if (!base64Audio) {
    throw lastTtsError || new Error(`No audio returned for ${CUBI_NAME}.`);
  }

  const pcmBuffer = Buffer.from(base64Audio, "base64");
  const wavBuffer = createWavBufferFromPcm(pcmBuffer);
  const fileName = `${Date.now()}-cubi-master.wav`;
  const filePath = path.join(AUDIO_DIR, fileName);
  await fsp.writeFile(filePath, wavBuffer);

  return {
    promptVariant,
    selectedTtsModel,
    pcmBuffer,
    wavBuffer,
    fileName,
    filePath,
    totalDurationMs: estimateDurationMsFromPcm(pcmBuffer.length)
  };
}

async function createSingleLineAudioCandidate(line) {
  const ttsModelsToTry = [TTS_MODEL, ...TTS_FALLBACK_MODELS];
  let base64Audio = null;
  let selectedTtsModel = TTS_MODEL;
  let lastTtsError = null;

  for (const modelName of ttsModelsToTry) {
    try {
      const ttsStartedAt = Date.now();
      const payload = await callGemini(modelName, {
        contents: [{ parts: [{ text: buildSingleLineTtsPrompt(line) }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: VOICE_BY_SPEAKER[CUBI_NAME] || "Leda"
              }
            }
          }
        }
      });

      base64Audio =
        payload?.candidates?.[0]?.content?.parts?.find((part) => part.inlineData)?.inlineData?.data;

      if (base64Audio) {
        selectedTtsModel = modelName;
        console.log(
          `[TTS] ${modelName} (single-line) produced audio in ${formatElapsedMs(Date.now() - ttsStartedAt)}`
        );
        break;
      }

      lastTtsError = new Error(`No audio returned from ${modelName}.`);
      console.warn(`TTS model ${modelName} returned no audio.`);
    } catch (error) {
      lastTtsError = error;
      console.warn(`TTS model ${modelName} failed: ${error.message}`);
    }
  }

  if (!base64Audio) {
    throw lastTtsError || new Error(`No audio returned for ${CUBI_NAME}.`);
  }

  const pcmBuffer = Buffer.from(base64Audio, "base64");
  const wavBuffer = createWavBufferFromPcm(pcmBuffer);
  const fileName = `${Date.now()}-cubi-line.wav`;
  const filePath = path.join(AUDIO_DIR, fileName);
  await fsp.writeFile(filePath, wavBuffer);

  return {
    promptVariant: "single-line",
    selectedTtsModel,
    pcmBuffer,
    wavBuffer,
    fileName,
    filePath,
    totalDurationMs: estimateDurationMsFromPcm(pcmBuffer.length)
  };
}

async function createSegmentedMasterFallback(lines) {
  const pcmChunks = [];
  const segments = [];
  const modelsUsed = new Set();
  let cursorMs = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const candidate = await createSingleLineAudioCandidate(line);
    modelsUsed.add(candidate.selectedTtsModel);
    const lineDurationMs = candidate.totalDurationMs;

    pcmChunks.push(candidate.pcmBuffer);
    segments.push({
      startMs: cursorMs,
      endMs: cursorMs + lineDurationMs
    });
    cursorMs += lineDurationMs;

    if (index < lines.length - 1) {
      pcmChunks.push(createSilencePcm(INDIVIDUAL_FALLBACK_PAUSE_MS));
      cursorMs += INDIVIDUAL_FALLBACK_PAUSE_MS;
    }

    try {
      await fsp.unlink(candidate.filePath);
    } catch (unlinkError) {
      // Ignore cleanup failures for temporary single-line wav files.
    }
  }

  const pcmBuffer = Buffer.concat(pcmChunks);
  const wavBuffer = createWavBufferFromPcm(pcmBuffer);
  const fileName = `${Date.now()}-cubi-master-lines.wav`;
  const filePath = path.join(AUDIO_DIR, fileName);
  await fsp.writeFile(filePath, wavBuffer);

  return {
    promptVariant: "individual-fallback",
    selectedTtsModel: Array.from(modelsUsed).join(", "),
    pcmBuffer,
    wavBuffer,
    fileName,
    filePath,
    totalDurationMs: estimateDurationMsFromPcm(pcmBuffer.length),
    segments
  };
}

function msToPcmByteOffset(ms, totalByteLength) {
  const samples = Math.max(0, Math.round((ms / 1000) * SAMPLE_RATE));
  const alignedBytes = samples * CHANNEL_COUNT * SAMPLE_WIDTH;
  return Math.min(totalByteLength, Math.max(0, alignedBytes));
}

function createSilencePcm(ms) {
  const sampleCount = Math.max(1, Math.round((ms / 1000) * SAMPLE_RATE));
  return Buffer.alloc(sampleCount * CHANNEL_COUNT * SAMPLE_WIDTH, 0);
}

function rebuildPcmWithSegmentSilence(pcmBuffer, segments, tailSilenceMs) {
  const rebuiltChunks = [];
  const rebuiltSegments = [];
  let cursorMs = 0;

  segments.forEach((segment, index) => {
    const startOffset = msToPcmByteOffset(segment.startMs, pcmBuffer.length);
    const endOffset = msToPcmByteOffset(segment.endMs, pcmBuffer.length);
    const segmentPcm = pcmBuffer.slice(startOffset, Math.max(startOffset, endOffset));
    const segmentDurationMs = estimateDurationMsFromPcm(segmentPcm.length);
    const silencePcm = createSilencePcm(tailSilenceMs);
    const silenceDurationMs = estimateDurationMsFromPcm(silencePcm.length);

    rebuiltChunks.push(segmentPcm);
    rebuiltChunks.push(silencePcm);
    rebuiltSegments.push({
      startMs: cursorMs,
      endMs: cursorMs + segmentDurationMs + silenceDurationMs
    });

    cursorMs += segmentDurationMs + silenceDurationMs;
  });

  return {
    pcmBuffer: Buffer.concat(rebuiltChunks),
    segments: rebuiltSegments
  };
}

function detectSpeechSegmentsFromPcm(pcmBuffer) {
  const sampleCount = pcmBuffer.length / 2;
  const windowSize = 240;
  const threshold = 0.022;
  const minSpeechWindows = 42;
  const minGapWindows = 42;
  const windows = [];

  for (let sampleIndex = 0; sampleIndex < sampleCount; sampleIndex += windowSize) {
    const end = Math.min(sampleCount, sampleIndex + windowSize);
    let sum = 0;
    for (let i = sampleIndex; i < end; i += 1) {
      sum += Math.abs(pcmBuffer.readInt16LE(i * 2)) / 32768;
    }
    windows.push(sum / (end - sampleIndex));
  }

  const rawSegments = [];
  let startWindow = null;
  let silentWindows = 0;

  for (let i = 0; i < windows.length; i += 1) {
    if (windows[i] >= threshold) {
      if (startWindow === null) {
        startWindow = i;
      }
      silentWindows = 0;
      continue;
    }

    if (startWindow !== null) {
      silentWindows += 1;
      if (silentWindows >= minGapWindows) {
        const endWindow = i - silentWindows + 1;
        if (endWindow - startWindow >= minSpeechWindows) {
          rawSegments.push({
            startMs: Math.round((startWindow * windowSize * 1000) / SAMPLE_RATE),
            endMs: Math.round((endWindow * windowSize * 1000) / SAMPLE_RATE)
          });
        }
        startWindow = null;
        silentWindows = 0;
      }
    }
  }

  if (startWindow !== null) {
    rawSegments.push({
      startMs: Math.round((startWindow * windowSize * 1000) / SAMPLE_RATE),
      endMs: Math.round((windows.length * windowSize * 1000) / SAMPLE_RATE)
    });
  }

  return rawSegments.filter((segment) => segment.endMs > segment.startMs + 250);
}

async function transcribeMasterAudioForOffsets(wavBuffer) {
  const startedAt = Date.now();
  const projectId = await getGoogleProjectId();
  const recognizerPath = buildRecognizerPath(projectId);
  const speechEndpointHost = getSpeechEndpointHost();
  const speechClient = getSpeechClient();
  console.log(`[STT] using endpoint ${speechEndpointHost} with recognizer ${recognizerPath}`);
  const [response] = await speechClient.recognize({
    recognizer: recognizerPath,
    config: {
      autoDecodingConfig: {},
      languageCodes: [STT_LANGUAGE_CODE],
      model: STT_MODEL,
      features: {
        enableWordTimeOffsets: true,
        enableAutomaticPunctuation: true,
        enableWordConfidence: true
      }
    },
    content: wavBuffer
  });

  const results = response?.results || [];
  const firstAlternative = results[0]?.alternatives?.[0] || null;
  console.log(
    "[STT] recognize ok:",
    JSON.stringify({
      recognizer: recognizerPath,
      resultsCount: results.length,
      hasFirstAlternative: Boolean(firstAlternative),
      transcriptPreview: normalizeChineseDisplay(firstAlternative?.transcript || "").slice(0, 120),
      wordsCount: firstAlternative?.words?.length || 0,
      elapsed: formatElapsedMs(Date.now() - startedAt)
    })
  );

  return results;
}

function deriveSegmentsFromSttResults(results, lines, totalDurationHintMs = 0) {
  const words = extractSttWords(results);
  if (words.length === 0) {
    return { segments: [], transcript: "", rawTranscript: "", wordTimeline: [], matches: [] };
  }

  const rawTranscript = buildRawTranscript(results);
  const { transcript, charTimeline } = buildTranscriptTimeline(words);
  if (!transcript || charTimeline.length === 0) {
    return { segments: [], transcript, rawTranscript, wordTimeline: words, matches: [] };
  }

  const segments = [];
  const matches = [];
  let searchCursor = 0;
  const totalLineChars = lines.reduce((sum, line) => sum + normalizeForAlignment(getSpeechText(line)).length, 0) || 1;
  const buildMatchWordMeta = (startChar, endChar) => {
    const startWordIndex = charTimeline[startChar]?.wordIndex ?? null;
    const endWordIndex = charTimeline[Math.max(startChar, endChar - 1)]?.wordIndex ?? null;
    const matchedWords = startWordIndex === null || endWordIndex === null
      ? []
      : words.slice(startWordIndex, endWordIndex + 1);

    return {
      startWordIndex,
      endWordIndex,
      matchedWordSnippet: matchedWords.map((item) => item.displayWord).join(""),
      matchedWordTimeline: matchedWords
    };
  };

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    const speechText = getSpeechText(line);
    const normalizedLine = normalizeForAlignment(speechText);
    const clauses = splitIntoClauses(speechText);
    const isLastLine = lineIndex === lines.length - 1;
    if (!normalizedLine) {
      continue;
    }

    let startIndex = transcript.indexOf(normalizedLine, searchCursor);
    if (startIndex === -1 && searchCursor > 0) {
      startIndex = transcript.indexOf(normalizedLine);
    }

    if (startIndex !== -1) {
      const endIndex = startIndex + normalizedLine.length - 1;
      segments.push({
        startMs: charTimeline[startIndex].startMs,
        endMs: charTimeline[endIndex].endMs
      });
      matches.push({
        type: "exact",
        transcriptSnippet: transcript.slice(startIndex, endIndex + 1),
        startChar: startIndex,
        endChar: endIndex + 1,
        ...buildMatchWordMeta(startIndex, endIndex + 1)
      });
      searchCursor = endIndex + 1;
      continue;
    }

    const clauseSequenceMatch = findClauseSequenceMatch(transcript, clauses, searchCursor);
    if (clauseSequenceMatch) {
      segments.push({
        startMs: charTimeline[clauseSequenceMatch.start].startMs,
        endMs: charTimeline[Math.max(clauseSequenceMatch.start, clauseSequenceMatch.end - 1)].endMs
      });
      matches.push({
        type: "clause-sequence",
        transcriptSnippet: transcript.slice(clauseSequenceMatch.start, clauseSequenceMatch.end),
        startChar: clauseSequenceMatch.start,
        endChar: clauseSequenceMatch.end,
        ...buildMatchWordMeta(clauseSequenceMatch.start, clauseSequenceMatch.end)
      });
      searchCursor = clauseSequenceMatch.end;
      continue;
    }

    const fuzzyMatch = findBestFuzzyMatch(transcript, normalizedLine, searchCursor);
    if (fuzzyMatch) {
      segments.push({
        startMs: charTimeline[fuzzyMatch.start].startMs,
        endMs: charTimeline[Math.max(fuzzyMatch.start, fuzzyMatch.end - 1)].endMs
      });
      matches.push({
        type: "fuzzy",
        transcriptSnippet: transcript.slice(fuzzyMatch.start, fuzzyMatch.end),
        startChar: fuzzyMatch.start,
        endChar: fuzzyMatch.end,
        score: fuzzyMatch.score,
        ...buildMatchWordMeta(fuzzyMatch.start, fuzzyMatch.end)
      });
      searchCursor = fuzzyMatch.end;
      continue;
    }

    const fallback = fallbackSegmentByProportion(
      line,
      totalLineChars,
      transcript.length,
      searchCursor,
      Math.max(charTimeline[charTimeline.length - 1].endMs, totalDurationHintMs),
      isLastLine
    );
    segments.push({
      startMs: fallback.startMs,
      endMs: fallback.endMs
    });
    matches.push({
      type: "fallback",
      transcriptSnippet: "",
      startChar: searchCursor,
      endChar: fallback.nextCursor,
      ...buildMatchWordMeta(searchCursor, fallback.nextCursor)
    });
    searchCursor = fallback.nextCursor;
  }

  const sttDurationMs = charTimeline[charTimeline.length - 1].endMs;
  const totalDurationMs = Math.max(sttDurationMs, totalDurationHintMs);
  const fallbackNormalizedSegments = fallbackSegments(lines, totalDurationMs);
  const normalizedSegments = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const segment = segments[index];
    const match = matches[index];
    const fallbackSegment = fallbackNormalizedSegments[index] || {
      startMs: 0,
      endMs: totalDurationMs
    };
    const previousEndMs = normalizedSegments[index - 1]?.endMs || 0;
    const expectedMinMs = getExpectedMinDurationMs(getSpeechText(line));
    const minAcceptableMs = Math.round(expectedMinMs * 0.55);

    if (!segment || segment.endMs <= segment.startMs + 250) {
      const fallbackStartMs = Math.max(fallbackSegment.startMs, previousEndMs);
      const fallbackEndMs = Math.min(
        totalDurationMs,
        Math.max(fallbackSegment.endMs, fallbackStartMs + minAcceptableMs)
      );
      if (match) {
        match.repairedWithFallback = true;
        match.repairReason = "missing-or-empty-segment";
      }
      normalizedSegments.push({
        startMs: fallbackStartMs,
        endMs: Math.max(fallbackEndMs, fallbackStartMs + 700)
      });
      continue;
    }

    const rawDurationMs = segment.endMs - segment.startMs;
    if (rawDurationMs < minAcceptableMs) {
      const fallbackStartMs = Math.max(fallbackSegment.startMs, previousEndMs);
      const fallbackEndMs = Math.min(
        totalDurationMs,
        Math.max(fallbackSegment.endMs, fallbackStartMs + minAcceptableMs)
      );
      if (match) {
        match.repairedWithFallback = true;
        match.repairReason = "segment-too-short";
        match.originalStartMs = segment.startMs;
        match.originalEndMs = segment.endMs;
      }
      normalizedSegments.push({
        startMs: fallbackStartMs,
        endMs: Math.max(fallbackEndMs, fallbackStartMs + 700)
      });
      continue;
    }

    const fallbackDurationMs = Math.max(700, fallbackSegment.endMs - fallbackSegment.startMs);
    const overshootAllowanceMs = Math.max(600, Math.round(fallbackDurationMs * 0.3));
    const hardEndLimitMs = index === lines.length - 1
      ? totalDurationMs
      : Math.min(totalDurationMs, fallbackSegment.endMs + overshootAllowanceMs);
    const normalizedStartMs = Math.max(segment.startMs, previousEndMs);
    const normalizedEndMs = Math.min(
      Math.max(segment.endMs, normalizedStartMs + 700),
      Math.max(normalizedStartMs + 700, hardEndLimitMs)
    );

    if (match && normalizedEndMs < segment.endMs) {
      match.trimmedToProtectNextLine = true;
      match.trimmedEndMs = normalizedEndMs;
    }

    normalizedSegments.push({
      startMs: normalizedStartMs,
      endMs: normalizedEndMs
    });
  }

  return {
    transcript,
    rawTranscript,
    wordTimeline: words,
    matches,
    segments: normalizedSegments,
    sttDurationMs,
    totalDurationMs
  };
}

function mergeShortSegments(segments) {
  if (segments.length <= 1) {
    return segments;
  }

  const minDurationMs = 1400;
  const merged = [];

  for (const segment of segments) {
    const durationMs = segment.endMs - segment.startMs;
    if (durationMs >= minDurationMs || merged.length === 0) {
      merged.push({ ...segment });
      continue;
    }

    merged[merged.length - 1].endMs = segment.endMs;
  }

  return merged;
}

function fallbackSegments(lines, totalMs) {
  const totalChars = lines.reduce((sum, line) => sum + getSpeechText(line).length, 0) || 1;
  let cursor = 0;

  return lines.map((line, index) => {
    const remaining = totalMs - cursor;
    const isLast = index === lines.length - 1;
    const durationMs = isLast
      ? remaining
      : Math.max(700, Math.round((getSpeechText(line).length / totalChars) * totalMs));

    const segment = {
      startMs: cursor,
      endMs: Math.min(totalMs, cursor + durationMs)
    };
    cursor = segment.endMs;
    return segment;
  });
}

function getEndTrimMsForMatch(match) {
  const type = match?.type || "default";
  return MATCH_TYPE_END_TRIM_MS[type] ?? MATCH_TYPE_END_TRIM_MS.default;
}

function mapSegmentsToLines(lines, detectedSegments, totalMs, matches = []) {
  let segments;

  if (detectedSegments.length === lines.length) {
    segments = detectedSegments;
  } else {
    segments = fallbackSegments(lines, totalMs);
  }

  return segments.map((segment, index) => {
    const nextStartMs = segments[index + 1]?.startMs ?? totalMs;
    const endTrimMs = getEndTrimMsForMatch(matches[index]);
    const safeEndMs = Math.min(segment.endMs, Math.max(segment.startMs + 250, nextStartMs - endTrimMs));
    return {
      startMs: segment.startMs,
      endMs: safeEndMs
    };
  });
}

function applyFinalSegmentPadding(segments, totalMs) {
  return segments.map((segment, index) => {
    const paddedStartMs = index === 0
      ? segment.startMs
      : Math.min(Math.max(0, segment.startMs + FINAL_SEGMENT_START_SHIFT_MS), Math.max(0, segment.endMs - 250));
    const paddedEndMs = Math.min(totalMs, segment.endMs + FINAL_SEGMENT_END_PADDING_MS);

    return {
      startMs: paddedStartMs,
      endMs: Math.max(paddedEndMs, paddedStartMs + 250)
    };
  });
}

async function synthesizeMasterAudio(lines) {
  const cubiLines = lines.filter((line) => line.isCubiSpeaking);
  if (cubiLines.length === 0) {
    return { audioUrl: null, durationMs: 0, segments: [] };
  }

  const synthesisStartedAt = Date.now();
  const cacheKey = createAudioCacheKey(cubiLines);
  const cached = audioCache[cacheKey];
  if (cached) {
    try {
      await fsp.access(path.join(PUBLIC_DIR, cached.audioUrl.replace(/^\//, "")));
      console.log(
        `[TTS] cache hit for ${cubiLines.length} Cubi lines, returning in ${formatElapsedMs(Date.now() - synthesisStartedAt)}`
      );
      return cached;
    } catch (error) {
      delete audioCache[cacheKey];
    }
  }

  const promptVariants = ["natural"];
  let candidate = null;
  let selectedTtsModel = TTS_MODEL;
  let mappedSegments = [];
  let alignmentDebug = {
    transcript: "",
    rawTranscript: "",
    wordTimeline: [],
    matches: [],
    error: null,
    usedSttSegments: false,
    promptVariant: "natural",
    generationMode: "master-audio",
    transcriptSource: "master-audio",
    sttReferenceError: null
  };

  for (let promptVariantIndex = 0; promptVariantIndex < promptVariants.length; promptVariantIndex += 1) {
    const promptVariant = promptVariants[promptVariantIndex];
    let sttAlignment = null;

    candidate = await createMasterAudioCandidate(cubiLines, promptVariant);
    selectedTtsModel = candidate.selectedTtsModel;

    try {
      const sttResults = await transcribeMasterAudioForOffsets(candidate.wavBuffer);
      sttAlignment = deriveSegmentsFromSttResults(sttResults, cubiLines, candidate.totalDurationMs);
      const alignmentValidation = validateSttAlignment(
        cubiLines,
        sttAlignment.transcript,
        sttAlignment.matches,
        sttAlignment.segments
      );
      if (!alignmentValidation.ok) {
        throw new Error(alignmentValidation.reason);
      }
      if (alignmentValidation.warnings?.length) {
        console.warn("[STT] alignment warnings:", alignmentValidation.warnings.join(" | "));
      }
      console.log(
        "[STT] alignment summary:",
        JSON.stringify({
          transcriptLength: sttAlignment.transcript?.length || 0,
          matchedSegments: sttAlignment.segments?.length || 0,
          matchTypes: (sttAlignment.matches || []).map((item) => item.type),
          sttDurationMs: sttAlignment.sttDurationMs || 0,
          masterDurationMs: sttAlignment.totalDurationMs || candidate.totalDurationMs,
          promptVariant
        })
      );
      alignmentDebug = {
        transcript: sttAlignment.transcript,
        rawTranscript: sttAlignment.rawTranscript,
        wordTimeline: sttAlignment.wordTimeline,
        matches: sttAlignment.matches,
        error: null,
        usedSttSegments: true,
        promptVariant,
        generationMode: "master-audio",
        transcriptSource: "master-audio",
        sttReferenceError: null
      };
      mappedSegments = mapSegmentsToLines(
        cubiLines,
        sttAlignment.segments,
        candidate.totalDurationMs,
        sttAlignment.matches
      );
      break;
    } catch (error) {
      console.warn("[STT] alignment failed, falling back to silence detection:", error.message);
      alignmentDebug = {
        transcript: sttAlignment?.transcript || "",
        rawTranscript: sttAlignment?.rawTranscript || "",
        wordTimeline: sttAlignment?.wordTimeline || [],
        matches: sttAlignment?.matches || [],
        error: error.message,
        usedSttSegments: false,
        promptVariant,
        generationMode: "master-audio",
        transcriptSource: "master-audio",
        sttReferenceError: null
      };

      if (shouldRetryWithStrictPrompt(error.message)) {
        console.warn("[TTS] master audio missed scripted lines. Falling back to deterministic per-line synthesis.");
        try {
          await fsp.unlink(candidate.filePath);
        } catch (unlinkError) {
          // Ignore cleanup failures; old candidate can remain on disk.
        }
        candidate = await createSegmentedMasterFallback(cubiLines);
        selectedTtsModel = candidate.selectedTtsModel;
        mappedSegments = candidate.segments;
        alignmentDebug = {
          transcript: "",
          rawTranscript: "",
          wordTimeline: [],
          matches: [],
          error: `${error.message} 已改用逐句 TTS 保底模式重建主音檔。`,
          usedSttSegments: false,
          promptVariant: candidate.promptVariant,
          generationMode: "individual-fallback",
          transcriptSource: "none",
          sttReferenceError: null
        };
        break;
      }

      const detectedSegments = detectSpeechSegmentsFromPcm(candidate.pcmBuffer);
      const mergedSegments = mergeShortSegments(detectedSegments);
      mappedSegments = mapSegmentsToLines(cubiLines, mergedSegments, candidate.totalDurationMs);
      break;
    }
  }

  if (!candidate) {
    throw new Error(`No audio returned for ${CUBI_NAME}.`);
  }

  mappedSegments = applyFinalSegmentPadding(mappedSegments, candidate.totalDurationMs);

  audioCache[cacheKey] = {
    audioUrl: `/audio/${candidate.fileName}`,
    durationMs: candidate.totalDurationMs,
    sampleRate: SAMPLE_RATE,
    segments: mappedSegments,
    modelUsed: selectedTtsModel,
    alignmentDebug
  };
  await saveAudioCache();
  console.log(
    `[TTS] pipeline complete in ${formatElapsedMs(Date.now() - synthesisStartedAt)} using ${selectedTtsModel}`
  );

  return audioCache[cacheKey];
}

function buildTimeline(script) {
  let cursor = 0;
  const segments = script.lines.map((line) => {
    const durationMs = Number(line.durationMs || 0);
    const segment = {
      id: line.id,
      speaker: line.speaker,
      text: line.text,
      subtitleText: line.isCubiSpeaking ? getSpeechText(line) : line.text,
      spokenText: line.isCubiSpeaking ? getSpeechText(line) : "",
      audioUrl: line.audioUrl,
      audioStartMs: Number(line.audioStartMs || 0),
      audioEndMs: Number(line.audioEndMs || 0),
      startMs: cursor,
      endMs: cursor + durationMs,
      durationMs,
      visualState: "cubi-speaking",
      visualCue: line.visualCue,
      playbackMode: line.playbackMode || "audio-file",
      waitsForOperator: false
    };

    cursor += durationMs + INTER_LINE_PAUSE_MS;

    return segment;
  });

  return {
    totalDurationMs: Math.max(0, cursor - INTER_LINE_PAUSE_MS),
    pauseMs: INTER_LINE_PAUSE_MS,
    segments
  };
}

function normalizeStageConfig(rawConfig = {}) {
  return {
    mode: "single-video",
    singleVideo: {
      src: String(rawConfig.singleVideo?.src || "/media/cubi-master.mp4").trim(),
      idleStart: Number(rawConfig.singleVideo?.idleStart ?? 47),
      idleEnd: Number(rawConfig.singleVideo?.idleEnd ?? 61),
      speakingStart: Number(rawConfig.singleVideo?.speakingStart ?? 62),
      speakingEnd: Number(rawConfig.singleVideo?.speakingEnd ?? 78)
    }
  };
}

async function saveLatestShow(showData) {
  latestShow = showData;
  await fsp.writeFile(LAST_SHOW_FILE, JSON.stringify(showData, null, 2));
}

async function loadLatestShow() {
  try {
    const raw = await fsp.readFile(LAST_SHOW_FILE, "utf8");
    latestShow = JSON.parse(raw);
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.error("Failed to load last show:", error);
    }
  }
}

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    apiKeyConfigured: Boolean(GEMINI_API_KEY),
    googleCredentialsConfigured: Boolean(GOOGLE_APPLICATION_CREDENTIALS),
    sttRecognizerConfigured: Boolean(STT_RECOGNIZER),
    sttEndpoint: getSpeechEndpointHost(),
    sttLocation: STT_LOCATION,
    sttLanguageCode: STT_LANGUAGE_CODE,
    sttModel: STT_MODEL,
    geminiScriptTimeoutMs: GEMINI_SCRIPT_TIMEOUT_MS,
    geminiTtsTimeoutMs: GEMINI_TTS_TIMEOUT_MS,
    scriptProvider: "gemini",
    scriptModel: SCRIPT_MODEL,
    scriptTemperature: SCRIPT_TEMPERATURE,
    latestShowReady: Boolean(latestShow)
  });
});

app.get("/api/show/latest", (req, res) => {
  if (!latestShow) {
    return res.status(404).json({ success: false, error: "No show has been published yet." });
  }
  return res.json({ success: true, show: latestShow });
});

app.post("/api/generate-script", async (req, res) => {
  const topic = String(req.body?.topic || "").trim();
  if (!topic) {
    return res.status(400).json({ success: false, error: "請先輸入主題。" });
  }

  try {
    const script = await generateScript(topic);
    return res.json({ success: true, script });
  } catch (error) {
    console.error("generate-script failed:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

app.post("/api/generate-audio", async (req, res) => {
  const lines = Array.isArray(req.body?.lines) ? req.body.lines : [];
  if (lines.length === 0) {
    return res.status(400).json({ success: false, error: "找不到可合成的腳本內容。" });
  }

  try {
    let masterAudio;
    try {
      masterAudio = await synthesizeMasterAudio(lines);
    } catch (error) {
      const quotaError = parseQuotaError(error);
      if (quotaError) {
        return res.status(429).json({
          success: false,
          error: "Gemini TTS 免費額度已達上限，請稍後再試或切換付費方案。",
          retryAfterSeconds: quotaError.retryAfterSeconds
        });
      }
      throw error;
    }

    let cubiSegmentIndex = 0;
    const enrichedLines = lines.map((line) => {
      const segment = masterAudio.segments[cubiSegmentIndex] || {
        startMs: 0,
        endMs: 0
      };
      cubiSegmentIndex += 1;

      return {
        ...line,
        audioUrl: masterAudio.audioUrl,
        audioStartMs: segment.startMs,
        audioEndMs: segment.endMs,
        durationMs: Math.max(0, segment.endMs - segment.startMs),
        sampleRate: masterAudio.sampleRate,
        playbackMode: "master-audio",
        alignmentDebug: masterAudio.alignmentDebug?.matches?.[cubiSegmentIndex - 1] || null
      };
    });

    return res.json({
      success: true,
      lines: enrichedLines,
      alignmentDebug: masterAudio.alignmentDebug || null
    });
  } catch (error) {
    console.error("generate-audio failed:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

app.post("/api/build-show", async (req, res) => {
  const script = req.body?.script;
  const stageConfig = normalizeStageConfig(req.body?.stageConfig);
  if (!script || !Array.isArray(script.lines) || script.lines.length === 0) {
    return res.status(400).json({ success: false, error: "缺少完整腳本資料。" });
  }

  try {
    const show = {
      id: `show-${Date.now()}`,
      topic: script.topic || "",
      title: script.title || "未命名展演",
      openingNote: script.openingNote || "",
      createdAt: new Date().toISOString(),
      timeline: buildTimeline(script),
      productionNotes: {
        hostLinesAreLive: false,
        cubiVideoMode: stageConfig.mode
      },
      stageConfig,
      script
    };
    return res.json({ success: true, show });
  } catch (error) {
    console.error("build-show failed:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

io.on("connection", (socket) => {
  console.log("Socket connected:", socket.id);

  if (latestShow) {
    socket.emit("show_published", latestShow);
  }

  socket.on("publish_show", async (show) => {
    try {
      await saveLatestShow(show);
      io.emit("show_published", show);
    } catch (error) {
      console.error("publish_show failed:", error);
      socket.emit("show_error", { message: "無法發布展演內容。" });
    }
  });
});

async function start() {
  await ensureDirectories();
  await loadLatestShow();
  await loadAudioCache();

  server.listen(PORT, () => {
    console.log(`Syscom Cubi Show server running on http://localhost:${PORT}`);
    console.log(`Admin console: http://localhost:${PORT}/admin.html`);
    console.log(`Stage preview: http://localhost:${PORT}/`);
    if (!GEMINI_API_KEY) {
      console.log("Warning: GEMINI_API_KEY is not configured yet.");
    }
    if (!GOOGLE_APPLICATION_CREDENTIALS) {
      console.log("Warning: GOOGLE_APPLICATION_CREDENTIALS is not configured yet.");
    }
  });
}

start().catch((error) => {
  console.error("Failed to start server:", error);
  process.exit(1);
});
