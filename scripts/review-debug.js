// Step-by-step diagnostics for one Loom (used by: node scripts/review.js <loom-url> --debug).
// Never posts to Slack. No retries, so the first real error is shown as-is.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GoogleGenAI, createUserContent, createPartFromUri } from "@google/genai";
import { getLoomVideoInfo, getLoomTranscript, PROMPT } from "../lib/review.js";

const MB = (n) => (n / 1024 / 1024).toFixed(2);
const secs = (t) => `${((Date.now() - t) / 1000).toFixed(1)}s`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class StepFailed extends Error {}

// Remember the last response from Google's API so errors can show the raw body.
let lastGoogle = null;
function watchGoogleFetch() {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const res = await realFetch(input, init);
    if (/googleapis\.com/.test(url)) {
      lastGoogle = {
        method: init.method || input.method || "GET",
        url: url.replace(/([?&]key=)[^&]+/, "$1<hidden>"),
        status: res.status,
        res: res.clone(),
      };
    }
    return res;
  };
}

async function printError(err) {
  console.log(`   error: ${err?.name || "Error"}: ${err?.message || err}`);
  if (err?.status) console.log(`   status: ${err.status}`);
  if (err?.cause) console.log(`   cause: ${err.cause?.code || ""} ${err.cause?.message || err.cause}`);
  if (lastGoogle) {
    let body = "";
    try {
      body = await lastGoogle.res.text();
    } catch (e) {
      body = `(could not read body: ${e.message})`;
    }
    console.log(`   last Google response: ${lastGoogle.method} ${lastGoogle.url}`);
    console.log(`   status code: ${lastGoogle.status}`);
    console.log(`   body (first 1000 chars):\n${body.slice(0, 1000) || "(empty)"}`);
  }
}

export async function runDebug(id) {
  watchGoogleFetch();
  const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
  const thinkingLevel = process.env.GEMINI_THINKING || "high";
  const total = Date.now();
  let current = "";
  const step = (name) => {
    current = name;
    console.log(`\n▶ ${name}`);
    return Date.now();
  };

  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const tmp = path.join(os.tmpdir(), `${id}-debug.mp4`);
  let uploaded = null;

  console.log(`DEBUG · Loom ${id} · model ${model} · thinking ${thinkingLevel} (no Slack, no retries)`);

  try {
    // 1. Loom video URL
    let t = step("1. Loom video URL");
    const info = await getLoomVideoInfo(id);
    console.log(`   found: ${info ? `yes (${info.kind})` : "no"} · ${secs(t)}`);
    if (!info) throw new StepFailed("no video URL from Loom (is the video public?)");
    try {
      const head = await fetch(info.url, { method: "HEAD" });
      const len = Number(head.headers.get("content-length"));
      console.log(`   HEAD: ${head.status} · size: ${len ? `${MB(len)} MB` : "unknown (no content-length)"}`);
    } catch (e) {
      console.log(`   HEAD failed: ${e.message} (continuing)`);
    }

    // 2. Transcript
    t = step("2. Transcript");
    const transcript = await getLoomTranscript(id);
    if (transcript) {
      console.log(`   found: yes · ${transcript.split("\n").length} lines · ${transcript.length} chars · ${secs(t)}`);
    } else {
      console.log(`   found: no · ${secs(t)} (continuing; the review can run on video alone)`);
    }

    // 3. Download
    t = step("3. Download video");
    const vr = await fetch(info.url);
    console.log(`   status: ${vr.status}`);
    if (!vr.ok) throw new StepFailed(`download returned ${vr.status}`);
    const buf = Buffer.from(await vr.arrayBuffer());
    fs.writeFileSync(tmp, buf);
    console.log(`   wrote ${buf.length} bytes (${MB(buf.length)} MB) · ${secs(t)}`);

    // 4. Gemini upload + processing
    t = step("4. Gemini upload");
    try {
      uploaded = await ai.files.upload({ file: tmp, config: { mimeType: "video/mp4" } });
    } catch (err) {
      await printError(err);
      throw new StepFailed("upload error");
    }
    console.log(`   uploaded: ${uploaded.name} · state ${uploaded.state} · ${secs(t)}`);
    const pollStart = Date.now();
    for (let i = 1; i <= 60 && uploaded.state === "PROCESSING"; i++) {
      await sleep(3000);
      try {
        uploaded = await ai.files.get({ name: uploaded.name });
      } catch (err) {
        await printError(err);
        throw new StepFailed(`status poll ${i} error`);
      }
      console.log(`   poll ${i}: ${uploaded.state} · ${secs(pollStart)}`);
    }
    console.log(`   final state: ${uploaded.state} · total ${secs(t)}`);
    if (uploaded.state !== "ACTIVE") {
      if (uploaded.error) console.log(`   file error: ${JSON.stringify(uploaded.error)}`);
      throw new StepFailed(`file state ${uploaded.state}`);
    }

    // 5. generateContent
    t = step("5. generateContent");
    let result;
    try {
      result = await ai.models.generateContent({
        model,
        contents: createUserContent([
          createPartFromUri(uploaded.uri, uploaded.mimeType),
          transcript ? `${PROMPT}\n\nTRANSCRIPT:\n${transcript}` : PROMPT,
        ]),
        config: { thinkingConfig: { thinkingLevel } },
      });
    } catch (err) {
      await printError(err);
      throw new StepFailed("generateContent error");
    }
    const u = result.usageMetadata || {};
    console.log(`   took ${secs(t)}`);
    console.log(
      `   tokens: input ${u.promptTokenCount ?? "?"} · output ${u.candidatesTokenCount ?? "?"} · thinking ${u.thoughtsTokenCount ?? 0} · total ${u.totalTokenCount ?? "?"}`
    );
    console.log(`   finish reason: ${result.candidates?.[0]?.finishReason ?? "?"}`);
    console.log(`\n--- Gemini output ---\n${(result.text || "(empty)").trim()}\n---------------------`);
    console.log(`\n✅ All steps passed · ${secs(total)}`);
  } catch (err) {
    if (!(err instanceof StepFailed)) await printError(err);
    else console.log(`   reason: ${err.message}`);
    console.log(`\nFAILED AT: ${current} · ${secs(total)}`);
    process.exitCode = 1;
  } finally {
    fs.rmSync(tmp, { force: true });
    if (uploaded?.name) await ai.files.delete({ name: uploaded.name }).catch(() => {});
  }
}
