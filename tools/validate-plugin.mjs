import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const errors = [];

function fail(message) {
  errors.push(message);
}

function readJson(relPath) {
  const full = path.join(root, relPath);
  if (!existsSync(full)) {
    fail(`Missing required file: ${relPath}`);
    return null;
  }
  try {
    return JSON.parse(readFileSync(full, 'utf8'));
  } catch (error) {
    fail(`Invalid JSON in ${relPath}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function checkExecutable(relPath) {
  const full = path.join(root, relPath);
  if (!existsSync(full)) {
    fail(`Missing executable script: ${relPath}`);
    return;
  }
  try {
    accessSync(full, constants.X_OK);
  } catch {
    fail(`Script is not executable (chmod +x required): ${relPath}`);
  }
}

// 1. Validate plugin.json against Antigravity v1 plugin schema (additionalProperties: false)
const ALLOWED_MANIFEST_KEYS = new Set([
  '$schema',
  'author',
  'description',
  'disabled',
  'displayName',
  'extensions',
  'homepage',
  'keywords',
  'license',
  'logo',
  'name',
  'repository',
  'skills',
  'suggestedPrompts',
  'version',
]);

const manifest = readJson('plugin.json');
if (manifest !== null) {
  for (const key of Object.keys(manifest)) {
    if (!ALLOWED_MANIFEST_KEYS.has(key)) {
      fail(`plugin.json: unknown property "${key}" (disallowed by Antigravity v1 schema)`);
    }
  }
  if (typeof manifest.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(manifest.name)) {
    fail('plugin.json: "name" must be lowercase kebab-case');
  }
  if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+/.test(manifest.version)) {
    fail('plugin.json: "version" must be valid semver');
  }
  if (typeof manifest.description !== 'string' || manifest.description.trim().length === 0) {
    fail('plugin.json: "description" must be a non-empty string');
  }
  if (Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length > 3) {
    fail('plugin.json: "suggestedPrompts" allows at most 3 items');
  }
  if (typeof manifest.logo === 'string') {
    if (!existsSync(path.join(root, manifest.logo))) {
      fail(`plugin.json: logo path does not exist: ${manifest.logo}`);
    }
  }
}

// 2. Validate mcp_config.json
const mcpConfig = readJson('mcp_config.json');
if (mcpConfig !== null) {
  if (typeof mcpConfig.mcpServers !== 'object' || mcpConfig.mcpServers === null) {
    fail('mcp_config.json: missing "mcpServers" object');
  } else {
    for (const [serverKey, serverDef] of Object.entries(mcpConfig.mcpServers)) {
      if (serverDef.env !== undefined && typeof serverDef.env === 'object' && serverDef.env !== null) {
        if ('PLUGIN_ROOT' in serverDef.env || 'PLUGIN_DATA' in serverDef.env) {
          fail(`mcp_config.json: server "${serverKey}" must not duplicate PLUGIN_ROOT or PLUGIN_DATA in env`);
        }
      }
      if (Array.isArray(serverDef.args)) {
        for (const arg of serverDef.args) {
          if (typeof arg === 'string' && arg.startsWith('${PLUGIN_ROOT}/')) {
            const rel = arg.slice('${PLUGIN_ROOT}/'.length);
            checkExecutable(rel);
          }
        }
      }
    }
  }
}

// 3. Validate hooks.json structure (named hook groups per Antigravity docs)
const hooksConfig = readJson('hooks.json');
if (hooksConfig !== null) {
  if (typeof hooksConfig !== 'object' || Array.isArray(hooksConfig)) {
    fail('hooks.json: top-level must be an object mapping hook group names to event configs');
  } else {
    const matcherEvents = new Set(['PreToolUse', 'PostToolUse']);
    const flatEvents = new Set(['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']);
    const groupEntries = Object.entries(hooksConfig);
    if (groupEntries.length === 0) {
      fail('hooks.json: must define at least one named hook group');
    }

    for (const [groupName, groupDef] of groupEntries) {
      if (typeof groupDef !== 'object' || groupDef === null || Array.isArray(groupDef)) {
        fail(`hooks.json: hook group "${groupName}" must be an object`);
        continue;
      }
      for (const [eventName, entries] of Object.entries(groupDef)) {
        if (eventName === 'enabled') {
          if (typeof entries !== 'boolean') {
            fail(`hooks.json: "${groupName}.enabled" must be boolean`);
          }
          continue;
        }
        if (!Array.isArray(entries)) {
          fail(`hooks.json: "${groupName}.${eventName}" must be an array`);
          continue;
        }
        if (matcherEvents.has(eventName)) {
          for (const group of entries) {
            if (typeof group.matcher !== 'string' || !Array.isArray(group.hooks)) {
              fail(
                `hooks.json: "${groupName}.${eventName}" entries must have { matcher, hooks: [...] }`,
              );
              continue;
            }
            for (const handler of group.hooks) {
              validateHookHandler(`${groupName}.${eventName}`, handler);
            }
          }
        } else if (flatEvents.has(eventName)) {
          for (const handler of entries) {
            if ('matcher' in handler) {
              fail(
                `hooks.json: "${groupName}.${eventName}" must use a flat handler array without "matcher"`,
              );
            }
            validateHookHandler(`${groupName}.${eventName}`, handler);
          }
        } else {
          fail(`hooks.json: unknown hook event "${groupName}.${eventName}"`);
        }
      }
    }
  }
}

function validateHookHandler(eventName, handler) {
  if (handler.type !== 'command' || typeof handler.command !== 'string') {
    fail(`hooks.json: "${eventName}" handler must have type: "command" and string command`);
    return;
  }
  const match = /\.\/scripts\/[\w.-]+/.exec(handler.command);
  if (match !== null) {
    checkExecutable(match[0].slice(2));
  }
}

// 4. Validate skills/<name>/SKILL.md frontmatter & limits
const skillsDir = path.join(root, 'skills');
if (!existsSync(skillsDir)) {
  fail('Missing skills/ directory');
} else {
  for (const entry of readdirSync(skillsDir)) {
    const skillDir = path.join(skillsDir, entry);
    if (!statSync(skillDir).isDirectory()) {
      continue;
    }
    const skillFile = path.join(skillDir, 'SKILL.md');
    if (!existsSync(skillFile)) {
      fail(`skills/${entry}: missing SKILL.md`);
      continue;
    }
    const bytes = statSync(skillFile).size;
    if (bytes > 24 * 1024) {
      fail(`skills/${entry}/SKILL.md exceeds 24KB limit (${bytes} bytes)`);
    }
    const content = readFileSync(skillFile, 'utf8');
    const fmMatch = /^---\n([\s\S]*?)\n---\n/.exec(content);
    if (fmMatch === null || fmMatch[1] === undefined) {
      fail(`skills/${entry}/SKILL.md: missing YAML frontmatter`);
      continue;
    }
    const fm = fmMatch[1];
    const nameMatch = /^name:\s*(.+)$/m.exec(fm);
    const descMatch = /^description:\s*(.+)$/m.exec(fm);
    const parsedName = nameMatch?.[1]?.trim();
    const parsedDesc = descMatch?.[1]?.trim();
    if (parsedName !== entry) {
      fail(`skills/${entry}/SKILL.md: frontmatter name "${parsedName ?? ''}" must match directory "${entry}"`);
    }
    if (parsedDesc === undefined || parsedDesc.length === 0 || parsedDesc.length > 1024) {
      fail(`skills/${entry}/SKILL.md: description must be 1..1024 chars`);
    }

    const scriptsSubdir = path.join(skillDir, 'scripts');
    if (existsSync(scriptsSubdir)) {
      for (const scriptName of readdirSync(scriptsSubdir)) {
        if (scriptName.endsWith('.sh')) {
          checkExecutable(path.join('skills', entry, 'scripts', scriptName));
        }
      }
    }
  }
}

// 5. Validate required assets and bundled runtime scripts
for (const asset of ['assets/logo.svg', 'assets/logo.webp', 'assets/template.html']) {
  if (!existsSync(path.join(root, asset))) {
    fail(`Missing required asset: ${asset}`);
  }
}
for (const bundle of [
  'scripts/mcp-server.mjs',
  'scripts/hook-runner.mjs',
  'scripts/statusline.mjs',
  'scripts/headless-runner.mjs',
]) {
  checkExecutable(bundle);
}

if (errors.length > 0) {
  process.stderr.write(`Plugin validation FAILED (${errors.length} error(s)):\n`);
  for (const err of errors) {
    process.stderr.write(`  - ${err}\n`);
  }
  process.exit(1);
}

process.stdout.write('Plugin validation PASSED (plugin.json, mcp_config.json, hooks.json, skills/, assets/, scripts/).\n');
