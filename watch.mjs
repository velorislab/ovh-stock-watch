#!/usr/bin/env node
// OVHcloud Germany (Frankfurt / Limburg) Dedicated Server Stock Watcher (Node 22+, zero dependencies).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const STATE_FILE = resolve(process.env.STATE_FILE || ".state/notified.json");
const REMIND_AFTER_MS = 30 * 60 * 1000; // повторное напоминание не чаще раза в 30 минут, пока сервер ещё не раскупили
const NOTIFY_STATUS = process.env.NOTIFY_STATUS === "true" || process.argv.includes("--notify-status");
const INCLUDE_SBG = process.env.INCLUDE_SBG === "true" || process.argv.includes("--include-sbg");

const TARGETS = [
  {
    match: /^26adv01/i,
    label: "Advance-1 (2026) — AMD EPYC 4245P 6c/12t 5.4 GHz",
    approxUsd: 189,
    url: "https://www.ovhcloud.com/en/bare-metal/advance/adv-1-new-gen/?datacenters=fra%3A1",
  },
  {
    match: /^26adv02/i,
    label: "Advance-2 (2026) — AMD EPYC 4345P 8c/16t 5.5 GHz, 64 GB DDR5",
    approxUsd: 236,
    url: "https://www.ovhcloud.com/en/bare-metal/advance/adv-2-new-gen/?datacenters=fra%3A1",
  },
  {
    match: /^24adv01/i,
    label: "Advance-1 (2024) — AMD EPYC 4244P 6c/12t 5.1 GHz",
    approxUsd: 136,
    url: "https://www.ovhcloud.com/en/bare-metal/advance/adv-1/?datacenters=fra%3A1",
  },
  {
    match: /^24adv02/i,
    label: "Advance-2 (2024) — AMD EPYC 4344P 8c/16t 5.3 GHz, 64 GB DDR5",
    approxUsd: 183,
    url: "https://www.ovhcloud.com/en/bare-metal/advance/adv-2/?datacenters=fra%3A1",
  },
];

const AVAIL_URL = "https://ca.api.ovh.com/1.0/dedicated/server/datacenter/availabilities";

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function isOrderable(status) {
  return Boolean(status) && !/^(unavailable|unknown)$/i.test(String(status));
}

function fitsDisks(fqn) {
  return /nvme/i.test(fqn) && /(2x960|4x960|2x1920|4x1920|2x3840)/i.test(fqn);
}

function loadState() {
  try {
    if (existsSync(STATE_FILE)) {
      const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8"));
      if (parsed && typeof parsed.notifiedAt === "object" && parsed.notifiedAt) return parsed;
    }
  } catch {}
  return { notifiedAt: {} };
}

function saveState(state) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

async function sendTelegram(html) {
  const bot = process.env.OVH_WATCH_TG_BOT?.trim();
  const chat = process.env.OVH_WATCH_TG_CHAT?.trim();
  if (!bot || !chat) throw new Error("Missing OVH_WATCH_TG_BOT or OVH_WATCH_TG_CHAT secret");
  let r;
  try {
    r = await fetch(`https://api.telegram.org/bot${bot}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chat,
        text: html,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(12_000),
    });
  } catch (e) {
    throw new Error(`Telegram request failed: ${String(e?.cause?.code || e?.code || e?.name || "network_error")}`);
  }
  if (!r.ok) {
    const body = await r.text().catch(() => "");
    throw new Error(`Telegram HTTP ${r.status}: ${body.slice(0, 120)}`);
  }
}

function buildStockAlertHtml(fresh) {
  const byTarget = new Map();
  for (const f of fresh) {
    if (!byTarget.has(f.target.url)) byTarget.set(f.target.url, { target: f.target, items: [] });
    byTarget.get(f.target.url).items.push(f);
  }
  const blocks = [];
  for (const { target, items } of byTarget.values()) {
    const cfgs = items
      .slice(0, 4)
      .map((x) => `  • <code>${escapeHtml(x.fqn)}</code> [<b>${escapeHtml(x.dcs)}</b>]`)
      .join("\n");
    blocks.push(
      `🔥 <b>${escapeHtml(target.label)}</b>\n` +
        `💰 ~<b>$${target.approxUsd}/мес</b> (1 Gbps unmetered)\n` +
        `${cfgs}\n` +
        `👉 <a href="${escapeHtml(target.url)}">Открыть конфигуратор OVH (Франкфурт) и забрать</a>`
    );
  }
  return [
    "🟢 <b>OVH Германия (Франкфурт / Лимбург) — СЕРВЕР В НАЛИЧИИ!</b>",
    "",
    blocks.join("\n\n"),
    "",
    "ℹ️ <i>При установке Ubuntu 24.04 включите Custom installation → без RAID (на 1-й диск), чтобы 2-й NVMe 960 ГБ остался чистым.</i>",
  ].join("\n");
}

const res = await fetch(AVAIL_URL, { signal: AbortSignal.timeout(25_000) });
if (!res.ok) throw new Error(`OVH API HTTP ${res.status}`);
const data = await res.json();
const dcRe = INCLUDE_SBG ? /^(fra|lim|sbg)/i : /^(fra|lim)/i;

const hits = [];
const overview = TARGETS.map((t) => ({ ...t, matchedModels: 0, inStock: [] }));

for (const row of data) {
  const code = String(row.planCode || row.server || "");
  const tIdx = TARGETS.findIndex((t) => t.match.test(code));
  if (tIdx < 0) continue;
  if (!fitsDisks(String(row.fqn || ""))) continue;
  overview[tIdx].matchedModels++;
  const goodDcs = (row.datacenters || []).filter((d) => dcRe.test(d.datacenter) && isOrderable(d.availability));
  if (goodDcs.length) {
    const entry = { fqn: row.fqn, dcs: goodDcs.map((d) => `${d.datacenter}:${d.availability}`).join(", ") };
    overview[tIdx].inStock.push(entry);
    hits.push({ target: overview[tIdx], ...entry });
  }
}

const ts = new Date().toISOString();
for (const o of overview) {
  console.log(`[${ts}] ${o.inStock.length ? "IN_STOCK" : "OUT_OF_STOCK"} (~$${o.approxUsd}/mo): ${o.label} (configs=${o.matchedModels})`);
}

const state = loadState();
const now = Date.now();
const activeKeys = new Set(hits.map((h) => `${h.fqn}|${h.dcs}`));

// Очищаем ушедшие из наличия позиции, чтобы при новом завозе сработать мгновенно
for (const k of Object.keys(state.notifiedAt)) {
  if (!activeKeys.has(k)) delete state.notifiedAt[k];
}

const toAlert = hits.filter((h) => {
  const k = `${h.fqn}|${h.dcs}`;
  const prev = Number(state.notifiedAt[k] || 0);
  return !prev || now - prev >= REMIND_AFTER_MS;
});

if (toAlert.length) {
  await sendTelegram(buildStockAlertHtml(toAlert));
  for (const h of toAlert) state.notifiedAt[`${h.fqn}|${h.dcs}`] = now;
  console.log(`[${ts}] Stock alert sent to Telegram (${toAlert.length} configs).`);
} else if (NOTIFY_STATUS) {
  const statusMsg = [
    "☁️ <b>GitHub Actions 24/7 — сторож OVH Германия активен</b>",
    "⏱ Автопроверка работает в облаке бесплатно 24/7 (компьютер держать включённым не нужно).",
    "",
    ...overview.map(
      (o) =>
        `• ${o.inStock.length ? "🟢 <b>В НАЛИЧИИ</b>" : "⏳ нет в стоке"} — <b>${escapeHtml(o.label.split(" — ")[0])}</b> (~$${
          o.approxUsd
        }/мес) — <a href="${escapeHtml(o.url)}">конфигуратор</a>`
    ),
    "",
    "Как только сервер появится во Франкфурте/Лимбурге, сюда сразу придёт ссылка на заказ.",
  ].join("\n");
  await sendTelegram(statusMsg);
  console.log(`[${ts}] Cloud status confirmation sent to Telegram.`);
}

saveState(state);
