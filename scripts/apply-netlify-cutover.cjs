#!/usr/bin/env node
/**
 * scripts/apply-netlify-cutover.cjs — Safe Staged Cutover & Rollback Tool for Priority 3
 *
 * Usage:
 *   node scripts/apply-netlify-cutover.cjs --backend-url https://billnaw-pos-api-323985422709.asia-southeast1.run.app [--pages-url https://billnawpos.pages.dev] [--dry-run]
 *   node scripts/apply-netlify-cutover.cjs --backend-url https://billnaw-pos-api-323985422709.asia-southeast1.run.app [--pages-url https://billnawpos.pages.dev] --apply
 *   node scripts/apply-netlify-cutover.cjs --rollback
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TEMPLATE_PATH = path.join(ROOT, 'deploy', 'netlify.cutover.toml');
const LIVE_TOML_PATH = path.join(ROOT, 'netlify.toml');
const LIVE_REDIRECTS_PATH = path.join(ROOT, '_redirects');
const ROLLBACK_TOML_PATH = path.join(ROOT, 'deploy', 'netlify.rollback.toml');
const ROLLBACK_REDIRECTS_PATH = path.join(ROOT, 'deploy', 'redirects.rollback');

const DEFAULT_PAGES_URL = 'https://billnawpos.pages.dev';
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

function validateHttpsOrigin(rawUrl, label) {
  const clean = String(rawUrl || '').trim();
  if (!clean) {
    throw new Error(`${label} is required (e.g. https://billnaw-pos-api-xxxx-as.a.run.app).`);
  }
  if (clean.endsWith('/')) {
    throw new Error(`${label} must not have a trailing slash.`);
  }
  let parsed;
  try {
    parsed = new URL(clean);
  } catch (_) {
    throw new Error(`${label} is not a valid URL.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`${label} must use https://.`);
  }
  if (parsed.username || parsed.password || parsed.port) {
    throw new Error(`${label} must not include credentials or custom ports.`);
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error(`${label} must be a bare origin with no path, query, or fragment.`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.') || IPV4_RE.test(host) || host.includes(':')) {
    throw new Error(`${label} host "${host}" is not allowed.`);
  }
  if (!host.includes('.')) {
    throw new Error(`${label} must be a fully-qualified domain name.`);
  }
  return host;
}

function renderCutoverToml({ backendUrl, pagesUrl = DEFAULT_PAGES_URL, templatePath = TEMPLATE_PATH }) {
  const backendHost = validateHttpsOrigin(backendUrl, '--backend-url');
  const pagesHost = validateHttpsOrigin(pagesUrl, '--pages-url');

  const tpl = fs.readFileSync(templatePath, 'utf8');
  const rendered = tpl
    .replace(/BILLNAW_CLOUDRUN_ORIGIN_PLACEHOLDER/g, backendHost)
    .replace(/BILLNAW_PAGES_ORIGIN_PLACEHOLDER/g, pagesHost);

  if (rendered.includes('BILLNAW_CLOUDRUN_ORIGIN_PLACEHOLDER') || rendered.includes('BILLNAW_PAGES_ORIGIN_PLACEHOLDER')) {
    throw new Error('Unresolved placeholder remaining in rendered cutover config.');
  }

  // Verify strict ordering & flags: /api/* -> 200 (force=true) above /sw.js, /service-worker.js, /version.json -> 200 above /* -> 301 (force=true)
  const apiIdx = rendered.indexOf('from = "/api/*"');
  const swIdx = rendered.indexOf('from = "/sw.js"');
  const swFullIdx = rendered.indexOf('from = "/service-worker.js"');
  const verIdx = rendered.indexOf('from = "/version.json"');
  const catchAllIdx = rendered.indexOf('from = "/*"');
  if (apiIdx < 0 || swIdx < 0 || swFullIdx < 0 || verIdx < 0 || catchAllIdx < 0) {
    throw new Error('Rendered cutover config is missing required redirect blocks (/api/*, /sw.js, /service-worker.js, /version.json, /*).');
  }
  if (!(apiIdx < swIdx && swIdx < swFullIdx && swFullIdx < verIdx && verIdx < catchAllIdx)) {
    throw new Error('Invalid redirect ordering: /api/* and SW/version guards MUST precede /* -> 301.');
  }
  const apiBlock = rendered.slice(apiIdx, swIdx);
  const catchAllBlock = rendered.slice(catchAllIdx, rendered.indexOf('# Security', catchAllIdx));
  if (!apiBlock.includes('status = 200') || !apiBlock.includes('force = true')) {
    throw new Error('/api/* cutover block must enforce status = 200 and force = true.');
  }
  if (!catchAllBlock.includes('status = 301') || !catchAllBlock.includes('force = true')) {
    throw new Error('/* cutover block must enforce status = 301 and force = true.');
  }

  return { rendered, backendHost, pagesHost };
}

function applyCutover({ backendUrl, pagesUrl = DEFAULT_PAGES_URL, apply = false }) {
  const { rendered, backendHost, pagesHost } = renderCutoverToml({ backendUrl, pagesUrl });

  if (!apply) {
    console.log('=== DRY RUN: Netlify Cutover Preview (no files modified) ===');
    console.log(`  Cloud Run API Proxy : /api/* -> https://${backendHost}/api/:splat (200, force=true)`);
    console.log(`  SW / Version Guard  : /sw.js, /service-worker.js, /version.json -> 200 (force=true)`);
    console.log(`  PWA 301 Redirect    : /* -> https://${pagesHost}/:splat (301, force=true)`);
    console.log(`  Shadow _redirects   : Would back up & remove root _redirects`);
    console.log('Pass --apply to write netlify.toml and create rollback backups under deploy/.');
    return { applied: false, backendHost, pagesHost, rendered };
  }

  if (!fs.existsSync(ROLLBACK_TOML_PATH) && fs.existsSync(LIVE_TOML_PATH)) {
    fs.copyFileSync(LIVE_TOML_PATH, ROLLBACK_TOML_PATH);
  }
  if (!fs.existsSync(ROLLBACK_REDIRECTS_PATH) && fs.existsSync(LIVE_REDIRECTS_PATH)) {
    fs.copyFileSync(LIVE_REDIRECTS_PATH, ROLLBACK_REDIRECTS_PATH);
  }

  fs.writeFileSync(LIVE_TOML_PATH, rendered, 'utf8');
  if (fs.existsSync(LIVE_REDIRECTS_PATH)) {
    fs.unlinkSync(LIVE_REDIRECTS_PATH);
  }

  console.log('✅ Applied Priority 3 Netlify cutover cleanly.');
  console.log(`   Backup saved: ${path.relative(ROOT, ROLLBACK_TOML_PATH)}`);
  console.log(`   /api/* -> https://${backendHost}/api/:splat (200, force=true)`);
  console.log(`   /*     -> https://${pagesHost}/:splat (301, force=true)`);
  return { applied: true, backendHost, pagesHost };
}

function rollbackCutover() {
  if (!fs.existsSync(ROLLBACK_TOML_PATH)) {
    throw new Error(`Rollback backup not found at ${path.relative(ROOT, ROLLBACK_TOML_PATH)}`);
  }
  fs.copyFileSync(ROLLBACK_TOML_PATH, LIVE_TOML_PATH);
  if (fs.existsSync(ROLLBACK_REDIRECTS_PATH)) {
    fs.copyFileSync(ROLLBACK_REDIRECTS_PATH, LIVE_REDIRECTS_PATH);
  }
  const restored = fs.readFileSync(LIVE_TOML_PATH, 'utf8');
  if (!restored.includes('/.netlify/functions/api')) {
    throw new Error('Rollback verification failed: /.netlify/functions/api not found in restored netlify.toml');
  }
  console.log('✅ Rolled back netlify.toml (and root _redirects) to pre-cutover Netlify Functions config.');
  return { rolledBack: true };
}

function parseArgs(argv) {
  const opts = { apply: false, rollback: false, backendUrl: '', pagesUrl: DEFAULT_PAGES_URL };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--dry-run') opts.apply = false;
    else if (arg === '--rollback') opts.rollback = true;
    else if (arg === '--backend-url' && argv[i + 1]) opts.backendUrl = argv[++i];
    else if (arg === '--pages-url' && argv[i + 1]) opts.pagesUrl = argv[++i];
  }
  return opts;
}

if (require.main === module) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.rollback) {
      rollbackCutover();
    } else {
      applyCutover(opts);
    }
  } catch (err) {
    console.error('❌ [apply-netlify-cutover] Failed:', err.message || err);
    process.exit(1);
  }
}

module.exports = { validateHttpsOrigin, renderCutoverToml, applyCutover, rollbackCutover };
