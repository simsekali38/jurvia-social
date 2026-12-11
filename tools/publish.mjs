// Publishes the oldest due post (publish_on <= today, Europe/Istanbul) to Instagram, a Facebook Page, LinkedIn
// and YouTube (as a vertical Short built from the slides).
// One post per run. Platforms without credentials are skipped and reported.
// Usage: node tools/publish.mjs [--dry-run | --check] [--id <post-id>]
//   --check verifies the configured credentials with read-only calls and publishes nothing.
//
// Env: PUBLIC_BASE_URL (raw URL of this repo's default branch, e.g. https://raw.githubusercontent.com/owner/jurvia-social/main)
//      IG_USER_ID, IG_ACCESS_TOKEN, IG_API_BASE (default https://graph.instagram.com/v23.0)
//      IG_COLLABORATORS (optional: comma-separated Instagram usernames, max 3, invited as collaborators on every post)
//      FB_PAGE_ID (optional: Facebook Page that receives the Instagram images and caption),
//      FB_ACCESS_TOKEN (default IG_ACCESS_TOKEN; a user token with pages_manage_posts, exchanged for the Page token),
//      FB_START_DATE (YYYY-MM-DD, default today: older posts are never back-filled to Facebook),
//      FB_API_BASE (default https://graph.facebook.com/v23.0)
//      LINKEDIN_ACCESS_TOKEN, LINKEDIN_ORG_ID (optional: company page; without it the token owner's profile),
//      LINKEDIN_VERSION (default: two months ago, YYYYMM)
//      YT_CLIENT_ID, YT_CLIENT_SECRET, YT_REFRESH_TOKEN (Google OAuth client + refresh token with scopes
//      youtube.upload and youtube.readonly, granted for the channel the Shorts go to),
//      YT_START_DATE (YYYY-MM-DD, default today: older posts are never back-filled to YouTube),
//      YT_PRIVACY (public | unlisted | private, default public); needs ffmpeg on PATH
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadPosts, loadState, saveState, slideFiles, todayIstanbul, buildLink, toLittleText, captionWithLink, youtubeMetadata } from './lib.mjs';
import { buildShort } from './video.mjs';

const dryRun = process.argv.includes('--dry-run');
const checkOnly = process.argv.includes('--check');
const idArg = process.argv.includes('--id') ? process.argv[process.argv.indexOf('--id') + 1] : null;
const env = { ...process.env };
for (const k of ['IG_USER_ID', 'IG_ACCESS_TOKEN', 'IG_COLLABORATORS', 'FB_PAGE_ID', 'FB_ACCESS_TOKEN', 'FB_START_DATE', 'LINKEDIN_ORG_ID', 'LINKEDIN_ACCESS_TOKEN',
  'YT_CLIENT_ID', 'YT_CLIENT_SECRET', 'YT_REFRESH_TOKEN', 'YT_START_DATE', 'YT_PRIVACY']) if (env[k]) env[k] = env[k].trim();
// Instagram-login tokens (IG...) use graph.instagram.com; Facebook/business tokens (EAA...) use graph.facebook.com.
const igBase = () => (env.IG_API_BASE
  ?? (env.IG_ACCESS_TOKEN?.startsWith('EAA') ? 'https://graph.facebook.com/v23.0' : 'https://graph.instagram.com/v23.0')).replace(/\/$/, '');
const fbBase = () => (env.FB_API_BASE ?? 'https://graph.facebook.com/v23.0').replace(/\/$/, '');
const fbUserToken = () => env.FB_ACCESS_TOKEN || env.IG_ACCESS_TOKEN;
const igCollaborators = (env.IG_COLLABORATORS ?? '').split(',').map((u) => u.trim().replace(/^@/, '')).filter(Boolean);
if (igCollaborators.length > 3) throw new Error('IG_COLLABORATORS: Instagram allows at most 3 collaborators');
const ytPrivacy = env.YT_PRIVACY || 'public';
if (!['public', 'unlisted', 'private'].includes(ytPrivacy)) throw new Error('YT_PRIVACY must be public, unlisted or private');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const platforms = {
  instagram: Boolean(env.IG_USER_ID && env.IG_ACCESS_TOKEN),
  facebook: Boolean(env.FB_PAGE_ID && fbUserToken()),
  // With LINKEDIN_ORG_ID posts go to the company page, otherwise to the token owner's personal profile.
  linkedin: Boolean(env.LINKEDIN_ACCESS_TOKEN),
  youtube: Boolean(env.YT_CLIENT_ID && env.YT_CLIENT_SECRET && env.YT_REFRESH_TOKEN),
};

async function call(url, init = {}, what = url) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
  const text = await res.text();
  let body; try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
  if (!res.ok) {
    // Never echo tokens: report status and the API's error object only.
    throw new Error(`${what} failed: HTTP ${res.status} ${JSON.stringify(body.error ?? body.message ?? body).slice(0, 500)}`);
  }
  return { body, headers: res.headers };
}

// ---------- Instagram (Instagram API with Instagram Login, content publishing) ----------
async function publishInstagram(post, imageUrls) {
  const base = igBase();
  const ig = env.IG_USER_ID;
  const form = (o) => new URLSearchParams({ ...o, access_token: env.IG_ACCESS_TOKEN });
  const create = async (params) => (await call(`${base}/${ig}/media`, { method: 'POST', body: form(params) }, 'instagram create container')).body.id;
  const waitReady = async (id) => {
    for (let i = 0; i < 30; i++) {
      const { body } = await call(`${base}/${id}?${form({ fields: 'status_code' })}`, {}, 'instagram container status');
      if (body.status_code === 'FINISHED') return;
      if (body.status_code === 'ERROR' || body.status_code === 'EXPIRED') throw new Error(`instagram container ${id}: ${body.status_code}`);
      await sleep(5_000);
    }
    throw new Error(`instagram container ${id}: timed out`);
  };
  // Collaborators go on the feed image or the parent carousel container, never on carousel children.
  const collab = igCollaborators.length ? { collaborators: JSON.stringify(igCollaborators) } : {};
  let creation;
  if (imageUrls.length === 1) {
    creation = await create({ image_url: imageUrls[0], caption: post.instagram.caption, ...collab });
  } else {
    const children = [];
    for (const url of imageUrls) children.push(await create({ image_url: url, is_carousel_item: 'true' }));
    for (const c of children) await waitReady(c);
    creation = await create({ media_type: 'CAROUSEL', children: children.join(','), caption: post.instagram.caption, ...collab });
  }
  await waitReady(creation);
  const { body } = await call(`${base}/${ig}/media_publish`, { method: 'POST', body: form({ creation_id: creation }) }, 'instagram publish');
  return { media_id: body.id };
}

// ---------- Facebook Page (same images and caption as Instagram) ----------
async function facebookPageToken() {
  const q = new URLSearchParams({ fields: 'name,access_token', access_token: fbUserToken() });
  const { body } = await call(`${fbBase()}/${env.FB_PAGE_ID}?${q}`, {}, 'facebook page token');
  if (!body.access_token) throw new Error('facebook: no Page access token returned (token needs pages_show_list and pages_manage_posts on this Page)');
  return { token: body.access_token, name: body.name };
}
const facebookCaption = captionWithLink;
async function publishFacebook(post, imageUrls, link) {
  const base = fbBase();
  const page = env.FB_PAGE_ID;
  const { token } = await facebookPageToken();
  const form = (o) => new URLSearchParams({ ...o, access_token: token });
  const message = facebookCaption(post.instagram.caption, link);
  if (imageUrls.length === 1) {
    const { body } = await call(`${base}/${page}/photos`, { method: 'POST', body: form({ url: imageUrls[0], caption: message }) }, 'facebook photo');
    return { post_id: body.post_id ?? body.id };
  }
  // Multi-photo post: upload unpublished photos, then attach them to one feed post.
  const media = [];
  for (const url of imageUrls) {
    const { body } = await call(`${base}/${page}/photos`, { method: 'POST', body: form({ url, published: 'false' }) }, 'facebook photo upload');
    media.push(body.id);
  }
  const attached = Object.fromEntries(media.map((id, i) => [`attached_media[${i}]`, JSON.stringify({ media_fbid: id })]));
  const { body } = await call(`${base}/${page}/feed`, { method: 'POST', body: form({ message, ...attached }) }, 'facebook feed post');
  return { post_id: body.id };
}

// ---------- LinkedIn (Posts API as organization) ----------
function linkedinVersion() {
  if (env.LINKEDIN_VERSION) return env.LINKEDIN_VERSION;
  const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - 2);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
const LI_BASE = (env.LINKEDIN_API_BASE ?? 'https://api.linkedin.com/rest').replace(/\/$/, '');
async function linkedinAuthor() {
  if (env.LINKEDIN_ORG_ID) return `urn:li:organization:${env.LINKEDIN_ORG_ID}`;
  const { body } = await call(`${LI_BASE.replace(/\/rest$/, '')}/v2/userinfo`, {
    headers: { Authorization: `Bearer ${env.LINKEDIN_ACCESS_TOKEN}` } }, 'linkedin userinfo');
  if (!body.sub) throw new Error('linkedin userinfo returned no member id (token needs openid scope)');
  return `urn:li:person:${body.sub}`;
}
async function publishLinkedIn(post, imagePaths, link) {
  const owner = await linkedinAuthor();
  const headers = {
    Authorization: `Bearer ${env.LINKEDIN_ACCESS_TOKEN}`,
    'LinkedIn-Version': linkedinVersion(),
    'X-Restli-Protocol-Version': '2.0.0',
  };
  const images = [];
  for (const p of imagePaths) {
    const { body } = await call(`${LI_BASE}/images?action=initializeUpload`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ initializeUploadRequest: { owner } }),
    }, 'linkedin image init');
    const up = await fetch(body.value.uploadUrl, {
      method: 'PUT', headers: { Authorization: headers.Authorization, 'Content-Type': 'image/jpeg' },
      body: readFileSync(p), signal: AbortSignal.timeout(120_000),
    });
    if (!up.ok) throw new Error(`linkedin image upload failed: HTTP ${up.status}`);
    images.push(body.value.image);
  }
  const content = images.length === 1
    ? { media: { id: images[0] } }
    : { multiImage: { images: images.map((id) => ({ id })) } };
  const { headers: h } = await call(`${LI_BASE}/posts`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      author: owner,
      commentary: toLittleText(post.linkedin.text.replace('{link}', link)),
      visibility: 'PUBLIC',
      distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
      content,
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: false,
    }),
  }, 'linkedin create post');
  return { post_urn: h.get('x-restli-id') };
}

// ---------- YouTube (Data API v3, resumable upload of a vertical Short) ----------
const YT_OAUTH = env.YT_OAUTH_URL ?? 'https://oauth2.googleapis.com/token';
const YT_API = (env.YT_API_BASE ?? 'https://www.googleapis.com').replace(/\/$/, '');
async function youtubeAccessToken() {
  const { body } = await call(YT_OAUTH, { method: 'POST', body: new URLSearchParams({
    client_id: env.YT_CLIENT_ID, client_secret: env.YT_CLIENT_SECRET,
    refresh_token: env.YT_REFRESH_TOKEN, grant_type: 'refresh_token' }) }, 'youtube token refresh');
  return body.access_token;
}
async function youtubeChannel(token) {
  const { body } = await call(`${YT_API}/youtube/v3/channels?part=snippet&mine=true`,
    { headers: { Authorization: `Bearer ${token}` } }, 'youtube channel');
  const ch = body.items?.[0];
  if (!ch) throw new Error('youtube: the token has no channel (choose the brand channel when granting access)');
  return { id: ch.id, title: ch.snippet.title, handle: ch.snippet.customUrl };
}
async function publishYouTube(post, link) {
  const token = await youtubeAccessToken();
  const video = readFileSync(buildShort(post));
  const { title, description, tags } = youtubeMetadata(post, link);
  const { headers } = await call(`${YT_API}/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': 'video/mp4', 'X-Upload-Content-Length': String(video.length) },
    body: JSON.stringify({
      snippet: { title, description, tags, categoryId: '28', defaultLanguage: 'tr', defaultAudioLanguage: 'tr' },
      status: { privacyStatus: ytPrivacy, selfDeclaredMadeForKids: false, embeddable: true },
    }),
  }, 'youtube upload init');
  const session = headers.get('location');
  if (!session) throw new Error('youtube upload init returned no upload URL');
  const { body } = await call(session, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'video/mp4' }, body: video }, 'youtube upload');
  return { video_id: body.id, privacy: body.status?.privacyStatus ?? ytPrivacy };
}

// ---------- credential check (read-only) ----------
async function checkCredentials() {
  let ok = true;
  if (platforms.instagram) {
    const base = igBase();
    try {
      const q = new URLSearchParams({ fields: 'id,username', access_token: env.IG_ACCESS_TOKEN });
      const { body } = await call(`${base}/${env.IG_USER_ID}?${q}`, {}, `instagram account (${new URL(base).host})`);
      console.log(`✓ instagram: @${body.username} (id ${body.id}) via ${new URL(base).host}`);
    } catch (e) { ok = false; console.error(`✗ instagram: ${e.message}`); }
  } else console.log('- instagram: no credentials');
  if (igCollaborators.length) console.log(`  instagram collaborators: ${igCollaborators.map((u) => '@' + u).join(', ')}`);
  if (platforms.facebook) {
    try {
      const { name } = await facebookPageToken();
      console.log(`✓ facebook: page "${name}" (id ${env.FB_PAGE_ID}), posts from ${fbStart}`);
    } catch (e) { ok = false; console.error(`✗ facebook: ${e.message}`); }
  } else console.log('- facebook: not configured (FB_PAGE_ID)');
  if (platforms.linkedin) {
    try {
      const { body } = await call(`${LI_BASE.replace(/\/rest$/, '')}/v2/userinfo`, {
        headers: { Authorization: `Bearer ${env.LINKEDIN_ACCESS_TOKEN}` } }, 'linkedin token');
      const target = env.LINKEDIN_ORG_ID ? `company page ${env.LINKEDIN_ORG_ID}` : `personal profile urn:li:person:${body.sub}`;
      console.log(`✓ linkedin: token valid (${body.name ?? 'member'}), posts go to ${target}`);
    } catch (e) { ok = false; console.error(`✗ linkedin: ${e.message}`); }
  } else console.log('- linkedin: no credentials');
  if (platforms.youtube) {
    try {
      const ch = await youtubeChannel(await youtubeAccessToken());
      console.log(`✓ youtube: channel "${ch.title}" ${ch.handle ?? ''} (id ${ch.id}), Shorts from ${ytStart}, privacy ${ytPrivacy}`);
    } catch (e) { ok = false; console.error(`✗ youtube: ${e.message}`); }
  } else console.log('- youtube: not configured (YT_CLIENT_ID, YT_CLIENT_SECRET, YT_REFRESH_TOKEN)');
  return ok;
}

// ---------- main ----------
const today = todayIstanbul();
const fbStart = env.FB_START_DATE || today;
const ytStart = env.YT_START_DATE || today;
const startOf = { facebook: fbStart, youtube: ytStart };
if (checkOnly) process.exit((await checkCredentials()) ? 0 : 1);

const state = loadState();
const posts = loadPosts();
const MAX_ATTEMPTS = 3; // after this a platform is given up for that post so the queue keeps moving
const pending = (p) => Object.entries(platforms)
  .filter(([k, on]) => on && !(startOf[k] && p.publish_on < startOf[k]) && !state.posts[p.id]?.[k] && (state.posts[p.id]?.[`${k}_attempts`] ?? 0) < MAX_ATTEMPTS)
  .map(([k]) => k);
const due = idArg ? posts.filter((p) => p.id === idArg)
  : posts.filter((p) => p.publish_on <= today && (dryRun ? !state.posts[p.id] : pending(p).length));
const post = due[0];
const queued = posts.filter((p) => p.publish_on > today).length;

if (!Object.values(platforms).some(Boolean) && !dryRun) {
  // Not set up yet: warn instead of failing so scheduled runs do not send error e-mails.
  console.log('::warning::No platform credentials configured (IG_*, FB_*, LINKEDIN_* or YT_*). Nothing published.');
  process.exit(0);
}
if (!post) {
  console.log(`Nothing due on ${today}. ${queued} post(s) waiting in queue.`);
  if (queued < 2) console.log('::warning::Queue has fewer than 2 future posts.');
  process.exit(0);
}

const files = slideFiles(post);
const base = (env.PUBLIC_BASE_URL ?? '').replace(/\/$/, '');
const imageUrls = files.map((f) => `${base}/queue/${post.folder}/${f}`);
const imagePaths = files.map((f) => join(post.dir, f));
const liLink = buildLink(post, 'linkedin');
const fbLink = buildLink(post, 'facebook');
const ytLink = buildLink(post, 'youtube');

if (dryRun) {
  console.log(JSON.stringify({ today, post: post.id, platforms, imageUrls, linkedinLink: liLink,
    instagramCaption: post.instagram.caption, instagramCollaborators: igCollaborators,
    facebookFrom: fbStart, facebookMessage: facebookCaption(post.instagram.caption, fbLink),
    youtubeFrom: ytStart, youtubePrivacy: ytPrivacy, youtube: youtubeMetadata(post, ytLink), linkedinCommentary: toLittleText(post.linkedin.text.replace('{link}', liLink)) }, null, 2));
  process.exit(0);
}
if ((platforms.instagram || platforms.facebook) && !base) throw new Error('PUBLIC_BASE_URL is required for Instagram');

const record = (state.posts[post.id] ??= {});
let failed = false;
for (const name of pending(post)) {
  try {
    const result = name === 'instagram' ? await publishInstagram(post, imageUrls)
      : name === 'facebook' ? await publishFacebook(post, imageUrls, fbLink)
        : name === 'youtube' ? await publishYouTube(post, ytLink)
          : await publishLinkedIn(post, imagePaths, liLink);
    record[name] = { ...result, published_at: new Date().toISOString() };
    console.log(`✓ ${name}: ${post.id} ${JSON.stringify(result)}`);
  } catch (e) {
    failed = true;
    record[`${name}_attempts`] = (record[`${name}_attempts`] ?? 0) + 1;
    record[`${name}_last_error`] = { at: new Date().toISOString(), message: e.message };
    console.error(`✗ ${name}: ${e.message}`);
  }
  saveState(state); // persist after each platform so a retry never double-posts
}
for (const name of Object.keys(platforms).filter((k) => !platforms[k])) console.log(`- ${name}: skipped (no credentials)`);
process.exit(failed ? 1 : 0);
