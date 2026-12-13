'use strict';
/* Qviet – app nghe nhạc cá nhân, offline. Nhạc lưu trong IndexedDB của máy. */

const $ = (s) => document.querySelector(s);
const audio = $('#audio');
const REMIX_RE = /remix|mashup|lộn xộn|vinahouse|edm|speed ?up|drill|house|dubstep|nonstop/i;

const ICON_PLAY = '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z" class="fill"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 24 24"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" class="fill"/></svg>';

/* ---------------- IndexedDB ---------------- */
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('qviet', 2);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains('songs')) db.createObjectStore('songs', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('prefs')) db.createObjectStore('prefs'); // ảnh nền...
      };
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  tx(mode, fn, store = 'songs') {
    return new Promise((res, rej) => {
      const t = this.db.transaction(store, mode);
      const out = fn(t.objectStore(store));
      t.oncomplete = () => res(out && 'result' in out ? out.result : undefined);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error);
    });
  },
  all() { return this.tx('readonly', (s) => s.getAll()); },
  put(v) { return this.tx('readwrite', (s) => s.put(v)); },
  del(id) { return this.tx('readwrite', (s) => s.delete(id)); },
  getPref(k) { return this.tx('readonly', (s) => s.get(k), 'prefs'); },
  setPref(k, v) { return this.tx('readwrite', (s) => s.put(v, k), 'prefs'); },
  delPref(k) { return this.tx('readwrite', (s) => s.delete(k), 'prefs'); },
};

/* ---------------- Đọc thẻ (tag) trong file nhạc ---------------- */
const utf8 = new TextDecoder('utf-8');
const latin1 = new TextDecoder('latin1');
const read = async (file, a, b) => new DataView(await file.slice(a, b).arrayBuffer());
const fourcc = (dv, o) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));

async function parseMP4(file) {
  // tìm atom 'moov' ở cấp cao nhất
  let pos = 0, moov = null;
  while (pos + 8 <= file.size) {
    const h = await read(file, pos, pos + 16);
    let size = h.getUint32(0); const type = fourcc(h, 4); let hdr = 8;
    if (size === 1) { size = Number(h.getBigUint64(8)); hdr = 16; }
    if (size === 0) size = file.size - pos;
    if (size < 8) break;
    if (type === 'moov') { moov = await read(file, pos + hdr, pos + size); break; }
    pos += size;
  }
  if (!moov) return null;
  const tags = {};
  const walk = (dv, start, end, path) => {
    let p = start;
    while (p + 8 <= end) {
      const size = dv.getUint32(p); const type = fourcc(dv, p + 4);
      if (size < 8 || p + size > end) break;
      const body = p + 8;
      if (type === 'mvhd') {
        const v = dv.getUint8(body);
        const ts = v === 1 ? dv.getUint32(body + 20) : dv.getUint32(body + 12);
        const du = v === 1 ? Number(dv.getBigUint64(body + 24)) : dv.getUint32(body + 16);
        if (ts) tags.duration = du / ts;
      } else if (type === 'udta' || type === 'ilst') {
        walk(dv, body, p + size, type);
      } else if (type === 'meta') {
        walk(dv, body + 4, p + size, type);
      } else if (path === 'ilst') {
        // item -> 'data' atom
        const dsize = dv.getUint32(body), dtype = fourcc(dv, body + 4);
        if (dtype === 'data' && dsize > 16) {
          const kind = dv.getUint32(body + 8) & 0xffffff;
          const bytes = new Uint8Array(dv.buffer, dv.byteOffset + body + 16, dsize - 16);
          if (type === 'covr') tags.cover = new Blob([bytes.slice()], { type: kind === 14 ? 'image/png' : 'image/jpeg' });
          else if (kind === 1) {
            const text = utf8.decode(bytes);
            if (type === '©nam') tags.title = text;
            else if (type === '©ART' || (type === 'aART' && !tags.artist)) tags.artist = text;
            else if (type === '©gen') tags.genre = text;
            else if (type === '©cmt') tags.comment = text;
          }
        }
      }
      p += size;
    }
  };
  walk(moov, 0, moov.byteLength, '');
  return tags;
}

async function parseID3(file) {
  const h = await read(file, 0, 10);
  if (fourcc(h, 0).slice(0, 3) !== 'ID3') return null;
  const ver = h.getUint8(3);
  const ss = (dv, o) => (dv.getUint8(o) << 21) | (dv.getUint8(o + 1) << 14) | (dv.getUint8(o + 2) << 7) | dv.getUint8(o + 3);
  const total = ss(h, 6);
  if (ver < 3) return {};
  const dv = await read(file, 10, 10 + total);
  const tags = {};
  const dec = (enc, bytes) => {
    if (enc === 0) return latin1.decode(bytes);
    if (enc === 3) return utf8.decode(bytes);
    if (enc === 1) return new TextDecoder(bytes[0] === 0xfe ? 'utf-16be' : 'utf-16le').decode(bytes.subarray(2));
    return new TextDecoder('utf-16be').decode(bytes);
  };
  const clean = (s) => s.replace(/\0+$/, '').split('\0')[0].trim();
  let p = 0;
  while (p + 10 <= dv.byteLength) {
    const id = fourcc(dv, p);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const size = ver === 4 ? ss(dv, p + 4) : dv.getUint32(p + 4);
    const b = new Uint8Array(dv.buffer, dv.byteOffset + p + 10, Math.min(size, dv.byteLength - p - 10));
    if (id === 'TIT2') tags.title = clean(dec(b[0], b.subarray(1)));
    else if (id === 'TPE1') tags.artist = clean(dec(b[0], b.subarray(1)));
    else if (id === 'TCON') tags.genre = clean(dec(b[0], b.subarray(1)));
    else if (id === 'APIC' && !tags.cover) {
      const enc = b[0]; let i = 1;
      while (b[i] !== 0) i++;
      const mime = latin1.decode(b.subarray(1, i)) || 'image/jpeg';
      i += 2; // null + picture type
      if (enc === 1 || enc === 2) { while (i + 1 < b.length && !(b[i] === 0 && b[i + 1] === 0)) i += 2; i += 2; }
      else { while (i < b.length && b[i] !== 0) i++; i += 1; }
      tags.cover = new Blob([b.slice(i)], { type: mime.includes('/') ? mime : 'image/' + mime.toLowerCase() });
    }
    p += 10 + size;
  }
  return tags;
}

async function readTags(file) {
  let t = null;
  try {
    const head = fourcc(await read(file, 0, 12), 4);
    if (head === 'ftyp') t = await parseMP4(file);
    else t = await parseID3(file);
  } catch (e) { console.warn('tag', file.name, e); }
  t = t || {};
  // dự phòng: lấy từ tên file "Tên bài - Ca sĩ [mãYT].m4a"
  const base = file.name.replace(/\.[^.]+$/, '');
  const ytFromName = (base.match(/\[([A-Za-z0-9_-]{11})\]$/) || [])[1];
  const nameNoId = base.replace(/\s*\[[A-Za-z0-9_-]{11}\]$/, '');
  if (!t.title) {
    const i = nameNoId.lastIndexOf(' - ');
    t.title = i > 0 ? nameNoId.slice(0, i) : nameNoId;
    if (!t.artist && i > 0) t.artist = nameNoId.slice(i + 3);
  }
  const yt = ((t.comment || '').match(/youtube:([A-Za-z0-9_-]{11})/) || [])[1] || ytFromName;
  const g = (t.genre || '').toLowerCase();
  const cat = g === 'remix' ? 'Remix' : g === 'ballad' ? 'Ballad' : (REMIX_RE.test(t.title + ' ' + file.name) ? 'Remix' : 'Ballad');
  const id = yt ? 'yt:' + yt : 'f:' + (t.title + '|' + (t.artist || '') + '|' + file.size).toLowerCase();
  return { id, title: t.title.trim(), artist: (t.artist || '').trim(), cat, cover: t.cover || null, duration: t.duration || 0 };
}

/* ---------------- Đọc file .zip (để nhập cả thư mục nhạc bằng 1 file) ---------------- */
async function zipEntries(zip) {
  const tailLen = Math.min(zip.size, 65557);
  const tail = await read(zip, zip.size - tailLen, zip.size);
  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('File zip bị hỏng hoặc chưa tải xong');
  let count = tail.getUint16(eocd + 10, true), cdSize = tail.getUint32(eocd + 12, true), cdOff = tail.getUint32(eocd + 16, true);
  if (cdOff === 0xffffffff || count === 0xffff || cdSize === 0xffffffff) { // ZIP64
    const loc = eocd - 20;
    if (loc >= 0 && tail.getUint32(loc, true) === 0x07064b50) {
      const off = Number(tail.getBigUint64(loc + 8, true));
      const z = await read(zip, off, off + 56);
      count = Number(z.getBigUint64(32, true)); cdSize = Number(z.getBigUint64(40, true)); cdOff = Number(z.getBigUint64(48, true));
    }
  }
  const cd = await read(zip, cdOff, cdOff + cdSize);
  const out = [];
  let p = 0;
  for (let n = 0; n < count && p + 46 <= cd.byteLength; n++) {
    if (cd.getUint32(p, true) !== 0x02014b50) break;
    const flags = cd.getUint16(p + 8, true), method = cd.getUint16(p + 10, true);
    let csize = cd.getUint32(p + 20, true), usize = cd.getUint32(p + 24, true), lho = cd.getUint32(p + 42, true);
    const nlen = cd.getUint16(p + 28, true), xlen = cd.getUint16(p + 30, true), clen = cd.getUint16(p + 32, true);
    const nb = new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nlen);
    const name = (flags & 0x800 ? utf8 : utf8).decode(nb);
    if (csize === 0xffffffff || usize === 0xffffffff || lho === 0xffffffff) {
      let q = p + 46 + nlen; const qe = q + xlen;
      while (q + 4 <= qe) {
        const id = cd.getUint16(q, true), sz = cd.getUint16(q + 2, true);
        if (id === 1) {
          let r = q + 4;
          if (usize === 0xffffffff) { usize = Number(cd.getBigUint64(r, true)); r += 8; }
          if (csize === 0xffffffff) { csize = Number(cd.getBigUint64(r, true)); r += 8; }
          if (lho === 0xffffffff) lho = Number(cd.getBigUint64(r, true));
        }
        q += 4 + sz;
      }
    }
    const base = name.split('/').pop();
    if (base && !name.includes('__MACOSX') && !base.startsWith('.') && /\.(m4a|mp3|aac|mp4|wav)$/i.test(base)) {
      out.push({ zip, base, method, csize, lho, folder: name.split('/').slice(-2, -1)[0] || '' });
    }
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

async function zipEntryToFile(e) {
  const h = await read(e.zip, e.lho, e.lho + 30);
  const start = e.lho + 30 + h.getUint16(26, true) + h.getUint16(28, true);
  let blob = e.zip.slice(start, start + e.csize);
  if (e.method === 8) {
    if (!('DecompressionStream' in window)) throw new Error('iPhone cần iOS 16.4 trở lên để đọc zip nén');
    blob = await new Response(blob.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
  } else if (e.method !== 0) throw new Error('Kiểu nén zip không hỗ trợ');
  return new File([blob], e.base, { type: /\.mp3$/i.test(e.base) ? 'audio/mpeg' : 'audio/mp4' });
}

/* ---------------- Trạng thái ---------------- */
const saved = JSON.parse(localStorage.getItem('qviet') || '{}');
const S = {
  songs: new Map(),          // id -> song
  tab: saved.tab || 'Remix',
  queue: [],                 // danh sách id đang phát
  base: [],                  // danh sách gốc (chưa trộn) của queue
  qi: -1,                    // vị trí trong queue
  q: '',                     // từ khoá tìm kiếm
  dim: typeof saved.dim === 'number' ? saved.dim : 0.5, // độ tối ảnh nền
  current: null,             // id
  shuffle: !!saved.shuffle,
  repeat: saved.repeat || 'all', // off | all | one
  coverURL: new Map(),
  audioURL: null,
  seeking: false,
};
const save = () => localStorage.setItem('qviet', JSON.stringify({
  tab: S.tab, shuffle: S.shuffle, repeat: S.repeat, current: S.current,
  queue: S.queue, base: S.base, qi: S.qi, time: audio.currentTime || 0, dim: S.dim,
}));

const coverOf = (song) => {
  if (!song || !song.cover) return 'icons/icon-192.png';
  if (!S.coverURL.has(song.id)) S.coverURL.set(song.id, URL.createObjectURL(song.cover));
  return S.coverURL.get(song.id);
};
const collator = new Intl.Collator('vi', { sensitivity: 'base', numeric: true });
const listOf = (cat) => [...S.songs.values()].filter((s) => s.cat === cat).sort((a, b) => collator.compare(a.title, b.title));
// bỏ dấu tiếng Việt để tìm "chung ta" ra "Chúng Ta"
const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd');
// đang tìm kiếm: lọc trong TẤT CẢ bài (cả Remix và Ballad); không tìm: bài của tab hiện tại
function visibleList() {
  if (!S.q) return listOf(S.tab);
  const words = norm(S.q).split(/\s+/).filter(Boolean);
  return [...S.songs.values()]
    .filter((s) => { const h = norm(s.title + ' ' + s.artist); return words.every((w) => h.includes(w)); })
    .sort((a, b) => collator.compare(a.title, b.title));
}
const fmt = (t) => { t = Math.max(0, Math.floor(t || 0)); return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'); };
const shuffled = (arr) => { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; };

function toast(msg, ms = 2200) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.h); if (ms) toast.h = setTimeout(() => (t.hidden = true), ms);
}

/* ---------------- Giao diện danh sách ---------------- */
function render() {
  const list = $('#list'); const items = visibleList();
  $('#cntRemix').textContent = listOf('Remix').length;
  $('#cntBallad').textContent = listOf('Ballad').length;
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.cat === S.tab));
  $('.tabs').dataset.active = S.tab;
  $('.tabs').classList.toggle('searching', !!S.q);
  $('#empty').hidden = items.length > 0 || !!S.q;
  $('#noResult').hidden = !(S.q && !items.length);
  $('#noResultQ').textContent = S.q;
  $('#qClear').hidden = !S.q;
  $('.list-tools').style.display = items.length ? '' : 'none';
  const frag = document.createDocumentFragment();
  for (const s of items) {
    const row = document.createElement('div');
    row.className = 'row' + (s.id === S.current ? ' playing' : '');
    row.dataset.id = s.id;
    row.innerHTML = `<img class="cover sm" loading="lazy" alt="">
      <div class="row-text"><div class="t1"><span class="eq"><i></i><i></i><i></i></span></div><div class="t2"></div></div>
      <button class="icon-btn more" aria-label="Tuỳ chọn"><svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.6" class="fill"/><circle cx="12" cy="12" r="1.6" class="fill"/><circle cx="19" cy="12" r="1.6" class="fill"/></svg></button>`;
    row.querySelector('img').src = coverOf(s);
    row.querySelector('.t1').append(s.title);
    row.querySelector('.t2').textContent = (s.artist || '—') + (S.q ? ' · ' + s.cat : '');
    frag.append(row);
  }
  list.replaceChildren(frag);
}

function markPlaying() {
  document.querySelectorAll('.row').forEach((r) => r.classList.toggle('playing', r.dataset.id === S.current));
}

/* ---------------- Phát nhạc ---------------- */
// ids: danh sách bài theo thứ tự gốc; startId: bài phát đầu tiên (null = tuỳ)
function setQueue(ids, startId) {
  S.base = ids.slice();
  if (S.shuffle) {
    const rest = shuffled(ids.filter((i) => i !== startId));
    S.queue = startId ? [startId, ...rest] : rest;
  } else S.queue = ids;
  S.qi = startId ? S.queue.indexOf(startId) : 0;
}

async function load(id, { autoplay = true, time = 0 } = {}) {
  const song = S.songs.get(id); if (!song) return;
  S.current = id;
  if (S.audioURL) URL.revokeObjectURL(S.audioURL);
  S.audioURL = URL.createObjectURL(song.audio);
  audio.src = S.audioURL;
  if (time) audio.addEventListener('loadedmetadata', () => { audio.currentTime = time; }, { once: true });
  updateNowPlaying();
  markPlaying();
  if (autoplay) { try { await audio.play(); } catch (e) { console.warn(e); } }
  save();
}

function playAt(qi, opts) {
  if (!S.queue.length) return;
  S.qi = (qi + S.queue.length) % S.queue.length;
  load(S.queue[S.qi], opts);
}

function next(auto = false) {
  if (!S.queue.length) return;
  if (auto && S.repeat === 'one') { audio.currentTime = 0; audio.play(); return; }
  if (S.qi >= S.queue.length - 1) {
    if (auto && S.repeat === 'off') { audio.pause(); audio.currentTime = 0; return; }
    if (S.shuffle) S.queue = shuffled(S.queue);
    playAt(0);
  } else playAt(S.qi + 1);
}
function prev() {
  if (audio.currentTime > 3 || !S.queue.length) { audio.currentTime = 0; return; }
  playAt(S.qi - 1);
}
function toggle() {
  if (!S.current) { const l = visibleList(); if (l.length) { setQueue(l.map((s) => s.id), l[0].id); playAt(S.qi); } return; }
  audio.paused ? audio.play() : audio.pause();
}

function updateNowPlaying() {
  const s = S.songs.get(S.current);
  $('#mini').hidden = !s;
  if (!s) return;
  const cover = coverOf(s);
  $('#miniCover').src = cover; $('#pCover').src = cover;
  $('#miniTitle').textContent = s.title; $('#pTitle').textContent = s.title;
  $('#miniArtist').textContent = s.artist; $('#pArtist').textContent = s.artist;
  $('#pCat').textContent = s.cat;
  document.title = s.title + ' · Qviet';
  if ('mediaSession' in navigator) {
    const setMeta = (art) => {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: s.title, artist: s.artist, album: 'Qviet · ' + s.cat,
        artwork: [{ src: art, sizes: '512x512', type: s.cover ? s.cover.type : 'image/png' }],
      });
    };
    if (s.cover) { const fr = new FileReader(); fr.onload = () => S.current === s.id && setMeta(fr.result); fr.readAsDataURL(s.cover); }
    else setMeta(new URL('icons/icon-512.png', location.href).href);
  }
}

function syncPlayIcons() {
  const icon = audio.paused ? ICON_PLAY : ICON_PAUSE;
  $('#btnPlay').innerHTML = icon; $('#miniPlay').innerHTML = icon;
  document.body.classList.toggle('paused', audio.paused);
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing';
}
function syncModes() {
  $('#btnShuffle').classList.toggle('on', S.shuffle);
  $('#btnRepeat').classList.toggle('on', S.repeat !== 'off');
  $('#btnRepeat').classList.toggle('one', S.repeat === 'one');
}
function syncTime() {
  const d = audio.duration || S.songs.get(S.current)?.duration || 0, c = audio.currentTime || 0;
  const pct = d ? (c / d) * 100 : 0;
  $('#miniBar').style.width = pct + '%';
  if (!S.seeking) { $('#seek').value = d ? Math.round((c / d) * 1000) : 0; $('#seek').style.setProperty('--p', pct + '%'); $('#tCur').textContent = fmt(c); }
  $('#tDur').textContent = fmt(d);
}

/* ---------------- Nhập nhạc ---------------- */
async function importFiles(picked) {
  // gom danh sách: file nhạc lẻ + các bài nằm trong file .zip
  const jobs = [];
  for (const f of picked) {
    if (/\.zip$/i.test(f.name) || /zip/.test(f.type)) {
      toast(`Đang mở ${f.name}…`, 0);
      try {
        for (const e of await zipEntries(f)) jobs.push({ name: e.base, folder: e.folder, get: () => zipEntryToFile(e) });
      } catch (err) { toast(`Không mở được ${f.name}: ${err.message}`, 6000); return; }
    } else if (/^audio\//.test(f.type) || /\.(m4a|mp3|aac|wav|mp4)$/i.test(f.name)) {
      jobs.push({ name: f.name, get: async () => f });
    }
  }
  if (!jobs.length) { toast('Không tìm thấy bài hát nào trong file đã chọn', 4000); return; }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  let added = 0, skipped = 0, failed = 0;
  for (let i = 0; i < jobs.length; i++) {
    toast(`Đang nhập ${i + 1}/${jobs.length}…`, 0);
    const j = jobs[i];
    try {
      const f = await j.get();
      const meta = await readTags(f);
      if (S.songs.has(meta.id)) { skipped++; continue; }
      if (/^(remix|ballad)$/i.test(j.folder || '') && !/^(remix|ballad)$/i.test(meta.cat)) meta.cat = j.folder;
      const song = { ...meta, audio: f, added: Date.now() };
      await DB.put(song);
      S.songs.set(song.id, song); added++;
    } catch (e) { console.error(j.name, e); failed++; }
    if (i % 20 === 19) render();
  }
  render();
  toast(`Đã thêm ${added} bài` + (skipped ? ` · bỏ qua ${skipped} bài đã có` : '') + (failed ? ` · lỗi ${failed}` : ''), 4000);
}

/* ---------------- Tuỳ chọn bài (đổi mục / xoá) ---------------- */
let sheetId = null;
function openSheet(id) {
  const s = S.songs.get(id); if (!s) return;
  sheetId = id;
  $('#sCover').src = coverOf(s); $('#sTitle').textContent = s.title; $('#sArtist').textContent = s.artist;
  $('#sMove').textContent = 'Chuyển sang ' + (s.cat === 'Remix' ? 'Ballad' : 'Remix');
  $('#sheet').hidden = false;
}
const closeSheet = () => { $('#sheet').hidden = true; sheetId = null; };

/* ---------------- Ảnh nền tuỳ chọn ---------------- */
let bgURL = null;
function applyBg(blob) {
  if (bgURL) URL.revokeObjectURL(bgURL);
  bgURL = blob ? URL.createObjectURL(blob) : null;
  document.documentElement.style.setProperty('--bg-img', bgURL ? `url("${bgURL}")` : 'none');
  document.body.classList.toggle('has-bg', !!bgURL);
  $('#bgReset').hidden = !bgURL;
}
function applyDim() {
  document.documentElement.style.setProperty('--dim', S.dim);
  $('#bgDim').value = Math.round(S.dim * 100);
  $('#bgDimVal').textContent = Math.round(S.dim * 100) + '%';
}
// thu nhỏ ảnh (ảnh chụp từ iPhone rất nặng) để app mở nhanh và đỡ tốn bộ nhớ
async function shrinkImage(file, max = 1800) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image(); img.src = url; await img.decode();
    const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    if (k === 1 && file.size < 1.5e6) return file;
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return await new Promise((res) => c.toBlob((b) => res(b || file), 'image/jpeg', 0.88));
  } finally { URL.revokeObjectURL(url); }
}
async function setBackground(file) {
  toast('Đang đặt ảnh nền…', 0);
  try {
    const blob = await shrinkImage(file);
    await DB.setPref('bg', blob);
    applyBg(blob); toast('Đã đổi ảnh nền');
  } catch (e) { console.error(e); toast('Không đọc được ảnh này, thử ảnh khác nhé', 4000); }
}

/* ---------------- Sự kiện ---------------- */
function bind() {
  $('#btnAdd').onclick = () => $('#filePick').click();
  $('#filePick').onchange = (e) => { importFiles(e.target.files); e.target.value = ''; };

  // ảnh nền
  $('#btnBg').onclick = () => { $('#bgSheet').hidden = false; };
  $('#bgSheet').onclick = (e) => { if (e.target.id === 'bgSheet') $('#bgSheet').hidden = true; };
  $('#bgDone').onclick = () => { $('#bgSheet').hidden = true; };
  $('#bgPick').onclick = () => $('#bgFile').click();
  $('#bgFile').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) setBackground(f); };
  $('#bgReset').onclick = async () => { await DB.delPref('bg').catch(() => {}); applyBg(null); toast('Đã về ảnh nền mặc định'); };
  $('#bgDim').addEventListener('input', (e) => { S.dim = e.target.value / 100; applyDim(); });
  $('#bgDim').addEventListener('change', save);

  // bấm tab: thoát tìm kiếm, về danh sách của tab đó
  document.querySelectorAll('.tab').forEach((b) => (b.onclick = () => { S.tab = b.dataset.cat; clearSearch(); save(); window.scrollTo(0, 0); }));

  // ô tìm kiếm
  const qIn = $('#q');
  const clearSearch = () => { qIn.value = ''; S.q = ''; render(); };
  qIn.addEventListener('input', () => { S.q = qIn.value.trim(); render(); window.scrollTo(0, 0); });
  qIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); qIn.blur(); } });
  $('#qClear').onclick = () => { clearSearch(); qIn.focus(); };

  // vuốt ngang để đổi tab (tắt khi đang tìm kiếm)
  let sx = 0, sy = 0;
  $('#list').addEventListener('touchstart', (e) => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
  $('#list').addEventListener('touchend', (e) => {
    if (S.q) return;
    const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
    if (Math.abs(dx) > 80 && Math.abs(dx) > Math.abs(dy) * 2) {
      const t = dx < 0 ? 'Ballad' : 'Remix'; if (t !== S.tab) { S.tab = t; render(); save(); }
    }
  }, { passive: true });

  // chạm bài để phát, giữ lâu hoặc bấm ⋯ để tuỳ chọn
  let pressT = null, longFired = false;
  const list = $('#list');
  list.addEventListener('touchstart', (e) => {
    const row = e.target.closest('.row'); if (!row) return;
    longFired = false;
    pressT = setTimeout(() => { longFired = true; navigator.vibrate?.(15); openSheet(row.dataset.id); }, 550);
  }, { passive: true });
  ['touchmove', 'touchend', 'touchcancel'].forEach((ev) => list.addEventListener(ev, () => clearTimeout(pressT), { passive: true }));
  list.addEventListener('contextmenu', (e) => { const row = e.target.closest('.row'); if (row) { e.preventDefault(); openSheet(row.dataset.id); } });
  list.addEventListener('click', (e) => {
    const row = e.target.closest('.row'); if (!row) return;
    if (longFired) { longFired = false; return; }
    if (e.target.closest('.more')) { openSheet(row.dataset.id); return; }
    const id = row.dataset.id;
    if (id === S.current) { $('#player').classList.add('open'); if (audio.paused) audio.play(); return; }
    setQueue(visibleList().map((s) => s.id), id); playAt(S.qi);
  });

  $('#btnPlayAll').onclick = () => { const l = visibleList(); if (!l.length) return; S.shuffle = false; syncModes(); setQueue(l.map((s) => s.id), l[0].id); playAt(0); save(); };
  $('#btnShuffleAll').onclick = () => { const l = visibleList(); if (!l.length) return; S.shuffle = true; syncModes(); setQueue(l.map((s) => s.id), null); playAt(0); save(); };

  $('#sheet').onclick = (e) => { if (e.target.id === 'sheet') closeSheet(); };
  $('#sCancel').onclick = closeSheet;
  $('#sMove').onclick = async () => {
    const s = S.songs.get(sheetId); if (!s) return;
    s.cat = s.cat === 'Remix' ? 'Ballad' : 'Remix';
    await DB.put(s); closeSheet(); render(); if (s.id === S.current) updateNowPlaying();
    toast('Đã chuyển sang ' + s.cat);
  };
  $('#sDelete').onclick = async () => {
    const id = sheetId; const s = S.songs.get(id); if (!s) return;
    if (!confirm(`Xoá "${s.title}" khỏi app?`)) return;
    await DB.del(id); S.songs.delete(id);
    const qi = S.queue.indexOf(id);
    if (qi >= 0) { S.queue.splice(qi, 1); if (qi < S.qi) S.qi--; }
    if (S.current === id) { audio.pause(); audio.removeAttribute('src'); S.current = null; updateNowPlaying(); }
    closeSheet(); render(); save(); toast('Đã xoá');
  };

  // trình phát
  $('#mini').onclick = (e) => { if (!e.target.closest('button')) $('#player').classList.add('open'); };
  $('#miniPlay').onclick = toggle; $('#btnPlay').onclick = toggle;
  $('#miniNext').onclick = () => next(); $('#btnNext').onclick = () => next(); $('#btnPrev').onclick = prev;
  $('#btnClose').onclick = () => $('#player').classList.remove('open');
  $('#btnShuffle').onclick = () => {
    S.shuffle = !S.shuffle;
    if (S.current) {
      const base = S.base.filter((id) => S.songs.has(id));
      setQueue(base.length ? base : listOf(S.songs.get(S.current).cat).map((s) => s.id), S.current);
    }
    syncModes(); save(); toast(S.shuffle ? 'Trộn bài: bật' : 'Trộn bài: tắt', 1200);
  };
  $('#btnRepeat').onclick = () => {
    S.repeat = { off: 'all', all: 'one', one: 'off' }[S.repeat];
    syncModes(); save(); toast({ off: 'Lặp lại: tắt', all: 'Lặp lại cả danh sách', one: 'Lặp lại 1 bài' }[S.repeat], 1200);
  };
  // vuốt xuống để thu nhỏ trình phát
  let py = 0;
  $('#player').addEventListener('touchstart', (e) => { py = e.touches[0].clientY; }, { passive: true });
  $('#player').addEventListener('touchend', (e) => { if (!S.seeking && e.changedTouches[0].clientY - py > 110) $('#player').classList.remove('open'); }, { passive: true });

  const seek = $('#seek');
  seek.addEventListener('input', () => {
    S.seeking = true; const d = audio.duration || 0;
    seek.style.setProperty('--p', seek.value / 10 + '%'); $('#tCur').textContent = fmt((seek.value / 1000) * d);
  });
  seek.addEventListener('change', () => { const d = audio.duration || 0; if (d) audio.currentTime = (seek.value / 1000) * d; S.seeking = false; });

  audio.addEventListener('play', syncPlayIcons);
  audio.addEventListener('pause', () => { syncPlayIcons(); save(); });
  audio.addEventListener('ended', () => next(true));
  audio.addEventListener('timeupdate', () => { syncTime(); if (((audio.currentTime | 0) % 5) === 0) save(); });
  audio.addEventListener('loadedmetadata', syncTime);
  audio.addEventListener('error', () => { if (S.current) { toast('Không phát được bài này, chuyển bài tiếp'); setTimeout(() => next(), 800); } });

  if ('mediaSession' in navigator) {
    const ms = navigator.mediaSession;
    const h = (a, f) => { try { ms.setActionHandler(a, f); } catch (e) { /* không hỗ trợ */ } };
    h('play', () => audio.play()); h('pause', () => audio.pause());
    h('previoustrack', prev); h('nexttrack', () => next());
    h('seekto', (d) => { audio.currentTime = d.seekTime; });
    h('seekbackward', null); h('seekforward', null);
  }
  document.addEventListener('visibilitychange', () => document.hidden && save());
}

/* ---------------- Khởi động ---------------- */
(async function init() {
  bind(); syncModes(); syncPlayIcons(); applyDim(); applyBg(null);
  try {
    await DB.open();
    const bg = await DB.getPref('bg').catch(() => null);
    if (bg) applyBg(bg);
    for (const s of await DB.all()) S.songs.set(s.id, s);
  } catch (e) { toast('Không mở được bộ nhớ của app: ' + e.message, 6000); }
  render();
  if (saved.current && S.songs.has(saved.current)) {
    S.queue = (saved.queue || []).filter((id) => S.songs.has(id));
    S.base = (saved.base || saved.queue || []).filter((id) => S.songs.has(id));
    S.qi = Math.max(0, S.queue.indexOf(saved.current));
    if (!S.queue.length) setQueue(listOf(S.songs.get(saved.current).cat).map((s) => s.id), saved.current);
    load(saved.current, { autoplay: false, time: saved.time || 0 });
  }
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
