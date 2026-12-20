#!/usr/bin/env node
/**
 * scripts/build-pages.cjs — Cloudflare Pages Client-Only Build Pipeline (`npm run build:pages`)
 *
 * 1. Bundles modular CSS (scripts/bundle-css.cjs) and syncs single-source version (scripts/sync-version.cjs).
 * 2. Builds a strictly allowlisted `dist/` client shell with ZERO backend/secret/test/doc files.
 * 3. Emits Cloudflare Pages `dist/_headers` (full security & cache parity with netlify.toml)
 *    and `dist/_routes.json` (scoping Pages Functions execution strictly to `/api/*`).
 * 4. Runs a post-build integrity + security gate asserting every SW precached shell asset exists
 *    and zero forbidden paths or secret markers exist anywhere inside `dist/`.
 */

const fs = require('fs');
const path = require('path');
const { bundleStylesheets } = require('./bundle-css.cjs');
const { syncAppVersion } = require('./sync-version.cjs');

const ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT, 'dist');

const REQUIRED_ROOT_FILES = [
  'index.html',
  'style.css',
  'app.js',
  'manifest.json',
  'version.json',
  'service-worker.js',
  'sw.js'
];

const OPTIONAL_ROOT_FILES = [
  'icon-192.png',
  'icon-512.png',
  'apple-touch-icon.png',
  'favicon.ico'
];

const REQUIRED_CLIENT_DIRS = ['js', 'src'];
const OPTIONAL_CLIENT_DIRS = ['assets'];

const FORBIDDEN_TOP_SEGMENTS = new Set([
  'server',
  'server.js',
  'netlify',
  'netlify.toml',
  'functions',
  'deploy',
  'database',
  'data',
  'uploads',
  'scratch',
  'scripts',
  'docs',
  'design-system',
  'node_modules',
  'css',
  'public',
  'android',
  'ios',
  '.git',
  '.github',
  '.agents',
  '.vscode',
  '.idea',
  'package.json',
  'package-lock.json',
  'capacitor.config.json',
  'firebase.json',
  'firebase-applet-config.json',
  'firebase-blueprint.json',
  'firestore.rules',
  'firestore.indexes.json',
  'storage.rules',
  'metadata.json',
  'theme.palette.suggested.json',
  'Dockerfile',
  '.dockerignore',
  'wrangler.toml',
  '_redirects'
]);

const FORBIDDEN_EXTENSIONS = new Set(['.cjs', '.md', '.toml', '.rules', '.log', '.env']);

const CLOUDFLARE_HEADERS = `# Cloudflare Pages Security & Caching Headers (Parity with netlify.toml + HSTS)
/*
  X-Frame-Options: DENY
  X-XSS-Protection: 1; mode=block
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  Cross-Origin-Opener-Policy: same-origin-allow-popups

/
  Cache-Control: no-cache, must-revalidate

/index.html
  Cache-Control: no-cache, must-revalidate

/sw.js
  Cache-Control: no-cache, no-store, must-revalidate

/service-worker.js
  Cache-Control: no-cache, no-store, must-revalidate

/version.json
  Cache-Control: no-cache, no-store, must-revalidate

/src/*
  Cache-Control: no-cache, must-revalidate

/js/*
  Cache-Control: public, max-age=86400, stale-while-revalidate=604800

/style.css
  Cache-Control: public, max-age=86400, stale-while-revalidate=604800

/app.js
  Cache-Control: public, max-age=86400, stale-while-revalidate=604800

/manifest.json
  Cache-Control: public, max-age=3600, stale-while-revalidate=86400

/assets/*
  Cache-Control: public, max-age=31536000, immutable

/api/*
  Cache-Control: no-store
`;

const CLOUDFLARE_ROUTES = {
  version: 1,
  include: ['/api/*'],
  exclude: []
};

function copyDirectoryAllowlisted(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  let count = 0;
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      count += copyDirectoryAllowlisted(srcPath, destPath);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (FORBIDDEN_EXTENSIONS.has(ext)) {
        throw new Error(`[build-pages] Forbidden file extension inside client directory: ${path.relative(ROOT, srcPath)}`);
      }
      fs.copyFileSync(srcPath, destPath);
      count++;
    }
  }
  return count;
}

function collectDistFiles(dir, baseDir = dir, list = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(baseDir, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      collectDistFiles(full, baseDir, list);
    } else if (entry.isFile()) {
      list.push({ rel, full, size: fs.statSync(full).size });
    }
  }
  return list;
}

function verifyServiceWorkerAssetsExistInDist(distDir) {
  const swPath = path.join(distDir, 'service-worker.js');
  const swSrc = fs.readFileSync(swPath, 'utf8');
  const arraysToCheck = ['CRITICAL_BOOT_ASSETS', 'STATIC_SHELL_ASSETS'];
  const checkedSet = new Set();
  const missing = [];
  for (const arrName of arraysToCheck) {
    const match = swSrc.match(new RegExp(`const\\s+${arrName}\\s*=\\s*\\[([\\s\\S]*?)\\];`));
    if (!match) {
      if (arrName === 'STATIC_SHELL_ASSETS') {
        throw new Error(`[build-pages] Could not locate ${arrName} in service-worker.js`);
      }
      continue;
    }
    const assetRefs = Array.from(match[1].matchAll(/['"`](\.[^'"`]+)['"`]/g)).map(m => m[1]);
    for (const ref of assetRefs) {
      const cleanRel = ref.replace(/^\.\//, '').split('?')[0].split('#')[0];
      if (!cleanRel || cleanRel === '/') continue;
      checkedSet.add(cleanRel);
      const target = path.join(distDir, cleanRel);
      if (!fs.existsSync(target)) {
        missing.push(cleanRel);
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(`[build-pages] Missing SW precached assets in dist/: ${missing.join(', ')}`);
  }
  return checkedSet.size;
}

const TEXT_SCAN_EXTENSIONS = new Set(['.html', '.js', '.css', '.json', '']);
const FORBIDDEN_SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bORIGIN_PROXY_SECRET\s*[:=]\s*['"][^'"]{8,}/,
  /\bJWT_SECRET\s*[:=]\s*['"][^'"]{8,}/,
  /\bADMIN_SECRET\s*[:=]\s*['"][^'"]{8,}/,
  /\bRESEND_API_KEY\s*[:=]\s*['"][^'"]{8,}/,
  /\bSMTP_PASS\s*[:=]\s*['"][^'"]{8,}/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/
];

function verifyDistSecurity(distDir) {
  const files = collectDistFiles(distDir);
  let totalBytes = 0;
  for (const file of files) {
    totalBytes += file.size;
    const topSegment = file.rel.split('/')[0];
    const baseName = path.basename(file.rel);
    const ext = path.extname(baseName).toLowerCase();

    if (FORBIDDEN_TOP_SEGMENTS.has(topSegment) || FORBIDDEN_TOP_SEGMENTS.has(baseName)) {
      throw new Error(`[build-pages] SECURITY GATE FAILED — forbidden file in dist/: ${file.rel}`);
    }
    if (baseName.startsWith('.env') || baseName.toLowerCase().includes('auth_store')) {
      throw new Error(`[build-pages] SECURITY GATE FAILED — sensitive file in dist/: ${file.rel}`);
    }
    if (FORBIDDEN_EXTENSIONS.has(ext)) {
      throw new Error(`[build-pages] SECURITY GATE FAILED — forbidden extension in dist/: ${file.rel}`);
    }
    if (TEXT_SCAN_EXTENSIONS.has(ext) && file.size <= 2 * 1024 * 1024) {
      const content = fs.readFileSync(file.full, 'utf8');
      for (const pat of FORBIDDEN_SECRET_PATTERNS) {
        if (pat.test(content)) {
          throw new Error(`[build-pages] SECURITY GATE FAILED — secret marker (${pat}) detected in dist/${file.rel}`);
        }
      }
    }
  }
  return { fileCount: files.length, totalBytes };
}

function buildPages(options = {}) {
  const quiet = Boolean(options.quiet);
  const skipPreBuild = Boolean(options.skipPreBuild);

  if (!skipPreBuild) {
    bundleStylesheets();
    syncAppVersion({ quiet });
  }

  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });

  for (const file of REQUIRED_ROOT_FILES) {
    const src = path.join(ROOT, file);
    if (!fs.existsSync(src)) {
      throw new Error(`[build-pages] Missing required root client file: ${file}`);
    }
    fs.copyFileSync(src, path.join(DIST_DIR, file));
  }

  for (const file of OPTIONAL_ROOT_FILES) {
    const src = path.join(ROOT, file);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(DIST_DIR, file));
    }
  }

  for (const dir of REQUIRED_CLIENT_DIRS) {
    const src = path.join(ROOT, dir);
    if (!fs.existsSync(src)) {
      throw new Error(`[build-pages] Missing required client directory: ${dir}`);
    }
    copyDirectoryAllowlisted(src, path.join(DIST_DIR, dir));
  }

  for (const dir of OPTIONAL_CLIENT_DIRS) {
    const src = path.join(ROOT, dir);
    if (fs.existsSync(src)) {
      copyDirectoryAllowlisted(src, path.join(DIST_DIR, dir));
    }
  }

  // Emit Cloudflare Pages _headers and _routes.json (never copy root Netlify _redirects)
  fs.writeFileSync(path.join(DIST_DIR, '_headers'), CLOUDFLARE_HEADERS, 'utf8');
  fs.writeFileSync(path.join(DIST_DIR, '_routes.json'), JSON.stringify(CLOUDFLARE_ROUTES, null, 2) + '\n', 'utf8');

  const swChecked = verifyServiceWorkerAssetsExistInDist(DIST_DIR);
  const stats = verifyDistSecurity(DIST_DIR);

  if (!quiet) {
    console.log(
      `✅ [build-pages] Built Cloudflare Pages dist/ (${stats.fileCount} files, ${(stats.totalBytes / 1024).toFixed(1)} KB; verified ${swChecked} SW shell assets & 0 forbidden files).`
    );
  }
  return { distDir: DIST_DIR, ...stats, swChecked };
}

if (require.main === module) {
  try {
    buildPages();
  } catch (err) {
    console.error('❌ [build-pages] Failed:', err.message || err);
    process.exit(1);
  }
}

module.exports = { buildPages, CLOUDFLARE_HEADERS, CLOUDFLARE_ROUTES };
