/**
 * Which Gemini models can this deployment actually call?
 *
 * Model availability is per project, per region, and changes without notice.
 * Guessing an id is not harmless: a wrong MODEL_CHAT does not fail at startup,
 * it fails on the first thing an owner says. This asks Vertex directly, using
 * the same credentials and region the service uses.
 *
 *   node --env-file-if-exists=../.env scripts/models.mjs
 *   node --env-file-if-exists=../.env scripts/models.mjs gemini-3-pro other-id
 *
 * With no arguments it probes the models this service is configured to use
 * plus a spread of plausible newer ids. A 200 means callable; 404 means the id
 * does not exist here; 403 means the service account lacks
 * roles/aiplatform.user, which is a permissions problem, not a model problem.
 */
import { readFileSync } from "node:fs";
import { createSign } from "node:crypto";

const credentials = process.env["GOOGLE_APPLICATION_CREDENTIALS"];
if (!credentials) {
  console.error("GOOGLE_APPLICATION_CREDENTIALS is not set.");
  process.exit(1);
}

const project = process.env["GOOGLE_CLOUD_PROJECT"];
const location = process.env["GOOGLE_CLOUD_LOCATION"] ?? "global";
if (!project) {
  console.error("GOOGLE_CLOUD_PROJECT is not set.");
  process.exit(1);
}

let key;
try {
  key = JSON.parse(readFileSync(credentials, "utf8"));
} catch (error) {
  console.error(`Could not read ${credentials}: ${error.message}`);
  process.exit(1);
}

const now = Math.floor(Date.now() / 1000);
const encode = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const header = encode({ alg: "RS256", typ: "JWT" });
const claim = encode({
  iss: key.client_email,
  scope: "https://www.googleapis.com/auth/cloud-platform",
  aud: "https://oauth2.googleapis.com/token",
  iat: now,
  exp: now + 3600,
});
const signature = createSign("RSA-SHA256").update(`${header}.${claim}`).sign(key.private_key).toString("base64url");

const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion: `${header}.${claim}.${signature}`,
  }),
});
const token = await tokenResponse.json();
if (!token.access_token) {
  console.error(`Auth failed: ${JSON.stringify(token).slice(0, 300)}`);
  process.exit(1);
}

// The service's own three come first, so a misconfigured .env is obvious.
const configured = [
  process.env["MODEL_CHAT"] ?? "gemini-2.5-flash",
  process.env["MODEL_REASON"] ?? "gemini-2.5-pro",
  process.env["MODEL_IMAGE"] ?? "gemini-2.5-flash-image",
];
const speculative = [
  "gemini-3-pro-preview", "gemini-3-flash-preview", "gemini-3-pro", "gemini-3-flash",
  "gemini-3-pro-image-preview", "gemini-flash-latest", "gemini-pro-latest",
  "gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.5-flash-lite", "gemini-2.5-flash-image",
];
const argv = process.argv.slice(2);
const models = [...new Set(argv.length ? argv : [...configured, ...speculative])];

const host = location === "global"
  ? "aiplatform.googleapis.com"
  : `${location}-aiplatform.googleapis.com`;

console.log(`\nproject ${project}, location ${location}`);
console.log(`service account ${key.client_email}\n`);

const callable = [];
for (const model of models) {
  const isImage = /image/.test(model);
  const body = {
    contents: [{ role: "user", parts: [{ text: isImage ? "A single grey square." : "Reply with the word: ok" }] }],
    generationConfig: isImage
      ? { responseModalities: ["IMAGE"] }
      : { maxOutputTokens: 2000 },
  };

  let line;
  try {
    const response = await fetch(
      `https://${host}/v1/projects/${project}/locations/${location}/publishers/google/models/${model}:generateContent`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token.access_token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    const text = await response.text();
    if (response.ok) {
      callable.push(model);
      line = "callable";
    } else {
      let message = text.slice(0, 100).replace(/\s+/g, " ");
      try { message = JSON.parse(text).error?.message ?? message; } catch { /* keep the raw text */ }
      line = `${response.status} ${message.slice(0, 100)}`;
    }
  } catch (error) {
    line = `unreachable: ${error.message.slice(0, 80)}`;
  }
  const marker = configured.includes(model) ? "*" : " ";
  console.log(` ${marker} ${model.padEnd(30)} ${line}`);
}

console.log(`\n* = currently configured in .env`);
console.log(`${callable.length} of ${models.length} callable\n`);
