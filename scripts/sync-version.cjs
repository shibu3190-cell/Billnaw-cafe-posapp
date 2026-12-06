// scripts/sync-version.cjs
// Single-source version synchronizer driven by package.json ("version" & "assetVer").
// Generates static /version.json (0 serverless invocations) and keeps SW, public/sw.js,
// index.html, js/dashboard.js, and js/shop-auth.js in exact lockstep on every `npm run build`.

const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');

function writeIfChanged(filePath, nextContent) {
  const prev = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
  if (prev === nextContent) return false;
  fs.writeFileSync(filePath, nextContent, 'utf8');
  return true;
}

function syncAppVersion() {
  const pkgPath = path.join(rootDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const version = String(pkg.version || '4.5.3').trim();
  const assetVer = String(pkg.assetVer || '3015').trim();
  const cacheVersion = `billnaw-pos-shell-v${version}`;

  let changedCount = 0;

  // 1. Generate static /version.json (only regenerate buildTime if version/assetVer changed)
  const versionJsonPath = path.join(rootDir, 'version.json');
  let existingVersionJson = null;
  try {
    if (fs.existsSync(versionJsonPath)) {
      existingVersionJson = JSON.parse(fs.readFileSync(versionJsonPath, 'utf8'));
    }
  } catch (_) {}
  const buildTime = (
    existingVersionJson &&
    existingVersionJson.version === version &&
    existingVersionJson.assetVer === assetVer &&
    existingVersionJson.buildTime
  )
    ? existingVersionJson.buildTime
    : new Date().toISOString();

  const nextVersionJson = JSON.stringify({
    version,
    assetVer,
    cacheVersion,
    requiresCleanResync: false,
    buildTime
  }, null, 2) + '\n';
  if (writeIfChanged(versionJsonPath, nextVersionJson)) changedCount++;

  // 2. Sync service-worker.js and mirror byte-identically to public/sw.js
  const rootSwPath = path.join(rootDir, 'service-worker.js');
  const publicSwPath = path.join(rootDir, 'public', 'sw.js');
  if (fs.existsSync(rootSwPath)) {
    let swContent = fs.readFileSync(rootSwPath, 'utf8');
    swContent = swContent.replace(
      /const CACHE_VERSION = 'billnaw-pos-shell-v[^']+';/,
      `const CACHE_VERSION = '${cacheVersion}';`
    );
    swContent = swContent.replace(
      /const ASSET_VER = '\d+';/,
      `const ASSET_VER = '${assetVer}';`
    );
    if (writeIfChanged(rootSwPath, swContent)) changedCount++;
    const rootSwBytes = fs.readFileSync(rootSwPath);
    const pubSwBytes = fs.existsSync(publicSwPath) ? fs.readFileSync(publicSwPath) : null;
    if (!pubSwBytes || !rootSwBytes.equals(pubSwBytes)) {
      fs.mkdirSync(path.dirname(publicSwPath), { recursive: true });
      fs.writeFileSync(publicSwPath, rootSwBytes);
      changedCount++;
    }
  }

  // 3. Sync index.html ?v=<digits>, #settingsAppVersionBadge, and #supportAppVersion
  const indexPath = path.join(rootDir, 'index.html');
  if (fs.existsSync(indexPath)) {
    let html = fs.readFileSync(indexPath, 'utf8');
    html = html.replace(/(\.(?:css|js))\?v=\d+/g, `$1?v=${assetVer}`);
    html = html.replace(
      /(id="settingsAppVersionBadge"[^>]*>)v?[^<]+(<\/span>)/,
      `$1v${version}$2`
    );
    html = html.replace(
      /(id="supportAppVersion"[^>]*>)[^<]+(<\/strong>)/,
      `$1v${version} (Latest)$2`
    );
    if (writeIfChanged(indexPath, html)) changedCount++;
  }

  // 4. Sync js/dashboard.js chart.umd.min.js?v=<digits>
  const dashPath = path.join(rootDir, 'js', 'dashboard.js');
  if (fs.existsSync(dashPath)) {
    let dash = fs.readFileSync(dashPath, 'utf8');
    dash = dash.replace(/chart\.umd\.min\.js\?v=\d+/g, `chart.umd.min.js?v=${assetVer}`);
    if (writeIfChanged(dashPath, dash)) changedCount++;
  }

  // 5. Sync js/shop-auth.js CLIENT_APP_VERSION
  const shopAuthPath = path.join(rootDir, 'js', 'shop-auth.js');
  if (fs.existsSync(shopAuthPath)) {
    let shopAuth = fs.readFileSync(shopAuthPath, 'utf8');
    shopAuth = shopAuth.replace(
      /const CLIENT_APP_VERSION = '[^']+';/,
      `const CLIENT_APP_VERSION = '${version}';`
    );
    if (writeIfChanged(shopAuthPath, shopAuth)) changedCount++;
  }

  console.log(`✅ [sync-version] Synchronized v${version} (ASSET_VER=${assetVer}, ${changedCount} file(s) updated).`);
  return { version, assetVer, cacheVersion, changedCount };
}

if (require.main === module) {
  syncAppVersion();
}

module.exports = { syncAppVersion };
