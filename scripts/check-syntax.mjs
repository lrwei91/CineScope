#!/usr/bin/env node

import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT_FILES = ['app.js', 'share.js'];
const SOURCE_DIRS = ['js', 'scripts'];
const PINNED_ASSET_PATTERN = /^(?:favicon\.(?:svg|png)|assets\/icons\/|manifest\.webmanifest$)/;

async function collectJavaScriptFiles(rootDir, relativeDir) {
    const absoluteDir = path.join(rootDir, relativeDir);
    const entries = await readdir(absoluteDir, { withFileTypes: true });
    const files = [];

    for (const entry of entries) {
        const relativePath = path.join(relativeDir, entry.name);
        if (entry.isDirectory()) {
            files.push(...(await collectJavaScriptFiles(rootDir, relativePath)));
        } else if (entry.isFile() && /\.(?:js|mjs)$/.test(entry.name)) {
            files.push(relativePath);
        }
    }

    return files;
}

/**
 * 剥离 JS 单行/块注释（保留字符串与模板字面量内容），防止注释内旧 import 误报。
 * @param {string} source
 * @returns {string}
 */
export function stripJavaScriptComments(source) {
    let result = '';
    let i = 0;
    const len = source.length;
    while (i < len) {
        const ch = source[i];
        const next = source[i + 1];

        if (ch === "'" || ch === '"' || ch === '`') {
            const quote = ch;
            result += ch;
            i += 1;
            while (i < len) {
                const c = source[i];
                result += c;
                if (c === '\\' && i + 1 < len) {
                    result += source[i + 1];
                    i += 2;
                    continue;
                }
                i += 1;
                if (c === quote) {
                    break;
                }
            }
            continue;
        }

        if (ch === '/' && next === '/') {
            while (i < len && source[i] !== '\n') {
                i += 1;
            }
            continue;
        }

        if (ch === '/' && next === '*') {
            i += 2;
            while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
                if (source[i] === '\n') {
                    result += '\n';
                }
                i += 1;
            }
            i += 2;
            continue;
        }

        result += ch;
        i += 1;
    }
    return result;
}

function stripHtmlComments(source) {
    return source.replace(/<!--[\s\S]*?-->/g, '');
}

function normalizeQueryString(query) {
    if (!query) {
        return '(none)';
    }
    const params = new URLSearchParams(query);
    const sorted = [...params.entries()].sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    if (sorted.length === 0) {
        return '(none)';
    }
    return new URLSearchParams(sorted).toString();
}

function normalizeAssetTarget(fromFile, rawUrl) {
    const [rawPath, query = ''] = rawUrl.split('?');
    if (!rawPath || /^(?:https?:|data:|blob:|\/\/)/i.test(rawPath)) {
        return null;
    }
    const normalizedFrom = fromFile.replaceAll(path.sep, '/');
    const cleanPath = rawPath.startsWith('/')
        ? path.posix.normalize(rawPath.slice(1))
        : path.posix.normalize(path.posix.join(path.posix.dirname(normalizedFrom), rawPath));
    const params = new URLSearchParams(query);
    return {
        target: cleanPath,
        version: params.get('v') || '(none)',
        queryKey: normalizeQueryString(query)
    };
}

function extractAssetUrls(relativeFile, content) {
    const urls = [];
    if (relativeFile.endsWith('.html')) {
        const cleanHtml = stripHtmlComments(content);
        const attrPattern = /\b(?:src|href)\s*=\s*['"]([^'"]+?\.(?:js|mjs|css|webp|png|svg|webmanifest)(?:\?[^'"]*)?)['"]/gi;
        let match;
        while ((match = attrPattern.exec(cleanHtml)) !== null) {
            urls.push(match[1]);
        }
        return urls;
    }

    const cleanJs = stripJavaScriptComments(content);
    const jsPatterns = [
        /\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+?\.(?:js|mjs)(?:\?[^'"]*)?)['"]/g,
        /\bimport\s*\(\s*['"]([^'"]+?\.(?:js|mjs)(?:\?[^'"]*)?)['"]\s*\)/g
    ];
    for (const pattern of jsPatterns) {
        let match;
        while ((match = pattern.exec(cleanJs)) !== null) {
            urls.push(match[1]);
        }
    }
    return urls;
}

/**
 * 扫描 index.html、app.js、share.js 与递归 js/ 目录全部模块的资源引用版本：
 * 1) 同一资源跨文件完整 query 参数必须一致；
 * 2) 非固定版本资源（排除 favicon / assets/icons / manifest）必须与入口 app.js 的 ?v= 主版本一致。
 * @param {string} [rootDir]
 * @returns {Promise<{ ok: boolean, assetCount: number, fileCount: number, entryVersion: string|null, conflicts: Array<object>, versionMismatches: Array<object> }>}
 */
export async function checkAssetQueryVersions(rootDir = ROOT_DIR) {
    const jsFiles = await collectJavaScriptFiles(rootDir, 'js');
    const filesToScan = ['index.html', ...ROOT_FILES, ...jsFiles.map((file) => file.replaceAll(path.sep, '/'))];
    const refMap = new Map();

    for (const relativeFile of filesToScan) {
        const content = await readFile(path.join(rootDir, relativeFile), 'utf8');
        const urls = extractAssetUrls(relativeFile, content);
        for (const rawUrl of urls) {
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
                version: parsed.version,
                queryKey: parsed.queryKey
            });
        }
    }

    const appRef = refMap.get('app.js')?.find((ref) => ref.from === 'index.html');
    const entryVersion = appRef && appRef.version !== '(none)' ? appRef.version : null;

    const conflicts = [];
    const versionMismatches = [];

    for (const [target, refs] of [...refMap.entries()].sort()) {
        const queryKeys = new Set(refs.map((ref) => ref.queryKey));
        if (queryKeys.size > 1) {
            conflicts.push({ target, refs });
        }
        if (entryVersion && !PINNED_ASSET_PATTERN.test(target)) {
            for (const ref of refs) {
                if (ref.version !== entryVersion) {
                    versionMismatches.push({ target, entryVersion, ref });
                }
            }
        }
    }

    return {
        ok: conflicts.length === 0 && versionMismatches.length === 0,
        assetCount: refMap.size,
        fileCount: filesToScan.length,
        entryVersion,
        conflicts,
        versionMismatches
    };
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
    const sourceGroups = await Promise.all(SOURCE_DIRS.map((dir) => collectJavaScriptFiles(ROOT_DIR, dir)));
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

    const report = await checkAssetQueryVersions(ROOT_DIR);
    if (!report.ok) {
        if (report.conflicts.length > 0) {
            process.stderr.write('Asset/module query version conflict detected:\n');
            for (const conflict of report.conflicts) {
                process.stderr.write(`  ${conflict.target}\n`);
                for (const ref of conflict.refs) {
                    process.stderr.write(`    ${ref.queryKey.padEnd(18)} <- ${ref.from} (${ref.raw})\n`);
                }
            }
        }
        if (report.versionMismatches.length > 0) {
            process.stderr.write(`Asset/module ?v= does not match entry app.js?v=${report.entryVersion}:\n`);
            for (const mismatch of report.versionMismatches) {
                process.stderr.write(`  ${mismatch.ref.version.padEnd(14)} <- ${mismatch.ref.from} (${mismatch.ref.raw})\n`);
            }
        }
        process.exitCode = 1;
    } else {
        console.log(`Asset ?v= version check passed (${report.assetCount} assets across ${report.fileCount} files, entry v=${report.entryVersion}).`);
    }
}
