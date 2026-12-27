import pathToFfmpeg from 'ffmpeg-static';
import { path as pathToFfprobe } from 'ffprobe-static';
import { execFile, spawn } from 'node:child_process';
import { statSync, unlinkSync } from 'node:fs';
import Path, { resolve } from 'node:path';
import process from 'node:process';
import winston from 'winston';
import { Config } from './Config.js';
import _logger from './Logger.js';
import { trackActiveFile } from './TelegramSource.js';

// Discord's non-Nitro upload limit is 10 MB. Cap each split part below that,
// leaving headroom for multipart/embed overhead and ffmpeg's soft -fs overshoot.
const MAX_PART_SIZE_BYTES = 9_000_000;

// A stuck ffmpeg must not hold the serial forwarding queue forever, but a long
// legitimate encode must survive: reset the timer on every stderr chunk (ffmpeg
// prints progress roughly twice a second while working).
const FFMPEG_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

// ffprobe only reads local container headers (normally well under a second);
// cap it so a corrupt file cannot stall the serial forwarding queue forever.
const FFPROBE_TIMEOUT_MS = 30 * 1000;

export default class MediaConvert {
    private src = '';
    private dest = '';
    private config: Config;
    private logger: winston.Logger;
    private readonly pathToFfmpeg: string;

    constructor(config: Config, logger?: winston.Logger) {
        this.config = config;
        this.logger = logger || _logger;

        if (typeof pathToFfmpeg === 'string') {
            this.pathToFfmpeg = pathToFfmpeg;
        } else {
            throw new Error('The path to ffmpeg is null. Please check module ffmpeg-static');
        }
    }

    setSrc(src: string) {
        if (src === '') {
            throw new Error('Source filename is empty');
        }
        this.src = src;

        return this;
    }

    setDst(dest: string) {
        if (dest === '') {
            throw new Error('Destination filename is empty');
        }

        this.dest = dest;

        return this;
    }

    async convert(): Promise<boolean> {
        // prettier-ignore
        const ffmpegArgs = [
            '-i', resolve(process.cwd(), this.src),
            '-c:v', 'libx264',
            '-preset', 'medium',
            '-crf', '31',
            '-c:a', 'aac',
            '-qscale:a', '0.75',
            '-vf', 'scale=trunc(iw*1/2)*2:trunc(ih*1/2)*2',
            resolve(process.cwd(), this.dest)
        ];

        return this.runFfmpeg(ffmpegArgs);
    }

    async splitBySize(): Promise<string[]> {
        if (this.src === '') {
            throw new Error('Source filename is not set');
        }

        const basename: string = Path.parse(this.src).name;
        const extension = 'mp4';
        const totalDuration = await MediaConvert.getDuration(this.src);
        let i = 1;
        let currentDuration = 0;

        const resultFiles: string[] = [];
        let currentFile: string | undefined;

        try {
            while (currentDuration < totalDuration) {
                const nextFileName = `${this.config.dataDir}/convert/${basename}-${i}.${extension}`;
                currentFile = nextFileName;
                trackActiveFile(nextFileName);

                await this.splitVideoPart(this.src, currentDuration, nextFileName);

                const partDuration: number = await MediaConvert.getDuration(nextFileName);

                this.logger.debug(`Duration of ${nextFileName}: ${partDuration}`);
                this.logger.debug(`Part No. ${i} starts at ${currentDuration}`);

                if (partDuration <= 0) {
                    // With no good parts yet, the source itself is unreadable.
                    if (resultFiles.length === 0) {
                        throw new Error(`Unable to split ${nextFileName}: ffprobe reported a non-positive duration`);
                    }

                    // EOF landed exactly on the size cap: the previous parts already hold
                    // the whole video, and this attempt produced an empty file.
                    unlinkSync(nextFileName);
                    currentFile = undefined;
                    break;
                }

                currentDuration += partDuration;

                resultFiles.push(nextFileName);
                currentFile = undefined;

                // A part that hit the -fs cap comes out at (or just over) MAX_PART_SIZE_BYTES;
                // one under the cap means ffmpeg exhausted the input, so this is the last part —
                // regardless of the duration arithmetic, which trusts the source's metadata and
                // rounds to frame boundaries.
                if (statSync(nextFileName).size < MAX_PART_SIZE_BYTES) {
                    break;
                }

                i++;
            }
        } catch (error) {
            for (const file of [...resultFiles, ...(currentFile ? [currentFile] : [])]) {
                try {
                    unlinkSync(file);
                } catch {
                    // already gone
                }
            }

            throw error;
        }

        return resultFiles;
    }

    async splitVideoPart(file: string, curDuration: number, nextfilename: string): Promise<void> {
        // prettier-ignore
        const ffmpegArgs = [
            '-y',
            // Input seeking: ffmpeg jumps to the nearest keyframe instead of decoding the
            // whole file and discarding frames. Output seeking made a many-part split O(n²).
            ...(curDuration > 0 ? ['-ss', curDuration.toString()] : []),
            '-i', resolve(process.cwd(), file),
            '-fs', MAX_PART_SIZE_BYTES.toString(),
            '-c:v', 'libx264',
            '-preset', 'medium',
            '-crf', '31',
            '-c:a', 'aac',
            '-qscale:a', '0.75',
            '-vf', 'scale=trunc(iw*1/2)*2:trunc(ih*1/2)*2',
            resolve(process.cwd(), nextfilename)
        ];

        await this.runFfmpeg(ffmpegArgs);
    }

    private async runFfmpeg(args: string[]): Promise<boolean> {
        return await new Promise((resolve, reject) => {
            const child = spawn(this.pathToFfmpeg, args, {
                stdio: ['ignore', 'ignore', 'pipe']
            });

            let stderrTail = '';
            const maxStderr = 4000;
            let settled = false;
            let timer: ReturnType<typeof setTimeout> | undefined;

            function finish(callback: () => void): void {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                callback();
            }

            const armTimeout = () => {
                clearTimeout(timer);
                timer = setTimeout(() => {
                    child.kill('SIGKILL');
                    finish(() => reject(new Error(`ffmpeg produced no output for ${FFMPEG_IDLE_TIMEOUT_MS / 1000}s`)));
                }, FFMPEG_IDLE_TIMEOUT_MS);
            };

            armTimeout();

            child.stderr.on('data', (chunk: Buffer) => {
                armTimeout();
                stderrTail = (stderrTail + chunk.toString()).slice(-maxStderr);
            });

            child.once('error', err => finish(() => reject(err)));
            child.once('close', (code, signal) => {
                if (code === 0) {
                    finish(() => resolve(true));
                    return;
                }

                const reason = signal ? `signal ${signal}` : `code ${code ?? 'null'}`;
                finish(() =>
                    reject(new Error(`ffmpeg exited with ${reason}${stderrTail ? `: ${stderrTail.trim()}` : ''}`))
                );
            });
        });
    }

    private static async probe(file: string): Promise<ProbeResult> {
        const resultJson: string = await new Promise<string>((resolveJson, reject) => {
            execFile(
                pathToFfprobe,
                [
                    '-i',
                    resolve(process.cwd(), file),
                    '-v',
                    'quiet',
                    '-print_format',
                    'json',
                    '-show_streams',
                    '-show_format'
                ],
                { timeout: FFPROBE_TIMEOUT_MS, killSignal: 'SIGKILL' },
                (err, stdout) => {
                    if (err) {
                        if (err.killed) {
                            return reject(
                                new Error(`ffprobe timed out after ${FFPROBE_TIMEOUT_MS / 1000}s for file ${file}`)
                            );
                        }

                        return reject(err);
                    }

                    resolveJson(stdout);
                }
            );
        });

        try {
            return JSON.parse(resultJson) as ProbeResult;
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);

            throw new Error(`Error parsing JSON from ffprobe output for file ${file}: ${reason}`, { cause: error });
        }
    }

    static async getDuration(file: string): Promise<number> {
        const json = await MediaConvert.probe(file);
        const videoStream = json.streams?.find(stream => stream.codec_type === 'video');
        // Stream 0 may be audio or a cover image, and some streams report "N/A".
        const duration = [videoStream?.duration, json.format?.duration]
            .map(Number)
            .find(value => Number.isFinite(value) && value > 0);

        if (duration === undefined) {
            throw new Error('Unable to retrieve duration from ffprobe output');
        }

        return duration;
    }

    static async getCodec(file: string): Promise<string | undefined> {
        const json = await MediaConvert.probe(file);

        return json.streams?.find(stream => stream.codec_type === 'video')?.codec_name;
    }
}

interface ProbeResult {
    streams?: { codec_name?: string; codec_type?: string; duration?: string }[];
    format?: { duration?: string };
}
