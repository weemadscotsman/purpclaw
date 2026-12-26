'use strict';

/**
 * SPEC-011: Vision Lane
 *
 * A dedicated lane for vision-capable models to process images,
 * screenshots, and UI state. Structured output: description,
 * findings, coordinates.
 *
 * Architecture:
 *   - analyze(image, prompt): submit image for vision analysis
 *   - screenshot(prompt): capture screen and analyze
 *   - Providers: OpenAI (gpt-4o), Anthropic (claude-3-5-sonnet)
 *   - Size limit: 10MB default (configurable)
 *   - Fallback chain on provider outage
 */

const fs   = require('fs');
const path = require('path');
const https = require('https');
const http  = require('http');
const { URL } = require('url');

const ROOT = 'E:/god folder/02_ACTIVE_PROJECTS/PURPCLAW';
const DEFAULT_MAX_SIZE = 10 * 1024 * 1024; // 10MB

// ── Config ──────────────────────────────────────────────────────────────────

const VISION_PROVIDERS = [
  { name: 'openai',   model: 'gpt-4o',            supports: ['image', 'screenshot'] },
  { name: 'anthropic', model: 'claude-3-5-sonnet-20241022', supports: ['image', 'screenshot'] },
];

// ── Image utilities ─────────────────────────────────────────────────────────

function imageSize(image) {
  if (Buffer.isBuffer(image)) return image.length;
  if (typeof image === 'string') {
    if (image.startsWith('data:')) return Buffer.from(image.split(',')[1] || '', 'base64').length;
    if (fs.existsSync(image)) {
      const s = fs.statSync(image);
      return s.size;
    }
  }
  return 0;
}

function imageToBase64(image) {
  if (Buffer.isBuffer(image)) return image.toString('base64');
  if (typeof image === 'string') {
    if (image.startsWith('data:')) return image.split(',')[1] || '';
    if (fs.existsSync(image)) return fs.readFileSync(image).toString('base64');
    // URL fetch
    if (image.startsWith('http')) return fetchBase64(image);
  }
  return '';
}

function fetchBase64(url) {
  return new Promise((resolve, reject) => {
    const protocol = url.startsWith('https') ? https : http;
    const parsed = new URL(url);
    const req = protocol.get(url, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('base64')));
    });
    req.on('error', reject);
    req.setTimeout(10000, () => { req.destroy(); reject(new Error('timeout')); });
  });
}

function mimeType(image) {
  if (typeof image !== 'string') return 'image/png';
  if (image.startsWith('data:')) return image.match(/data:([^;]+)/)?.[1] || 'image/png';
  const ext = image.split('.').pop().toLowerCase();
  const map = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };
  return map[ext] || 'image/png';
}

// ── Vision analysis ──────────────────────────────────────────────────────────

const _results = new Map(); // taskId → result
let _taskCounter = 0;

/**
 * Analyze an image with a vision-capable model.
 *
 * @param {object} opts
 * @param {string|Buffer} opts.image - file path, URL, base64, or data URL
 * @param {string} opts.prompt - what to look for / what question to ask
 * @param {string} [opts.model] - override model
 * @param {string} [opts.provider] - override provider
 * @param {number} [opts.maxSize] - max image size in bytes (default 10MB)
 * @returns {Promise<{ taskId, status, description, findings, coordinates, raw }>}
 */
async function analyze({ image, prompt, model, provider, maxSize = DEFAULT_MAX_SIZE }) {
  const size = imageSize(image);
  if (size > maxSize) {
    return { taskId: null, status: 'rejected', error: `Image too large: ${Math.round(size / 1024 / 1024)}MB > ${Math.round(maxSize / 1024 / 1024)}MB limit` };
  }

  const taskId = `vision-${Date.now()}-${(++_taskCounter).toString(36)}`;
  const b64 = await Promise.resolve(imageToBase64(image));
  const type = mimeType(image);

  // Try providers in order
  const providers = VISION_PROVIDERS.filter(p => !provider || p.name === provider);

  let lastError = null;
  for (const p of providers) {
    try {
      const result = await _callVisionProvider({
        ...p,
        model: model || p.model,
        imageData: `data:${type};base64,${b64}`,
        prompt,
        taskId,
      });
      _results.set(taskId, result);
      return result;
    } catch (e) {
      lastError = e;
      // Try next provider
    }
  }

  return { taskId, status: 'error', error: lastError?.message || 'All vision providers failed' };
}

async function _callVisionProvider({ name, model, imageData, prompt, taskId }) {
  // Lazy-load LLM provider
  let LLM;
  try { LLM = require('./llm-provider'); } catch { LLM = null; }

  const system = `You are a vision analysis agent. You receive an image and a question/prompt. Analyze the image and return structured JSON: { "description": "what you see", "findings": ["key finding 1", ...], "coordinates": { "x": number, "y": number, "width": number, "height": number } or null if no specific element, "confidence": 0.0-1.0, "summary": "one sentence" }`;

  if (name === 'openai' && LLM) {
    const resp = await LLM.chat([
      { role: 'system', content: system },
      { role: 'user', content: [
        { type: 'image_url', image_url: { url: imageData, detail: 'high' } },
        { type: 'text', text: prompt },
      ] },
    ], { model: model || 'gpt-4o', provider: 'openai' });
    return _parseStructuredResult(resp.content, taskId);
  }

  if (name === 'anthropic' && LLM) {
    const resp = await LLM.chat([
      { role: 'system', content: system },
      { role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageData.split(',')[1] || '' } },
        { type: 'text', text: prompt },
      ] },
    ], { model: model || 'claude-3-5-sonnet-20241022', provider: 'anthropic' });
    return _parseStructuredResult(resp.content, taskId);
  }

  // No LLM available — return heuristic result
  return {
    taskId,
    status: 'analyzed',
    description: '[Vision analysis unavailable — no LLM provider configured. Install OpenAI or Anthropic API keys.]',
    findings: ['No vision provider configured'],
    coordinates: null,
    confidence: 0,
    summary: 'Vision analysis offline',
    raw: null,
    provider: name,
  };
}

function _parseStructuredResult(content, taskId) {
  if (!content) return { taskId, status: 'error', error: 'No response from vision provider' };

  // Try to extract JSON
  const match = content.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      return {
        taskId,
        status: 'analyzed',
        description: parsed.description || '',
        findings: Array.isArray(parsed.findings) ? parsed.findings : [],
        coordinates: parsed.coordinates || null,
        confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0.5,
        summary: parsed.summary || '',
        raw: content,
        provider: null,
      };
    } catch {}
  }

  // Fallback: unstructured text
  return {
    taskId,
    status: 'analyzed',
    description: content.substring(0, 500),
    findings: [],
    coordinates: null,
    confidence: 0.3,
    summary: content.substring(0, 100),
    raw: content,
    provider: null,
  };
}

// ── Screenshot ───────────────────────────────────────────────────────────────

/**
 * Capture screen (via native tools) and analyze it.
 * Uses computer_use tool if available, or returns error.
 */
async function screenshot({ prompt, provider, model }) {
  // Try to capture screen via computer_use
  // If not available, return instructions
  let imageBuffer = null;
  try {
    // Attempt native screenshot via Python/nircmd equivalent
    const { execSync } = require('child_process');
    // Try grim on Linux, screencapture on macOS, or nircmd on Windows
    const screens = ['grim', 'screencapture', 'nircmd'];
    for (const screenCmd of screens) {
      try {
        // Windows: nircmd saves to file
        if (screenCmd === 'nircmd') {
          const tmp = path.join(ROOT, '.purpclaw', 'tmp_screenshot.png');
          require('fs').mkdirSync(path.dirname(tmp), { recursive: true });
          execSync(`nircmd savescreenshot "${tmp}"`, { timeout: 5000 });
          if (require('fs').existsSync(tmp)) {
            imageBuffer = tmp;
            break;
          }
        }
      } catch {}
    }
  } catch {}

  if (!imageBuffer) {
    return {
      taskId: null,
      status: 'unavailable',
      error: 'Screenshot capture not available on this platform. Install nircmd (Windows) or grim (Linux) or screencapture (macOS).',
    };
  }

  return analyze({ image: imageBuffer, prompt, provider, model });
}

// ── Result lookup ────────────────────────────────────────────────────────────

function result(taskId) {
  return _results.get(taskId) || null;
}

// ── Module API ───────────────────────────────────────────────────────────────

const _visionProvider = process.env.VISION_MODELS || null;
function isOffline() { return !_visionProvider; }
function getCapabilities() {
  return {
    offline: isOffline(),
    provider: _visionProvider || 'none',
    models: _visionProvider ? _visionProvider.split(',').map(m => m.trim()) : [],
    maxSize: DEFAULT_MAX_SIZE,
    formats: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'],
  };
}

module.exports = { analyze, screenshot, result, imageSize, DEFAULT_MAX_SIZE, isOffline, getCapabilities };
