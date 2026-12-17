import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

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
  const m = payload.match(/^(.*?)(?:-s(\d{1,2}))?$/);
  const ref = m?.[1] ?? "";
  const size = m?.[2] ?? null;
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
  if (!group) return;
  const u = msg.from;
  const r = await toTopic(group, u, userName(u), (topic) =>
    tg("copyMessage", { chat_id: group, message_thread_id: topic, from_chat_id: u.id, message_id: msg.message_id }));
  if (!r?.ok) {
    await tg("sendMessage", { chat_id: u.id, text: "Не удалось передать сообщение, попробуйте ещё раз." });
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
  const r = await tg("copyMessage", { chat_id: data.user_id, from_chat_id: chatId, message_id: msg.message_id });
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

  try {
    const update = await req.json();
    const msg = update.message;
    if (msg?.chat && msg.from) {
      const group = await getSetting("group_id");
      if (msg.chat.type === "private") await handlePrivate(group, msg);
      else if (msg.chat.type === "supergroup") await handleGroup(group, msg);
    }
  } catch (e) {
    console.error(e);
  }
  return json({ ok: true }); // всегда 200, иначе Telegram будет повторять
});
