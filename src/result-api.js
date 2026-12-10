// Receives a published match result from the Tournament Scorecard website
// and posts it to Discord in a "New match result" embed (League Utils style).
//
// Env:
//   RESULT_API_KEY          required  shared secret typed once into Match Control
//   RESULT_CHANNEL_ID       required  channel where results are posted
//   WAR_STATS_CHANNEL_ID    optional  channel for the "War Stats" post when the website sends
//                                     scoreboard + war stats together (POST BOTH button).
//                                     Blank = same channel as RESULT_CHANNEL_ID.
//   RESULT_ALLOWED_ORIGINS  optional  comma list of website origins allowed by CORS
//                                     (e.g. https://your-scorecard.netlify.app). Default: *
//   PORT                    optional  HTTP port (Railway sets this automatically)

const http = require("node:http");
const crypto = require("node:crypto");
const { AttachmentBuilder, EmbedBuilder } = require("discord.js");

const MAX_BODY = 24 * 1024 * 1024; // 24 MB (two PNGs as base64 when posting scoreboard + war stats)
const RATE_LIMIT = { windowMs: 60_000, max: 30 };
const hits = [];

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const f2 = (v) => num(v).toFixed(2);
const stars = (v) => +num(v).toFixed(2);
const mdEscape = (s) => String(s ?? "").replace(/([\\*_`~|>])/g, "\\$1").replace(/@(everyone|here)/gi, "@\u200b$1");
const clip = (s, n) => String(s ?? "").slice(0, n);
const hex = (h) => (/^#[0-9a-f]{6}$/i.test(h || "") ? parseInt(h.slice(1), 16) : 0xd4a72c);

function roundLabel(round) {
  const r = clip(round, 60).trim();
  if (!r) return "";
  return /^\d+$/.test(r) ? `Round ${r}` : r;
}

function cleanTeam(t = {}) {
  return {
    org: clip(t.org, 60),
    name: clip(t.name, 60) || "Team",
    stars: stars(t.stars),
    avg: num(t.avg),
    pen: t.pen && (num(t.pen.s) > 0 || num(t.pen.d) > 0)
      ? { s: num(t.pen.s), d: num(t.pen.d), r: clip(t.pen.r, 120) }
      : null
  };
}

function buildMessage(result) {
  const A = cleanTeam(result.A);
  const B = cleanTeam(result.B);
  const winner = result.winner === "A" || result.winner === "B" ? result.winner : "draw";
  const head = [clip(result.tournament, 80).trim(), roundLabel(result.round)].filter(Boolean).map(mdEscape).join(" ");
  const headLine = head ? `${head}:` : "Match result:";

  const line = (x, y) => `${mdEscape(x.name)} ${x.stars}⭐ (${f2(x.avg)}%) - ${y.stars}⭐ (${f2(y.avg)}%) ${mdEscape(y.name)}`;
  let intro;
  let final;
  if (winner === "draw") {
    intro = `${mdEscape(A.name)} and ${mdEscape(B.name)} drew their match. Final result:`;
    final = line(A, B);
  } else {
    const W = winner === "A" ? A : B;
    const L = winner === "A" ? B : A;
    intro = `${mdEscape(W.name)} just won their match vs ${mdEscape(L.name)}. Final result:`;
    final = line(W, L);
  }

  const embed = new EmbedBuilder()
    .setColor(hex(result.accent))
    .setTitle("New match result")
    .setDescription(`${headLine}\n${intro}\n**${final}**`)
    .setTimestamp(new Date());

  const org = clip(result.organizer, 80).trim();
  if (org) embed.setFooter({ text: org });

  const pens = [A, B]
    .filter((t) => t.pen)
    .map((t) => {
      const bits = [t.pen.s ? `−${+t.pen.s.toFixed(2)}⭐` : "", t.pen.d ? `−${+t.pen.d.toFixed(2)}%` : ""].filter(Boolean).join(" ");
      return `**${mdEscape(t.name)}**: ${bits}${t.pen.r ? ` — ${mdEscape(t.pen.r)}` : ""}`;
    });
  if (pens.length) embed.addFields({ name: "Penalties applied", value: pens.join("\n").slice(0, 1000) });

  return embed;
}

// "War Stats" embed: the image already shows stars / destruction / time, so the text only introduces it.
function buildWarStatsEmbed(result) {
  const A = cleanTeam(result.A);
  const B = cleanTeam(result.B);
  const round = roundLabel(result.round);
  const embed = new EmbedBuilder()
    .setColor(hex(result.accent))
    .setTitle("📊 War Stats")
    .setDescription(`Here's the full breakdown of ${mdEscape(A.name)} vs ${mdEscape(B.name)}${round ? ` in ${mdEscape(round)}` : ""}.`)
    .setTimestamp(new Date());
  const org = clip(result.organizer, 80).trim();
  if (org) embed.setFooter({ text: org });
  return embed;
}

const idOf = (v) => (typeof v === "string" && /^\d{5,25}$/.test(v) ? v : null);

// Edit an already-posted message (corrections) or send a new one.
async function postOrEdit(channel, payload, messageId) {
  if (messageId) {
    try {
      const msg = await channel.messages.fetch(messageId);
      if (msg.author.id === channel.client.user.id) {
        await msg.edit({ ...payload, attachments: [] });
        return { msg, edited: true };
      }
    } catch (err) {
      // Message deleted or not found: fall through and post a fresh one.
      if (err && err.code !== 10008) console.warn("[result-api] edit failed, posting new message:", err.message);
    }
  }
  return { msg: await channel.send(payload), edited: false };
}

function pngFromDataUrl(dataUrl) {
  if (typeof dataUrl !== "string") return null;
  const m = dataUrl.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return null;
  const buf = Buffer.from(m[1], "base64");
  // PNG magic number
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  return buf;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

function start(client) {
  const KEY = process.env.RESULT_API_KEY;
  const CHANNEL_ID = process.env.RESULT_CHANNEL_ID;
  // Optional: separate channel for War Stats. Blank = same channel as the scoreboard.
  const WAR_CHANNEL_ID = (process.env.WAR_STATS_CHANNEL_ID || "").trim() || CHANNEL_ID;
  const PORT = Number(process.env.PORT || process.env.RESULT_API_PORT || 3000);
  const ORIGINS = (process.env.RESULT_ALLOWED_ORIGINS || "*")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);

  if (!KEY || !CHANNEL_ID) {
    console.warn("[result-api] Disabled: set RESULT_API_KEY and RESULT_CHANNEL_ID to post scorecard results to Discord.");
    return null;
  }

  const send = (res, code, obj, cors) => {
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors });
    res.end(JSON.stringify(obj));
  };

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    const allowed = origin && (ORIGINS.includes("*") || ORIGINS.includes(origin.replace(/\/+$/, "")));
    const cors = {
      "Access-Control-Allow-Origin": ORIGINS.includes("*") ? "*" : allowed ? origin : ORIGINS[0],
      "Access-Control-Allow-Headers": "Content-Type, x-api-key",
      "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
      Vary: "Origin"
    };

    try {
      const url = new URL(req.url, "http://localhost");

      if (req.method === "OPTIONS") {
        res.writeHead(204, cors);
        return res.end();
      }
      if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true }, cors);

      if (!(url.pathname === "/api/match-result" || url.pathname === "/api/ping")) {
        return send(res, 404, { ok: false, error: "Not found" }, cors);
      }
      if (origin && !ORIGINS.includes("*") && !allowed) return send(res, 403, { ok: false, error: "Origin not allowed" }, cors);
      if (!safeEqual(req.headers["x-api-key"], KEY)) return send(res, 401, { ok: false, error: "Invalid publish key" }, cors);

      const now = Date.now();
      while (hits.length && now - hits[0] > RATE_LIMIT.windowMs) hits.shift();
      if (hits.length >= RATE_LIMIT.max) return send(res, 429, { ok: false, error: "Too many requests" }, cors);
      hits.push(now);

      if (url.pathname === "/api/ping") {
        const ch = await client.channels.fetch(CHANNEL_ID).catch(() => null);
        const wch = WAR_CHANNEL_ID === CHANNEL_ID ? ch : await client.channels.fetch(WAR_CHANNEL_ID).catch(() => null);
        return send(res, 200, {
          ok: true,
          channel: ch ? ch.name || ch.id : null,
          warChannel: wch ? wch.name || wch.id : null,
          botReady: client.isReady()
        }, cors);
      }
      if (req.method !== "POST") return send(res, 405, { ok: false, error: "POST only" }, cors);

      let size = 0;
      const chunks = [];
      for await (const c of req) {
        size += c.length;
        if (size > MAX_BODY) return send(res, 413, { ok: false, error: "Payload too large" }, cors);
        chunks.push(c);
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return send(res, 400, { ok: false, error: "Invalid JSON" }, cors);
      }
      const result = body && body.result;
      if (!result || !result.A || !result.B) return send(res, 400, { ok: false, error: "Missing result" }, cors);
      if (!client.isReady()) return send(res, 503, { ok: false, error: "Bot is not connected yet" }, cors);

      const channel = await client.channels.fetch(CHANNEL_ID).catch(() => null);
      if (!channel || !channel.isTextBased()) return send(res, 500, { ok: false, error: "RESULT_CHANNEL_ID is not a text channel the bot can see" }, cors);

      // War Stats image present -> "post both" mode (scoreboard message + War Stats message).
      const warPng = pngFromDataUrl(body.warImage);
      let warChannel = channel;
      if (warPng && WAR_CHANNEL_ID !== CHANNEL_ID) {
        warChannel = await client.channels.fetch(WAR_CHANNEL_ID).catch(() => null);
        if (!warChannel || !warChannel.isTextBased()) return send(res, 500, { ok: false, error: "WAR_STATS_CHANNEL_ID is not a text channel the bot can see" }, cors);
      }

      const embed = buildMessage(result);
      const png = pngFromDataUrl(body.image);
      const files = [];
      if (png) {
        files.push(new AttachmentBuilder(png, { name: "match-result.png" }));
        embed.setImage("attachment://match-result.png");
      }
      const payload = { embeds: [embed], files, allowedMentions: { parse: [] } };

      // 1) scoreboard / "New match result" (edits the old message on a correction)
      const main = await postOrEdit(channel, payload, idOf(body.messageId));
      const out = { ok: true, edited: main.edited, messageId: main.msg.id, channelId: channel.id, url: main.msg.url };

      // 2) War Stats message (own message, same or different channel)
      if (warPng) {
        try {
          const warEmbed = buildWarStatsEmbed(result).setImage("attachment://war-stats.png");
          const warPayload = {
            embeds: [warEmbed],
            files: [new AttachmentBuilder(warPng, { name: "war-stats.png" })],
            allowedMentions: { parse: [] }
          };
          const war = await postOrEdit(warChannel, warPayload, idOf(body.warMessageId));
          out.war = { edited: war.edited, messageId: war.msg.id, channelId: warChannel.id, url: war.msg.url };
        } catch (err) {
          console.error("[result-api] war stats post failed:", err);
          out.warError = err.message || "War Stats post failed";
        }
      }
      return send(res, 200, out, cors);
    } catch (err) {
      console.error("[result-api] error:", err);
      return send(res, 500, { ok: false, error: err.message || "Server error" }, cors);
    }
  });

  server.listen(PORT, "0.0.0.0", () => console.log(`[result-api] Listening on :${PORT} -> channel ${CHANNEL_ID}`));
  server.on("error", (e) => console.error("[result-api] server error:", e.message));
  return server;
}

module.exports = { start, buildMessage, buildWarStatsEmbed };
