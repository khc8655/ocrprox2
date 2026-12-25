#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync, statSync, readdirSync, existsSync, unlinkSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import { transformSync } from 'esbuild';
import { PRESET_MAP } from '../../edgeone-hub/lib/generated-presets.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const adminDir = __dirname;
const distDir = join(adminDir, 'dist');
const projectRoot = join(adminDir, '..', '..');

console.log('=== LLMProxy2 Magpie Minimalist Admin UI Builder & Gate Verification ===\n');

// 1. Gate 5: Node.js syntax check (node --check)
console.log('1. Checking JS syntax (node --check)...');
const jsFiles = [
  'js/icons.js', 'js/usage.js', 'js/host.js',
  'js/core.js',
  'js/pages/overview.js', 'js/pages/access.js', 'js/pages/providers.js',
  'js/pages/nodes.js', 'js/pages/models.js', 'js/pages/stats.js', 'js/pages/settings.js',
];
for (const file of jsFiles) {
  const fullPath = join(adminDir, file);
  try {
    execFileSync('node', ['--check', fullPath], { stdio: 'inherit' });
    console.log(`   ✓ ${file} syntax OK`);
  } catch (e) {
    console.error(`   ✗ Syntax error in ${file}`);
    process.exit(1);
  }
}

// 2. Read source assets
const htmlPath = join(adminDir, 'admin.html');
const cssPath = join(adminDir, 'css/app.css');
const iconsJsPath = join(adminDir, 'js/icons.js');
const usageJsPath = join(adminDir, 'js/usage.js');
const hostJsPath = join(adminDir, 'js/host.js');
// The app controller is split into core + pages/* (fixed order = original line order).
// The build concatenates them back into ONE IIFE so dist stays a single outer IIFE.
const appJsPaths = [
  'js/core.js',
  'js/pages/overview.js',
  'js/pages/access.js',
  'js/pages/providers.js',
  'js/pages/nodes.js',
  'js/pages/models.js',
  'js/pages/stats.js',
  'js/pages/settings.js',
];

let html = readFileSync(htmlPath, 'utf8');
// Full embeds one HTML file and Hub serves it from the static CDN. Keep both
// the favicon and on-page marks self-contained using one SVG source.
const brandSvg = readFileSync(join(adminDir, 'assets/llmproxy2.svg'), 'utf8').trim();
const brandDataUrl = 'data:image/svg+xml,' + encodeURIComponent(brandSvg);
html = html.replace(/(src|href)="assets\/llmproxy2\.svg"/g, (_, attr) => `${attr}="${brandDataUrl}"`);

const css = readFileSync(cssPath, 'utf8');
const iconsJs = readFileSync(iconsJsPath, 'utf8');
const usageJs = readFileSync(usageJsPath, 'utf8');
const hostJs = readFileSync(hostJsPath, 'utf8');
const presetDir = join(projectRoot, 'shared/presets');
const presetCatalog = JSON.parse(readFileSync(join(presetDir, 'catalog.json'), 'utf8'));
// The console shows a read-only summary. Embed just the flat rule fields it
// renders, without shipping the model aliases, headers or raw nested presets.
const displayedRuleFields = [
  'auto_complete', 'endpoint_urls', 'thinking_policy', 'gemini_compat', 'strip_reasoning_enabled', 'anthropic_strict_signature',
  'anthropic_passback_required', 'normalize_choice_to_string', 'strip_params', 'rescue_from_text',
];
const presetDisplay = presetCatalog.providers.map((preset) => {
  const rules = PRESET_MAP[preset.id]?.adapter_rules || {};
  const adapter_rules = Object.fromEntries(displayedRuleFields.filter((key) => rules[key] !== undefined).map((key) => [key, rules[key]]));
  return [preset.id, preset.name, preset.base_url, preset.anthropic_base_url, preset.protocol,
    preset.version, preset.updated_at, preset.update_notes, adapter_rules];
});
const presetDisplayJs = JSON.stringify(presetDisplay).replace(/</g, '\\u003c');
const settingsSchema = JSON.parse(readFileSync(join(projectRoot, 'shared/config/settings.schema.json'), 'utf8'));
const ocrInflight = settingsSchema.properties.ocr_max_inflight.default;
const endpointJs = readFileSync(join(projectRoot, 'edgeone-hub/lib/endpoint.js'), 'utf8').replace('export function', 'function');
const appJs = `(function () {\n${endpointJs}\nconst DEFAULT_OCR_INFLIGHT = '${ocrInflight}';\nconst BUILTIN_PRESET_DISPLAY = ${presetDisplayJs};\n${appJsPaths
  .map((f) => readFileSync(join(adminDir, f), 'utf8').replace(/\s+$/, ''))
  .join('\n')}\n})();`;

// 3. Gate 1: Zero inline style check (Zero Inline Style Gate)
console.log('\n2. Verifying Gate 1: Zero inline styles (style= / .style.)...');
const styleAttrMatch = html.match(/style\s*=/i) ||
  iconsJs.match(/style\s*=/i) ||
  usageJs.match(/style\s*=/i) ||
  appJs.match(/style\s*=/i) ||
  hostJs.match(/style\s*=/i);
if (styleAttrMatch) {
  console.error(`   ✗ FAILED: Found inline style attribute in sources!`);
  process.exit(1);
}
const stylePropMatch = appJs.match(/\.style\.[a-zA-Z]+/i) ||
  hostJs.match(/\.style\.[a-zA-Z]+/i) ||
  iconsJs.match(/\.style\.[a-zA-Z]+/i) ||
  usageJs.match(/\.style\.[a-zA-Z]+/i);
if (stylePropMatch) {
  console.error(`   ✗ FAILED: Found .style.xxx property manipulation in JS! Use el.hidden instead.`);
  process.exit(1);
}
console.log('   ✓ Zero inline styles verified (100% compliant)');

// 4. Gate 2: Zero drawer check (No Drawer Gate)
console.log('\n3. Verifying Gate 2: Zero drawer components (.drawer)...');
const drawerMatch = html.match(/class\s*=\s*["'][^"']*\bdrawer\b/i) ||
  css.match(/\.drawer\b/i) ||
  appJs.match(/\bdrawer\b/i) ||
  iconsJs.match(/\bdrawer\b/i) ||
  usageJs.match(/\bdrawer\b/i);
if (drawerMatch) {
  console.error('   ✗ FAILED: Found .drawer component in UI sources!');
  process.exit(1);
}
console.log('   ✓ Zero drawers verified (100% compliant)');

// 5. Gate 3: Zero left-border stripes check (No Left-Border Stripes Gate)
console.log('\n4. Verifying Gate 3: Zero left-border color stripes...');
const leftBorderMatch = css.match(/border-left\s*:\s*[^;]*(#|rgb|hsl|var\(--)/i);
if (leftBorderMatch) {
  console.error('   ✗ FAILED: Found left-border color stripe in CSS! Use 7px .dot semantic dots instead.');
  process.exit(1);
}
console.log('   ✓ Zero left-border stripes verified (100% compliant)');

// ---- v2 UI gates (docs/UI_DESIGN_SPEC.md v2 §6). The same three rules live in
// tests/t1_contracts/verify_contracts.test.mjs (T1.ui_layout_and_zero_inline_style);
// keep both in sync when changing them. ----

// Extract the body of the listRow() generator in core.js: from "function listRow("
// to its balanced closing brace. It is the ONLY place allowed to assign a .row
// className; every other row must go through listRow().
function extractListRowBody(coreJsSrc) {
  const marker = 'function listRow(';
  const start = coreJsSrc.indexOf(marker);
  if (start < 0) return { found: false, rest: coreJsSrc };
  // Skip the parameter list (a default like `opts = {}` holds braces of its own),
  // then brace-count the function body.
  const parenOpen = coreJsSrc.indexOf('(', start + marker.length);
  if (parenOpen < 0) return { found: false, rest: coreJsSrc };
  let pDepth = 0;
  let parenClose = -1;
  for (let i = parenOpen; i < coreJsSrc.length; i++) {
    if (coreJsSrc[i] === '(') pDepth++;
    else if (coreJsSrc[i] === ')') {
      pDepth--;
      if (pDepth === 0) { parenClose = i; break; }
    }
  }
  if (parenClose < 0) return { found: false, rest: coreJsSrc };
  const open = coreJsSrc.indexOf('{', parenClose);
  if (open < 0) return { found: false, rest: coreJsSrc };
  let depth = 0;
  let end = -1;
  for (let i = open; i < coreJsSrc.length; i++) {
    if (coreJsSrc[i] === '{') depth++;
    else if (coreJsSrc[i] === '}') {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end < 0) return { found: false, rest: coreJsSrc };
  return { found: true, rest: coreJsSrc.slice(0, start) + coreJsSrc.slice(end + 1) };
}

// Neutralize comments while keeping line structure: block comments become blank
// lines; line comments are cut (a ':' guard keeps 'https://...' intact).
function stripCommentsForGate(src, isHtml) {
  let s = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  if (isHtml) s = s.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
  return s
    .split('\n')
    .map((l) => l.replace(/(^|[^:'"`])\/\/.*$/, (m, p1) => p1))
    .join('\n');
}

// Remove a top-level CSS block (selector matched by startRe) with brace counting.
function removeCssBlocks(src, startRe) {
  let s = src;
  for (;;) {
    const m = new RegExp(startRe).exec(s);
    if (!m) break;
    const open = s.indexOf('{', m.index);
    if (open < 0) break;
    let depth = 0;
    let end = -1;
    for (let i = open; i < s.length; i++) {
      if (s[i] === '{') depth++;
      else if (s[i] === '}') {
        depth--;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end < 0) break;
    s = s.slice(0, m.index) + s.slice(end + 1);
  }
  return s;
}

// 5b. Gate 6: single list row generator (Single List-Row Generator Gate)
console.log('\n4b. Verifying Gate 6: every list row comes from listRow()...');
const gateJsFiles = jsFiles.map((f) => ({ name: f, src: readFileSync(join(adminDir, f), 'utf8') }));
const coreSrc = gateJsFiles.find((f) => f.name === 'js/core.js');
const listRow = extractListRowBody(coreSrc.src);
if (!listRow.found) {
  console.error('   ✗ FAILED: core.js must define the listRow() generator.');
  process.exit(1);
}
const rowScanTargets = gateJsFiles
  .map((f) => (f === coreSrc ? { name: f.name, src: listRow.rest } : f))
  .concat([{ name: 'admin.html', src: html }]);
const rowRe = [/className\s*=\s*['"`]row(?![\w-])/, /class\s*=\s*["']row(?![\w-])/];
let rowHit = null;
for (const t of rowScanTargets) {
  for (const re of rowRe) {
    const m = t.src.match(re);
    if (m) { rowHit = `${t.name}: ${m[0]}`; break; }
  }
  if (rowHit) break;
}
if (rowHit) {
  console.error(`   ✗ FAILED: hand-written .row in ${rowHit}. Generate rows with listRow() (core.js, v2 §4.1).`);
  process.exit(1);
}
console.log('   ✓ Single list-row generator verified (listRow() in core.js)');

// 5c. Gate 7: no px literals in JS / HTML (No px Literal Gate; comments exempt)
console.log('\n4c. Verifying Gate 7: no px literals in JS / HTML (comments exempt)...');
const pxRe = /\b\d+(?:\.\d+)?px\b/i;
let pxHit = null;
for (const t of rowScanTargets) {
  const scanned = stripCommentsForGate(t.src, t.name === 'admin.html');
  const line = scanned.split('\n').find((l) => pxRe.test(l));
  if (line) { pxHit = `${t.name}: ${line.trim().slice(0, 120)}`; break; }
}
if (pxHit) {
  console.error(`   ✗ FAILED: px literal in ${pxHit}. Sizes come from app.css tokens; JS/HTML carry no dimensions.`);
  process.exit(1);
}
console.log('   ✓ No px literals in JS / HTML (comments exempt)');

// 5d. Gate 8: no color literals in app.css outside :root / dark tokens (Token-Only Color Gate)
console.log('\n4d. Verifying Gate 8: colors live only in :root / dark theme tokens...');
const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, ' ');
const cssNoTokens = removeCssBlocks(
  removeCssBlocks(cssNoComments, ':root[^{}]*\\{'),
  '@media[^{]*prefers-color-scheme[^{]*\\{',
);
const colorHit = cssNoTokens.split('\n').find((l) => /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/i.test(l));
if (colorHit) {
  console.error(`   ✗ FAILED: color literal outside :root/dark tokens: ${colorHit.trim().slice(0, 120)}. Add a token in :root instead.`);
  process.exit(1);
}
console.log('   ✓ app.css colors verified (tokens only outside :root / dark blocks)');

// 6. Inlining into single bundle
console.log('\n5. Inlining CSS & JS into standalone bundle...');
const minCss = css
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\s+/g, ' ')
  .replace(/\s*([{}:;,])\s*/g, '$1')
  .replace(/;}/g, '}')
  .trim();
// Strip comments, line by line.
//
// Why not a regex: ordinary UI copy contains "/*" (`js/pages/*`, `/v1/*`), and
// a global /\/\*[\s\S]*?\*\// pairs two such occurrences in two different
// files into one giant "comment", silently deleting every line between them —
// that is how `init` and `registerDialog` vanished from the bundle and left a
// console that rendered but ignored every click (found 2026-11-29).
//
// Why not a character state machine either: telling a regex literal (`/^\d/`)
// from a division or a comment start needs a real parser, and a wrong guess
// breaks valid files (three of them, on the first try).
//
// The codebase's only block comments start a line (JSDoc `/** … */` headers), so
// this works at line granularity: a line whose first non-space characters are
// `/*` opens a block, and it closes on the first line containing `*/`. Nothing
// inside a string, template or regex can trigger it, because those never begin
// a line with `/*` after indentation.
function stripComments(src) {
  const out = [];
  let inBlock = false;
  for (const line of src.split('\n')) {
    const t = line.trimStart();
    if (inBlock) {
      if (t.includes('*/')) inBlock = false;
      continue;
    }
    if (t.startsWith('/*')) {
      if (!t.includes('*/')) inBlock = true;
      continue;
    }
    if (t.startsWith('//')) continue;
    out.push(line);
  }
  return out.join('\n');
}

function cleanJs(src) {
  return stripComments(src)
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .join('\n')
    .replace(/>\n+</g, '><');
}
const minJS = (code) => transformSync(code, { minify: true, charset: 'utf8' }).code.trim();
const cleanIconsJs = minJS(cleanJs(iconsJs)
  .replace(/ xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')
  .replace(/<title>[^<]*<\/title>/g, '')
  .replace(/\\"/g, "'"));
const cleanUsageJs = minJS(cleanJs(usageJs));
const cleanHostJs = minJS(cleanJs(hostJs));
const cleanAppJs = minJS(cleanJs(appJs));
let bundledHtml = html
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/>\s+</g, '><')
  .split('\n')
  .map(line => line.trim())
  .filter(Boolean)
  .join('\n');
bundledHtml = bundledHtml.replace('<link rel="stylesheet" href="css/app.css">', () => `<style>\n${minCss}\n</style>`);
bundledHtml = bundledHtml.replace('<script src="js/icons.js"></script>', () => `<script>\n${cleanIconsJs}\n</script>`);
bundledHtml = bundledHtml.replace('<script src="js/usage.js"></script>', () => `<script>\n${cleanUsageJs}\n</script>`);
bundledHtml = bundledHtml.replace('<script src="js/host.js"></script>', () => `<script>\n${cleanHostJs}\n</script>`);
bundledHtml = bundledHtml.replace('<script src="js/core.js"></script>', () => `<script>\n${cleanAppJs}\n</script>`);
for (const f of appJsPaths.slice(1)) {
  bundledHtml = bundledHtml.replace(`<script src="${f}"></script>`, '');
}

mkdirSync(distDir, { recursive: true });
// The standalone browser bundle includes adapted Magpie curl parsing.
// Carry the same third-party notices as the node binaries without a visual change.
const thirdPartyNotices = readFileSync(join(projectRoot, 'THIRD_PARTY_NOTICES'), 'utf8').trim();
if (!thirdPartyNotices || /<!--|--!?>/.test(thirdPartyNotices)) {
  throw new Error('THIRD_PARTY_NOTICES must be nonempty and safe for an HTML comment');
}
if (!/^<!doctype html>/i.test(bundledHtml)) throw new Error('Missing admin HTML doctype');
bundledHtml = bundledHtml.replace(/^<!doctype html>/i, (doctype) =>
  doctype + '\n<!--\n' + thirdPartyNotices + '\n-->\n');

const distPath = join(distDir, 'index.html');
writeFileSync(distPath, bundledHtml, 'utf8');

const internalAssetHtml = join(projectRoot, 'internal/admin/assets/index.html');
if (existsSync(dirname(internalAssetHtml))) {
  writeFileSync(internalAssetHtml, bundledHtml, 'utf8');
}

// 7. Gate 4: bundle size — a sanity report, not a hard limit.
//
// This is served as a STATIC asset (admin/index.html), not bundled into the edge
// script, so it is not what took the Hub down. The old 384/400 KiB cap came from
// two outages that were blamed on size; 一代 ocrprox ships 648 KB of edge JS
// (one 364 KB file) on the same platform with no problem, so size was never the
// real criterion. Keeping a hard cap here only pushed us to strip comments and
// readability for a number that proves nothing.
//
// It still refuses to grow without bound: 1.5 MB is far beyond any real need for
// a single-file console and would mean something is being inlined by accident.
const BUNDLE_SANITY_BYTES = 1_572_864; // 1.5 MiB
console.log('\n6. Checking bundle size (sanity only, not a platform limit)...');
const stat = statSync(distPath);
const sizeKb = (stat.size / 1024).toFixed(2);
console.log(`   Bundle size: ${stat.size} bytes (${sizeKb} KB)`);
if (stat.size > BUNDLE_SANITY_BYTES) {
  console.error(`   ✗ FAILED: bundle is ${sizeKb} KB — over 1.5 MiB, which almost certainly means something huge got inlined by accident.`);
  process.exit(1);
}
console.log(`   ✓ bundle ${sizeKb} KB (well under the 1.5 MiB sanity ceiling)`);

// 8. Generate static admin/index.html (EdgeOne Pages Static CDN Console)
console.log('\n7. Generating static admin/index.html (EdgeOne Hub Console)...');
const edgeFuncDir = join(projectRoot, 'edge-functions');
mkdirSync(edgeFuncDir, { recursive: true });

const hubHtml = bundledHtml
  .replace('<head>', '<head>\n  <script>window.__HOST_KIND__="hub";</script>')
  .replace(`<script>\n${cleanUsageJs}\n</script>`, '')
  // Hub carries no Full overview: strip exactly the page:overview region. The old
  // form (…[\s\S]*?<\/section>) also swallowed the rest of #viewActivity, which
  // since W1 holds the page:stats skeleton (统计页) that the Hub needs.
  .replace(/<div id="fullOverviewBox" hidden>[\s\S]*?(?=<div id="statsView")/, '');

const staticAdminDir = join(projectRoot, 'admin');
mkdirSync(staticAdminDir, { recursive: true });
const staticAdminPath = join(staticAdminDir, 'index.html');
writeFileSync(staticAdminPath, hubHtml, 'utf8');
console.log(`   ✓ admin/index.html generated successfully (${hubHtml.length} bytes, served via static CDN)`);

const legacyEdgeAdminPath = join(edgeFuncDir, 'admin.js');
if (existsSync(legacyEdgeAdminPath)) {
  unlinkSync(legacyEdgeAdminPath);
  console.log('   ✓ Removed legacy edge-functions/admin.js (0 bytes in bu_script)');
}

// Mirror deploy/install.sh to repo root /install.sh so EdgeOne Hub hosts it directly on the same origin.
const deployInstallPath = join(projectRoot, 'deploy/install.sh');
const rootInstallPath = join(projectRoot, 'install.sh');
if (existsSync(deployInstallPath)) {
  writeFileSync(rootInstallPath, readFileSync(deployInstallPath), { mode: 0o755 });
  console.log('   ✓ Synchronized deploy/install.sh -> install.sh (Hub same-origin one-click script)');
}

// 9. Sync pure Web Standard hub files to edge-functions/_hub/ (Self-Contained Edge Packaging)
console.log('\n8. Synchronizing edgeone-hub to edge-functions/_hub/ (Self-Contained Edge Functions)...');
const hubDir = join(projectRoot, 'edgeone-hub');
const generatedPresetsPath = join(hubDir, 'lib/generated-presets.js');
if (!existsSync(generatedPresetsPath)) {
  console.log('   Generating presets catalog & pre-compiled presets map first...');
  execFileSync('node', [join(projectRoot, 'shared/presets/build-catalog.mjs')], { stdio: 'inherit' });
}

// The Hub's per-model capability lookup needs the preset->models.dev provider map
// and the manual overrides, both of which Go embeds. The edge bundle cannot read
// files, so they are frozen into a JS module. Regenerated here whenever the
// sources moved: a stale copy would silently answer different ladder/toogle
// questions on the Hub than on a Full node.
const hubModelMapPath = join(hubDir, 'lib/generated-model-map.js');
const modelMapSources = ['provider-map.json', 'overrides.json'].map((f) => join(projectRoot, 'shared/model-catalog', f));
const modelMapStale = !existsSync(hubModelMapPath) ||
  modelMapSources.some((src) => existsSync(src) && statSync(src).mtimeMs > statSync(hubModelMapPath).mtimeMs);
if (modelMapStale) {
  console.log('   Regenerating edgeone-hub/lib/generated-model-map.js from shared/model-catalog/...');
  execFileSync('node', [join(projectRoot, 'scripts/model-catalog/build-hub-map.mjs')], { stdio: 'inherit' });
}

// Every file under edge-functions/ that exports onRequest* becomes a public
// route, so the mirrored handlers would answer at /_hub/api/* as well. Keep one
// export, under a name the platform does not scan for.
function hideRoutes(source) {
  if (!/^export (async )?function onRequest\(/m.test(source)) return source;
  return source
    // The fetch entry and the per-method aliases are unused once mirrored.
    .replace(/^(\/\/[^\n]*\n)?export default \{\n[\s\S]*?^\};\n?/m, '')
    .replace(/^export async function onRequest[A-Z]\w*\(context\) \{\n\s*return onRequest\(context\);\n\}\n\n?/gm, '')
    .replace(/^export ((async )?function onRequest)/gm, '$1') +
    '\nexport { onRequest as handleRoute };\n';
}

// Mirror a source tree into the edge bundle. Prunes destination files that no
// longer exist in the source: a delete-only sync left the removed module in
// `_hub/`, where it stayed deployed and kept counting against the edge size
// budget (found 2026-11-29 after deleting api/admin/test-key.js and
// verify-key.js — the bundle did not shrink by a single byte).
function syncDirectory(srcDir, destDir) {
  mkdirSync(destDir, { recursive: true });
  const srcNames = new Set();
  const entries = readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = join(srcDir, entry.name);
    const destPath = join(destDir, entry.name);
    if (entry.isDirectory()) {
      srcNames.add(entry.name);
      syncDirectory(srcPath, destPath);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      srcNames.add(entry.name);
      const content = hideRoutes(readFileSync(srcPath, 'utf8'));
      writeFileSync(destPath, entry.name === 'generated-presets.js' ? content :
        ['models.js', 'endpoint.js', 'probe-models.js'].includes(entry.name) ? minJS(content) : cleanJs(content), 'utf8');
    }
  }
  for (const entry of readdirSync(destDir, { withFileTypes: true })) {
    if (srcNames.has(entry.name)) continue;
    const stalePath = join(destDir, entry.name);
    rmSync(stalePath, { recursive: true, force: true });
    console.log(`   pruned stale edge file: ${relative(projectRoot, stalePath)}`);
  }
}

const edgeHubDir = join(edgeFuncDir, '_hub');
syncDirectory(join(hubDir, 'lib'), join(edgeHubDir, 'lib'));
syncDirectory(join(hubDir, 'api'), join(edgeHubDir, 'api'));
console.log('   ✓ edge-functions/_hub/ synchronized successfully');

// 10. Generate edge-functions/api/ route entry points with explicit handler exports
console.log('\n9. Generating edge-functions/api/ route entry points with explicit handler exports...');
const apiRoutes = [
  { file: 'api/config.js', target: '../_hub/api/config.js' },
  { file: 'api/node/config.js', target: '../../_hub/api/node/config.js' },
  { file: 'api/node/usage.js', target: '../../_hub/api/node/usage.js' },
  { file: 'api/node/heartbeat.js', target: '../../_hub/api/node/heartbeat.js' },
  { file: 'api/admin/nodes.js', target: '../../_hub/api/admin/nodes.js' },
  { file: 'api/admin/nodes/[id].js', target: '../../../_hub/api/admin/nodes.js' },
  { file: 'api/admin/nodes/[id]/rotate.js', target: '../../../../_hub/api/admin/nodes.js' },
  { file: 'api/admin/nodes/[[default]].js', target: '../../../_hub/api/admin/nodes.js' },
  // Model catalog admin API (edgeone-hub/api/admin/model-catalog.js).
  // Base path serves GET meta; /update, /data and /lookup are a second path
  // segment, so they need their own dynamic entry file — the same split nodes.js
  // uses for /nodes/:id. The guard below is per *file*, so one entry per handler
  // module is enough; this second entry is what routes the sub-paths.
  { file: 'api/admin/model-catalog.js', target: '../../_hub/api/admin/model-catalog.js' },
  { file: 'api/admin/model-catalog/[action].js', target: '../../../_hub/api/admin/model-catalog.js' },
  { file: 'api/admin/probe-models.js', target: '../../_hub/api/admin/probe-models.js' },
  { file: 'api/vault/manifest.js', target: '../../_hub/api/vault/manifest.js' },
  { file: 'api/vault/fetch.js', target: '../../_hub/api/vault/fetch.js' },
];

// Guard: every handler module in edgeone-hub/api/ must have a route entry above.
// The table is hand-maintained, and a missing entry is invisible at build time —
// the endpoint simply 404s in production (this happened to /api/node/heartbeat).
// Resolve each target backwards to its source module and fail the build if a
// source file has no entry.
// Map each route entry to the source module it ultimately imports. The target
// points at the synced copy under edge-functions/_hub/, which mirrors
// edgeone-hub/ one-to-one, so strip the _hub prefix to get the source path.
const hubApiDir = join(projectRoot, 'edgeone-hub', 'api');
const hubMirrorDir = join(edgeFuncDir, '_hub');
const registeredSources = new Set(
  apiRoutes.map(({ file, target }) => {
    const synced = resolve(dirname(join(edgeFuncDir, file)), target);
    return synced.startsWith(hubMirrorDir + '/')
      ? join(projectRoot, 'edgeone-hub', synced.slice(hubMirrorDir.length + 1))
      : synced;
  })
);
const missingEntries = [];
(function scanHandlers(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      scanHandlers(full);
    } else if (entry.name.endsWith('.js')) {
      if (!registeredSources.has(resolve(full))) {
        missingEntries.push(relative(hubApiDir, full));
      }
    }
  }
})(hubApiDir);
if (missingEntries.length > 0) {
  console.error('   ✖ handler modules without a route entry in apiRoutes:');
  for (const m of missingEntries) console.error(`     - edgeone-hub/api/${m}`);
  console.error('   Add the entry to shared/admin/build.mjs apiRoutes, or the endpoint 404s in production.');
  process.exit(1);
}
console.log(`   ✓ all ${registeredSources.size} handler modules have a route entry`);

// Route entry points: one file per route. Each is registered by the platform as
// its own edge function.
//
// The platform statically scans for `export async function onRequest*`, so all
// seven method exports must stay in exactly that form — `export const
// onRequestGet = h` is NOT scanned and the route silently stops working.
// hub.test.mjs asserts this shape.
//
// These used to be written with one-letter identifiers (`h`, `c`) purely to save
// bytes against the old Gate 5 budget. That budget was later shown not to be the
// real platform limit (一代 ships 648 KB of edge JS on the same platform), so the
// names are readable again — the bytes were never worth the obfuscation.
const writtenStubs = new Set();
for (const { file, target } of apiRoutes) {
  const filePath = join(edgeFuncDir, file);
  mkdirSync(dirname(filePath), { recursive: true });
  const content = `import { handleRoute } from '${target}';
import { guard } from '${target.slice(0, target.indexOf('_hub/') + 5)}lib/guard.js';
const run = guard(handleRoute);
export async function onRequest(context) { return run(context); }
export async function onRequestGet(context) { return run(context); }
export async function onRequestPost(context) { return run(context); }
export async function onRequestPut(context) { return run(context); }
export async function onRequestPatch(context) { return run(context); }
export async function onRequestDelete(context) { return run(context); }
export async function onRequestOptions() { return new Response(null, { status: 204 }); }
`;
  writeFileSync(filePath, content, 'utf8');
  writtenStubs.add(resolve(filePath));
}
// Prune stubs for routes that no longer exist. Each stub is a deployed edge
// function that imports its handler: leaving one behind after deleting the
// handler ships a route whose import target is gone (and keeps paying its bytes
// against Gate 5).
(function pruneStaleStubs(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) { pruneStaleStubs(p); continue; }
    if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
    if (writtenStubs.has(resolve(p))) continue;
    rmSync(p, { force: true });
    console.log(`   pruned stale route stub: ${relative(projectRoot, p)}`);
  }
})(join(edgeFuncDir, 'api'));
console.log(`   ✓ ${apiRoutes.length} edge-functions/api/ route entry points generated successfully`);

// 11. Gate 5: EdgeOne edge-functions total size.
//
// This gate exists because the Hub went fully dark (545 "Error return from
// script" on every path, build and CI green) twice: v20261123-07 and
// v20261126-02. Both times the platform refused to load the deployed edge
// script: `XX-Script-Debug: query bu_script_<id>.js failed: file too big`.
//
// What is actually measured: the platform registers EVERY file under
// /edge-functions as an edge function (the console's 函数 tab lists them, e.g.
// 27 routes), and bundles them into one script. Its ceiling is far below the
// 5 MB/function the public docs state, and neither the docs nor the console
// expose the number. Three production deploys bracket it:
//
//   2.14.0 (this file's baseline)  125,811 bytes of JS  -> served fine
//   2.15.0                         131,897 bytes        -> whole site 545
//   2.15.0 slimmed                 131,808 bytes        -> whole site 545
//
// So 125,811 is the largest size this repository has ever served successfully,
// and the two failures sit just above it. That correlation is why this number is
// kept as a CONSERVATIVE ALARM — it is NOT a proven platform ceiling.
//
// Proof it is not a ceiling: 一代 `ocrprox` ships 648,051 bytes of edge JS on the
// same platform (one 364 KB file) and also proxies /v1, without ever hitting
// `file too big`. Volume alone therefore cannot be the criterion. Two candidate
// explanations remain, neither confirmed: the limit applies to the single bundled
// output script (v2's shared lib imported by many route stubs merges differently
// from v1's self-contained per-route copies), or the platform changed the limit
// between the two deploy dates. See docs/EDGEONE_MAKERS_PLATFORM_GUIDE.md §1.2.
//
// Practical rule that holds under both explanations: don't add to the edge —
// put logic in the console or the node, and delete endpoints nobody calls. That
// is a design habit now, not a byte-counting exercise.
const EDGE_TOTAL_JS_BUDGET = 125811;
function totalJsBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) total += totalJsBytes(p);
    else if (entry.isFile() && entry.name.endsWith('.js')) total += statSync(p).size;
  }
  return total;
}
const edgeJsBytes = totalJsBytes(edgeFuncDir);
console.log(`\n10. Verifying EdgeOne edge-functions size (${edgeJsBytes} bytes of JS <= ${EDGE_TOTAL_JS_BUDGET})...`);
if (edgeJsBytes > EDGE_TOTAL_JS_BUDGET) {
  console.error(`   ✗ FAILED: edge-functions carries ${edgeJsBytes} bytes of JS, over the ${EDGE_TOTAL_JS_BUDGET}-byte budget`);
  console.error('     The platform refuses to load a deployment above its undocumented script ceiling:');
  console.error('     every path returns 545 with "XX-Script-Debug: file too big". Do not raise this budget');
  console.error('     without a real deploy proving the new number works — delete bytes, or keep the code out of /edge-functions.');
  process.exit(1);
}
console.log(`   ✓ edge-functions JS total ${edgeJsBytes} bytes <= ${EDGE_TOTAL_JS_BUDGET} (headroom ${EDGE_TOTAL_JS_BUDGET - edgeJsBytes})`);

// 11. The Hub publishes every file under its output directory, so that directory
// holds the console and the installer and nothing else.
const hubStaticDir = join(projectRoot, 'hub-static');
const HUB_STATIC_FILES = ['index.html', 'admin/index.html', 'install.sh', 'deploy/install.sh'];
rmSync(hubStaticDir, { recursive: true, force: true });
for (const file of HUB_STATIC_FILES) {
  mkdirSync(dirname(join(hubStaticDir, file)), { recursive: true });
  writeFileSync(join(hubStaticDir, file), readFileSync(join(projectRoot, file)));
}
console.log(`\n11. Assembled hub-static/ (${HUB_STATIC_FILES.length} files)`);

console.log('\n=== ALL 5 HARD GATES PASSED! Dist bundle generated at: ===');
console.log(distPath);
