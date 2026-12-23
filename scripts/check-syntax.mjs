#!/usr/bin/env node

import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT_FILES = ['app.js', 'share.js'];
const SOURCE_DIRS = ['js', 'scripts'];

async function collectJavaScriptFiles(relativeDir) {
    const absoluteDir = path.join(ROOT_DIR, relativeDir);
    const entries = await readdir(absoluteDir, { withFileTypes: true });
    const files = [];

    for (const entry of entries) {
        const relativePath = path.join(relativeDir, entry.name);
        if (entry.isDirectory()) {
            files.push(...(await collectJavaScriptFiles(relativePath)));
        } else if (entry.isFile() && /\.(?:js|mjs)$/.test(entry.name)) {
            files.push(relativePath);
        }
    }

    return files;
}

function normalizeAssetTarget(fromFile, rawUrl) {
    const [rawPath, query = ''] = rawUrl.split('?');
    if (!rawPath || /^(?:https?:|data:|blob:|\/\/)/i.test(rawPath)) {
        return null;
    }
    const cleanPath = rawPath.startsWith('/')
        ? path.posix.normalize(rawPath.slice(1))
        : path.posix.normalize(path.posix.join(path.posix.dirname(fromFile.replaceAll(path.sep, '/')), rawPath));
    const versionMatch = query.match(/(?:^|&)v=([^&]+)/);
    return {
        target: cleanPath,
        version: versionMatch ? versionMatch[1] : '(none)'
    };
}

async function checkAssetQueryVersions() {
    const moduleEntries = await readdir(path.join(ROOT_DIR, 'js/modules'), { withFileTypes: true });
    const moduleFiles = moduleEntries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
        .map((entry) => path.posix.join('js/modules', entry.name));
    const filesToScan = ['index.html', ...ROOT_FILES, ...moduleFiles];

    const refMap = new Map();
    const assetPattern = /(?:from\s+|import\s*\(|(?:src|href)=)['"]([^'"]+?\.(?:js|css|webp|png|svg|webmanifest)(?:\?[^'"]*)?)['"]/g;

    for (const relativeFile of filesToScan) {
        const content = await readFile(path.join(ROOT_DIR, relativeFile), 'utf8');
        let match;
        while ((match = assetPattern.exec(content)) !== null) {
            const rawUrl = match[1];
            const parsed = normalizeAssetTarget(relativeFile, rawUrl);
            if (!parsed) {
                continue;
            }
            if (!refMap.has(parsed.target)) {
                refMap.set(parsed.target, []);
            }
            refMap.get(parsed.target).push({
                from: relativeFile,
                raw: rawUrl,
                version: parsed.version
            });
        }
    }

    const conflicts = [];
    for (const [target, refs] of [...refMap.entries()].sort()) {
        const versions = new Set(refs.map((ref) => ref.version));
        if (versions.size > 1) {
            conflicts.push({ target, refs });
        }
    }

    if (conflicts.length > 0) {
        process.stderr.write('Asset/module ?v= version mismatch detected:\n');
        for (const conflict of conflicts) {
            process.stderr.write(`  ${conflict.target}\n`);
            for (const ref of conflict.refs) {
                process.stderr.write(`    ${ref.version.padEnd(14)} <- ${ref.from} (${ref.raw})\n`);
            }
        }
        process.exitCode = 1;
        return false;
    }

    console.log(`Asset ?v= version check passed (${refMap.size} assets across ${filesToScan.length} files).`);
    return true;
}

const sourceGroups = await Promise.all(SOURCE_DIRS.map(collectJavaScriptFiles));
const files = [...ROOT_FILES, ...sourceGroups.flat()].sort();

for (const file of files) {
    const result = spawnSync(process.execPath, ['--check', file], {
        cwd: ROOT_DIR,
        encoding: 'utf8'
    });
    if (result.status !== 0) {
        process.stderr.write(result.stderr || result.stdout || `Syntax check failed: ${file}\n`);
        process.exit(result.status || 1);
    }
}

console.log(`Syntax check passed (${files.length} files).`);

const versionsOk = await checkAssetQueryVersions();
if (!versionsOk) {
    process.exitCode = 1;
}
