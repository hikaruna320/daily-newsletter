// 每日抓取 sources.json 裡啟用的 RSS，輸出 news.js 供收集平台讀取。
// 零套件相依，只用 Node 內建的 fetch（GitHub Actions 上跑 Node 24），降低日後維護成本。
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// 只保留近 7 天，超過的每次執行都會被丟掉，檔案不會無限長大。
// 原本設 14 天，但實測一天進 250 篇左右、news.js 長到 2.4 MB，
// 每兩小時 commit 一次的話倉庫一個月會長 36 MB。改成 7 天可省掉 54%。
// 蒐集台平常只看「昨天和今天」，往回一週已經夠用。
const KEEP_DAYS = 7;
const TIMEOUT_MS = 20000;
const CONCURRENCY = 6;

// 瀏覽器標頭是必要的：不少站台（Cloudflare 後面的）會直接擋掉沒有 UA 的請求
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, text/html;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9,zh-TW;q=0.8',
};

const unCdata = (s) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');

function decodeEntities(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#0?39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    // 網頁（不是 feed）常用具名的引號、破折號，例如 Nieman Lab 推薦頁的短評
    .replace(/&(ldquo|rdquo|lsquo|rsquo|mdash|ndash|hellip|rarr);/g, (_, n) =>
      ({ ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', mdash: '—', ndash: '–', hellip: '…', rarr: '→' })[n])
    .replace(/&amp;/g, '&'); // 必須最後處理，否則會把 &amp;lt; 解成 <
}

const clean = (s) =>
  decodeEntities(unCdata(String(s || '')).replace(/<[^>]*>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();

const pick = (block, tags) => {
  for (const tag of tags) {
    const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
    if (m) return m[1];
  }
  return '';
};

function pickLink(block) {
  // Atom：<link rel="alternate" href="…"/>，優先取 alternate
  const atomLinks = [...block.matchAll(/<link\b[^>]*href=["']([^"']+)["'][^>]*>/gi)];
  if (atomLinks.length) {
    const alt = atomLinks.find((m) => /rel=["']alternate["']/i.test(m[0]) || !/rel=/i.test(m[0]));
    if (alt) return clean(alt[1]);
    return clean(atomLinks[0][1]);
  }
  // RSS / RDF：<link>https://…</link>
  const rss = block.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
  if (rss && clean(rss[1])) return clean(rss[1]);
  // 最後退回 guid（部分來源只給 guid 當永久連結）
  const guid = block.match(/<guid[^>]*>([\s\S]*?)<\/guid>/i);
  if (guid && /^https?:\/\//i.test(clean(guid[1]))) return clean(guid[1]);
  return '';
}

// 去掉追蹤參數，讓同一篇文章在不同來源/不同天都能被判定成同一筆。
//
// access_token 是 Stratechery 的 Passport 每次請求即時簽發的訂閱憑證，每抓一次就
// 換一組。不洗掉的話，同一篇文章每跑一次就會被當成新文章收進來一次
// （2026-12-04 的 Agent Questions 被重複收了 7 次才發現）。
// 洗掉之後連結會變成乾淨的 ?p=21527，沒訂閱的人會看到付費牆，但那串 token
// 本來就只有 30 天效期，留著反而會讓一個月前的電子報連結全部失效。
function normalizeUrl(url) {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|mc_cid|mc_eid|ref|source|access_token)/i.test(k)) u.searchParams.delete(k);
    }
    u.hash = '';
    return u.toString().replace(/\/$/, '');
  } catch {
    return url;
  }
}

function hashId(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

function toIso(raw) {
  const s = clean(raw);
  if (!s) return null;
  const d = new Date(s);
  if (!isNaN(d.getTime())) return d.toISOString();
  return null;
}

function parseFeed(xml) {
  const blocks = [
    ...String(xml).matchAll(/<item\b[\s\S]*?<\/item>/gi),
    ...String(xml).matchAll(/<entry\b[\s\S]*?<\/entry>/gi),
  ].map((m) => m[0]);

  const out = [];
  for (const b of blocks) {
    const title = clean(pick(b, ['title']));
    const url = pickLink(b);
    if (!title || !url) continue;
    const summary = clean(pick(b, ['description', 'summary', 'content:encoded', 'content'])).slice(0, 300);
    const date = toIso(pick(b, ['pubDate', 'published', 'updated', 'dc:date']));
    // 有些 feed 會自己標分類（Semafor 的 <category>Media</category>），
    // 這比我們用關鍵字猜主題準確得多，留著給 sources.json 的 category 用
    const category = clean(pick(b, ['category']));
    out.push({ title, url, summary, date, category });
  }
  return out;
}

async function fetchFeed(src) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(src.feed, { headers: HEADERS, signal: ctrl.signal, redirect: 'follow' });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, items: [] };
    const xml = await res.text();
    let items = parseFeed(xml);
    if (!items.length) return { ok: false, error: '解析不到文章', items: [] };
    // category 是最準的過濾方式：用來源自己標的分類，不是我們猜關鍵字。
    // Semafor 全站 feed 一天 20 幾篇政治新聞，但每篇都標了分類，取 Media 就乾淨了。
    // 有這個欄位時優先用它，沒有才退回關鍵字。
    if (src.category) {
      const re = new RegExp(src.category, 'i');
      items = items.filter((it) => re.test(it.category || ''));
    }
    // excludeCategory 則相反，用來剔掉整個不要的分類（鉅亨網的台股、美股、外匯這些版面）。
    // 比用標題關鍵字可靠：來源換說法（債市、股市、AI股）時分類不會變，不用一直補關鍵字。
    if (src.excludeCategory) {
      const re = new RegExp(src.excludeCategory, 'i');
      items = items.filter((it) => !re.test(it.category || ''));
    }
    // 全站型 feed 用 match 關鍵字挑出想要的文章，否則幾百篇無關新聞會把同分級的其他來源洗掉。
    // 只比對標題：原本連摘要一起比對，結果「報導」「媒體」這些新聞稿慣用語到處都是，
    // 撈回來一堆「勒龐喊停援烏」之類完全無關的文章，白名單形同虛設。
    if (src.match) {
      const re = new RegExp(src.match, 'i');
      items = items.filter((it) => re.test(it.title));
    }
    // exclude 則相反，把標題含有這些字的文章擋掉（鉅亨網的盤前、速報、個股這類盤面快訊）。
    // 同樣只比對標題，理由一致：正文提到「個股」的正常報導不該被誤殺。
    // 同時符合 match 和 exclude 時以 exclude 為準。
    if (src.exclude) {
      const re = new RegExp(src.exclude, 'i');
      items = items.filter((it) => !re.test(it.title));
    }
    return { ok: true, error: null, items };
  } catch (err) {
    const msg = err.name === 'AbortError' ? '逾時' : String(err.message || err);
    return { ok: false, error: msg, items: [] };
  } finally {
    clearTimeout(timer);
  }
}

// ── 轉推型來源：Nieman Lab「What We're Reading」 ──
// 每則是 Nieman Lab 編輯推薦別家媒體的文章，feed 只有標題、沒有摘要。
// 推薦頁上才有編輯短評、原文網址和原文媒體（「Axios / Sara Fischer」），
// 所以 sources.json 設了 "enrich": "niemanlab-reading" 的來源，要逐篇打開推薦頁補上。
// 只處理新文章：上一份 news.js 已經補過（有 origUrl）的直接沿用，一天只多開幾頁。
// 補失敗不影響其他來源，下次執行再試。（2026-12-16 新增）
const ENRICH_CONCURRENCY = 3;

const firstMatch = (s, re) => {
  const m = String(s).match(re);
  return m ? m[1] : '';
};

function extractNiemanReading(html) {
  // 主推薦在 rsc-wwr-full 區塊。頁面下方「同一天其他推薦」也用 rsc-wwr 的 class，
  // 所以只取 rsc-wwr-full 到 rsc-wwr-fullmeta 之間，避免拿到別篇的資料。
  const block = firstMatch(html, /<div class="rsc-wwr [^"]*rsc-wwr-full[^"]*">([\s\S]*?)<div class="rsc-wwr-fullmeta"/i);
  if (!block) return null;
  // 大標題 <h1> 本身就是連到原文的連結
  const origUrl = decodeEntities(firstMatch(block, /<h1 class="rsc-wwr-hed">\s*<a href="([^"]+)"/i)).trim();
  if (!/^https?:\/\//i.test(origUrl)) return null;
  const flag = clean(firstMatch(block, /<div class="rsc-wwr-flag">([\s\S]*?)<\/div>/i));
  const comment = clean(
    firstMatch(block, /<div class="rsc-wwr-body">([\s\S]*?)<\/div>/i)
      .replace(/<span class="rsc-wwr-by"[\s\S]*?<\/span>/i, ''), // 去掉結尾的編輯署名「—SS」
  );
  return { origUrl, origMedia: flag.split(' / ')[0].trim(), comment };
}

async function fetchText(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { ...HEADERS, Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8' },
      signal: ctrl.signal,
      redirect: 'follow',
    });
    return res.ok ? await res.text() : '';
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

async function enrichNiemanReading(src, items, previousById) {
  const todo = [];
  for (const raw of items) {
    const prev = previousById.get(hashId(normalizeUrl(raw.url)));
    if (prev && prev.origUrl) {
      raw.summary = prev.summary;
      raw.origUrl = prev.origUrl;
      raw.origMedia = prev.origMedia;
    } else {
      todo.push(raw);
    }
  }
  let ok = 0;
  await mapLimit(todo, ENRICH_CONCURRENCY, async (raw) => {
    try {
      const x = extractNiemanReading(await fetchText(raw.url));
      if (!x) return;
      raw.origUrl = x.origUrl;
      raw.origMedia = x.origMedia;
      // 蒐集台的灰色摘要：「原文媒體｜編輯短評」，一眼看出原文在哪家（例如 Bloomberg 要付費）
      raw.summary = [x.origMedia, x.comment].filter(Boolean).join('｜').slice(0, 300);
      ok++;
    } catch {
      // 這一篇補不到就算了，保留 feed 原本的資料
    }
  });
  console.log(`     ${src.name}：新補短評 ${ok}/${todo.length} 篇，沿用 ${items.length - todo.length} 篇`);
}

// 併發上限，避免一次打太多站台
async function mapLimit(list, limit, fn) {
  const results = new Array(list.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (i < list.length) {
      const idx = i++;
      results[idx] = await fn(list[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

// 上一份 news.js 的原始文字，用來判斷這次抓完有沒有真的變化
async function loadPreviousRaw() {
  try {
    return await readFile(join(ROOT, 'news.js'), 'utf8');
  } catch {
    return '';
  }
}

async function loadPrevious() {
  // 沿用上一份資料：某個來源今天臨時掛掉時，既有文章不會整批消失
  try {
    const js = await readFile(join(ROOT, 'news.js'), 'utf8');
    const start = js.indexOf('{');
    const end = js.lastIndexOf('}');
    if (start === -1 || end === -1) return { items: [] };
    return JSON.parse(js.slice(start, end + 1));
  } catch {
    return { items: [] };
  }
}

async function main() {
  const cfg = JSON.parse(await readFile(join(ROOT, 'sources.json'), 'utf8'));
  const enabled = cfg.sources.filter((s) => s.enabled && s.feed);
  console.log(`抓取 ${enabled.length} 個來源…`);

  const fetched = await mapLimit(enabled, CONCURRENCY, async (src) => {
    const r = await fetchFeed(src);
    console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${src.name} ${r.ok ? r.items.length + ' 篇' : r.error}`);
    return { src, ...r };
  });

  const now = new Date();
  const nowIso = now.toISOString();
  const cutoff = new Date(now.getTime() - KEEP_DAYS * 86400000);

  const previous = await loadPrevious();
  const byId = new Map();
  for (const it of previous.items || []) byId.set(it.id, it);

  for (const { src, items } of fetched) {
    if (src.enrich === 'niemanlab-reading' && items.length) await enrichNiemanReading(src, items, byId);
  }

  for (const { src, items } of fetched) {
    for (const raw of items) {
      const url = normalizeUrl(raw.url);
      const id = hashId(url);
      const existing = byId.get(id);
      byId.set(id, {
        id,
        title: raw.title,
        url,
        summary: raw.summary,
        date: raw.date,
        // 沒有發布時間的來源，用第一次抓到的時間當排序依據
        firstSeen: existing ? existing.firstSeen : nowIso,
        source: src.name,
        tier: src.tier,
        lang: src.lang,
        site: src.site,
        // 轉推型來源才有：原文網址與原文媒體（見 enrichNiemanReading）
        ...(raw.origUrl ? { origUrl: raw.origUrl, origMedia: raw.origMedia } : {}),
      });
    }
  }

  const items = [...byId.values()]
    .filter((it) => new Date(it.date || it.firstSeen) >= cutoff)
    .sort((a, b) => new Date(b.date || b.firstSeen) - new Date(a.date || a.firstSeen));

  const payload = {
    generatedAt: nowIso,
    keepDays: KEEP_DAYS,
    sources: fetched.map(({ src, ok, error, items }) => ({
      name: src.name, tier: src.tier, lang: src.lang, feed: src.feed,
      ok, error, count: items.length,
    })),
    disabled: cfg.sources.filter((s) => !s.enabled).map((s) => ({ name: s.name, tier: s.tier, note: s.note })),
    // 蒐集台的「來源管理」面板在讀不到 sources.json 時（例如把檔案存到本機直接開）
    // 會退回用這份，才能產生完整的設定檔內容
    allSources: cfg.sources,
    items,
  };

  // 寫成 .js 而不是 .json：用 <script> 載入不受 CORS 限制，
  // 直接把檔案存到桌面點兩下打開也能正常運作
  const js = `window.NEWS_DATA = ${JSON.stringify(payload, null, 1)};\n`;

  // 排程改成每兩小時一次之後，有些時段（半夜、週末）其實一篇新文章都沒有。
  // 這種時候如果照寫不誤，generatedAt 每次都不一樣，git 還是會存一版兩百多 KB 的
  // 差異，倉庫白白長大。所以先比對「扣掉時間戳、扣掉各來源篇數」的內容，
  // 真的有變化才覆寫 —— 沒變化就讓檔案原封不動，workflow 那邊自然不會 commit。
  // 篇數（count）只是 feed 視窗滑動造成的，不算內容變化，一起排除。
  const meaningful = (s) =>
    s.replace(/"generatedAt":\s*"[^"]*"/, '').replace(/"count":\s*\d+/g, '');
  const previousRaw = await loadPreviousRaw();
  const unchanged = previousRaw && meaningful(previousRaw) === meaningful(js);

  if (!unchanged) await writeFile(join(ROOT, 'news.js'), js, 'utf8');

  const failed = payload.sources.filter((s) => !s.ok);
  const tail = unchanged ? '（內容與上次相同，這次不更新檔案）' : '';
  console.log(`\n完成：${items.length} 篇文章，來源成功 ${payload.sources.length - failed.length}/${payload.sources.length}${tail}`);
  if (failed.length) console.log('失敗來源：' + failed.map((s) => `${s.name}(${s.error})`).join('、'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
