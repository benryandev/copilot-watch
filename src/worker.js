// Copilot Watch: Telegram webhook, Discord interactions, and a 2-minute poll of public Strike and Hyperliquid data.
import { handleTelegram } from './telegram.js';
import { handleDiscord } from './discord.js';
import { poll } from './poll.js';
import { handlePaperApi } from './paper.js';
import { dailyPaper } from './paper-daily.js';
import { handleRaceApi, PREVIEW_HEADER, RACE_ADMIN_HEADER, isAdmin } from './race.js';
import { handleCompApi, previewOk } from './comp.js';
import { openTracks } from './race-tracks.js';
import registry from './tracks.json' with { type: 'json' };
import { handleSubmitApi } from './submit.js';
import { handleArcadeApi } from './arcade.js';

const everyTrack = openTracks(registry, []); // the organiser's preview opens the closed track
const previewLookup = id => (Object.hasOwn(everyTrack, id) ? everyTrack[id] : null);

export default {
  async fetch(req, env, ctx) {
    const { pathname } = new URL(req.url);
    if (req.method === 'POST' && pathname === '/telegram') return handleTelegram(req, env, ctx);
    if (req.method === 'POST' && pathname === '/discord') return handleDiscord(req, env, ctx);
    if (pathname.startsWith('/api/paper')) return handlePaperApi(req, env);
    if (pathname.startsWith('/race/') || pathname.startsWith('/comp/')) {
      const open = req.headers.has(PREVIEW_HEADER) && (await previewOk(req, env)); // hashed only when the header is there
      // A valid admin header also opens the closed track (its cleanup routes), without the preview flag; checked only when that header is present
      const admin = !open && req.headers.has(RACE_ADMIN_HEADER) && isAdmin(req, env);
      const opts = open ? { lookup: previewLookup, preview: true } : admin ? { lookup: previewLookup } : {};
      if (pathname.startsWith('/race/')) return handleRaceApi(req, env, { waitUntil: p => ctx.waitUntil(p), ...opts });
      return handleCompApi(req, env, opts);
    }
    if (pathname.startsWith('/arcade/')) return handleArcadeApi(req, env);
    if (pathname === '/submit' || pathname.startsWith('/submit/')) return handleSubmitApi(req, env);
    if (pathname === '/health') return new Response('ok');
    if (pathname === '/') return new Response('Copilot Watch: Telegram and Discord alerts for Strike copy traders. https://t.me/CopilotWatchBot', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    return new Response('Not found', { status: 404 });
  },
  async scheduled(e, env, ctx) { ctx.waitUntil(e.cron === '0 22 * * *' ? dailyPaper(env) : poll(env)); },
};
