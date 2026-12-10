import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(__dirname, '../..');

describe('T1 Static Contracts & Schema Gate Suite', () => {

  test('standalone admin distributions carry the canonical third-party notices', () => {
    const notices = readFileSync(join(projectRoot, 'THIRD_PARTY_NOTICES'), 'utf8');
    const marker = '<!--\n' + notices.trim() + '\n-->';
    for (const file of ['shared/admin/dist/index.html', 'internal/admin/assets/index.html', 'admin/index.html']) {
      assert.ok(readFileSync(join(projectRoot, file), 'utf8').includes(marker), file);
    }
    assert.equal(readFileSync(join(projectRoot, 'internal/admin/assets/THIRD_PARTY_NOTICES'), 'utf8'), notices);
  });

  describe('T1.settings_contract', () => {
    test('settings.schema.json, runtime-profiles.json, and Go RuntimeSettings 1:1 aligned with no deprecated fields', () => {
      // 1. Load settings.schema.json
      const schemaPath = join(projectRoot, 'shared/config/settings.schema.json');
      const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
      assert.ok(schema.properties, 'schema must have properties');
      const schemaKeys = Object.keys(schema.properties).sort();

      // 2. Load runtime-profiles.json
      const profilesPath = join(projectRoot, 'shared/config/runtime-profiles.json');
      const runtimeProfiles = JSON.parse(readFileSync(profilesPath, 'utf8'));
      assert.ok(runtimeProfiles.profiles, 'runtime-profiles must have profiles');

      const expectedRoles = ['hub', 'lite', 'full'];
      for (const role of expectedRoles) {
        assert.ok(runtimeProfiles.profiles[role], `profiles must contain '${role}'`);
        const roleSettings = runtimeProfiles.profiles[role].settings;
        assert.ok(roleSettings, `profile '${role}' must have settings`);
        const profileKeys = Object.keys(roleSettings).sort();

        // Every key in roleSettings must be defined in schema
        for (const k of profileKeys) {
          assert.ok(schema.properties[k], `profile key '${k}' in '${role}' must exist in schema.properties`);
        }

        // Check defaults match for all keys present in profile
        for (const [k, v] of Object.entries(roleSettings)) {
          const propDef = schema.properties[k];
          if (propDef && propDef.default !== undefined) {
            assert.deepStrictEqual(
              v,
              propDef.default,
              `default mismatch in '${role}' for key '${k}': profile=${v}, schema=${propDef.default}`
            );
          }
        }
      }

      // Lite profile explicitly omits KB concurrency settings (Decision #2)
      assert.strictEqual(runtimeProfiles.profiles.lite.settings.ocr_max_inflight, undefined);
      assert.strictEqual(runtimeProfiles.profiles.lite.settings.kb_global_max_concurrency, undefined);
      assert.strictEqual(runtimeProfiles.profiles.full.settings.ocr_max_inflight, 10);
      assert.strictEqual(runtimeProfiles.profiles.full.settings.kb_global_max_concurrency, 16);

      // 3. Extract RuntimeSettings json tags from Go types.go
      const typesGoPath = join(projectRoot, 'internal/types/types.go');
      const typesGoContent = readFileSync(typesGoPath, 'utf8');

      const structMatch = typesGoContent.match(/type\s+RuntimeSettings\s+struct\s*\{([\s\S]*?)\n\}/);
      assert.ok(structMatch, 'internal/types/types.go must define RuntimeSettings struct');
      const structBody = structMatch[1];

      const goJsonTags = [];
      const tagRegex = /json:"([a-z0-9_]+)(?:,[^"]*)?"/g;
      let match;
      while ((match = tagRegex.exec(structBody)) !== null) {
        goJsonTags.push(match[1]);
      }
      goJsonTags.sort();

      // Assert 1:1 alignment between Go RuntimeSettings and settings.schema.json
      assert.deepStrictEqual(
        goJsonTags,
        schemaKeys,
        `Go RuntimeSettings json tags must match schema.properties 1-to-1.\nGo: ${JSON.stringify(goJsonTags)}\nSchema: ${JSON.stringify(schemaKeys)}`
      );

      // 4. Assert NO resurrected deprecated fields
      const deprecatedFields = [
        'request_total_budget_sec',
        'max_retries',
        'max_attempts_per_provider',
        'run_mode',
        'mode_schedule_enabled',
      ];

      for (const dep of deprecatedFields) {
        assert.strictEqual(
          schema.properties[dep],
          undefined,
          `Deprecated field '${dep}' must NOT exist in settings.schema.json`
        );
        for (const role of expectedRoles) {
          assert.strictEqual(
            runtimeProfiles.profiles[role].settings[dep],
            undefined,
            `Deprecated field '${dep}' must NOT exist in runtime-profiles.json for role '${role}'`
          );
        }
        assert.strictEqual(
          goJsonTags.includes(dep),
          false,
          `Deprecated field '${dep}' must NOT exist in Go RuntimeSettings struct`
        );
        assert.strictEqual(
          typesGoContent.includes(`"${dep}"`),
          false,
          `Deprecated field '${dep}' must NOT be referenced in types.go`
        );
      }
    });
  });

  describe('T1.admin_ui_contract', () => {
    test('shared/contracts/admin-ui-backend.json and shared/admin/js/host.js HOST.capabilities match exactly', () => {
      // 1. Read admin-ui-backend.json
      const contractPath = join(projectRoot, 'shared/contracts/admin-ui-backend.json');
      const contract = JSON.parse(readFileSync(contractPath, 'utf8'));
      assert.ok(contract.capabilities, 'contract must have capabilities');
      assert.ok(contract.capabilities.hub, 'contract must have hub capabilities');
      assert.ok(contract.capabilities.full, 'contract must have full capabilities');
      assert.ok(contract.capabilities.lite, 'contract must have lite capabilities');

      // 2. Read host.js and extract capabilities object literal
      const hostJsPath = join(projectRoot, 'shared/admin/js/host.js');
      const hostJsContent = readFileSync(hostJsPath, 'utf8');

      // Extract capabilities object from host.js
      const capMatch = hostJsContent.match(/const\s+capabilities\s*=\s*(\{[\s\S]*?\n\s*\})\[hostKind\]/);
      assert.ok(capMatch, 'host.js must define capabilities dictionary');

      // Safely evaluate object literal
      const parseCapabilities = new Function(`return (${capMatch[1]});`);
      const hostCapabilities = parseCapabilities();

      // Compare hub, full, lite capabilities
      const roles = ['hub', 'full', 'lite'];
      const expectedCaps = [
        'vaultHub',
        'nodeManager',
        'vaultClient',
        'kbModels',
        'oauthLogin',
        'usageAndTraces',
        'systemUpdate',
      ];

      for (const role of roles) {
        assert.ok(hostCapabilities[role], `host.js must define capabilities for '${role}'`);
        assert.strictEqual(hostCapabilities[role].runModes, undefined, `host.js must not define deprecated capability 'runModes' for '${role}'`);
        assert.strictEqual(contract.capabilities[role].runModes, undefined, `contract must not define deprecated capability 'runModes' for '${role}'`);
        for (const cap of expectedCaps) {
          assert.strictEqual(
            hostCapabilities[role][cap],
            contract.capabilities[role][cap],
            `Capability mismatch for [${role}].${cap}: host.js=${hostCapabilities[role][cap]}, contract=${contract.capabilities[role][cap]}`
          );
        }
      }

      // Check endpoints declaration in admin-ui-backend.json
      assert.ok(contract.endpoints, 'contract must define endpoints');
      const requiredEndpoints = [
        'config_read',
        'config_write',
        'nodes_list',
        'nodes_issue',
        'node_config',
      ];
      for (const ep of requiredEndpoints) {
        assert.ok(contract.endpoints[ep], `contract must declare endpoint '${ep}'`);
        assert.ok(contract.endpoints[ep].path, `endpoint '${ep}' must have path`);
        assert.ok(contract.endpoints[ep].method, `endpoint '${ep}' must have method`);
        assert.ok(contract.endpoints[ep].roles, `endpoint '${ep}' must have roles`);
      }
      assert.strictEqual(
        contract.endpoints.nodes_status,
        undefined,
        'Option A one-way architecture must not declare nodes_status callback endpoint'
      );

      // Check backend route implementations existence
      const adminGoPath = join(projectRoot, 'internal/admin/admin.go');
      const adminGoContent = readFileSync(adminGoPath, 'utf8');
      const mainGoPath = join(projectRoot, 'cmd/llmproxy/main.go');
      const mainGoContent = readFileSync(mainGoPath, 'utf8');

      for (const [name, ep] of Object.entries(contract.endpoints)) {
        if (ep.roles.includes('full')) {
          // Verify registered in internal/admin/admin.go or cmd/llmproxy/main.go
          const registered = adminGoContent.includes(ep.path) || mainGoContent.includes(ep.path);
          assert.ok(
            registered,
            `Endpoint '${name}' (${ep.path}) with role 'full' must be registered in internal/admin/admin.go or cmd/llmproxy/main.go`
          );
        }

        if (ep.roles.includes('hub')) {
          // Verify implementation file in edgeone-hub/api/
          const clean = ep.path.replace(/^\/api\//, '');
          const directFile = join(projectRoot, 'edgeone-hub/api', `${clean}.js`);
          const noParams = clean.replace(/\/:[^/]+(\/[^/]+)*/, '');
          const baseFile = join(projectRoot, 'edgeone-hub/api', `${noParams}.js`);
          const exists = existsSync(directFile) || existsSync(baseFile);
          assert.ok(
            exists,
            `Endpoint '${name}' (${ep.path}) with role 'hub' must have an implementation file in edgeone-hub/api/`
          );
        }
      }
    });
  });

  describe('T1.readonly_route_guard', () => {
    test('internal/router/readonly.go defines AllowedLiteRoutes, FullOnlyRoutes, and ValidateRegisteredRoutes', () => {
      const readonlyGoPath = join(projectRoot, 'internal/router/readonly.go');
      assert.ok(existsSync(readonlyGoPath), 'internal/router/readonly.go must exist');
      const readonlyContent = readFileSync(readonlyGoPath, 'utf8');

      assert.ok(
        readonlyContent.includes('AllowedLiteRoutes'),
        'readonly.go must define AllowedLiteRoutes'
      );
      assert.ok(
        readonlyContent.includes('FullOnlyRoutes'),
        'readonly.go must define FullOnlyRoutes'
      );
      assert.ok(
        readonlyContent.includes('ValidateRegisteredRoutes'),
        'readonly.go must define ValidateRegisteredRoutes'
      );

      // Verify specific route boundaries
      assert.ok(readonlyContent.includes('"GET /healthz"'), 'AllowedLiteRoutes must include GET /healthz');
      assert.ok(readonlyContent.includes('"POST /v1/chat/completions"'), 'AllowedLiteRoutes must include POST /v1/chat/completions');
      assert.ok(readonlyContent.includes('"/api/config"'), 'FullOnlyRoutes must include /api/config');
      assert.ok(readonlyContent.includes('"/api/admin/cooldowns"'), 'FullOnlyRoutes must include /api/admin/cooldowns');
    });
  });

  describe('T1.presets_integrity', () => {
    test('shared/presets/*.json vendor presets are valid syntax and match catalog.json', () => {
      const presetsDir = join(projectRoot, 'shared/presets');
      const allFiles = readdirSync(presetsDir);
      const presetFiles = allFiles
        .filter((f) => f.endsWith('.json') && f !== 'catalog.json')
        .sort();

      // The adapter library grows as brands are onboarded; the invariant that
      // matters is that every shipped file is indexed by catalog.json (and that
      // the historical 16-brand coverage never regresses).
      assert.ok(presetFiles.length >= 16, `Expected at least 16 preset files, found ${presetFiles.length}`);

      const catalogPath = join(presetsDir, 'catalog.json');
      const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
      assert.ok(Array.isArray(catalog.providers), 'catalog.json must have providers array');
      assert.strictEqual(catalog.providers.length, presetFiles.length, 'catalog.json must index every preset file');

      const catalogMap = new Map(catalog.providers.map((p) => [p.id, p]));

      for (const file of presetFiles) {
        const filePath = join(presetsDir, file);
        const content = readFileSync(filePath, 'utf8');
        let preset;
        try {
          preset = JSON.parse(content);
        } catch (e) {
          assert.fail(`Preset file ${file} is invalid JSON: ${e.message}`);
        }

        assert.ok(preset.id, `Preset in ${file} must have 'id'`);
        assert.ok(preset.name, `Preset in ${file} must have 'name'`);
        assert.ok(preset.protocol, `Preset in ${file} must have 'protocol'`);
        assert.ok(preset.base_url !== undefined, `Preset in ${file} must have 'base_url'`);

        const rulesStr = JSON.stringify(preset.adapter_rules || {});
        const expectedRuleHash = createHash('sha256').update(rulesStr).digest('hex').slice(0, 12);

        const catalogEntry = catalogMap.get(preset.id);
        assert.ok(catalogEntry, `Preset '${preset.id}' (${file}) not found in catalog.json`);
        assert.strictEqual(catalogEntry.rule_hash, expectedRuleHash, `rule_hash mismatch for preset ${preset.id}`);
        assert.strictEqual(catalogEntry.name, preset.name, `name mismatch for preset ${preset.id}`);
        assert.strictEqual(catalogEntry.base_url, preset.base_url, `base_url mismatch for preset ${preset.id}`);
      }
    });
  });

  test('all console dialogs stay open when a selection crosses the panel boundary', async () => {
    const source = readFileSync(join(projectRoot, 'shared/admin/js/core.js'), 'utf8');
    const html = readFileSync(join(projectRoot, 'shared/admin/admin.html'), 'utf8');
    const dialogs = new Map();
    for (const [tag] of html.matchAll(/<div\b[^>]*>/g)) {
      const classes = tag.match(/\bclass="([^"]*)"/)?.[1].split(/\s+/);
      if (!classes?.includes('dialog')) continue;
      const id = tag.match(/\bid="([^"]+)"/)?.[1];
      assert.ok(id, 'each dialog needs an ID for its close action');
      const listeners = new Map();
      dialogs.set(id, {
        id, listeners, hidden: true,
        classList: { add() {}, remove() {} },
        querySelector: () => null,
        addEventListener(type, handler) { listeners.set(type, handler); },
      });
    }
    assert.ok(dialogs.has('modelEditDialog') && dialogs.has('confirmDialog'));
    const document = {
      getElementById: (id) => dialogs.get(id) || null,
      querySelectorAll: () => [...dialogs.values()],
      addEventListener: () => {},
    };
    const { setupDialogs, confirmDialog } = runInNewContext(`${source}
      ({ setupDialogs, confirmDialog })
    `, { document, window: {} });
    setupDialogs();

    for (const [id, backdrop] of dialogs) {
      const confirmation = id === 'confirmDialog' ? confirmDialog({ message: '测试文字' }) : null;
      backdrop.hidden = false;
      const text = {};
      const dispatch = (type, target) => backdrop.listeners.get(type)?.({ target, button: 0 });

      // A drag across the panel boundary can retarget click to the shared ancestor.
      dispatch('pointerdown', text);
      dispatch('pointerup', backdrop);
      dispatch('click', backdrop);
      assert.equal(backdrop.hidden, false, `${id}: selection ending on the backdrop keeps it open`);

      dispatch('pointerdown', backdrop);
      dispatch('pointerup', text);
      dispatch('click', backdrop);
      assert.equal(backdrop.hidden, false, `${id}: drag ending inside keeps it open`);

      dispatch('pointerdown', backdrop);
      dispatch('pointercancel', backdrop);
      dispatch('click', backdrop);
      assert.equal(backdrop.hidden, false, `${id}: canceled press cannot dismiss`);

      dispatch('pointerdown', backdrop);
      dispatch('pointerup', backdrop);
      dispatch('click', backdrop);
      assert.equal(backdrop.hidden, true, `${id}: a deliberate backdrop click still dismisses`);
      if (confirmation) assert.equal(await confirmation, false);
    }
  });

  describe('T1.ui_layout_and_zero_inline_style', () => {
    test('zero inline style, zero drawer, zero left-border stripes, single listRow generator, no px literals, token-only colors, bundle under 1.5 MiB sanity ceiling', () => {
      const adminDir = join(projectRoot, 'shared/admin');
      const htmlPath = join(adminDir, 'admin.html');
      const cssPath = join(adminDir, 'css/app.css');
      const hostJsPath = join(adminDir, 'js/host.js');
      // The app controller is split into core + pages/*; the same gates run over
      // the concatenation so the assertions keep their original semantics.
      const appJsPaths = [
        join(adminDir, 'js/core.js'),
        join(adminDir, 'js/pages/overview.js'),
        join(adminDir, 'js/pages/access.js'),
        join(adminDir, 'js/pages/providers.js'),
        join(adminDir, 'js/pages/nodes.js'),
        join(adminDir, 'js/pages/models.js'),
        join(adminDir, 'js/pages/stats.js'),
        join(adminDir, 'js/pages/settings.js'),
      ];
      const usageJsPath = join(adminDir, 'js/usage.js');
      const iconsJsPath = join(adminDir, 'js/icons.js');
      const distPath = join(adminDir, 'dist/index.html');

      const html = readFileSync(htmlPath, 'utf8');
      const css = readFileSync(cssPath, 'utf8');
      const hostJs = readFileSync(hostJsPath, 'utf8');
      const appJs = appJsPaths.map((p) => readFileSync(p, 'utf8')).join('\n');
      const usageJs = readFileSync(usageJsPath, 'utf8');
      const iconsJs = readFileSync(iconsJsPath, 'utf8');

      // ---- v2 gate helpers (mirror shared/admin/build.mjs Gates 6-8; keep in sync) ----

      // Body of the listRow() generator in core.js: from "function listRow(" to its
      // balanced closing brace. It is the ONLY place allowed to assign a .row class.
      const extractListRowBody = (coreJsSrc) => {
        const marker = 'function listRow(';
        const start = coreJsSrc.indexOf(marker);
        if (start < 0) return { found: false, rest: coreJsSrc };
        // Skip the parameter list (a default like `opts = {}` holds braces of its
        // own), then brace-count the function body.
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
      };

      // Neutralize comments keeping line structure (block comments -> blanks,
      // line comments cut with a ':' guard so 'https://...' survives).
      const stripCommentsForGate = (src, isHtml) => {
        let s = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
        if (isHtml) s = s.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
        return s
          .split('\n')
          .map((l) => l.replace(/(^|[^:'"`])\/\/.*$/, (m, p1) => p1))
          .join('\n');
      };

      // Remove a top-level CSS block (selector matched by startRe) by brace counting.
      const removeCssBlocks = (src, startRe) => {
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
      };

      // Files the v2 row/px gates scan: every console JS source plus admin.html.
      const coreSrc = appJsPaths[0];
      const listRowBody = extractListRowBody(readFileSync(coreSrc, 'utf8'));
      const v2ScanTargets = [
        ...appJsPaths.map((p, i) => ({
          name: `shared/admin/js/${i === 0 ? 'core.js' : p.replace(`${adminDir}/js/`, '')}`,
          src: i === 0 ? listRowBody.rest : readFileSync(p, 'utf8'),
        })),
        { name: 'js/usage.js', src: usageJs },
        { name: 'js/icons.js', src: iconsJs },
        { name: 'js/host.js', src: hostJs },
        { name: 'admin.html', src: html },
      ];

      // 1. Zero inline style in HTML and JS
      const htmlStyleMatch = html.match(/style\s*=/i);
      assert.strictEqual(htmlStyleMatch, null, 'admin.html must have 0 style= inline attributes');

      const hostStyleMatch = hostJs.match(/style\s*=/i);
      assert.strictEqual(hostStyleMatch, null, 'host.js must have 0 style= inline attributes');

      const appStyleMatch = appJs.match(/style\s*=/i);
      assert.strictEqual(appStyleMatch, null, 'admin console js (core + pages/*) must have 0 style= inline attributes');

      const usageStyleMatch = usageJs.match(/style\s*=/i);
      assert.strictEqual(usageStyleMatch, null, 'usage.js must have 0 style= inline attributes');

      const stylePropMatch = appJs.match(/\.style\.[a-zA-Z]+/i) || hostJs.match(/\.style\.[a-zA-Z]+/i) || usageJs.match(/\.style\.[a-zA-Z]+/i);
      assert.strictEqual(stylePropMatch, null, 'JS must have 0 .style.xxx property manipulations (use [hidden])');

      // 2. Zero drawer in HTML, CSS, JS
      const drawerHtml = html.match(/class\s*=\s*["'][^"']*\bdrawer\b/i);
      assert.strictEqual(drawerHtml, null, 'admin.html must have 0 .drawer classes');

      const drawerCss = css.match(/\.drawer\b/i);
      assert.strictEqual(drawerCss, null, 'app.css must have 0 .drawer classes');

      const drawerJs = appJs.match(/\bdrawer\b/i) || hostJs.match(/\bdrawer\b/i);
      assert.strictEqual(drawerJs, null, 'JS must have 0 drawer components');

      // 3. Zero left-border stripes in CSS
      const leftBorderMatch = css.match(/border-left\s*:\s*[^;]*(#|rgb|hsl|var\(--)/i);
      assert.strictEqual(leftBorderMatch, null, 'app.css must have 0 colored left-border stripes');

      // 4. Single list-row generator (v2 §4.1): every .row comes from listRow().
      assert.ok(listRowBody.found, 'core.js must define the listRow() generator');
      const rowRes = [/className\s*=\s*['"`]row(?![\w-])/, /class\s*=\s*["']row(?![\w-])/];
      for (const t of v2ScanTargets) {
        for (const re of rowRes) {
          const m = t.src.match(re);
          assert.strictEqual(
            m,
            null,
            `hand-written .row in ${t.name} (${m ? m[0] : ''}); generate rows with listRow() (core.js, v2 §4.1)`
          );
        }
      }

      // 5. No px literals in JS / HTML (v2 §1.4: sizes come from tokens; comments exempt)
      const pxRe = /\b\d+(?:\.\d+)?px\b/i;
      for (const t of v2ScanTargets) {
        const scanned = stripCommentsForGate(t.src, t.name === 'admin.html');
        const line = scanned.split('\n').find((l) => pxRe.test(l));
        assert.strictEqual(
          line,
          undefined,
          `px literal in ${t.name}: "${line ? line.trim().slice(0, 120) : ''}". Sizes come from app.css tokens.`
        );
      }

      // 6. Token-only colors (v2 §2): app.css carries color literals only inside
      // :root and the dark-theme token blocks.
      const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, ' ');
      const cssNoTokens = removeCssBlocks(
        removeCssBlocks(cssNoComments, ':root[^{}]*\\{'),
        '@media[^{]*prefers-color-scheme[^{]*\\{',
      );
      const colorLine = cssNoTokens.split('\n').find((l) => /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/i.test(l));
      assert.strictEqual(
        colorLine,
        undefined,
        `color literal outside :root/dark tokens in app.css: "${colorLine ? colorLine.trim().slice(0, 120) : ''}". Add a token in :root instead.`
      );

      // 7. Dist bundle stays under a sanity ceiling (1.5 MiB).
      //    This file is a STATIC asset, not part of the edge script, so its size
      //    is not a platform constraint. 一代 ships 648 KB of edge JS on the same
      //    platform without trouble, so the old 384 KiB cap was never measuring
      //    the real limit — only a runaway inlining accident should fail here.
      assert.ok(statSync(distPath), 'shared/admin/dist/index.html must exist');
      const stat = statSync(distPath);
      assert.ok(
        stat.size <= 1572864,
        `shared/admin/dist/index.html size (${stat.size} bytes) exceeds the 1.5 MiB sanity ceiling`
      );
    });
  });

  describe('T1.hub_export_guard', () => {
    test('edgeone-hub has no /v1/ traffic proxy and projection.js strictly filters origin === "local"', async () => {
      const hubDir = join(projectRoot, 'edgeone-hub');

      // 1. Recursive scan of edgeone-hub to assert no /v1/ routes or proxy files
      function scanDir(dir) {
        const entries = readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = join(dir, entry.name);
          if (entry.isDirectory()) {
            assert.strictEqual(
              entry.name.toLowerCase() === 'v1',
              false,
              `Found illegal /v1/ directory in hub: ${fullPath}`
            );
            scanDir(fullPath);
          } else if (entry.isFile()) {
            assert.strictEqual(
              entry.name.toLowerCase().includes('v1'),
              false,
              `Found illegal v1 file in hub: ${fullPath}`
            );

            // Check file content for proxy route registration
            const content = readFileSync(fullPath, 'utf8');
            const v1ProxyRegex = /["']\/v1\/(?:chat\/completions|messages|responses|models)["']/i;
            assert.strictEqual(
              v1ProxyRegex.test(content),
              false,
              `Found /v1/ proxy traffic route in ${fullPath}`
            );
          }
        }
      }
      scanDir(hubDir);

      // 2. projection.js AST / source code check for origin === 'local'
      const projectionPath = join(hubDir, 'lib/projection.js');
      const projectionSrc = readFileSync(projectionPath, 'utf8');
      assert.ok(
        projectionSrc.includes("origin === 'local'") || projectionSrc.includes('origin === "local"'),
        'projection.js must physically check for origin === "local"'
      );

      // 3. Functional behavior test of projectConfigForNode
      const { projectConfigForNode } = await import(projectionPath);
      const testConfig = {
        providers: {
          hub_public: {
            id: 'hub_public',
            name: 'Hub Public Provider',
            origin: 'vault',
            enabled: true,
            api_keys: [
              { label: 'shared-key', key: 'sk-shared-12345678', origin: 'vault', enabled: true },
              { label: 'local-key', key: 'sk-local-secret-999', origin: 'local', enabled: true },
            ],
          },
          hub_private: {
            id: 'hub_private',
            name: 'Hub Private Provider',
            origin: 'local',
            enabled: true,
            api_keys: [
              { label: 'private-key', key: 'sk-private-11111111', origin: 'local', enabled: true },
            ],
          },
        },
        agent_models: {
          'test-model': {
            enabled: true,
            candidates: [
              { provider: 'hub_public', key_label: 'shared-key', enabled: true },
              { provider: 'hub_private', key_label: 'private-key', enabled: true },
            ],
          },
        },
        settings: {
          client_key: 'sk-test-client',
        },
      };

      const node = {
        id: 'node_test',
        scope: { providers: ['*'], models: ['*'] },
      };

      const projected = projectConfigForNode(node, testConfig, {});

      // Physical zero-leak asserts
      assert.strictEqual(projected.providers.hub_private, undefined, 'Provider with origin="local" must NEVER be projected');
      assert.ok(projected.providers.hub_public, 'Public provider must be projected');
      assert.strictEqual(projected.providers.hub_public.api_keys.length, 1, 'Only vault keys can be projected');
      assert.strictEqual(projected.providers.hub_public.api_keys[0].label, 'shared-key');
      assert.strictEqual(projected.providers.hub_public.api_keys[0].key, 'sk-shared-12345678');

      // Candidate targeting private provider must be stripped
      const modelCandidates = projected.agent_models['test-model'].candidates;
      assert.strictEqual(modelCandidates.length, 1, 'Candidates referencing local providers must be stripped');
      assert.strictEqual(modelCandidates[0].provider, 'hub_public');
    });

    test('pure Web Standard gate: edgeone-hub/lib, edgeone-hub/api, and edge-functions have zero node: imports and zero Buffer', () => {
      const dirsToScan = [
        join(projectRoot, 'edgeone-hub/lib'),
        join(projectRoot, 'edgeone-hub/api'),
        join(projectRoot, 'edge-functions'),
      ];

      const forbiddenPatterns = [
        { regex: /["']node:[a-z]/i, desc: 'node:* builtin import' },
        { regex: /\brequire\s*\(/, desc: 'require(...)' },
        { regex: /\bBuffer\.(from|alloc)\b/, desc: 'Buffer.from/alloc' },
        { regex: /\bprocess\.cwd\b/, desc: 'process.cwd' },
      ];

      function scanFiles(dir) {
        const entries = readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = join(dir, entry.name);
          if (entry.isDirectory()) {
            scanFiles(fullPath);
          } else if (entry.isFile() && entry.name.endsWith('.js')) {
            const content = readFileSync(fullPath, 'utf8');

            // For edge-functions, assert zero boundary escaping (no ../edgeone-hub)
            if (fullPath.includes('/edge-functions/')) {
              assert.strictEqual(
                content.includes('../edgeone-hub'),
                false,
                `Found boundary escaping reference '../edgeone-hub' in ${fullPath}`
              );
            }

            for (const { regex, desc } of forbiddenPatterns) {
              const matched = regex.test(content);
              assert.strictEqual(
                matched,
                false,
                `Forbidden Node-specific API '${desc}' detected in ${fullPath}`
              );
            }
          }
        }
      }

      for (const d of dirsToScan) {
        scanFiles(d);
      }
    });

    test('edge-functions route files forbid export * from and explicitly declare onRequest handler', () => {
      const edgeFuncDir = join(projectRoot, 'edge-functions');

      function scanDir(dir) {
        const entries = readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = join(dir, entry.name);
          if (entry.isDirectory()) {
            if (entry.name === '_hub') continue;
            scanDir(fullPath);
          } else if (entry.isFile() && entry.name.endsWith('.js')) {
            const content = readFileSync(fullPath, 'utf8');

            // 1. Edge functions route entry files must NOT use 'export * from'
            assert.strictEqual(
              /export\s+\*\s+from/i.test(content),
              false,
              `Found forbidden 'export * from' in route file: ${fullPath}. EdgeOne AST scanner requires explicit handler declarations.`
            );

            // 2. Must explicitly declare export (async )?function onRequest
            assert.ok(
              /export\s+(?:async\s+)?function\s+onRequest\b/.test(content),
              `Route file must explicitly declare 'export (async )?function onRequest': ${fullPath}`
            );
          }
        }
      }

      scanDir(edgeFuncDir);
    });
  });

});
