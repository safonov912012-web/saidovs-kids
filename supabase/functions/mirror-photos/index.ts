import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// Скачивает фото постов из публичных каналов Telegram и сохраняет их навсегда
// в Supabase Storage (bucket photos). Ссылки в таблице photos заменяются на постоянные.
// Для видео сохраняется его заставка, ссылка на видео в Telegram и длительность.
// Вызов: POST {} (все посты) или POST {"post_url":"https://t.me/saidovskids/8822"}.

const ALLOWED = /^https:\/\/t\.me\/(saidovskids|saidovsnew|saidovswomen|saidovswomenALARM)\/(\d+)$/;
const BUCKET = "photos";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

interface Media {
  url: string;
  video_url: string | null;
  video_duration: string | null;
}

const BG = /background-image:url\('(https:\/\/cdn\d*\.telesco\.pe\/file\/[^']+)'\)/;

// Фото и видео поста по порядку. У видео берём заставку, ссылку и длительность.
export function extractMedia(html: string): Media[] {
  const out: Media[] = [];
  const block = /<a class="tgme_widget_message_(photo_wrap|video_player)[^"]*"([^>]*)>([\s\S]*?)<\/a>/g;
  let m = block.exec(html);
  while (m !== null) {
    const [, kind, attrs, inner] = m;
    if (kind === "photo_wrap") {
      const bg = attrs.match(BG);
      if (bg) out.push({ url: bg[1], video_url: null, video_duration: null });
    } else {
      const thumb = inner.match(BG);
      const href = attrs.match(/href="(https:\/\/t\.me\/[^"?]+)/);
      const dur = inner.match(/<time class="message_video_duration[^"]*">([^<]+)<\/time>/);
      if (thumb) {
        out.push({
          url: thumb[1],
          video_url: href ? href[1] : null,
          video_duration: dur ? dur[1].trim() : null,
        });
      }
    }
    m = block.exec(html);
  }
  if (out.length === 0) {
    // Запасной вариант: все картинки страницы, кроме аватарки канала.
    const re = new RegExp(BG.source, "g");
    let p = re.exec(html);
    while (p !== null) {
      if (!out.some((o) => o.url === p![1])) out.push({ url: p[1], video_url: null, video_duration: null });
      p = re.exec(html);
    }
  }
  return out.filter((o, i) => out.findIndex((x) => x.url === o.url) === i);
}

function extFor(type: string): string {
  if (type.includes("png")) return "png";
  if (type.includes("webp")) return "webp";
  return "jpg";
}

async function mirrorPost(postUrl: string) {
  const m = postUrl.match(ALLOWED);
  if (!m) return { post: postUrl, error: "url-not-allowed" };
  const folder = `${m[1]}-${m[2]}`;

  const page = await fetch(`${postUrl}?embed=1&mode=tme`, {
    headers: { "User-Agent": "Mozilla/5.0" },
  });
  if (!page.ok) return { post: postUrl, error: `embed-${page.status}` };
  const media = extractMedia(await page.text());
  if (media.length === 0) return { post: postUrl, error: "no-photos-found" };

  const rows: (Media & { album_id: string })[] = [];
  for (let i = 0; i < media.length; i++) {
    const res = await fetch(media[i].url, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (!res.ok) return { post: postUrl, error: `download-${i + 1}-${res.status}` };
    const type = res.headers.get("content-type") ?? "image/jpeg";
    const bytes = new Uint8Array(await res.arrayBuffer());
    const path = `${folder}/${i + 1}.${extFor(type)}`;
    const up = await supabase.storage.from(BUCKET).upload(path, bytes, {
      contentType: type,
      upsert: true,
      cacheControl: "31536000",
    });
    if (up.error) return { post: postUrl, error: `upload-${i + 1}: ${up.error.message}` };
    rows.push({
      album_id: postUrl,
      url: supabase.storage.from(BUCKET).getPublicUrl(path).data.publicUrl,
      video_url: media[i].video_url,
      video_duration: media[i].video_duration,
    });
  }

  // Заменяем старые (протухшие) ссылки на постоянные, только когда всё скачалось.
  const del = await supabase.from("photos").delete().eq("album_id", postUrl);
  if (del.error) return { post: postUrl, error: `db-delete: ${del.error.message}` };
  const ins = await supabase.from("photos").insert(rows);
  if (ins.error) return { post: postUrl, error: `db-insert: ${ins.error.message}` };

  return { post: postUrl, photos: rows.length, videos: rows.filter((r) => r.video_url).length };
}

Deno.serve(async (req: Request) => {
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "Content-Type": "application/json",
  };
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });

  let body: { post_url?: string } = {};
  try {
    body = await req.json();
  } catch (_) { /* пустое тело = все посты */ }

  let urls: string[] = [];
  if (body.post_url) {
    urls = [body.post_url];
  } else {
    const { data, error } = await supabase.from("posts").select("album_id");
    if (error) return new Response(JSON.stringify({ error: error.message }), { status: 500, headers: cors });
    urls = (data ?? []).map((r) => r.album_id as string).filter((u) => ALLOWED.test(u));
  }

  const results = [];
  for (const u of urls) {
    try {
      results.push(await mirrorPost(u));
    } catch (e) {
      results.push({ post: u, error: String(e) });
    }
  }
  return new Response(JSON.stringify({ results }), { headers: cors });
});
