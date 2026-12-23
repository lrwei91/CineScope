import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');

function resolveOutputRoot(options = {}) {
    return path.resolve(options.outputRoot || process.env.CINESCOPE_OUTPUT_ROOT || ROOT_DIR);
}

export async function writeJson(relativePath, payload, options = {}) {
    const outputRoot = resolveOutputRoot(options);
    const targetPath = path.resolve(outputRoot, relativePath);
    const dir = path.dirname(targetPath);
    await mkdir(dir, { recursive: true });
    const tempPath = path.join(dir, `.${path.basename(targetPath)}.tmp-${process.pid}-${randomUUID()}`);
    let handle = null;
    try {
        handle = await open(tempPath, 'wx', 0o644);
        await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        await handle.close();
        handle = null;
        await rename(tempPath, targetPath);
    } catch (error) {
        await handle?.close().catch(() => {});
        await rm(tempPath, { force: true }).catch(() => {});
        throw error;
    }
}

export async function readJson(relativePath, fallbackValue = null, options = {}) {
    const outputRoot = resolveOutputRoot(options);
    const rootDir = path.resolve(options.rootDir || ROOT_DIR);
    const targetPath = path.resolve(outputRoot, relativePath);

    try {
        return JSON.parse(await readFile(targetPath, 'utf8'));
    } catch (error) {
        if (error?.code === 'ENOENT' && outputRoot !== rootDir) {
            try {
                return JSON.parse(await readFile(path.resolve(rootDir, relativePath), 'utf8'));
            } catch (fallbackError) {
                if (fallbackError?.code !== 'ENOENT') throw fallbackError;
            }
        }
        if (error?.code === 'ENOENT') return fallbackValue;

        throw error;
    }
}
