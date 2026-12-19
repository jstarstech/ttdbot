import { afterEach, describe, expect, test, beforeEach, vi, Mock } from 'vitest';
import { EventEmitter } from 'node:events';
import { statSync, unlinkSync } from 'node:fs';
import MediaConvert from '../MediaConvert';
import { Config } from '../Config.js';
import winston from 'winston';

vi.mock('node:child_process', () => ({
    execFile: vi.fn(),
    spawn: vi.fn()
}));

vi.mock('node:fs', async importOriginal => ({
    ...(await importOriginal<typeof import('node:fs')>()),
    statSync: vi.fn(),
    unlinkSync: vi.fn()
}));

const mockConfig: Config = {
    dataDir: '/mock/data/dir',
    logLevel: '',
    api_id: 0,
    api_hash: '',
    discord_bot_token: '',
    session_name: '',
    input_channel_ids: [],
    discord_channel: []
};

const mockLogger = winston.createLogger({
    level: 'info',
    transports: [new winston.transports.Console()]
});

describe('MediaConvert', () => {
    let mediaConvert: MediaConvert;

    beforeEach(() => {
        mediaConvert = new MediaConvert(mockConfig, mockLogger);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    test('should set source file', () => {
        mediaConvert.setSrc('source.mp4');
        expect(mediaConvert['src']).toBe('source.mp4');
    });

    test('should throw error when setting empty source file', () => {
        expect(() => mediaConvert.setSrc('')).toThrow('Source filename is empty');
    });

    test('should set destination file', () => {
        mediaConvert.setDst('destination.mp4');
        expect(mediaConvert['dest']).toBe('destination.mp4');
    });

    test('should throw error when setting empty destination file', () => {
        expect(() => mediaConvert.setDst('')).toThrow('Destination filename is empty');
    });

    test('should split video by size with fractional durations', async () => {
        mediaConvert.setSrc('source.mp4');

        // Every part hits the size cap, so the loop keeps going until the durations run out.
        (statSync as Mock).mockReturnValue({ size: 9_000_000 });
        const getDurationSpy = vi.spyOn(MediaConvert, 'getDuration').mockImplementation(async file => {
            return file === 'source.mp4' ? 1.1 : 0.4;
        });
        const splitVideoPartSpy = vi.spyOn(mediaConvert, 'splitVideoPart').mockResolvedValue('ok');

        const result = await mediaConvert.splitBySize();

        expect(result).toEqual([
            '/mock/data/dir/convert/source-1.mp4',
            '/mock/data/dir/convert/source-2.mp4',
            '/mock/data/dir/convert/source-3.mp4'
        ]);
        expect(getDurationSpy).toHaveBeenCalledTimes(4);
        expect(splitVideoPartSpy).toHaveBeenCalledTimes(3);
    });

    test('should not demand an extra part when the re-encoded part probes shorter than the source', async () => {
        mediaConvert.setSrc('source.mp4');

        // A re-encoded part ends on a frame boundary, so it probes a hair shorter than
        // the source (12.400000 vs 12.401667); chasing the residual yields an empty part.
        // The part is under the size cap, which means ffmpeg exhausted the input.
        (statSync as Mock).mockReturnValue({ size: 3_381_576 });
        const getDurationSpy = vi.spyOn(MediaConvert, 'getDuration').mockImplementation(async file => {
            return file === 'source.mp4' ? 12.401667 : 12.4;
        });
        const splitVideoPartSpy = vi.spyOn(mediaConvert, 'splitVideoPart').mockResolvedValue(undefined);

        const result = await mediaConvert.splitBySize();

        expect(result).toEqual(['/mock/data/dir/convert/source-1.mp4']);
        expect(getDurationSpy).toHaveBeenCalledTimes(2);
        expect(splitVideoPartSpy).toHaveBeenCalledTimes(1);
    });

    test('should discard an empty trailing part and keep the good ones when EOF lands on the size cap', async () => {
        mediaConvert.setSrc('source.mp4');

        // Part 1 hit the cap exactly as the input ran out, so the loop attempts a part 2
        // that contains nothing. The good parts already hold the whole video: clean up
        // the empty file and deliver, instead of throwing everything away.
        (statSync as Mock).mockReturnValue({ size: 9_000_000 });
        vi.spyOn(MediaConvert, 'getDuration').mockImplementation(async file => {
            if (file === 'source.mp4') return 30;
            return file.endsWith('-1.mp4') ? 12.4 : 0;
        });
        const splitVideoPartSpy = vi.spyOn(mediaConvert, 'splitVideoPart').mockResolvedValue(undefined);

        const result = await mediaConvert.splitBySize();

        expect(result).toEqual(['/mock/data/dir/convert/source-1.mp4']);
        expect(splitVideoPartSpy).toHaveBeenCalledTimes(2);
        expect(unlinkSync).toHaveBeenCalledWith('/mock/data/dir/convert/source-2.mp4');
    });

    test('should stop after an under-cap part even when the source metadata overstates the duration', async () => {
        mediaConvert.setSrc('source.mp4');

        // Container claims 30 s but only 12.4 s decode (e.g. a truncated upload). The
        // part came out under the size cap, so ffmpeg reached end-of-input — done,
        // regardless of what the duration arithmetic says.
        (statSync as Mock).mockReturnValue({ size: 5_000_000 });
        vi.spyOn(MediaConvert, 'getDuration').mockImplementation(async file => {
            return file === 'source.mp4' ? 30 : 12.4;
        });
        const splitVideoPartSpy = vi.spyOn(mediaConvert, 'splitVideoPart').mockResolvedValue(undefined);

        const result = await mediaConvert.splitBySize();

        expect(result).toEqual(['/mock/data/dir/convert/source-1.mp4']);
        expect(splitVideoPartSpy).toHaveBeenCalledTimes(1);
    });

    test('removes already created parts when splitting fails mid-way', async () => {
        mediaConvert.setSrc('source.mp4');
        (statSync as Mock).mockReturnValue({ size: 9_000_000 });
        vi.spyOn(MediaConvert, 'getDuration').mockImplementation(async file => (file === 'source.mp4' ? 30 : 10));
        vi.spyOn(mediaConvert, 'splitVideoPart')
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('ffmpeg died'));
        const unlinkSyncMock = unlinkSync as unknown as ReturnType<typeof vi.fn>;
        unlinkSyncMock.mockClear();

        await expect(mediaConvert.splitBySize()).rejects.toThrow('ffmpeg died');

        expect(unlinkSyncMock).toHaveBeenCalledWith('/mock/data/dir/convert/source-1.mp4');
        expect(unlinkSyncMock).toHaveBeenCalledWith('/mock/data/dir/convert/source-2.mp4');
    });

    test('should use container duration when stream duration is missing', async () => {
        const execFile = (await import('node:child_process')).execFile as unknown as ReturnType<typeof vi.fn>;

        execFile.mockImplementation((_file, _args, callback) => {
            callback(null, JSON.stringify({ format: { duration: '12.5' } }), '');
            return {} as never;
        });

        await expect(MediaConvert.getDuration('source.mp4')).resolves.toBe(12.5);
        expect(execFile).toHaveBeenCalled();
    });

    test('should prefer the video stream duration over an earlier audio stream', async () => {
        const execFile = (await import('node:child_process')).execFile as unknown as ReturnType<typeof vi.fn>;

        execFile.mockImplementation((_file, _args, callback) => {
            callback(
                null,
                JSON.stringify({
                    streams: [
                        { codec_type: 'audio', duration: '5.0' },
                        { codec_type: 'video', duration: '30.0' }
                    ],
                    format: { duration: '30.0' }
                }),
                ''
            );
            return {} as never;
        });

        await expect(MediaConvert.getDuration('source.mp4')).resolves.toBe(30);
    });

    test('should fall back to container duration when the stream duration is N/A', async () => {
        const execFile = (await import('node:child_process')).execFile as unknown as ReturnType<typeof vi.fn>;

        execFile.mockImplementation((_file, _args, callback) => {
            callback(
                null,
                JSON.stringify({
                    streams: [{ codec_type: 'video', duration: 'N/A' }],
                    format: { duration: '12.5' }
                }),
                ''
            );
            return {} as never;
        });

        await expect(MediaConvert.getDuration('source.mp4')).resolves.toBe(12.5);
    });

    test('should throw when neither video stream nor container has a valid duration', async () => {
        const execFile = (await import('node:child_process')).execFile as unknown as ReturnType<typeof vi.fn>;

        execFile.mockImplementation((_file, _args, callback) => {
            callback(
                null,
                JSON.stringify({
                    streams: [{ codec_type: 'video', duration: 'N/A' }]
                }),
                ''
            );
            return {} as never;
        });

        await expect(MediaConvert.getDuration('source.mp4')).rejects.toThrow(
            'Unable to retrieve duration from ffprobe output'
        );
    });

    test('should report the video stream codec', async () => {
        const execFile = (await import('node:child_process')).execFile as unknown as ReturnType<typeof vi.fn>;

        execFile.mockImplementation((_file, _args, callback) => {
            callback(
                null,
                JSON.stringify({
                    streams: [
                        { codec_type: 'audio', codec_name: 'aac' },
                        { codec_type: 'video', codec_name: 'hevc' }
                    ]
                }),
                ''
            );
            return {} as never;
        });

        await expect(MediaConvert.getCodec('source.mp4')).resolves.toBe('hevc');
    });

    test('should reject with the exit signal and stderr tail when ffmpeg crashes', async () => {
        const spawn = (await import('node:child_process')).spawn as unknown as ReturnType<typeof vi.fn>;

        const child = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
        child.stderr = new EventEmitter();
        spawn.mockReturnValue(child as never);

        mediaConvert.setSrc('source.mp4').setDst('destination.mp4');
        const promise = mediaConvert.convert();

        child.stderr.emit('data', Buffer.from('Segmentation fault'));
        child.emit('close', null, 'SIGSEGV');

        await expect(promise).rejects.toThrow(/signal SIGSEGV.*Segmentation fault/s);
    });

    test('should kill ffmpeg and reject when it produces no output past the idle timeout', async () => {
        const spawn = (await import('node:child_process')).spawn as unknown as ReturnType<typeof vi.fn>;
        const child = new EventEmitter() as EventEmitter & {
            stderr: EventEmitter;
            kill: ReturnType<typeof vi.fn>;
        };
        child.stderr = new EventEmitter();
        child.kill = vi.fn();
        spawn.mockClear();
        spawn.mockReturnValue(child as never);

        vi.useFakeTimers();
        try {
            const promise = mediaConvert.splitVideoPart('/src/source.mp4', 0, '/out/source-1.mp4');
            const outcome = expect(promise).rejects.toThrow(/ffmpeg produced no output/);

            await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
            await outcome;

            expect(child.kill).toHaveBeenCalledWith('SIGKILL');
        } finally {
            vi.useRealTimers();
        }
    });

    test('should keep a long-running ffmpeg alive while it keeps printing progress', async () => {
        const spawn = (await import('node:child_process')).spawn as unknown as ReturnType<typeof vi.fn>;
        const child = new EventEmitter() as EventEmitter & {
            stderr: EventEmitter;
            kill: ReturnType<typeof vi.fn>;
        };
        child.stderr = new EventEmitter();
        child.kill = vi.fn();
        spawn.mockClear();
        spawn.mockReturnValue(child as never);

        vi.useFakeTimers();
        try {
            const promise = mediaConvert.splitVideoPart('/src/source.mp4', 0, '/out/source-1.mp4');
            promise.catch(() => undefined);

            // Two hours of work with progress every 4 minutes: never idle for 10 minutes.
            for (let i = 0; i < 30; i++) {
                child.stderr.emit('data', Buffer.from('frame=1'));
                await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
            }

            expect(child.kill).not.toHaveBeenCalled();
            child.emit('close', 0, null);
            await expect(promise).resolves.toBeUndefined();
        } finally {
            vi.useRealTimers();
        }
    });

    test('should clear the timeout once ffmpeg exits successfully', async () => {
        const spawn = (await import('node:child_process')).spawn as unknown as ReturnType<typeof vi.fn>;
        const child = new EventEmitter() as EventEmitter & {
            stderr: EventEmitter;
            kill: ReturnType<typeof vi.fn>;
        };
        child.stderr = new EventEmitter();
        child.kill = vi.fn();
        spawn.mockClear();
        spawn.mockReturnValue(child as never);

        vi.useFakeTimers();
        try {
            const promise = mediaConvert.splitVideoPart('/src/source.mp4', 0, '/out/source-1.mp4');
            child.emit('close', 0, null);
            await expect(promise).resolves.toBeUndefined();

            await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
            expect(child.kill).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    test('seeks before the input so each split part decodes only its own segment', async () => {
        const spawn = (await import('node:child_process')).spawn as unknown as ReturnType<typeof vi.fn>;
        const child = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
        child.stderr = new EventEmitter();
        spawn.mockClear();
        spawn.mockReturnValue(child as never);

        const promise = mediaConvert.splitVideoPart('/src/source.mp4', 30, '/out/source-2.mp4');
        child.emit('close', 0, null);
        await promise;

        const args = spawn.mock.calls[0][1] as string[];
        expect(args.indexOf('-ss')).toBeGreaterThanOrEqual(0);
        expect(args.indexOf('-ss')).toBeLessThan(args.indexOf('-i'));
        expect(args[args.indexOf('-ss') + 1]).toBe('30');
    });

    test('does not seek the first split part', async () => {
        const spawn = (await import('node:child_process')).spawn as unknown as ReturnType<typeof vi.fn>;
        const child = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
        child.stderr = new EventEmitter();
        spawn.mockClear();
        spawn.mockReturnValue(child as never);

        const promise = mediaConvert.splitVideoPart('/src/source.mp4', 0, '/out/source-1.mp4');
        child.emit('close', 0, null);
        await promise;

        expect(spawn.mock.calls[0][1]).not.toContain('-ss');
    });

    // @TODO Enable these tests after adding source.mp4 file
    /*     test('should get video duration', async () => {
        const duration = await MediaConvert.getDuration('source.mp4');
        expect(duration).toBe(60);
        expect(execFile).toHaveBeenCalled();
    });

    test('should convert video', async () => {
        mediaConvert.setSrc('source.mp4').setDst('destination.mp4');
        const result = await mediaConvert.convert();
        expect(result).toBe(true);
        expect(execFile).toHaveBeenCalled();
    }, 600000);

    test('should split video by size', async () => {
        mediaConvert.setSrc('source.mp4');
        const result = await mediaConvert.splitBySize();
        expect(result).toEqual(['/mock/data/dir/convert/source-1.mp4', '/mock/data/dir/convert/source-2.mp4']);
        expect(exec).toHaveBeenCalledTimes(3); // 1 for getDuration and 2 for splitVideoPart
    }); */
});
