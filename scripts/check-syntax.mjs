#!/usr/bin/env node

import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT_FILES = ['app.js', 'share.js'];
const SYNTAX_EXTRA_ROOT_FILES = ['sw.js'];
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

const REGEX_PREFIX_KEYWORDS = new Set([
    'return', 'case', 'throw', 'in', 'of', 'instanceof', 'typeof', 'void',
    'delete', 'new', 'yield', 'await', 'else', 'do'
]);
const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

/**
 * 词法扫描 JS 代码，跳过注释、正则字面量与非模块字符串内容，生成精简 token 列表。
 * @param {string} source
 * @returns {Array<{ type: 'word'|'string'|'punct'|'template-expr'|'regex', value: string, expressions?: Array<string> }>}
 */
function tokenizeJavaScript(source) {
    const tokens = [];
    let i = 0;
    const len = source.length;

    const createRegexState = () => ({
        canStartRegex: true,
        prevWasDot: false,
        pendingControlParen: false,
        parenStack: []
    });

    const onWord = (state, word) => {
        if (state.prevWasDot) {
            // 成员属性名（如 stats.in / total）不视为关键字，其后 / 为除号。
            state.canStartRegex = false;
            state.pendingControlParen = false;
            state.prevWasDot = false;
            return;
        }
        state.canStartRegex = REGEX_PREFIX_KEYWORDS.has(word);
        state.pendingControlParen = CONTROL_PAREN_KEYWORDS.has(word);
        state.prevWasDot = false;
    };

    const onLiteral = (state) => {
        state.canStartRegex = false;
        state.pendingControlParen = false;
        state.prevWasDot = false;
    };

    const onPunct = (state, ch, isIncrement) => {
        if (isIncrement) {
            state.canStartRegex = false;
            state.pendingControlParen = false;
            state.prevWasDot = false;
            return;
        }
        if (ch === '.') {
            state.canStartRegex = false;
            state.pendingControlParen = false;
            state.prevWasDot = true;
            return;
        }
        state.prevWasDot = false;
        if (ch === '(') {
            state.parenStack.push(state.pendingControlParen);
            state.pendingControlParen = false;
            state.canStartRegex = true;
            return;
        }
        state.pendingControlParen = false;
        if (ch === ')') {
            // 仅 if/while/for/with 头部闭合括号后允许正则，普通调用/分组括号后 / 为除号。
            state.canStartRegex = state.parenStack.pop() === true;
            return;
        }
        if (ch === ']') {
            state.canStartRegex = false;
            return;
        }
        state.canStartRegex = true;
    };

    const readQuoted = (quote) => {
        let value = '';
        i += 1;
        while (i < len) {
            const ch = source[i];
            if (ch === '\\' && i + 1 < len) {
                value += source[i + 1];
                i += 2;
                continue;
            }
            if (ch === quote) {
                i += 1;
                break;
            }
            value += ch;
            i += 1;
        }
        return value;
    };

    const readRegex = () => {
        let value = '/';
        let inClass = false;
        i += 1;
        while (i < len) {
            const ch = source[i];
            if (ch === '\n' || ch === '\r') {
                break;
            }
            if (ch === '\\' && i + 1 < len) {
                value += ch + source[i + 1];
                i += 2;
                continue;
            }
            if (ch === '[') {
                inClass = true;
            } else if (ch === ']' && inClass) {
                inClass = false;
            } else if (ch === '/' && !inClass) {
                value += '/';
                i += 1;
                while (i < len && /[a-z]/i.test(source[i])) {
                    value += source[i];
                    i += 1;
                }
                break;
            }
            value += ch;
            i += 1;
        }
        return value;
    };

    const readTemplate = () => {
        let value = '';
        const expressions = [];
        i += 1;
        while (i < len) {
            const ch = source[i];
            if (ch === '\\' && i + 1 < len) {
                value += source[i + 1];
                i += 2;
                continue;
            }
            if (ch === '`') {
                i += 1;
                break;
            }
            if (ch === '$' && source[i + 1] === '{') {
                const exprStart = i + 2;
                let depth = 1;
                const exprState = createRegexState();
                i += 2;
                while (i < len && depth > 0) {
                    const c = source[i];
                    const n = source[i + 1];
                    if (/\s/.test(c)) {
                        i += 1;
                    } else if (c === "'" || c === '"') {
                        readQuoted(c);
                        onLiteral(exprState);
                    } else if (c === '`') {
                        readTemplate();
                        onLiteral(exprState);
                    } else if (c === '/' && n === '/') {
                        while (i < len && source[i] !== '\n') i += 1;
                    } else if (c === '/' && n === '*') {
                        i += 2;
                        while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
                        i += 2;
                    } else if (c === '/' && exprState.canStartRegex) {
                        readRegex();
                        onLiteral(exprState);
                    } else if (/[A-Za-z_$]/.test(c)) {
                        let word = c;
                        i += 1;
                        while (i < len && /[A-Za-z0-9_$]/.test(source[i])) {
                            word += source[i];
                            i += 1;
                        }
                        onWord(exprState, word);
                    } else if (/[0-9]/.test(c)) {
                        while (i < len && /[0-9a-zA-Z._]/.test(source[i])) i += 1;
                        onLiteral(exprState);
                    } else if ((c === '+' && n === '+') || (c === '-' && n === '-')) {
                        onPunct(exprState, c, true);
                        i += 2;
                    } else if (c === '.' && n === '.' && source[i + 2] === '.') {
                        onPunct(exprState, '...', false);
                        i += 3;
                    } else {
                        if (c === '{') {
                            depth += 1;
                        } else if (c === '}') {
                            depth -= 1;
                        }
                        onPunct(exprState, c, false);
                        i += 1;
                    }
                }
                if (depth === 0) {
                    expressions.push(source.slice(exprStart, i - 1));
                }
                continue;
            }
            value += ch;
            i += 1;
        }
        return { value, expressions };
    };

    const state = createRegexState();

    while (i < len) {
        const ch = source[i];
        const next = source[i + 1];

        if (/\s/.test(ch)) {
            i += 1;
            continue;
        }
        if (ch === '/' && next === '/') {
            while (i < len && source[i] !== '\n') i += 1;
            continue;
        }
        if (ch === '/' && next === '*') {
            i += 2;
            while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
            i += 2;
            continue;
        }
        if (ch === '/' && state.canStartRegex) {
            tokens.push({ type: 'regex', value: readRegex() });
            onLiteral(state);
            continue;
        }
        if (ch === "'" || ch === '"') {
            tokens.push({ type: 'string', value: readQuoted(ch) });
            onLiteral(state);
            continue;
        }
        if (ch === '`') {
            const tpl = readTemplate();
            tokens.push({ type: tpl.expressions.length > 0 ? 'template-expr' : 'string', value: tpl.value, expressions: tpl.expressions });
            onLiteral(state);
            continue;
        }
        if (/[A-Za-z_$]/.test(ch)) {
            let word = ch;
            i += 1;
            while (i < len && /[A-Za-z0-9_$]/.test(source[i])) {
                word += source[i];
                i += 1;
            }
            tokens.push({ type: 'word', value: word });
            onWord(state, word);
            continue;
        }
        if (/[0-9]/.test(ch)) {
            let num = ch;
            i += 1;
            while (i < len && /[0-9a-zA-Z._]/.test(source[i])) {
                num += source[i];
                i += 1;
            }
            tokens.push({ type: 'punct', value: num });
            onLiteral(state);
            continue;
        }
        if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
            tokens.push({ type: 'punct', value: ch + next });
            onPunct(state, ch, true);
            i += 2;
            continue;
        }
        if (ch === '.' && next === '.' && source[i + 2] === '.') {
            tokens.push({ type: 'punct', value: '...' });
            onPunct(state, '...', false);
            i += 3;
            continue;
        }
        tokens.push({ type: 'punct', value: ch });
        onPunct(state, ch, false);
        i += 1;
    }

    return tokens;
}

/**
 * 提取 JS 模块中的真实导入/再导出/动态导入说明符（覆盖副作用 import、绑定 import/export ... from、带空格动态 import）。
 * @param {string} source
 * @returns {Array<string>}
 */
export function extractJavaScriptModuleSpecifiers(source) {
    const tokens = tokenizeJavaScript(source);
    const specifiers = [];
    const isModuleUrl = (value) => /\.(?:js|mjs)(?:[?#].*)?$/i.test(value);

    for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i];
        // 递归扫描模板字符串插值表达式 ${...} 内的动态导入（保持源码顺序）。
        if (token.type === 'template-expr' && Array.isArray(token.expressions)) {
            for (const expr of token.expressions) {
                specifiers.push(...extractJavaScriptModuleSpecifiers(expr));
            }
            continue;
        }
        const prev = tokens[i - 1];
        if (token.type !== 'word') {
            continue;
        }
        // 忽略成员访问如 obj.import(...)
        if (prev && prev.type === 'punct' && prev.value === '.') {
            continue;
        }

        if (token.value === 'import') {
            const next = tokens[i + 1];
            if (!next) {
                continue;
            }
            // 副作用 import './foo.js?v=...'
            if (next.type === 'string') {
                if (isModuleUrl(next.value)) {
                    specifiers.push(next.value);
                }
                i += 1;
                continue;
            }
            // 动态 import( './foo.js?v=...' )
            if (next.type === 'punct' && next.value === '(') {
                const arg = tokens[i + 2];
                if (arg && arg.type === 'string' && isModuleUrl(arg.value)) {
                    specifiers.push(arg.value);
                }
                continue;
            }
            // 静态 import ... from './foo.js?v=...'，遇到分号即止，防止吞并下一语句。
            for (let j = i + 1; j < tokens.length; j += 1) {
                if (tokens[j].type === 'punct' && tokens[j].value === ';') {
                    break;
                }
                if (tokens[j].type === 'word' && tokens[j].value === 'from' && tokens[j + 1]?.type === 'string') {
                    if (isModuleUrl(tokens[j + 1].value)) {
                        specifiers.push(tokens[j + 1].value);
                    }
                    i = j + 1;
                    break;
                }
            }
            continue;
        }

        if (token.value === 'export') {
            for (let j = i + 1; j < tokens.length; j += 1) {
                if (tokens[j].type === 'punct' && (tokens[j].value === ';' || tokens[j].value === '=')) {
                    break;
                }
                if (tokens[j].type === 'word' && tokens[j].value === 'from' && tokens[j + 1]?.type === 'string') {
                    if (isModuleUrl(tokens[j + 1].value)) {
                        specifiers.push(tokens[j + 1].value);
                    }
                    i = j + 1;
                    break;
                }
            }
        }
    }

    return specifiers;
}

function stripHtmlComments(source) {
    return source.replace(/<!--[\s\S]*?-->/g, '');
}

function normalizeAssetTarget(fromFile, rawUrl) {
    const hashIndex = rawUrl.indexOf('#');
    const withoutHash = hashIndex === -1 ? rawUrl : rawUrl.slice(0, hashIndex);
    const rawHash = hashIndex === -1 ? '' : rawUrl.slice(hashIndex);
    const queryIndex = withoutHash.indexOf('?');
    const rawPath = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
    const rawQuery = queryIndex === -1 ? '' : withoutHash.slice(queryIndex + 1);
    if (!rawPath || /^(?:https?:|data:|blob:|\/\/)/i.test(rawPath)) {
        return null;
    }
    const normalizedFrom = fromFile.replaceAll(path.sep, '/');
    const cleanPath = rawPath.startsWith('/')
        ? path.posix.normalize(rawPath.slice(1))
        : path.posix.normalize(path.posix.join(path.posix.dirname(normalizedFrom), rawPath));
    const params = new URLSearchParams(rawQuery);
    const baseQueryKey = rawQuery ? `?${rawQuery}` : '(none)';
    return {
        target: cleanPath,
        version: params.get('v') || '(none)',
        // 保留原始 query 次序、编码与 hash，避免带 hash 或换序路径绕过校验。
        queryKey: rawHash ? `${baseQueryKey}${rawHash}` : baseQueryKey
    };
}

function extractAssetUrls(relativeFile, content) {
    if (relativeFile.endsWith('.html')) {
        const urls = [];
        const cleanHtml = stripHtmlComments(content);
        const attrPattern = /\b(?:src|href)\s*=\s*['"]([^'"]+?\.(?:js|mjs|css|webp|png|svg|webmanifest)(?:[?#][^'"]*)?)['"]/gi;
        let match;
        while ((match = attrPattern.exec(cleanHtml)) !== null) {
            urls.push(match[1]);
        }
        return urls;
    }

    return extractJavaScriptModuleSpecifiers(content);
}

/**
 * 扫描 index.html、app.js、share.js 与递归 js/ 目录全部模块的资源引用版本：
 * 1) 强制要求 index.html 中 app.js 必须声明有效 ?v= 入口版本；
 * 2) 同一资源跨文件原始完整 query 必须完全一致（保留查询次序与编码）；
 * 3) 非固定版本资源（排除 favicon / assets/icons / manifest）必须对齐入口 ?v= 版本。
 * @param {string} [rootDir]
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

    if (!entryVersion) {
        versionMismatches.push({
            target: 'app.js',
            entryVersion: null,
            ref: appRef || { from: 'index.html', raw: 'app.js', version: '(none)', queryKey: '(none)' }
        });
    }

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
        ok: Boolean(entryVersion) && conflicts.length === 0 && versionMismatches.length === 0,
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
    const files = [...ROOT_FILES, ...SYNTAX_EXTRA_ROOT_FILES, ...sourceGroups.flat()].sort();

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
        if (!report.entryVersion) {
            process.stderr.write('Entry app.js in index.html must declare a non-empty ?v= version.\n');
        }
        if (report.conflicts.length > 0) {
            process.stderr.write('Asset/module query version conflict detected:\n');
            for (const conflict of report.conflicts) {
                process.stderr.write(`  ${conflict.target}\n`);
                for (const ref of conflict.refs) {
                    process.stderr.write(`    ${ref.queryKey.padEnd(24)} <- ${ref.from} (${ref.raw})\n`);
                }
            }
        }
        if (report.versionMismatches.length > 0 && report.entryVersion) {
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
