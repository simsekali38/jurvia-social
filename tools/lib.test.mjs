import { test } from 'node:test';
import assert from 'node:assert/strict';

import { toLittleText } from './lib.mjs';

test('escapes reserved characters but keeps URLs and plain hashtags', () => {
  const out = toLittleText('Bakın (yeni): https://jurvia.com.tr/demo?utm_source=linkedin #hukukbürosu @ad');
  assert.equal(out, 'Bakın \\(yeni\\): https://jurvia.com.tr/demo?utm_source=linkedin #hukukbürosu \\@ad');
});

test('captionWithLink replaces the Instagram link line', async () => {
  const { captionWithLink } = await import('./lib.mjs');
  assert.equal(captionWithLink('Metin.\n\nLink profilde.\n\n#a', 'https://x'), 'Metin.\n\nhttps://x\n\n#a');
  assert.equal(captionWithLink('Metin.', 'https://x'), 'Metin.\n\nhttps://x');
});

test('youtubeMetadata builds a Shorts title, linked description and tags', async () => {
  const { youtubeMetadata } = await import('./lib.mjs');
  const post = { id: 'p', slides: [{ headline: 'Tarih değişti.\n*Bağlı işler <ne> olacak?*' }],
    instagram: { caption: 'Metin.\n\nLink profilde.\n\n#avukat #hukukbürosu #avukat' } };
  const m = youtubeMetadata(post, 'https://jurvia.com.tr/?utm_source=youtube');
  assert.equal(m.title, 'Tarih değişti. Bağlı işler ne olacak? #Shorts');
  assert.equal(m.description, 'Metin.\n\nhttps://jurvia.com.tr/?utm_source=youtube\n\n#avukat #hukukbürosu #avukat');
  assert.deepEqual(m.tags, ['Jurvia', 'avukat', 'hukukbürosu']);
  const long = youtubeMetadata({ ...post, slides: [{ headline: 'a'.repeat(120) }] }, 'l').title;
  assert.ok(long.length <= 100 && long.endsWith('… #Shorts'));
});

test('ffmpegArgs cross-fades every slide into one 1080x1920 video', async () => {
  const { ffmpegArgs, shortDuration } = await import('./video.mjs');
  const post = { dir: '/q/p', theme: 'dark', slides: [{}, { theme: 'light' }, {}] };
  const args = ffmpegArgs(post, '/tmp/o.mp4');
  assert.equal(args.filter((a) => a === '-i').length, 4); // 3 slides + silent audio
  const graph = args[args.indexOf('-filter_complex') + 1];
  assert.equal((graph.match(/xfade=/g) ?? []).length, 2);
  assert.match(graph, /crop=1080:1920/);
  assert.equal(shortDuration(3), 13.8);
  assert.equal(shortDuration(1), 8);
  assert.equal(args.at(-1), '/tmp/o.mp4');
});
