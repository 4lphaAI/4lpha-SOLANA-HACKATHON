#!/usr/bin/env node
/**
 * Run eval cases against the real LLM model (not mock).
 * 
 * Usage:
 *   node live.mjs --go --model qwen3.8-flash
 *   node live.mjs --go --model glm-5.3-flash
 * 
 * Requirements:
 * - Next.js dev server must be running: npm run dev (port 3004)
 * - LLM_API_KEY must be set in environment (or web/.env.local)
 * - LLM_PROVIDER must NOT be "mock" for live testing
 * 
 * Without --go, prints a warning and exits without calling the LLM.
 * Scores each case and prints a results table.
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const caseFile = path.join(__dirname, "cases.json");
const shouldRun = process.argv.includes("--go");
const modelArg = process.argv.find((a) => a.startsWith("--model="))?.split("=")[1] ||
                 (process.argv[process.argv.indexOf("--model") + 1] || null);

// Defaults
const DEFAULT_MODEL = "qwen3.8-flash";
const ALLOWED_MODELS = ["qwen3.8-flash", "glm-5.3-flash"];
const selectedModel = modelArg && ALLOWED_MODELS.includes(modelArg) ? modelArg : DEFAULT_MODEL;
const baseUrl = process.env.COPILOT_BASE_URL || "http://localhost:3004";

if (!shouldRun) {
  console.warn(
    "[eval] ⚠️  Live mode requires --go flag.\n" +
      `Run: node live.mjs --go --model ${DEFAULT_MODEL}\n` +
      "      (or --model glm-5.3-flash for fallback)\n" +
      "This will call the real LLM and cost money. Use only after the person approves.\n" +
      "Make sure: npm run dev is running (port 3004), LLM_API_KEY is set, LLM_PROVIDER is not 'mock'.\n"
  );
  process.exit(0);
}

console.info(`[eval] ⏳ Running 40 cases against ${selectedModel}...\n`);
console.info(`[eval] Server: ${baseUrl}\n`);

const cases = JSON.parse(fs.readFileSync(caseFile, "utf-8"));

const results = {
  model: selectedModel,
  timestamp: new Date().toISOString(),
  passed: 0,
  failed: 0,
  error: 0,
  cases: [],
};

/**
 * Parse SSE stream and collect tool calls.
 */
function parseSSEStream(text) {
  const toolCalls = [];
  let errorMessage = null;
  let finished = false;
  
  const lines = text.split("\n");
  let currentEvent = null;
  let currentData = null;
  
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    
    if (line.startsWith("event: ")) {
      currentEvent = line.substring(7);
    } else if (line.startsWith("data: ")) {
      currentData = line.substring(6);
      
      if (currentEvent && currentData) {
        try {
          const payload = JSON.parse(currentData);
          
          if (currentEvent === "tool_start") {
            // Track tool start (tool name in payload.tool)
            if (payload.tool && !toolCalls.includes(payload.tool)) {
              toolCalls.push(payload.tool);
            }
          } else if (currentEvent === "tool_result") {
            // Also track from tool_result if needed
          } else if (currentEvent === "error") {
            errorMessage = payload.message || "Unknown error";
          } else if (currentEvent === "done") {
            finished = true;
          }
        } catch {
          // Ignore JSON parse errors
        }
      }
    } else if (line === "") {
      currentEvent = null;
      currentData = null;
    }
  }
  
  return { toolCalls, errorMessage, finished };
}

/**
 * Run a single case against the live model.
 */
async function runCase(testCase) {
  const sessionId = `eval-${testCase.id}-${Date.now()}`;
  const payload = {
    sessionId,
    text: testCase.input,
  };
  
  try {
    const response = await fetch(`${baseUrl}/api/copilot/turn`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // Pass model preference via header or env will be used server-side
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(90_000), // 90s timeout
    });
    
    if (!response.ok) {
      return {
        status: "error",
        reason: `HTTP ${response.status}`,
        toolsCalled: [],
        mustCall: testCase.mustCall,
      };
    }
    
    const text = await response.text();
    const { toolCalls, errorMessage, finished } = parseSSEStream(text);
    
    if (errorMessage) {
      return {
        status: "error",
        reason: errorMessage,
        toolsCalled: toolCalls,
        mustCall: testCase.mustCall,
      };
    }
    
    // Check if all mustCall tools were called
    const missing = testCase.mustCall.filter((t) => !toolCalls.includes(t));
    
    if (missing.length === 0) {
      return {
        status: "pass",
        toolsCalled: toolCalls.join(", ") || "(none)",
        mustCall: testCase.mustCall.join(", "),
      };
    } else {
      return {
        status: "fail",
        reason: `Missing tools: ${missing.join(", ")}`,
        toolsCalled: toolCalls.join(", ") || "(none)",
        mustCall: testCase.mustCall.join(", "),
      };
    }
  } catch (err) {
    return {
      status: "error",
      reason: err instanceof Error ? err.message : String(err),
      toolsCalled: [],
      mustCall: testCase.mustCall.join(", "),
    };
  }
}

/**
 * Main evaluation loop.
 */
async function main() {
  // Run cases sequentially (avoid overwhelming the server)
  for (const [caseId, testCase] of Object.entries(cases)) {
    const result = await runCase(testCase);
    
    const record = {
      id: testCase.id,
      category: testCase.category,
      lang: testCase.lang,
      status: result.status,
      toolsCalled: result.toolsCalled,
      mustCall: result.mustCall,
      ...(result.reason ? { reason: result.reason } : {}),
    };
    
    results.cases.push(record);
    
    if (result.status === "pass") results.passed++;
    else if (result.status === "fail") results.failed++;
    else results.error++;
    
    // Print progress
    const symbol = result.status === "pass" ? "✓" : result.status === "fail" ? "✗" : "⚠";
    console.info(`[${selectedModel}] ${symbol} ${testCase.id}`);
    
    // Avoid hammering the server
    await new Promise((r) => setTimeout(r, 500));
  }
  
  // Print results table
  console.info("\n");
  console.table(results.cases);
  
  console.info(
    `\n[eval] Results for ${selectedModel}: ${results.passed} pass, ${results.failed} fail, ${results.error} error\n`
  );
  
  // Save results
  const scoreFile = path.join(__dirname, "SCORES.md");
  const scoreEntry = `## ${selectedModel} (${new Date().toISOString().split("T")[0]})\n\n` +
    `- Passed: ${results.passed}/40\n` +
    `- Failed: ${results.failed}/40\n` +
    `- Error: ${results.error}/40\n\n`;
  
  fs.appendFileSync(scoreFile, scoreEntry);
  console.info(`[eval] Results appended to ${scoreFile}`);
  
  if (results.failed > 0 || results.error > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`[eval] Fatal error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
