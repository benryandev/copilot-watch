// Copilot Watch: Telegram webhook, Discord interactions, and a 2-minute poll of public Strike and Hyperliquid data.
import { handleTelegram } from './telegram.js';
import { handleDiscord } from './discord.js';
import { poll } from './poll.js';
import { handlePaperApi } from './paper.js';
import { dailyPaper } from './paper-daily.js';
import { handleRaceApi } from './race.js';
import { handleCompApi, takeSnapshot } from './comp.js';
import { handleSubmitApi } from './submit.js';
import { handleArcadeApi } from './arcade.js';

export default {
  async fetch(req, env, ctx) {
    const { pathname } = new URL(req.url);
    if (req.method === 'POST' && pathname === '/telegram') return handleTelegram(req, env, ctx);
    if (req.method === 'POST' && pathname === '/discord') return handleDiscord(req, env, ctx);
    if (pathname.startsWith('/api/paper')) return handlePaperApi(req, env);
    if (pathname.startsWith('/race/')) return handleRaceApi(req, env, { waitUntil: p => ctx.waitUntil(p) });
    if (pathname.startsWith('/comp/')) return handleCompApi(req, env);
    if (pathname.startsWith('/arcade/')) return handleArcadeApi(req, env);
    if (pathname === '/submit' || pathname.startsWith('/submit/')) return handleSubmitApi(req, env);
    if (pathname === '/health') return new Response('ok');
    if (pathname === '/') return new Response('Copilot Watch: Telegram and Discord alerts for Strike copy traders. https://t.me/CopilotWatchBot', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    return new Response('Not found', { status: 404 });
  },
  async scheduled(e, env, ctx) {
    if (e.cron === '0 0 24 12 *') return void ctx.waitUntil(takeSnapshot(env, Date.now())); // the competition's close; takeSnapshot checks the window
    ctx.waitUntil(e.cron === '0 22 * * *' ? dailyPaper(env) : poll(env));
  },
};
