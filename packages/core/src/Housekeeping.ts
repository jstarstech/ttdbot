import fs from 'node:fs/promises';
import path from 'node:path';
import winston from 'winston';

export const DEFAULT_MEDIA_RETENTION_HOURS = 24;
export const MEDIA_RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** Removes regular files older than maxAgeMs in the given dirs; logs errors and continues. */
export async function removeStaleMedia(
    dirs: string[],
    maxAgeMs: number,
    logger: winston.Logger,
    now: number = Date.now(),
    isProtected: (file: string) => boolean = () => false
): Promise<void> {
    let removed = 0;

    for (const dir of dirs) {
        let entries: string[];

        try {
            entries = await fs.readdir(dir);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                logger.error(`Failed to read media directory ${dir}`, { error });
            }
            continue;
        }

        for (const entry of entries) {
            const file = path.join(dir, entry);

            if (isProtected(file)) {
                continue;
            }

            try {
                const stats = await fs.stat(file);

                if (!stats.isFile() || now - stats.mtimeMs <= maxAgeMs) {
                    continue;
                }

                await fs.rm(file, { force: true });
                removed++;
            } catch (error) {
                logger.error(`Failed to remove stale media ${file}`, { error });
            }
        }
    }

    if (removed > 0) {
        logger.info(`Removed ${removed} stale media file(s)`, { dirs });
    }
}
