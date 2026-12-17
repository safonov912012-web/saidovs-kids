import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import Anthropic from "npm:@anthropic-ai/sdk";

// Бот для заказов.
// Покупатель жмёт «Заказать» на сайте → открывается бот с параметром start.
// Бот создаёт в группе с темами отдельную тему на каждого покупателя,
// кладёт туда фото и данные заказа и дальше пересылает переписку в обе стороны:
//   покупатель пишет боту  → сообщение появляется в его теме;
//   вы пишете в теме       → бот отправляет это покупателю.
// Сообщения в теме, начинающиеся с «//», покупателю не отправляются (заметки для своих).
//
// Настройка:
//   1. Секрет TELEGRAM_BOT_TOKEN в Supabase (Edge Functions → Secrets)
//      или строка bot_token в таблице bot_settings.
//   2. Открыть в браузере  <адрес функции>?setup=1  — бот подключится к этой функции.
//   3. В группе с включёнными темами (бот — админ с правом «Управление темами»)
//      написать /setup — бот запомнит группу.
//   4. ИИ-ответы: админ группы пишет боту в личку  /setkey <ключ Claude API>.
//      В теме покупателя: /ai_off — бот молчит, /ai_on — снова отвечает.
//      Когда менеджер пишет в теме, ИИ замолкает для этого покупателя на 6 часов.

// Токен: секрет TELEGRAM_BOT_TOKEN или строка bot_token в закрытой таблице bot_settings
let TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const FN_URL = `${Deno.env.get("SUPABASE_URL")}/functions/v1/order-bot`;

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

// deno-lint-ignore no-explicit-any
type Any = any;

async function tg(method: string, params: Record<string, unknown>): Promise<Any> {
  const res = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  return await res.json();
}

async function webhookSecret(): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("order-bot:" + TOKEN));
  return Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function getSetting(key: string): Promise<string | null> {
  const { data } = await db.from("bot_settings").select("value").eq("key", key).maybeSingle();
  return data?.value ?? null;
}
async function setSetting(key: string, value: string) {
  await db.from("bot_settings").upsert({ key, value });
}

/* Разбор подписи поста — так же, как на сайте */
function parseCaption(text: string) {
  const clean = (text || "").replace(/[\p{Extended_Pictographic}\uFE0F\u200D]+/gu, "\n").trim();
  const lines = clean.split("\n").map((l) => l.trim()).filter(Boolean);
  const skip = /размер|заказ|доставк|\$|sale|скидк|@|\+\d/i;
  const title = lines.filter((l) => !skip.test(l));
  const price = clean.match(/(\d+(?:[.,]\d+)?)\s*\$/);
  return {
    brand: title[0] || "",
    model: title[1] || "",
    price: price ? price[1] : null,
  };
}

/* Параметр start: «saidovskids-8810-s24» или «msg-1797442301035-s24» */
async function findProduct(payload: string) {
  const m = payload.match(/^(.*?)(?:-s(\d{1,2}(?:_5)?))?$/);
  const ref = m?.[1] ?? "";
  const size = m?.[2] ? m[2].replace("_", ".") : null;
  if (!ref) return null;
  const candidates = [ref];
  const ch = ref.match(/^([A-Za-z][A-Za-z0-9_]{3,})-(\d+)$/);
  if (ch) candidates.unshift(`https://t.me/${ch[1]}/${ch[2]}`);
  for (const album of candidates) {
    const { data: post } = await db.from("posts").select("album_id,caption").eq("album_id", album).maybeSingle();
    if (!post) continue;
    const { data: photos } = await db.from("photos").select("url").eq("album_id", album).order("id").limit(10);
    return {
      album,
      size,
      link: /^https:\/\/t\.me\//.test(album) ? album : null,
      photos: (photos ?? []).map((p: Any) => p.url as string),
      ...parseCaption(post.caption ?? ""),
    };
  }
  return { album: ref, size, link: null, photos: [], brand: "", model: "", price: null };
}

function userName(u: Any): string {
  return [u.first_name, u.last_name].filter(Boolean).join(" ") || u.username || `id${u.id}`;
}
function userLine(u: Any): string {
  let s = `<a href="tg://user?id=${u.id}">${esc(userName(u))}</a>`;
  if (u.username) s += ` @${esc(u.username)}`;
  return s;
}

const isTopicGone = (r: Any) =>
  !r.ok && /thread not found|TOPIC_DELETED|TOPIC_CLOSED|topic.*(deleted|closed)/i.test(r.description ?? "");

/* Тема покупателя: найти или создать */
async function topicFor(group: string, u: Any, title: string, forceNew = false): Promise<number | null> {
  if (!forceNew) {
    const { data } = await db.from("order_chats").select("topic_id").eq("user_id", u.id).maybeSingle();
    if (data) return data.topic_id;
  }
  const r = await tg("createForumTopic", { chat_id: group, name: title.slice(0, 128) });
  if (!r.ok) {
    console.error("createForumTopic", r);
    return null;
  }
  const topic = r.result.message_thread_id as number;
  await db.from("order_chats").upsert({ user_id: u.id, topic_id: topic, name: userName(u) });
  await tg("sendMessage", {
    chat_id: group,
    message_thread_id: topic,
    parse_mode: "HTML",
    text: `👤 Покупатель: ${userLine(u)}\n\nОтвечайте в этой теме — бот перешлёт покупателю.\nСообщения, начинающиеся с //, покупатель не увидит.`,
  });
  return topic;
}

/* Отправить что-то в тему; если тему удалили — создать новую и повторить */
async function toTopic(group: string, u: Any, title: string, send: (topic: number) => Promise<Any>) {
  let topic = await topicFor(group, u, title);
  if (topic == null) return null;
  let r = await send(topic);
  if (isTopicGone(r)) {
    topic = await topicFor(group, u, title, true);
    if (topic == null) return null;
    r = await send(topic);
  }
  if (!r.ok) console.error("toTopic", r);
  return r;
}


/* ---------- ИИ-ответы ---------- */
const AI_PAUSE_HOURS = 6;
const DEFAULT_MODEL = "claude-opus-5-5";

async function saveMsg(userId: number, role: "user" | "assistant", text: string) {
  if (!text.trim()) return;
  await db.from("order_messages").insert({ user_id: userId, role, text: text.slice(0, 4000) });
}

async function catalogText(): Promise<string> {
  const { data } = await db.from("posts").select("album_id,caption,posted_at").order("posted_at", { ascending: false }).limit(100);
  const rows: string[] = [];
  for (const p of data ?? []) {
    if (!p.caption) continue;
    const link = /^https:\/\/t\.me\//.test(p.album_id) ? ` | пост: ${p.album_id}` : "";
    rows.push(`- ${String(p.caption).replace(/\s+/g, " ").trim()}${link}`);
  }
  return rows.join("\n");
}

const SYSTEM = `Ты — вежливый консультант магазина детской и женской обуви Saidovs (обувь из Германии, доставка 10–15 дней).
Ты переписываешься с покупателем в Telegram. Отвечай на языке покупателя (русский или узбекский), коротко: 1–4 предложения, без markdown.
Опирайся только на каталог ниже. Цены в долларах. Диапазон вроде «19-27» — это размеры в наличии.
Не выдумывай модели, размеры, цены, сроки и скидки, которых нет в каталоге.
Если покупатель хочет оформить заказ, спрашивает про оплату, адрес, точную доставку, возврат, скидку, или ты не знаешь ответа —
скажи, что менеджер скоро подключится, и в самом конце ответа добавь метку [MANAGER].
Если сообщение не требует ответа (например, «ок», «спасибо»), ответь очень коротко.`;

async function aiReply(group: string, u: Any) {
  const { data: chat } = await db.from("order_chats").select("topic_id,ai_off,ai_paused_until").eq("user_id", u.id).maybeSingle();
  if (!chat || chat.ai_off) return;
  if (chat.ai_paused_until && new Date(chat.ai_paused_until) > new Date()) return;

  const apiKey = Deno.env.get("ANTHROPIC_API_KEY") || (await getSetting("anthropic_key"));
  if (!apiKey) return;
  const model = (await getSetting("ai_model")) || DEFAULT_MODEL;

  // История: последние 20 сообщений, по порядку, роли чередуются, начинается с покупателя
  const { data: hist } = await db.from("order_messages").select("role,text").eq("user_id", u.id).order("id", { ascending: false }).limit(20);
  const msgs: { role: "user" | "assistant"; content: string }[] = [];
  for (const m of (hist ?? []).reverse()) {
    const last = msgs[msgs.length - 1];
    if (last && last.role === m.role) last.content += "\n" + m.text;
    else msgs.push({ role: m.role, content: m.text });
  }
  while (msgs.length && msgs[0].role !== "user") msgs.shift();
  if (!msgs.length || msgs[msgs.length - 1].role !== "user") return;

  await tg("sendChatAction", { chat_id: u.id, action: "typing" });
  const client = new Anthropic({ apiKey });
  let text = "";
  try {
    // deno-lint-ignore no-explicit-any
    const res: any = await client.beta.messages.create({
      model,
      max_tokens: 4000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low" },
      cache_control: { type: "ephemeral" },
      system: `${SYSTEM}\n\nКАТАЛОГ:\n${await catalogText()}`,
      messages: msgs,
    // deno-lint-ignore no-explicit-any
    } as any);
    if (res.stop_reason === "refusal") {
      console.error("ai refusal", res.stop_details);
    } else {
      for (const b of res.content) if (b.type === "text") text += b.text;
    }
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) console.error("ai: неверный ключ Claude API");
    else if (e instanceof Anthropic.RateLimitError) console.error("ai: лимит запросов");
    else if (e instanceof Anthropic.APIError) console.error(`ai: ошибка API ${e.status}`, e.message);
    else console.error("ai", e);
    return;
  }

  const needManager = text.includes("[MANAGER]");
  text = text.replace(/\[MANAGER\]/g, "").trim();
  if (!text) {
    await tg("sendMessage", { chat_id: group, message_thread_id: chat.topic_id, text: "🔔 Бот не смог ответить — ответьте покупателю сами." });
    return;
  }
  const sent = await tg("sendMessage", { chat_id: u.id, text });
  if (!sent.ok) return;
  await saveMsg(u.id, "assistant", text);
  await tg("sendMessage", {
    chat_id: group,
    message_thread_id: chat.topic_id,
    parse_mode: "HTML",
    text: `🤖 <i>Ответ бота:</i>\n${esc(text)}${needManager ? "\n\n🔔 <b>Нужен менеджер</b>" : ""}`,
  });
}

async function isGroupAdmin(group: string | null, userId: number) {
  if (!group) return false;
  const m = await tg("getChatMember", { chat_id: group, user_id: userId });
  return ["creator", "administrator"].includes(m.result?.status);
}

async function handleStart(group: string | null, msg: Any, payload: string) {
  const u = msg.from;
  if (!payload) {
    await tg("sendMessage", {
      chat_id: u.id,
      text: "Здравствуйте! Напишите, какая модель и какой размер вас интересуют — менеджер ответит здесь.\n\nКаталог: выберите модель на сайте и нажмите «Заказать».",
    });
    return;
  }
  const p = await findProduct(payload);
  const product = p && (p.brand || p.model) ? `${p.brand} ${p.model}`.trim() : "товар";

  if (!group) {
    await tg("sendMessage", { chat_id: u.id, text: "Спасибо! Сейчас приём заказов настраивается — напишите, пожалуйста, чуть позже." });
    console.error("group not set");
    return;
  }

  const lines = [
    "🛒 <b>Новый заказ</b>",
    `Товар: <b>${esc(product)}</b>`,
    p?.size ? `Размер: <b>${esc(p.size)}</b>` : "Размер: не выбран",
    p?.price ? `Цена: ${esc(p.price)}$` : null,
    p?.link ? `Пост: ${esc(p.link)}` : null,
    `Покупатель: ${userLine(u)}`,
  ].filter(Boolean).join("\n");

  const title = `${userName(u)} · ${product}`;
  const photos = (p?.photos ?? []).slice(0, 10);

  await toTopic(group, u, title, async (topic) => {
    if (photos.length) {
      const r = await tg("sendMediaGroup", {
        chat_id: group,
        message_thread_id: topic,
        media: photos.map((url, i) => ({
          type: "photo",
          media: url,
          ...(i === 0 ? { caption: lines, parse_mode: "HTML" } : {}),
        })),
      });
      if (r.ok || isTopicGone(r)) return r;
      console.error("sendMediaGroup", r); // фото не загрузилось — шлём текстом
    }
    return await tg("sendMessage", {
      chat_id: group,
      message_thread_id: topic,
      parse_mode: "HTML",
      text: lines,
      link_preview_options: { is_disabled: !p?.link },
    });
  });

  await saveMsg(u.id, "user", `Оформляю заказ: ${product}${p?.size ? `, размер ${p.size}` : ""}${p?.price ? `, цена ${p.price}$` : ""}`);
  await saveMsg(u.id, "assistant", "Спасибо! Заказ принят, менеджер скоро ответит.");
  await tg("sendMessage", {
    chat_id: u.id,
    parse_mode: "HTML",
    text: `Спасибо! Заказ принят: <b>${esc(product)}</b>${p?.size ? `, размер <b>${esc(p.size)}</b>` : ""}.\nМенеджер скоро ответит вам здесь. Можете сразу написать вопросы или пожелания.`,
  });
}

async function handlePrivate(group: string | null, msg: Any) {
  const text: string = msg.text ?? "";
  const start = text.match(/^\/start(?:\s+(\S+))?/);
  if (start) return await handleStart(group, msg, start[1] ?? "");
  const u = msg.from;
  const key = text.match(/^\/setkey\s+(\S+)/);
  if (key) {
    await tg("deleteMessage", { chat_id: u.id, message_id: msg.message_id });
    if (!(await isGroupAdmin(group, u.id))) return;
    await setSetting("anthropic_key", key[1]);
    await tg("sendMessage", { chat_id: u.id, text: "✅ Ключ сохранён, сообщение с ключом удалено. Бот начнёт отвечать покупателям." });
    return;
  }
  if (!group) return;
  const r = await toTopic(group, u, userName(u), (topic) =>
    tg("copyMessage", { chat_id: group, message_thread_id: topic, from_chat_id: u.id, message_id: msg.message_id }));
  if (!r?.ok) {
    await tg("sendMessage", { chat_id: u.id, text: "Не удалось передать сообщение, попробуйте ещё раз." });
    return;
  }
  const said = msg.text ?? msg.caption ?? "";
  if (said) {
    await saveMsg(u.id, "user", said);
    await aiReply(group, u);
  }
}

async function handleGroup(group: string | null, msg: Any) {
  const chatId = String(msg.chat.id);
  const text: string = msg.text ?? "";

  if (/^\/setup(@\w+)?$/.test(text)) {
    const m = await tg("getChatMember", { chat_id: chatId, user_id: msg.from.id });
    if (!["creator", "administrator"].includes(m.result?.status)) return;
    if (!msg.chat.is_forum) {
      await tg("sendMessage", { chat_id: chatId, text: "Включите темы в настройках группы и повторите /setup." });
      return;
    }
    await setSetting("group_id", chatId);
    await tg("sendMessage", {
      chat_id: chatId,
      message_thread_id: msg.message_thread_id,
      text: "✅ Готово. Заказы будут приходить в эту группу, по теме на каждого покупателя.\nУбедитесь, что у бота есть право «Управление темами».",
    });
    return;
  }

  if (chatId !== group || !msg.is_topic_message || !msg.message_thread_id) return;
  if (msg.from?.is_bot || text.startsWith("//")) return;
  if (msg.forum_topic_created || msg.forum_topic_edited || msg.forum_topic_closed || msg.forum_topic_reopened) return;

  const { data } = await db.from("order_chats").select("user_id").eq("topic_id", msg.message_thread_id).maybeSingle();
  if (!data) return;

  const cmd = text.match(/^\/ai_(on|off)(@\w+)?$/);
  if (cmd) {
    const on = cmd[1] === "on";
    await db.from("order_chats").update({ ai_off: !on, ai_paused_until: null }).eq("user_id", data.user_id);
    await tg("sendMessage", {
      chat_id: chatId,
      message_thread_id: msg.message_thread_id,
      text: on ? "🤖 Бот снова отвечает этому покупателю." : "🤐 Бот больше не отвечает этому покупателю. Включить: /ai_on",
    });
    return;
  }
  if (text.startsWith("/")) return;

  // Менеджер подключился — ИИ молчит несколько часов
  await db.from("order_chats")
    .update({ ai_paused_until: new Date(Date.now() + AI_PAUSE_HOURS * 3600e3).toISOString() })
    .eq("user_id", data.user_id);
  const r = await tg("copyMessage", { chat_id: data.user_id, from_chat_id: chatId, message_id: msg.message_id });
  if (r.ok) await saveMsg(data.user_id, "assistant", msg.text ?? msg.caption ?? "");
  if (!r.ok) {
    await tg("sendMessage", {
      chat_id: chatId,
      message_thread_id: msg.message_thread_id,
      reply_parameters: { message_id: msg.message_id },
      text: `⚠️ Не доставлено покупателю: ${r.description ?? "ошибка"}`,
    });
  }
}

Deno.serve(async (req: Request) => {
  const json = (o: unknown, status = 200) =>
    new Response(JSON.stringify(o, null, 2), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });

  if (!TOKEN) TOKEN = (await getSetting("bot_token")) ?? "";
  if (!TOKEN) return json({ error: "Нет токена бота" }, 500);
  const url = new URL(req.url);

  if (req.method === "GET") {
    if (url.searchParams.get("setup") !== "1") return json({ ok: true });
    const me = await tg("getMe", {});
    const hook = await tg("setWebhook", {
      url: FN_URL,
      secret_token: await webhookSecret(),
      allowed_updates: ["message"],
      drop_pending_updates: true,
    });
    return json({
      bot: me.result ? `@${me.result.username}` : me,
      webhook: hook.ok ? "подключён" : hook,
      group: (await getSetting("group_id")) ?? "не выбрана — напишите /setup в группе",
    });
  }

  if (req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== await webhookSecret()) {
    return new Response("forbidden", { status: 403 });
  }

  const update = await req.json().catch(() => ({}));
  const work = (async () => {
    try {
      const msg = update.message;
      if (msg?.chat && msg.from) {
        const group = await getSetting("group_id");
        if (msg.chat.type === "private") await handlePrivate(group, msg);
        else if (msg.chat.type === "supergroup") await handleGroup(group, msg);
      }
    } catch (e) {
      console.error(e);
    }
  })();
  // Отвечаем Telegram сразу, а обработку (в т.ч. ИИ) доделываем в фоне
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(work);
  else await work;
  return json({ ok: true }); // всегда 200, иначе Telegram будет повторять
});
