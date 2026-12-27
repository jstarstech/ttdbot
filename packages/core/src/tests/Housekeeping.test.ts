import { beforeEach, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs/promises';
import winston from 'winston';
import { removeStaleMedia } from '../Housekeeping';

vi.mock('node:fs/promises', () => ({
    default: { readdir: vi.fn(), stat: vi.fn(), rm: vi.fn() }
}));

const readdir = fs.readdir as unknown as ReturnType<typeof vi.fn>;
const stat = fs.stat as unknown as ReturnType<typeof vi.fn>;
const rm = fs.rm as unknown as ReturnType<typeof vi.fn>;

const mockLogger = {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    log: vi.fn()
} as unknown as winston.Logger;

const NOW = 10_000;
const MAX_AGE = 1_000;

describe('removeStaleMedia', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        rm.mockResolvedValue(undefined);
    });

    test('removes only regular files older than the retention window', async () => {
        readdir.mockResolvedValue(['old.mp4', 'fresh.mp4']);
        stat.mockImplementation(async (file: string) => ({
            isFile: () => true,
            mtimeMs: file.endsWith('old.mp4') ? NOW - 5_000 : NOW - 100
        }));

        await removeStaleMedia(['/data/telegram_media'], MAX_AGE, mockLogger, NOW);

        expect(rm).toHaveBeenCalledTimes(1);
        expect(rm).toHaveBeenCalledWith('/data/telegram_media/old.mp4', { force: true });
        expect(mockLogger.info).toHaveBeenCalledWith('Removed 1 stale media file(s)', {
            dirs: ['/data/telegram_media']
        });
    });

    test('skips files protected by an in-flight forward job', async () => {
        readdir.mockResolvedValue(['active.mp4', 'stale.mp4']);
        stat.mockResolvedValue({ isFile: () => true, mtimeMs: 0 });

        await removeStaleMedia(['/data/telegram_media'], MAX_AGE, mockLogger, NOW, file =>
            file.endsWith('active.mp4')
        );

        expect(rm).toHaveBeenCalledTimes(1);
        expect(rm).toHaveBeenCalledWith('/data/telegram_media/stale.mp4', { force: true });
    });

    test('skips directories and fresh files', async () => {
        readdir.mockResolvedValue(['subdir', 'fresh.mp4']);
        stat.mockImplementation(async (file: string) =>
            file.endsWith('subdir') ? { isFile: () => false, mtimeMs: 0 } : { isFile: () => true, mtimeMs: NOW }
        );

        await removeStaleMedia(['/data/telegram_media'], MAX_AGE, mockLogger, NOW);

        expect(rm).not.toHaveBeenCalled();
        expect(mockLogger.info).not.toHaveBeenCalled();
    });

    test('ignores a missing directory silently', async () => {
        readdir.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));

        await removeStaleMedia(['/missing'], MAX_AGE, mockLogger, NOW);

        expect(mockLogger.error).not.toHaveBeenCalled();
    });

    test('logs a read error and still sweeps the remaining directories', async () => {
        readdir.mockRejectedValueOnce(new Error('EACCES')).mockResolvedValueOnce(['old.mp4']);
        stat.mockResolvedValue({ isFile: () => true, mtimeMs: 0 });

        await removeStaleMedia(['/bad', '/good'], MAX_AGE, mockLogger, NOW);

        expect(mockLogger.error).toHaveBeenCalledWith('Failed to read media directory /bad', {
            error: expect.any(Error)
        });
        expect(rm).toHaveBeenCalledWith('/good/old.mp4', { force: true });
    });

    test('logs a removal error and continues with the next file', async () => {
        readdir.mockResolvedValue(['a.mp4', 'b.mp4']);
        stat.mockResolvedValue({ isFile: () => true, mtimeMs: 0 });
        rm.mockRejectedValueOnce(new Error('EPERM')).mockResolvedValueOnce(undefined);

        await removeStaleMedia(['/data/convert'], MAX_AGE, mockLogger, NOW);

        expect(rm).toHaveBeenCalledTimes(2);
        expect(mockLogger.error).toHaveBeenCalledWith('Failed to remove stale media /data/convert/a.mp4', {
            error: expect.any(Error)
        });
        expect(mockLogger.info).toHaveBeenCalledWith('Removed 1 stale media file(s)', {
            dirs: ['/data/convert']
        });
    });
});
