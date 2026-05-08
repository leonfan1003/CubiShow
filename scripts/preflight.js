"use strict";

const fs = require("fs");
const path = require("path");

const projectRoot = path.resolve(__dirname, "..");

function status(label, ok, detail) {
  const mark = ok ? "[OK]" : "[MISSING]";
  console.log(`${mark} ${label}${detail ? `: ${detail}` : ""}`);
}

function readJsonIfExists(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch (error) {
    return null;
  }
}

function normalizeRecognizer(value, location, projectId) {
  if (!value) return "";
  if (value.startsWith("projects/")) return value;
  if (!projectId) return value;
  return `projects/${projectId}/locations/${location}/recognizers/${value}`;
}

function main() {
  const nodeMajor = Number(process.versions.node.split(".")[0] || 0);
  const geminiApiKey = process.env.GEMINI_API_KEY || "";
  const credentialsPath = process.env.GOOGLE_APPLICATION_CREDENTIALS || "";
  const sttLocation = process.env.STT_LOCATION || "asia-northeast1";
  const sttRecognizer = process.env.STT_RECOGNIZER || "";
  const sttEndpoint = process.env.STT_ENDPOINT || "";
  const geminiScriptTimeout = process.env.GEMINI_SCRIPT_TIMEOUT_MS || "40000";
  const geminiTtsTimeout = process.env.GEMINI_TTS_TIMEOUT_MS || "70000";

  console.log("SyscomCubiShow_v2 preflight");
  console.log(`Project root: ${projectRoot}`);
  console.log("");

  status("Node.js >= 20", nodeMajor >= 20, process.versions.node);

  const hasGeminiKey = Boolean(geminiApiKey);
  status("GEMINI_API_KEY", hasGeminiKey, hasGeminiKey ? "configured" : "not set");

  const hasCredentialsPath = Boolean(credentialsPath);
  const credentialsExists = hasCredentialsPath && fs.existsSync(credentialsPath);
  status(
    "GOOGLE_APPLICATION_CREDENTIALS",
    credentialsExists,
    credentialsExists ? credentialsPath : (hasCredentialsPath ? "file not found" : "not set")
  );

  const credentialsJson = credentialsExists ? readJsonIfExists(credentialsPath) : null;
  const projectId = credentialsJson?.project_id || "";
  const clientEmail = credentialsJson?.client_email || "";

  if (credentialsExists) {
    status("service account JSON", Boolean(projectId && clientEmail), projectId || "invalid JSON");
    if (clientEmail) {
      console.log(`      client_email: ${clientEmail}`);
    }
  }

  const hasRecognizer = Boolean(sttRecognizer);
  status("STT_RECOGNIZER", hasRecognizer, hasRecognizer ? sttRecognizer : "not set");
  status("STT_LOCATION", Boolean(sttLocation), sttLocation);

  if (hasRecognizer) {
    console.log(`      resolved recognizer: ${normalizeRecognizer(sttRecognizer, sttLocation, projectId)}`);
  }

  status("STT_ENDPOINT", true, sttEndpoint || `${sttLocation}-speech.googleapis.com`);
  status("GEMINI_SCRIPT_TIMEOUT_MS", true, geminiScriptTimeout);
  status("GEMINI_TTS_TIMEOUT_MS", true, geminiTtsTimeout);

  const isReady =
    nodeMajor >= 20 &&
    hasGeminiKey &&
    credentialsExists &&
    Boolean(projectId) &&
    hasRecognizer;

  console.log("");
  if (isReady) {
    console.log("Ready: server can start with Gemini + Google STT configuration.");
    process.exitCode = 0;
    return;
  }

  console.log("Not ready yet. Before running npm start, check:");
  if (!hasGeminiKey) {
    console.log("  - export GEMINI_API_KEY=\"...\"");
  }
  if (!hasCredentialsPath || !credentialsExists) {
    console.log("  - export GOOGLE_APPLICATION_CREDENTIALS=\"/absolute/path/to/service-account.json\"");
  }
  if (!hasRecognizer) {
    console.log("  - export STT_RECOGNIZER=\"projects/<project-number>/locations/<location>/recognizers/<id>\"");
  }
  console.log(`  - export STT_LOCATION=\"${sttLocation}\"`);
  process.exitCode = 1;
}

main();
