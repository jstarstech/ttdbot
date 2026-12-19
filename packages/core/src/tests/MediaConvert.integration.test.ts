import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import winston from 'winston';
import { Config } from '../Config.js';
import MediaConvert from '../MediaConvert';

const mockLogger = {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn()
} as unknown as winston.Logger;

describe('MediaConvert (real ffmpeg)', () => {
    let tempDir: string;
    let fixture: string;
    let config: Config;

    beforeAll(async () => {
        tempDir = await mkdtemp(join(tmpdir(), 'ttdbot-media-'));
        await mkdir(join(tempDir, 'convert'), { recursive: true });
        fixture = join(tempDir, 'clip.mp4');

        execFileSync(
            ffmpegPath as string,
            [
                '-y',
                '-loglevel',
                'error',
                '-f',
                'lavfi',
                '-i',
                'testsrc2=size=64x64:rate=10:duration=1',
                '-c:v',
                'libx264',
                '-pix_fmt',
                'yuv420p',
                fixture
            ],
            { stdio: 'ignore' }
        );

        config = { dataDir: tempDir } as Config;
    });

    afterAll(async () => {
        await rm(tempDir, { recursive: true, force: true });
    });

    test('probes duration and codec of a real mp4', async () => {
        const duration = await MediaConvert.getDuration(fixture);

        expect(duration).toBeGreaterThan(0.5);
        expect(duration).toBeLessThan(2);
        await expect(MediaConvert.getCodec(fixture)).resolves.toBe('h264');
    });

    test('converts a real mp4', async () => {
        const out = join(tempDir, 'converted.mp4');

        await expect(new MediaConvert(config, mockLogger).setSrc(fixture).setDst(out).convert()).resolves.toBe(true);
        expect(await MediaConvert.getDuration(out)).toBeGreaterThan(0);
        expect(await MediaConvert.getCodec(out)).toBe('h264');
    });

    test('splits a real mp4', async () => {
        const parts = await new MediaConvert(config, mockLogger).setSrc(fixture).splitBySize();

        expect(parts).toHaveLength(1);
        expect(parts[0]).toMatch(/\/convert\/clip-1\.mp4$/);

        const stats = await stat(parts[0]);
        expect(stats.size).toBeGreaterThan(0);
        expect(stats.size).toBeLessThan(9_000_000);
        expect(await MediaConvert.getDuration(parts[0])).toBeGreaterThan(0);
    });
});
