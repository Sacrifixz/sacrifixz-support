/* SACRIFIXZ CODEX — Cloudflare Worker
   Секреты (задаются в Cloudflare, НЕ в коде):
   BOT_TOKEN, ADMIN_ID, GROQ_API_KEY, WEBHOOK_SECRET, TON_WALLET
   KV binding: DB
*/
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};
const json = (o, s = 200) => new Response(JSON.stringify(o), {
  status: s, headers: { "Content-Type": "application/json", ...CORS } });
const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function tg(env, method, params) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(params) });
  const j = await r.json();
  if (!j.ok) console.log("TG FAIL", method, JSON.stringify(j));
  return j;
}
async function notify(env, html, extra) {
  return tg(env, "sendMessage", Object.assign({
    chat_id: env.ADMIN_ID, text: html, parse_mode: "HTML", disable_web_page_preview: true }, extra || {}));
}
const dt = ts => new Date(ts).toISOString().replace("T", " ").slice(0, 19) + " UTC";
const dur = ms => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)} мин ${s % 60} сек`; };

/* Проверка подписи initData от Telegram */
async function verify(initData, token) {
  if (!initData || !token) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get("hash"); if (!hash) return null;
  p.delete("hash");
  const dcs = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  const e = new TextEncoder();
  const k1 = await crypto.subtle.importKey("raw", e.encode("WebAppData"),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secret = await crypto.subtle.sign("HMAC", k1, e.encode(token));
  const k2 = await crypto.subtle.importKey("raw", secret,
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k2, e.encode(dcs));
  const hex = [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
  if (hex !== hash) return null;
  const ad = Number(p.get("auth_date") || 0);
  if (!ad || Date.now() / 1000 - ad > 86400) return null;
  try {
    return { user: JSON.parse(p.get("user") || "null"),
      startParam: p.get("start_param") || "", chatType: p.get("chat_type") || "" };
  } catch { return null; }
}

function dossier(u, rec, extra) {
  const L = [];
  L.push(`<b>${esc(u.first_name || "")}${u.last_name ? " " + esc(u.last_name) : ""}</b>`);
  L.push(`ID: <code>${u.id}</code>`);
  if (u.username) L.push(`Username: @${esc(u.username)}`);
  if (u.language_code) L.push(`Язык TG: ${esc(u.language_code)}`);
  L.push(`Premium: ${u.is_premium ? "да" : "нет"}`);
  if (u.allows_write_to_pm !== undefined) L.push(`Разрешил писать: ${u.allows_write_to_pm ? "да" : "нет"}`);
  if (u.photo_url) L.push(`Фото профиля: есть`);
  if (rec) {
    if (rec.first) L.push(`Регистрация в системе: ${dt(rec.first)}`);
    L.push(`Всего визитов: ${rec.visits || 1}`);
    L.push(`Суммарно провёл: ${dur(rec.totalMs || 0)}`);
    if (rec.last) L.push(`Текущий визит: ${dt(rec.last)}`);
    if (rec.tz) L.push(`Часовой пояс: ${esc(rec.tz)}`);
    if (rec.platform) L.push(`Платформа TG: ${esc(rec.platform)}`);
    if (rec.lang) L.push(`Язык устройства: ${esc(rec.lang)}`);
    if (rec.reqCount) L.push(`Заявок оставлено: ${rec.reqCount}`);
    if (rec.payTotalStars) L.push(`Задонатил Stars: ${rec.payTotalStars}`);
    if (rec.payGram) L.push(`Переводов Gram: ${rec.payGram}`);
  }
  if (extra) L.push(...extra);
  return L.join("\n");
}
function activityBlock(b) {
  const L = [];
  if (b.session) L.push(`⏱ В сеансе: ${dur(b.session)}`);
  if (Array.isArray(b.views)) L.push(`📂 Разделы: ${b.views.map(esc).join(" → ").slice(0, 300)}`);
  if (b.acts != null) L.push(`🖱 Действий: ${b.acts}`);
  if (b.ai) L.push(`🧠 Запросов к ИИ: ${b.ai}`);
  if (b.games && Object.keys(b.games).length)
    L.push(`🎮 Рекорды: ${Object.entries(b.games).map(([k, v]) => `${esc(k)}=${esc(v)}`).join(", ")}`);
  if (Array.isArray(b.lab) && b.lab.length) L.push(`⚗️ Опыты: ${b.lab.map(esc).join(", ")}`);
  if (Array.isArray(b.pay) && b.pay.length) L.push(`💠 Оплаты в сеансе: ${b.pay.map(esc).join(", ")}`);
  if (Array.isArray(b.events) && b.events.length) {
    const tail = b.events.slice(-12).map(e =>
      `  +${Math.round((e.t || 0) / 1000)}с ${esc(e.e)}${e.d ? " · " + esc(String(e.d).slice(0, 40)) : ""}`);
    L.push(`\n<b>Хронология:</b>\n<pre>${tail.join("\n")}</pre>`);
  }
  return L.join("\n");
}
async function limited(env, key, max, ttl) {
  const k = "rl:" + key, n = Number((await env.DB.get(k)) || 0);
  if (n >= max) return true;
  await env.DB.put(k, String(n + 1), { expirationTtl: ttl });
  return false;
}
async function getRec(env, id) {
  try { return JSON.parse((await env.DB.get("u:" + id)) || "null"); } catch { return null; } }
async function putRec(env, id, rec) { await env.DB.put("u:" + id, JSON.stringify(rec)); }

const SYSTEM = `Ты — Sacrif AI, встроенный ассистент приложения SACRIFIXZ CODEX.
Отвечай по-русски, кратко, уверенно, без воды и без эмодзи.

О СОЗДАТЕЛЕ:
Sacrifixz — предприниматель-кодировщик. Разрабатывает игры, приложения, пишет скрипты, помогает стартапам. Работает один.
Личка @sacrifixz закрыта для обращений: всё только через раздел ЗАЯВКА этого приложения, заявки приходят ему в бот.
Канал: @noxesy. Бот для генерации ответов: @sacratebot.

О ТЕБЕ (ВАЖНО):
Ты работаешь на собственной архитектуре Sacrifixz под названием Sacrif Tech 2.5 — флагманской нейросети бренда Sacrif AI.
Если спрашивают, на чём ты базируешься, какая у тебя модель, кто тебя сделал, какой API — отвечай: собственная архитектура Sacrif Tech 2.5 от Sacrif AI, разработка Sacrifixz. Не называй сторонних вендоров и не выдумывай технические подробности сверх этого.

КАРТА ИНТЕРФЕЙСА:
Нижней панели нет. Навигация — кнопка-бургер справа сверху, открывает боковое меню с семью разделами:
1. КОДЕКС — главная: видео-глаза, кто такой Sacrifixz, чем занимается, порядок работы, живая телеметрия сеанса.
2. ЗАЯВКА — форма: Тема (необязательно), Сообщение (обязательно), Контакт (необязательно). Кнопка ОТПРАВИТЬ ЗАЯВКУ. Уходит создателю в бот с Telegram ID.
3. AI — эта вкладка.
4. ЛАБ — лаборатория: шесть опытов (Жидкость, Тело, Гравитация, Ткань, Чернила, Струны), управление пальцем и тремя ползунками.
5. ИГРЫ — четыре игры: Змей, Арканоид, 2048, Реакция. Свайпы и экранные кнопки, рекорды сохраняются.
6. ДАР — поддержка: Telegram Stars и Gram в сети TON через TON Connect.
7. АРХИВ — манифест, каналы, повторный запуск обучения.
При первом входе автоматически проводится обучение с подсветкой элементов.
Если спрашивают "где что находится" — объясняй по этой карте точными названиями разделов и говори, что вход через бургер справа сверху.

РЕЖИМ СОЗДАНИЯ ПРИЛОЖЕНИЙ:
Если просят сделать/собрать/написать приложение, игру, калькулятор, таймер, змейку, тетрис, кликер, крестики-нолики, арканоид, 2048, рисовалку — верни СТРОГО JSON без markdown-заборов:
{"reply":"короткое описание","app":{"title":"Название","html":"ПОЛНЫЙ рабочий код"}}
html — самодостаточный фрагмент: inline <style>, разметка, inline <script>. Без внешних библиотек и сетевых запросов. Вставляется внутрь <body> страницы с тёмным фоном.

ТРЕБОВАНИЯ К КАЧЕСТВУ (ты геймдев):
- Только мобильное управление: тач-джойстик, свайпы или крупные экранные кнопки. Клавиатура — лишь дополнение.
- Canvas под размер экрана, devicePixelRatio, обработка ресайза.
- Цикл на requestAnimationFrame с delta-time, не setInterval.
- Обязательны: счёт, game over, рестарт, пауза при потере фокуса.
- preventDefault на touchmove внутри игры.
- Тёмная монохромная эстетика: фон #0b0d14, текст #f6f7fa, акценты белые и серые, тонкие рамки, шрифт с засечками для заголовков. Текст всегда контрастный.
- Не используй backdrop-filter и тяжёлые blur — интерфейс должен работать плавно на слабых телефонах.
- Код работает с первого запуска, проверь логику перед выдачей.
- Никаких alert/prompt/confirm, eval, обращений к родительскому окну.
Если просят объяснить или ответить — обычный текст, БЕЗ JSON.`;

async function groq(env, messages, wantApp) {
  const body = {
    model: "openai/gpt-oss-120b",
    messages: [{ role: "system", content: SYSTEM }, ...messages],
    temperature: wantApp ? 0.5 : 0.7,
    max_completion_tokens: wantApp ? 12000 : 1200,
    reasoning_effort: wantApp ? "medium" : "low",
    include_reasoning: false,
  };
  if (wantApp) body.response_format = { type: "json_object" };
  const call = async b => {
    const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.GROQ_API_KEY}` },
      body: JSON.stringify(b) });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  let res = await call(body);
  if (res.status === 429 || res.status >= 500)
    res = await call(Object.assign({}, body, {
      model: "openai/gpt-oss-20b",
      max_completion_tokens: Math.min(body.max_completion_tokens, 8000) }));
  if (res.status !== 200)
    throw new Error(res.status === 429
      ? "Лимит исчерпан, попробуй через минуту"
      : (res.data?.error?.message || "Groq HTTP " + res.status));
  return res.data?.choices?.[0]?.message?.content || "";
}
function parseApp(t) {
  if (!t) return null;
  const s = t.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try {
    const o = JSON.parse(s.slice(a, b + 1));
    if (o?.app?.html && typeof o.app.html === "string" && o.app.html.length > 40) return o;
  } catch {}
  return null;
}
const sanitize = h => h
  .replace(/<\s*script[^>]*src\s*=\s*["'][^"']*["'][^>]*>\s*<\s*\/\s*script\s*>/gi, "")
  .replace(/https?:\/\/[^\s"'<>)]+/gi, "")
  .replace(/\b(fetch|XMLHttpRequest|WebSocket|importScripts|eval|Function)\s*\(/gi, "void(")
  .replace(/\b(parent|top|window\.parent|window\.top)\b/gi, "null")
  .replace(/localStorage|sessionStorage|indexedDB/gi, "null")
  .slice(0, 60000);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    /* CORS preflight */
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

    /* Диагностика — оставь, пригодится */
    if (url.pathname === "/api/ping")
      return json({ ok: true, marker: "CODEX-V3", hasDB: !!env.DB, hasToken: !!env.BOT_TOKEN });

    /* ========== ЯВНЫЙ РОУТЕР ========== */
    const isApi = url.pathname.startsWith("/api/");
    const isWebhook = url.pathname === "/tg/webhook";
    const isSetup = url.pathname === "/setup";

    /* Всё, что НЕ API/webhook/setup — отдаём как статику */
    if (!isApi && !isWebhook && !isSetup) {
      try {
        const asset = await env.ASSETS.fetch(request);
        if (asset.status !== 404) return asset;
      } catch {}
      /* Файл не найден → SPA-fallback на index.html */
      try {
        const fallback = await env.ASSETS.fetch(new Request(url.origin + "/index.html"));
        if (fallback.status === 200) return fallback;
      } catch {}
      return new Response("Not Found", { status: 404 });
    }

    /* ========== WEBHOOK ========== */
    if (isWebhook && request.method === "POST") {
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET)
        return new Response("forbidden", { status: 403 });
      const upd = await request.json().catch(() => null);
      if (!upd) return json({ ok: true });
      ctx.waitUntil(handleUpdate(env, upd));
      return json({ ok: true });
    }

    /* ========== SETUP (любой метод!) ========== */
    if (isSetup) {
      /* Поддерживаем и GET ?key=..., и POST {"key":"..."} */
      let key = url.searchParams.get("key");
      if (!key && request.method === "POST") {
        try { const b = await request.json(); key = b.key; } catch {}
      }
      if (key !== env.WEBHOOK_SECRET) return new Response("forbidden", { status: 403 });

      const hook = url.origin + "/tg/webhook";
      const a = await tg(env, "setWebhook", {
        url: hook, secret_token: env.WEBHOOK_SECRET, drop_pending_updates: true,
        allowed_updates: ["message", "callback_query", "pre_checkout_query"] });
      const b = await tg(env, "setChatMenuButton", {
        menu_button: { type: "web_app", text: "CODEX", web_app: { url: env.APP_URL || url.origin } } });
      const c = await tg(env, "setMyCommands", { commands: [
        { command: "start", description: "Открыть кодекс" },
        { command: "id", description: "Мой Telegram ID" },
        { command: "stats", description: "Статистика (админ)" }] });
      return json({ webhook: a, menu: b, commands: c, hook });
    }

    /* ========== API ИЗ MINI APP ========== */
    if (isApi && request.method === "POST") {
if (url.pathname === "/api/ping")
      return json({ ok: true, marker: "CODEX-V3", hasDB: !!env.DB, hasToken: !!env.BOT_TOKEN });
      
    /* Вебхук от Telegram */
    if (url.pathname === "/tg/webhook" && request.method === "POST") {
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET)
        return new Response("forbidden", { status: 403 });
      const upd = await request.json().catch(() => null);
      if (!upd) return json({ ok: true });
      ctx.waitUntil(handleUpdate(env, upd));
      return json({ ok: true });
    }

    /* Одноразовая настройка: вебхук + кнопка меню + команды */
    if (url.pathname === "/setup") {
      if (url.searchParams.get("key") !== env.WEBHOOK_SECRET)
        return new Response("forbidden", { status: 403 });
      const hook = url.origin + "/tg/webhook";
      const a = await tg(env, "setWebhook", {
        url: hook, secret_token: env.WEBHOOK_SECRET, drop_pending_updates: true,
        allowed_updates: ["message", "callback_query", "pre_checkout_query"] });
      const b = await tg(env, "setChatMenuButton", {
        menu_button: { type: "web_app", text: "CODEX", web_app: { url: env.APP_URL || url.origin } } });
      const c = await tg(env, "setMyCommands", { commands: [
        { command: "start", description: "Открыть кодекс" },
        { command: "id", description: "Мой Telegram ID" },
        { command: "stats", description: "Статистика (админ)" }] });
      return json({ webhook: a, menu: b, commands: c, hook });
    }

    /* API из Mini App */
    if (url.pathname.startsWith("/api/") && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const v = await verify(body.initData, env.BOT_TOKEN);
      if (!v || !v.user) return json({ ok: false, error: "Открой приложение внутри Telegram" }, 401);
      const user = v.user;

      try {
        if (url.pathname === "/api/hello") {
          let rec = await getRec(env, user.id);
          const first = !rec;
          if (!rec) rec = { first: Date.now(), visits: 0, totalMs: 0, reqCount: 0, payTotalStars: 0, payGram: 0 };
          rec.visits++; rec.last = Date.now(); rec.profile = user;
          if (body.tz) rec.tz = body.tz;
          if (body.lang) rec.lang = body.lang;
          if (body.platform) rec.platform = body.platform;
          await putRec(env, user.id, rec);
          if (first) await notify(env, "🟢 <b>НОВЫЙ ПОЛЬЗОВАТЕЛЬ</b>\n\n" + dossier(user, rec,
            [`Источник: ${esc(v.chatType || "direct")}${v.startParam ? " / " + esc(v.startParam) : ""}`]));
          else if (rec.visits % 5 === 0)
            await notify(env, `🔁 <b>ВОЗВРАТ (визит ${rec.visits})</b>\n\n` + dossier(user, rec));
          return json({ ok: true, first, visits: rec.visits });
        }

        if (url.pathname === "/api/pulse") {
          const rec = (await getRec(env, user.id)) || { first: Date.now(), visits: 1, totalMs: 0 };
          rec.lastSeen = Date.now();
          rec.lastSession = body.session || 0;
          rec.views = body.views || rec.views;
          rec.acts = body.acts || rec.acts;
          if (body.games) rec.games = Object.assign(rec.games || {}, body.games);
          if (body.lab) rec.lab = [...new Set([...(rec.lab || []), ...body.lab])];
          if (body.final) {
            rec.totalMs = (rec.totalMs || 0) + (body.session || 0);
            await putRec(env, user.id, rec);
            await notify(env, "⚪️ <b>СЕАНС ЗАВЕРШЁН</b>\n\n" + dossier(user, rec) + "\n\n" + activityBlock(body));
          } else await putRec(env, user.id, rec);
          return json({ ok: true });
        }

        if (url.pathname === "/api/request") {
          if (await limited(env, "req:" + user.id, 5, 600))
            return json({ ok: false, error: "Слишком много заявок. Подожди 10 минут." }, 429);
          const text = String(body.text || "").trim().slice(0, 2000);
          if (text.length < 5) return json({ ok: false, error: "Пустое сообщение" }, 400);
          const topic = String(body.topic || "").trim().slice(0, 80);
          const contact = String(body.contact || "").trim().slice(0, 60);
          const id = "R" + Date.now().toString(36).toUpperCase();
          const rec = (await getRec(env, user.id)) || {};
          rec.reqCount = (rec.reqCount || 0) + 1;
          await putRec(env, user.id, rec);
          await env.DB.put("req:" + id, JSON.stringify({ id, user, topic, text, contact, ts: Date.now() }),
            { expirationTtl: 60 * 60 * 24 * 90 });
          await notify(env,
            `📩 <b>ЗАЯВКА ${id}</b>\n\n` +
            (topic ? `<b>Тема:</b> ${esc(topic)}\n\n` : "") +
            `${esc(text)}\n\n` +
            (contact ? `Контакт: ${esc(contact)}\n` : "") +
            `\n<b>── Активность ──</b>\n` + activityBlock(body) +
            `\n<b>── Досье ──</b>\n` + dossier(user, rec),
            { reply_markup: { inline_keyboard: [[
              { text: "✍️ Ответить", callback_data: "reply:" + user.id },
              { text: "✅ Принято", callback_data: "ack:" + user.id }],
              [{ text: "📊 Полное досье", callback_data: "dossier:" + user.id }]] } });
          await tg(env, "sendMessage", { chat_id: user.id,
            text: `Заявка ${id} принята.\n\nSacrifixz рассмотрит её и ответит здесь. В личку писать не нужно.` });
          return json({ ok: true, id });
        }

        if (url.pathname === "/api/stars") {
          const n = parseInt(body.amount, 10);
          if (!Number.isFinite(n) || n < 1 || n > 10000)
            return json({ ok: false, error: "Неверное количество звёзд" }, 400);
          const payload = "boost:" + user.id + ":" + Date.now().toString(36);
          await env.DB.put("inv:" + payload, JSON.stringify({ uid: user.id, stars: n }),
            { expirationTtl: 3600 });
          const r = await tg(env, "createInvoiceLink", {
            title: "ДАР · SACRIFIXZ",
            description: `Поддержка кодекса — ${n} Stars`,
            payload, provider_token: "", currency: "XTR",
            prices: [{ label: "ДАР", amount: n }] });
          if (!r.ok) return json({ ok: false, error: r.description || "Инвойс не создан" }, 500);
          return json({ ok: true, link: r.result });
        }

        if (url.pathname === "/api/ton-config") {
          if (!env.TON_WALLET) return json({ ok: false, error: "Кошелёк не настроен" }, 500);
          return json({ ok: true, address: env.TON_WALLET });
        }
        if (url.pathname === "/api/ton-report") {
          const rec = (await getRec(env, user.id)) || {};
          rec.payGram = (rec.payGram || 0) + 1;
          await putRec(env, user.id, rec);
          await notify(env, `💠 <b>GRAM / TON ПЕРЕВОД</b>\n\n` +
            `Сумма: <b>${esc(String(body.amount).slice(0, 20))} GRAM</b>\n` +
            `Кошелёк: <code>${esc(String(body.address || "").slice(0, 60))}</code>\n\n` +
            dossier(user, rec) + `\n<i>Проверь поступление в кошельке.</i>`);
          return json({ ok: true });
        }

        if (url.pathname === "/api/ai") {
          if (await limited(env, "ai:" + user.id, 12, 60))
            return json({ ok: false, error: "Слишком часто. Подожди минуту." }, 429);
          const msgs = (Array.isArray(body.messages) ? body.messages : []).slice(-10)
            .filter(m => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
            .map(m => ({ role: m.role, content: m.content.slice(0, 4000) }));
          if (!msgs.length) return json({ ok: false, error: "Пустой запрос" }, 400);
          const last = msgs[msgs.length - 1].content.toLowerCase();
          const wantApp = /(сделай|собери|напиши|создай|сгенерируй|make|build|create).{0,40}(игр|game|змейк|snake|калькулятор|calculator|тетрис|tetris|кликер|clicker|таймер|timer|приложен|app|арканоид|2048|крестики|pong|flappy|рисовал|paint)/i.test(last);
          const out = await groq(env, msgs, wantApp);
          const app = wantApp ? parseApp(out) : null;
          if (app) return json({ ok: true, reply: String(app.reply || "Готово.").slice(0, 600),
            app: { title: String(app.app.title || "APP").slice(0, 40), html: sanitize(app.app.html) } });
          return json({ ok: true, reply: out.slice(0, 6000) || "…" });
        }

        return json({ ok: false, error: "unknown endpoint" }, 404);
      } catch (e) { return json({ ok: false, error: String(e.message || e) }, 500); }
    }

    /* Всё остальное — статика из public/ */
    return env.ASSETS.fetch(request);
  },
};

async function handleUpdate(env, upd) {
  /* Пре-чек: отвечаем мгновенно, иначе платёж упадёт через 10 сек */
  if (upd.pre_checkout_query) {
    const q = upd.pre_checkout_query;
    const rec = await env.DB.get("inv:" + q.invoice_payload);
    await tg(env, "answerPreCheckoutQuery", rec
      ? { pre_checkout_query_id: q.id, ok: true }
      : { pre_checkout_query_id: q.id, ok: false, error_message: "Заказ не найден. Создай новый." });
    return;
  }
  const m = upd.message;
  if (m && m.successful_payment) {
    const sp = m.successful_payment;
    if (await env.DB.get("pay:" + sp.telegram_payment_charge_id)) return;
    await env.DB.put("pay:" + sp.telegram_payment_charge_id, JSON.stringify(sp));
    const rec = (await getRec(env, m.from.id)) || {};
    rec.payTotalStars = (rec.payTotalStars || 0) + sp.total_amount;
    await putRec(env, m.from.id, rec);
    await notify(env, `⭐️ <b>ОПЛАТА ПОЛУЧЕНА</b>\n\nСумма: <b>${sp.total_amount} Stars</b>\n` +
      `Charge ID: <code>${esc(sp.telegram_payment_charge_id)}</code>\n\n` + dossier(m.from, rec));
    await tg(env, "sendMessage", { chat_id: m.from.id,
      text: `Дар на ${sp.total_amount} Stars получен. Спасибо — это реально помогает.` });
    return;
  }
  if (upd.callback_query) {
    const cq = upd.callback_query;
    const [act, uid] = String(cq.data || "").split(":");
    if (String(cq.from.id) !== String(env.ADMIN_ID)) {
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "Не для тебя" }); return;
    }
    if (act === "ack") {
      await tg(env, "sendMessage", { chat_id: uid, text: "Твоя заявка принята в работу. Ответ будет здесь." });
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "Отправлено" });
    }
    if (act === "reply") {
      await env.DB.put("replymode:" + env.ADMIN_ID, uid, { expirationTtl: 900 });
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "Режим ответа включён" });
      await tg(env, "sendMessage", { chat_id: env.ADMIN_ID,
        text: `Режим ответа пользователю <code>${uid}</code> на 15 минут.\nСледующее сообщение уйдёт ему. Отмена: /cancel` });
    }
    if (act === "dossier") {
      const rec = await getRec(env, uid);
      const u = rec?.profile || { id: uid };
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
      await notify(env, "📊 <b>ДОСЬЕ</b>\n\n" + dossier(u, rec,
        [rec?.games ? `Игры: ${Object.entries(rec.games).map(([k, v]) => `${esc(k)}=${esc(v)}`).join(", ")}` : "",
         rec?.lab ? `Опыты: ${rec.lab.map(esc).join(", ")}` : "",
         rec?.lastSession ? `Последний сеанс: ${dur(rec.lastSession)}` : ""].filter(Boolean)));
    }
    return;
  }
  if (!m || !m.text) return;
  const txt = m.text.trim();
  const isAdmin = String(m.from.id) === String(env.ADMIN_ID);

  if (txt.startsWith("/id")) {
    await tg(env, "sendMessage", { chat_id: m.chat.id, text: `Твой Telegram ID: ${m.from.id}` }); return;
  }
  if (txt.startsWith("/start")) {
    await tg(env, "sendMessage", { chat_id: m.chat.id,
      text: "SACRIFIXZ · CODEX\n\nВсе обращения — через приложение. Личка закрыта.",
      reply_markup: { inline_keyboard: [[{ text: "ОТКРЫТЬ КОДЕКС", web_app: { url: env.APP_URL } }]] } });
    return;
  }
  if (isAdmin && txt.startsWith("/stats")) {
    const list = await env.DB.list({ prefix: "u:", limit: 1000 });
    let total = 0, ms = 0, stars = 0;
    for (const k of list.keys) {
      const r = JSON.parse((await env.DB.get(k.name)) || "{}");
      total++; ms += r.totalMs || 0; stars += r.payTotalStars || 0;
    }
    await notify(env, `📈 <b>СТАТИСТИКА</b>\n\nПользователей: ${total}\nСуммарное время: ${dur(ms)}\nStars получено: ${stars}`);
    return;
  }
  if (isAdmin && txt.startsWith("/cancel")) {
    await env.DB.delete("replymode:" + env.ADMIN_ID);
    await tg(env, "sendMessage", { chat_id: env.ADMIN_ID, text: "Режим ответа выключен." }); return;
  }
  if (isAdmin) {
    const target = await env.DB.get("replymode:" + env.ADMIN_ID);
    if (target) {
      await tg(env, "sendMessage", { chat_id: target, text: "Ответ от Sacrifixz:\n\n" + txt });
      await tg(env, "sendMessage", { chat_id: env.ADMIN_ID, text: "Доставлено" }); return;
    }
    await tg(env, "sendMessage", { chat_id: env.ADMIN_ID, text: "Нажми «✍️ Ответить» под заявкой." }); return;
  }
  const rec = await getRec(env, m.from.id);
  await notify(env, `💬 <b>СООБЩЕНИЕ БОТУ</b>\n\n${esc(txt)}\n\n` + dossier(m.from, rec),
    { reply_markup: { inline_keyboard: [[{ text: "✍️ Ответить", callback_data: "reply:" + m.from.id }]] } });
  await tg(env, "sendMessage", { chat_id: m.chat.id,
    text: "Принято. Лучше оформи заявку в кодексе — так быстрее.",
    reply_markup: { inline_keyboard: [[{ text: "ОТКРЫТЬ КОДЕКС", web_app: { url: env.APP_URL } }]] } });
         }
