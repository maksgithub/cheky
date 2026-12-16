(() => {
  'use strict';

  const APP_VERSION = '4'; // збільшувати з кожним релізом (разом з CACHE у sw.js)
  const ENDPOINT = window.RECEIPTS_ENDPOINT || '';
  const FOLDER_URL = window.RECEIPTS_FOLDER_URL || '';
  const MAX_SIDE = 2200;      // px, довша сторона після стиснення
  const JPEG_QUALITY = 0.82;
  const HISTORY_MAX = 30;

  const $ = (id) => document.getElementById(id);
  const el = {
    setup: $('setup'), install: $('install'), keyInput: $('keyInput'),
    whoInput: $('whoInput'), version: $('version'), keyRow: $('keyRow'), whoLabel: $('whoLabel'), saveKey: $('saveKey'), setupHint: $('setupHint'),
    settingsBtn: $('settingsBtn'), home: $('home'), shootBtn: $('shootBtn'), pickBtn: $('pickBtn'),
    draft: $('draft'), thumbs: $('thumbs'), moreBtn: $('moreBtn'), note: $('note'),
    sendBtn: $('sendBtn'), cancelBtn: $('cancelBtn'),
    recent: $('recent'), recentEmpty: $('recentEmpty'), folderLink: $('folderLink'),
    camInput: $('camInput'), galInput: $('galInput'), toast: $('toast'),
  };

  // ---------- ключ ----------
  const KEY_LS = 'receipts.key';
  const getKey = () => localStorage.getItem(KEY_LS) || '';
  const setKey = (k) => localStorage.setItem(KEY_LS, k.trim());
  const WHO_LS = 'receipts.who';
  const getWho = () => localStorage.getItem(WHO_LS) || '';
  const setWho = (w) => { localStorage.setItem(WHO_LS, w.trim()); renderWho(); };
  function renderWho() { el.whoLabel.textContent = getWho() ? 'Фотографує: ' + getWho() : ''; }

  // Ключ можна передати посиланням .../#k=КЛЮЧ (зберігається і зникає з адреси).
  const hashKey = new URLSearchParams(location.hash.slice(1)).get('k');
  if (hashKey) {
    setKey(hashKey);
    history.replaceState(null, '', location.pathname + location.search);
  }

  // ---------- запрошення (одноразовий QR) ----------
  const invite = new URLSearchParams(location.search).get('invite');
  const isStandalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (!invite) {
    // Без запрошення підключаємо manifest як завжди.
    const link = document.createElement('link');
    link.rel = 'manifest'; link.href = 'manifest.webmanifest';
    document.head.appendChild(link);
  }

  async function redeem() {
    toast('Налаштовую…', 10000);
    let r;
    try {
      const res = await fetch(ENDPOINT, {
        method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action: 'redeem', invite }), redirect: 'follow',
      });
      r = await res.json();
    } catch {
      r = { ok: false, error: 'network' };
    }
    el.install.hidden = true;
    if (r.ok && r.key) {
      setKey(r.key);
      if (r.who) setWho(r.who);
      if (!getWho()) {
        showSetup(true, 'Майже все: напишіть, хто фотографує.');
        el.toast.classList.remove('show');
        return;
      }
      showSetup(false);
      toast('Готово! Можна фоткати чеки 📷', 4000);
      pump();
    } else if (r.error === 'network') {
      showSetup(true, 'Немає зв’язку. Перевірте інтернет і відкрийте застосунок ще раз.');
      el.toast.classList.remove('show');
    } else {
      showSetup(true, 'Цей QR-код уже використаний або прострочений. Попросіть новий.');
      el.toast.classList.remove('show');
    }
  }

  function showSetup(show, hint) {
    el.setup.hidden = !show;
    el.home.hidden = show || draft.length > 0;
    if (show) {
      el.keyInput.value = getKey();
      el.whoInput.value = getWho();
      el.keyRow.hidden = false;
      el.setupHint.textContent = hint || 'Ключ зберігається лише на цьому телефоні.';
      el.setupHint.classList.toggle('warn', !!hint);
    }
  }
  el.settingsBtn.onclick = () => showSetup(el.setup.hidden);
  el.saveKey.onclick = () => {
    const k = el.keyInput.value.trim();
    const w = el.whoInput.value.trim();
    if (!k) { el.keyInput.focus(); return; }
    if (!w) { el.whoInput.focus(); return; }
    setKey(k);
    setWho(w);
    showSetup(false);
    toast('Ключ збережено');
    pump();
  };

  // ---------- тост ----------
  let toastTimer;
  function toast(msg, ms = 2500) {
    el.toast.textContent = msg;
    el.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('show'), ms);
  }

  // ---------- IndexedDB черга ----------
  const dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open('receipts', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('queue', { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  async function tx(mode, fn) {
    const db = await dbp;
    return new Promise((resolve, reject) => {
      const t = db.transaction('queue', mode);
      const store = t.objectStore('queue');
      let out;
      Promise.resolve(fn(store)).then((v) => { out = v; });
      t.oncomplete = () => resolve(out);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }
  const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const qAdd = (item) => tx('readwrite', (s) => { s.put(item); });
  const qDel = (id) => tx('readwrite', (s) => { s.delete(id); });
  const qAll = () => tx('readonly', (s) => reqP(s.getAll()));

  // ---------- історія ----------
  const HIST_LS = 'receipts.history';
  const getHist = () => { try { return JSON.parse(localStorage.getItem(HIST_LS)) || []; } catch { return []; } };
  function addHist(entry) {
    const h = getHist();
    h.unshift(entry);
    localStorage.setItem(HIST_LS, JSON.stringify(h.slice(0, HISTORY_MAX)));
  }

  async function renderRecent() {
    const pending = (await qAll()).sort((a, b) => a.createdAt - b.createdAt);
    const hist = getHist();
    el.recent.innerHTML = '';
    for (const p of pending) {
      el.recent.appendChild(li(p.error ? '⚠️' : '⏳', labelFor(p), null,
        p.error ? errorText(p.error) : 'чекає на відправку'));
    }
    for (const h of hist) el.recent.appendChild(li('✓', h.name, h.url));
    el.recentEmpty.hidden = pending.length + hist.length > 0;
  }
  function li(status, name, url, sub) {
    const item = document.createElement('li');
    const st = document.createElement('span'); st.className = 'st'; st.textContent = status;
    const nm = document.createElement('span'); nm.className = 'nm';
    if (url) {
      const a = document.createElement('a'); a.href = url; a.target = '_blank'; a.rel = 'noopener'; a.textContent = name;
      nm.appendChild(a);
    } else nm.textContent = name;
    if (sub) {
      const s = document.createElement('div'); s.className = 'muted'; s.textContent = sub; nm.appendChild(s);
    }
    item.append(st, nm);
    return item;
  }
  function labelFor(p) {
    const d = new Date(p.takenAt);
    const t = d.toLocaleString('uk-UA', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    return [t, p.note, p.parts > 1 ? `(${p.part} з ${p.parts})` : ''].filter(Boolean).join(' ');
  }
  function errorText(code) {
    return ({
      bad_key: 'неправильний ключ, перевірте налаштування',
      network: 'немає зв’язку, спробую ще',
      too_big: 'файл завеликий',
      bad_type: 'непідтримуваний формат',
    })[code] || 'помилка сервера, спробую ще';
  }

  // ---------- стиснення ----------
  async function compress(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode(); // Safari сам враховує EXIF-орієнтацію
      const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.round(img.naturalWidth * scale);
      const h = Math.round(img.naturalHeight * scale);
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', JPEG_QUALITY));
      if (!blob) throw new Error('toBlob failed');
      return blob;
    } catch (err) {
      // Якщо браузер не зміг розібрати формат, надсилаємо оригінал.
      if (file.size <= 15 * 1024 * 1024) return file;
      throw err;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // ---------- чернетка ----------
  let draft = []; // [{blob, url, takenAt}]

  function renderDraft() {
    el.thumbs.innerHTML = '';
    draft.forEach((d, i) => {
      const fig = document.createElement('figure');
      const img = document.createElement('img'); img.src = d.url; img.alt = '';
      const del = document.createElement('button'); del.className = 'del'; del.type = 'button'; del.textContent = '×';
      del.onclick = () => { URL.revokeObjectURL(d.url); draft.splice(i, 1); renderDraft(); };
      fig.append(img, del);
      el.thumbs.appendChild(fig);
    });
    const has = draft.length > 0;
    el.draft.hidden = !has;
    el.home.hidden = has || !el.setup.hidden;
    el.sendBtn.textContent = draft.length > 1 ? `Надіслати (${draft.length} фото)` : 'Надіслати';
  }

  async function addFiles(files) {
    if (!files || !files.length) return;
    toast('Обробляю фото…', 10000);
    for (const f of files) {
      try {
        const blob = await compress(f);
        // Для фото з галереї lastModified ≈ час зйомки; для камери це «зараз».
        const takenAt = f.lastModified ? new Date(f.lastModified).toISOString() : new Date().toISOString();
        draft.push({ blob, url: URL.createObjectURL(blob), takenAt });
      } catch (err) {
        toast('Не вдалося прочитати фото');
      }
    }
    el.toast.classList.remove('show');
    renderDraft();
  }

  el.shootBtn.onclick = () => { el.camInput.value = ''; el.camInput.click(); };
  el.moreBtn.onclick = () => { el.camInput.value = ''; el.camInput.click(); };
  el.pickBtn.onclick = () => { el.galInput.value = ''; el.galInput.click(); };
  el.camInput.onchange = () => addFiles(el.camInput.files);
  el.galInput.onchange = () => addFiles(el.galInput.files);
  el.cancelBtn.onclick = () => {
    draft.forEach((d) => URL.revokeObjectURL(d.url));
    draft = [];
    el.note.value = '';
    renderDraft();
  };

  el.sendBtn.onclick = async () => {
    if (!draft.length) return;
    if (!getKey()) { showSetup(true, 'Спершу вставте ключ доступу.'); return; }
    if (!getWho()) { showSetup(true, 'Напишіть, хто фотографує.'); return; }
    const batch = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const note = el.note.value.trim();
    const takenAt = draft[0].takenAt; // усі сторінки одного чека з однаковим часом
    const parts = draft.length;
    for (let i = 0; i < parts; i++) {
      await qAdd({
        id: `${batch}-${i + 1}`, batch, part: i + 1, parts, note, takenAt, who: getWho(),
        mime: draft[i].blob.type || 'image/jpeg', blob: draft[i].blob, createdAt: Date.now() + i,
      });
    }
    el.cancelBtn.onclick();
    toast('Надсилаю…');
    await renderRecent();
    pump();
  };

  // ---------- відправка ----------
  function toBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1]);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  async function upload(item) {
    const body = JSON.stringify({
      key: getKey(), data: await toBase64(item.blob), mime: item.mime,
      takenAt: item.takenAt, who: item.who || getWho(), note: item.note, part: item.part, parts: item.parts, batch: item.batch,
    });
    let res;
    try {
      // text/plain — «простий» запит без CORS preflight, який Apps Script не підтримує.
      res = await fetch(ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body, redirect: 'follow' });
    } catch {
      return { ok: false, error: 'network' };
    }
    try { return await res.json(); } catch { return { ok: false, error: 'server' }; }
  }

  let pumping = false;
  async function pump() {
    if (pumping || !getKey() || !ENDPOINT || ENDPOINT.includes('ВСТАВТЕ')) return;
    pumping = true;
    let sent = 0;
    try {
      const items = (await qAll()).sort((a, b) => a.createdAt - b.createdAt);
      for (const item of items) {
        const r = await upload(item);
        if (r.ok) {
          await qDel(item.id);
          addHist({ name: r.name || labelFor(item), url: r.url, at: Date.now() });
          sent++;
        } else {
          item.error = r.error || 'server';
          await qAdd(item);
          if (r.error === 'bad_key') { showSetup(true, 'Сервер не прийняв ключ. Перевірте його.'); break; }
          if (r.error === 'network') break;
          if (r.error === 'too_big' || r.error === 'bad_type') { await qDel(item.id); }
        }
        await renderRecent();
      }
    } finally {
      pumping = false;
      await renderRecent();
      if (sent) toast(sent === 1 ? 'Збережено на Диску ✓' : `Збережено ${sent} фото ✓`);
    }
  }

  // Повторні спроби: коли з'явилась мережа, при поверненні в застосунок і раз на хвилину.
  window.addEventListener('online', pump);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) pump(); });
  setInterval(pump, 60000);

  // ---------- старт ----------
  if (FOLDER_URL) { el.folderLink.href = FOLDER_URL; el.folderLink.hidden = false; }
  if (!ENDPOINT || ENDPOINT.includes('ВСТАВТЕ')) toast('Не вказано адресу сервера в config.js', 6000);
  if (!getKey() && invite) {
    if (isIOS && !isStandalone) {
      // Safari і застосунок з іконки мають різні сховища, тож ключ беремо вже в застосунку.
      el.install.hidden = false;
      el.home.hidden = true;
      const fallback = document.createElement('button');
      fallback.className = 'ghost'; fallback.type = 'button';
      fallback.textContent = 'Вже додано, але відкривається в Safari';
      fallback.onclick = redeem;
      el.install.appendChild(fallback);
    } else {
      redeem();
    }
  } else if (!getKey()) {
    showSetup(true);
  } else if (!getWho()) {
    showSetup(true, 'Напишіть, хто фотографує: це буде в назві файлу.');
  }
  renderWho();
  el.version.textContent = 'Версія ' + APP_VERSION;
  const lastVer = localStorage.getItem('receipts.version');
  if (lastVer && lastVer !== APP_VERSION) setTimeout(() => toast('Оновлено до версії ' + APP_VERSION + ' ✓', 3500), 300);
  localStorage.setItem('receipts.version', APP_VERSION);
  renderRecent().then(pump);

  // ---------- автооновлення ----------
  // Нова версія підтягується при кожному старті та поверненні в застосунок.
  // Якщо новий service worker узяв керування, перезавантажуємось (ключ і черга лишаються),
  // але не посеред чернетки чека.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
      document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
    }).catch(() => {});
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloaded) return;
      const reloadWhenIdle = () => {
        if (draft.length || pumping) { setTimeout(reloadWhenIdle, 3000); return; }
        reloaded = true;
        location.reload();
      };
      reloadWhenIdle();
    });
  }
})();
