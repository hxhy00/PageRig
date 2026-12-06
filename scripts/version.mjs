#!/usr/bin/env node
/**
 * Keep the package, extension, and MCP Registry versions in sync.
 *
 *   node scripts/version.mjs set 0.2.0
 *   node scripts/version.mjs check            # expects package.json version
 *   node scripts/version.mjs check 0.2.0      # expects a release tag version
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_PATH = path.join(ROOT, 'package.json');
const LOCK_PATH = path.join(ROOT, 'package-lock.json');
const MANIFEST_PATH = path.join(ROOT, 'extension/manifest.json');
const SERVER_PATH = path.join(ROOT, 'server.json');
// Chrome extension versions must be stable numeric versions; keep all three
// metadata files on the same format.
const SEMVER = /^\d+\.\d+\.\d+$/;

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** Replace only the version string so hand-formatted JSON keeps its layout. */
function writeJsonVersion(file, version, all = false) {
  const text = readFileSync(file, 'utf8');
  let replaced = 0;
  const next = text.replace(/"version":\s*"[^"]+"/g, (match) => {
    replaced++;
    return !all && replaced > 1 ? match : `"version": "${version}"`;
  });
  if (!replaced) throw new Error(`version_not_found: ${file}`);
  writeFileSync(file, next);
}

function setVersion(version) {
  if (!SEMVER.test(version)) {
    throw new Error(`invalid_version: ${version}`);
  }

  const pkg = readJson(PACKAGE_PATH);
  pkg.version = version;
  writeJson(PACKAGE_PATH, pkg);

  const lock = readJson(LOCK_PATH);
  lock.version = version;
  if (lock.packages?.['']) lock.packages[''].version = version;
  writeJson(LOCK_PATH, lock);

  writeJsonVersion(MANIFEST_PATH, version);
  writeJsonVersion(SERVER_PATH, version, true);

  console.log(`version set to ${version}`);
}

function checkVersion(expected) {
  const pkg = readJson(PACKAGE_PATH);
  const version = expected || pkg.version;
  if (!SEMVER.test(version)) {
    throw new Error(`invalid_version: ${version}`);
  }

  const problems = [];
  if (pkg.version !== version) problems.push(`package.json: ${pkg.version} !== ${version}`);

  const lock = readJson(LOCK_PATH);
  if (lock.version !== version) problems.push(`package-lock.json: ${lock.version} !== ${version}`);
  if (lock.packages?.['']?.version !== version) {
    problems.push(`package-lock.json packages[""]: ${lock.packages?.['']?.version} !== ${version}`);
  }

  const manifest = readJson(MANIFEST_PATH);
  if (manifest.version !== version) problems.push(`extension/manifest.json: ${manifest.version} !== ${version}`);

  const server = readJson(SERVER_PATH);
  if (server.version !== version) problems.push(`server.json: ${server.version} !== ${version}`);
  for (const item of server.packages || []) {
    if (item.version !== version) {
      problems.push(`server.json package ${item.identifier}: ${item.version} !== ${version}`);
    }
  }
  if (pkg.mcpName !== server.name) {
    problems.push(`mcpName: ${pkg.mcpName} !== server.name: ${server.name}`);
  }

  if (problems.length) {
    for (const problem of problems) console.error(`version: ${problem}`);
    process.exitCode = 1;
    return;
  }
  console.log(`version check passed: ${version}`);
}

const [command, value] = process.argv.slice(2);
try {
  if (command === 'set') {
    if (!value) throw new Error('usage: node scripts/version.mjs set <version>');
    setVersion(value);
  } else if (command === 'check') {
    checkVersion(value);
  } else {
    throw new Error('usage: node scripts/version.mjs <set|check> [version]');
  }
} catch (error) {
  console.error(String(error.message || error));
  process.exitCode = 1;
}
