// Builds a vertical 1080x1920 MP4 (YouTube Short) from a post's slide-N.jpg files with ffmpeg.
// Each 1080x1350 slide is centred on a blurred copy of itself; slides cross-fade.
// Usage: node tools/video.mjs <queue-folder> [out.mp4]   (default out: <tmp>/<folder>.mp4)
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPosts, slideFiles } from './lib.mjs';

const SINGLE = 8; // seconds a one-slide post stays on screen
const PER_SLIDE = 5; // seconds per slide in a carousel
const FADE = 0.6; // cross-fade between slides

/** Total length in seconds for n slides. */
export const shortDuration = (n) => (n === 1 ? SINGLE : n * PER_SLIDE - (n - 1) * FADE);

/** ffmpeg arguments that turn the post's slides into outPath. Pure so it can be unit-tested. */
export function ffmpegArgs(post, outPath) {
  const files = slideFiles(post).map((f) => join(post.dir, f));
  const n = files.length;
  const d = n === 1 ? SINGLE : PER_SLIDE;
  const total = shortDuration(n);
  const args = ['-y', '-loglevel', 'error'];
  for (const f of files) args.push('-loop', '1', '-framerate', '30', '-t', String(d), '-i', f);
  args.push('-f', 'lavfi', '-t', String(total), '-i', 'anullsrc=r=44100:cl=stereo');
  const filters = files.map((_, i) => {
    // Background: the same slide enlarged to fill 1080x1920, blurred and darkened, so the frame has no hard seams.
    const dim = (post.slides[i].theme ?? post.theme) === 'light' ? 0.04 : -0.06;
    return `[${i}:v]scale=1080:1350,setsar=1,split[f${i}][b${i}];`
      + `[b${i}]scale=1536:1920,crop=1080:1920,boxblur=40:2,eq=brightness=${dim}[g${i}];`
      + `[g${i}][f${i}]overlay=0:285,format=yuv420p[s${i}]`;
  });
  let last = 's0';
  for (let i = 1; i < n; i++) {
    const out = `x${i}`;
    filters.push(`[${last}][s${i}]xfade=transition=fade:duration=${FADE}:offset=${(i * (d - FADE)).toFixed(2)}[${out}]`);
    last = out;
  }
  filters.push(`[${last}]fade=t=in:st=0:d=0.3,fade=t=out:st=${(total - 0.4).toFixed(2)}:d=0.4[v]`);
  args.push('-filter_complex', filters.join(';'), '-map', '[v]', '-map', `${n}:a`,
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', '30',
    '-c:a', 'aac', '-b:a', '128k', '-shortest', '-movflags', '+faststart', outPath);
  return args;
}

export function buildShort(post, outPath = join(tmpdir(), `${post.folder}.mp4`)) {
  execFileSync(process.env.FFMPEG ?? 'ffmpeg', ffmpegArgs(post, outPath), { stdio: ['ignore', 'inherit', 'inherit'] });
  return outPath;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [folder, out] = process.argv.slice(2);
  const post = loadPosts().find((p) => p.folder === folder || p.id === folder);
  if (!post) throw new Error(`Unknown post folder: ${folder ?? '(none)'}`);
  console.log(buildShort(post, out));
}
