/* 앱이 쓰는 기능(저장, 말하기, 내보내기)을 Claude 밖에서 제공합니다. index.html은 window.claude.use(이름)으로 부릅니다. */
{
const {url, key} = window.STORE || {}, cloud = !!(url && key);
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d } catch { return d } };
const keep = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)) } catch { if (k === 'store') setTimeout(() => { const m = document.getElementById('msg'); m.textContent = '이 기기에 기록을 저장하지 못하고 있습니다. 개인정보 보호 모드라면 끄고 다시 열어 주세요.'; m.hidden = false }) } };
const copy = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
let mem = load('store', {}), pending = load('pending', {}), since = load('since', null), user = null, sb = null, pushing = false;
const ears = new Set();
const tell = () => ears.forEach(f => f());
const snap = p => ({id: p.split('/').pop(), exists: p in mem, data: () => copy(mem[p]), metadata: {fromCache: false, hasPendingWrites: p in pending}});

function write(p, v, quiet) {
  if (v === null) delete mem[p]; else mem[p] = copy(v);
  if (!quiet) keep('store', mem);
  if (cloud) { pending[p] = v === null ? null : mem[p]; keep('pending', pending); push() }
  if (!quiet) tell();
}
async function push() {
  if (!user || pushing) return;
  pushing = true;
  try {
    for (;;) {
      const batch = Object.entries(pending).slice(0, 100);
      if (!batch.length) break;
      const sent = batch.map(([p, v]) => [p, JSON.stringify(v)]);
      const {error} = await sb.from('docs').upsert(batch.map(([path, data]) => ({user_id: user.id, path, data})), {onConflict: 'user_id,path'});
      if (error) break;
      for (const [p, s] of sent) if (JSON.stringify(pending[p]) === s) delete pending[p];
      keep('pending', pending);
    }
  } catch {} finally { pushing = false }
}
async function pull() {
  if (!user) return false;
  try {
    let last = since, changed = false;
    for (let from = 0; ; from += 1000) {
      let q = sb.from('docs').select('path,data,updated_at').order('updated_at').order('path').range(from, from + 999);
      if (since) q = q.gte('updated_at', since);
      const {data, error} = await q;
      if (error) return false;
      for (const r of data) {
        last = r.updated_at;
        if (r.path in pending || JSON.stringify(mem[r.path] ?? null) === JSON.stringify(r.data)) continue;
        if (r.data === null) delete mem[r.path]; else mem[r.path] = r.data;
        changed = true;
      }
      if (data.length < 1000) break;
    }
    since = last; keep('since', since);
    if (changed) { keep('store', mem); tell() }
    return true;
  } catch { return false }
}
const sync = async () => { await push(); return pull() };

const doc = p => ({
  id: p.split('/').pop(), path: p,
  async set(d) { write(p, d) },
  async update(d) { if (!(p in mem)) throw {code: 'invalid_argument'}; write(p, {...mem[p], ...d}) },
  async delete() { write(p, null) },
  async get() { return snap(p) },
  onSnapshot(f) { const g = () => f(snap(p)); ears.add(g); setTimeout(g); return () => ears.delete(g) }
});
const db = {doc, collection: c => ({
  doc: (id = crypto.randomUUID()) => doc(c + '/' + id),
  onSnapshot(f) { const g = () => f({docs: Object.keys(mem).filter(k => k.startsWith(c + '/')).sort().map(snap), metadata: {fromCache: false}}); ears.add(g); setTimeout(g); return () => ears.delete(g) }
})};

/* 공개 카드 목록(cards.json)에서 새 카드만 가져옵니다. 지운 카드는 다시 넣지 않고, 복습 기록은 건드리지 않습니다. */
async function deck() {
  try {
    const r = await fetch('cards.json', {cache: 'no-cache'}); if (!r.ok) return;
    const seen = new Set(load('deck', [])), had = seen.size;
    let changed = false;
    for (const c of await r.json()) {
      if (typeof c.id !== 'string') continue;
      const p = 'cards/' + c.id, old = mem[p], rev = c.rev || 0;
      if (c.retired) { seen.add(c.id); if (old && !old.retired) { write(p, {...old, retired: true}, true); changed = true } continue }
      if (typeof c.ko !== 'string' || typeof c.en !== 'string') continue;
      const text = {ko: c.ko, en: c.en, note: c.note || '', url: c.url || '', key: c.key || '', kko: c.kko || '', hl: c.hl || '', rev};
      if (old) { if (rev > (old.rev || 0)) { write(p, {...old, ...text}, true); changed = true } }
      else if (!seen.has(c.id)) { write(p, {...text, created: c.created || Date.now(), srs: null, learned: null}, true); changed = true }
      seen.add(c.id);
    }
    if (changed) { keep('store', mem); tell() }
    if (changed || seen.size !== had) keep('deck', [...seen]);
  } catch {}
}
async function give(name, text, type) {
  const file = new File([text], name, {type});
  if (navigator.maxTouchPoints > 1 && navigator.canShare?.({files: [file]})) { await navigator.share({files: [file]}); return }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
window.Backup = {
  save() { const d = new Date(), day = [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join('-'); return give('영어복습_백업_' + day + '.json', JSON.stringify({app: 'english-review', version: 1, store: mem, deck: load('deck', [])}), 'application/json') },
  async restore(file) {
    const b = JSON.parse(await file.text());
    if (b?.app !== 'english-review' || !b.store || typeof b.store !== 'object' || Array.isArray(b.store)) throw new Error('format');
    const old = {mem: copy(mem), deck: load('deck', [])}, next = {};
    for (const [p, v] of Object.entries(b.store)) if (/^(cards|days|settings)\/[^/]+$/.test(p) && v && typeof v === 'object') next[p] = v;
    const put = (m, k) => { for (const p of Object.keys(mem)) if (!(p in m)) write(p, null, true); for (const p in m) write(p, m[p], true); keep('store', mem); keep('deck', k); tell() };
    put(next, Array.isArray(b.deck) ? b.deck : []); deck();
    return () => put(old.mem, old.deck);
  }
};

/* 로그인 */
function forget() { mem = {}; pending = {}; since = null; for (const k of ['store', 'pending', 'since', 'owner']) localStorage.removeItem(k) }
function signIn() {
  return new Promise(done => {
    const d = document.createElement('dialog'); d.id = 'login';
    d.innerHTML = '<form><h2>로그인</h2><label>이메일<input id="l-mail" type="email" autocomplete="username" required></label><label>비밀번호<input id="l-pass" type="password" autocomplete="current-password" required></label><p role="alert"></p><button class="main big">로그인</button></form>';
    d.oncancel = e => e.preventDefault(); document.body.append(d); d.showModal();
    d.querySelector('form').onsubmit = async e => {
      e.preventDefault(); const b = d.querySelector('button'), p = d.querySelector('p'); b.disabled = true; p.textContent = '';
      const {data, error} = await sb.auth.signInWithPassword({email: d.querySelector('#l-mail').value.trim(), password: d.querySelector('#l-pass').value}).catch(error => ({error}));
      b.disabled = false;
      if (error) { p.textContent = error.status === 400 ? '이메일이나 비밀번호가 맞지 않습니다.' : '연결하지 못했습니다. 잠시 뒤 다시 시도해 주세요.'; return }
      d.close(); d.remove(); done(data.user);
    };
  });
}
async function open() {
  navigator.storage?.persist?.().catch(() => {});
  document.addEventListener('visibilitychange', () => { if (!document.hidden) deck() });
  if (!cloud) { const first = deck(); if (!Object.keys(mem).length) await first; return db }
  sb = supabase.createClient(url, key);
  const {data} = await sb.auth.getSession();
  user = data.session?.user || await signIn();
  if (load('owner', user.id) !== user.id) forget();
  keep('owner', user.id);
  const ok = await sync();
  if (!ok && !since) return null;
  await deck();
  addEventListener('online', sync);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync() });
  setInterval(() => { if (!document.hidden) sync() }, 60000);
  const out = document.getElementById('logout'); out.hidden = false;
  out.onclick = async () => {
    await push();
    if (Object.keys(pending).length) { out.textContent = '아직 저장되지 않은 기록이 있어 로그아웃하지 않았습니다'; return }
    await sb.auth.signOut({scope: 'local'}); forget(); location.reload();
  };
  return db;
}

/* 말하기: 브라우저의 음성 인식 */
const SR = self.SpeechRecognition || self.webkitSpeechRecognition;
const IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
/* iOS 27 오류(WebKit 321436): 인식을 stop()/abort()로 한 번이라도 끊으면 다음부터 소리가 전달되지 않습니다.
   그래서 아이폰에서는 시작 전에 짧은 안내 음성을 내고, 인식은 스스로 끝날 때까지 끊지 않습니다. */
function cue(text, lang, cancelled) {
  return new Promise(ok => {
    const S = self.speechSynthesis; if (!S || !text) return ok('none');
    const u = window.cueVoice = new SpeechSynthesisUtterance(text); let over = false;
    const end = r => { if (over) return; over = true; clearTimeout(t); u.onstart = u.onend = u.onerror = null; ok(r) };
    let t = setTimeout(() => { S.cancel(); end('silent') }, 3000);
    u.lang = lang; u.rate = 1.1; const v = S.getVoices().find(v => v.lang.replace('_', '-') === lang); if (v) u.voice = v;
    u.onstart = () => { clearTimeout(t); t = setTimeout(() => { S.cancel(); end('stuck') }, 4000 + text.length * 250) };
    u.onend = () => end('ok'); u.onerror = () => end('error');
    cancelled(() => { S.cancel(); end('cancelled') });
    if (S.speaking || S.pending) S.cancel(); S.resume(); S.speak(u);
  });
}
function dictation() {
  if (!SR) return null;
  const on = {}; let now = null, state = 'idle', worked = false;
  const set = (s, reason, detail) => { state = s; on.state?.({state: s, reason, detail}) };
  if (!IOS) document.addEventListener('visibilitychange', () => { if (document.hidden) now?.cut('hidden') });
  return {
    gentle: IOS,
    onPartial: f => on.partial = f, onFinal: f => on.final = f, onState: f => on.state = f, active: () => state !== 'idle',
    async start({language = 'en', say = ''} = {}) {
      if (now) return;
      let rec = null, live = '', n = 0, got = 0, timer = 0, why = 'stopped', code = '', ended = false, skip = null, voice = 'none', t0 = 0;
      const wait = (ms, f) => { clearTimeout(timer); timer = setTimeout(f, ms) };
      const me = now = {
        finish(reason) {
          if (now !== me) return;
          now = null; clearTimeout(timer);
          if (rec) rec.onstart = rec.onresult = rec.onerror = rec.onend = null;
          if (live.trim() && reason !== 'hidden') on.final?.({text: ' ' + live.trim()});
          set('idle', reason, [code || 'end', 'v:' + voice, 'r:' + got, t0 ? Math.round((Date.now() - t0) / 1000) + 's' : ''].join(' ').trim());
        },
        cut(reason) { if (rec && !ended) try { rec.abort() } catch {} me.finish(reason) },
        stop() {
          if (skip) { skip(); return }
          if (state === 'starting' && !IOS) return me.cut('cancelled');
          if (state !== 'listening') return;
          set('finishing');
          // 아이폰: 끊지 않고 기다립니다. 끝내 안 끝나면 그때만 끊습니다.
          if (IOS) wait(6000, () => { code = code || 'no-end'; me.cut(got ? 'stopped' : 'deaf') });
          else { try { rec.stop() } catch {} wait(1500, () => me.cut(why)) }
        }
      };
      set('starting');
      if (IOS) { voice = await cue(say, 'ko-KR', f => skip = f); skip = null; if (voice === 'cancelled') return me.finish('cancelled') }
      if (now !== me) return;
      rec = new SR(); rec.lang = language === 'en' ? 'en-US' : language; rec.interimResults = true; rec.continuous = !IOS;
      const quiet = () => IOS ? wait(20000, () => { code = code || 'no-sound'; me.cut('deaf') }) : wait(12000, () => me.stop());
      rec.onstart = () => { if (state !== 'starting') return; t0 = Date.now(); set('listening'); quiet() };
      rec.onresult = e => {
        if (state === 'starting') { t0 = Date.now(); set('listening') }
        live = ''; got++; worked = true;
        for (let i = 0; i < e.results.length; i++) { const r = e.results[i], t = r[0].transcript; if (r.isFinal) { if (i >= n && t.trim()) { n = i + 1; on.final?.({text: ' ' + t.trim()}) } } else live += ' ' + t }
        on.partial?.({text: live.trim()});
        if (state === 'listening') IOS ? wait(10000, () => { code = code || 'no-end'; me.cut('stopped') }) : wait(5000, () => me.stop());
      };
      rec.onerror = e => {
        code = e.error;
        why = e.error === 'not-allowed' && !worked ? 'not_granted' : e.error === 'no-speech' || e.error === 'aborted' ? 'stopped' : 'upstream_error';
        wait(2000, () => me.cut(why));
      };
      rec.onend = () => { ended = true; me.finish(why) };
      wait(15000, () => { code = 'start-timeout'; me.cut('upstream_error') });
      try { rec.start() } catch (e) { ended = true; code = e.name; me.finish('upstream_error') }
    },
    async stop() { now?.stop() }
  };
}
const downloads = {save: ({filename, data}) => give(filename, data, 'text/plain')};
const made = {};
window.claude = {use: n => made[n] ??= Promise.resolve(n === 'db' ? open() : n === 'dictation' ? dictation() : n === 'downloads' ? downloads : null)};

/* 영상: 창 하나를 계속 쓰고 장면만 옮깁니다 */
let player = null, making = null, now = null, clip = null;
const read = u => { try { const x = new URL(u), id = x.hostname === 'youtu.be' ? x.pathname.slice(1) : x.searchParams.get('v'); return /^[\w-]{11}$/.test(id) ? {id, t: parseInt(x.searchParams.get('t') || x.searchParams.get('start')) || 0} : null } catch { return null } };
const api = () => making ??= new Promise((ok, no) => { window.onYouTubeIframeAPIReady = ok; const s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api'; s.onerror = no; document.head.append(s) });
const note = t => { const e = document.getElementById('clipMsg'); e.textContent = t; e.hidden = !t };
window.Clip = {
  show(u) {
    const c = u && read(u), box = document.getElementById('clip');
    if (!c) { box.hidden = true; clip = null; this.pause(); return }
    if (clip && clip.id === c.id && clip.t === c.t && !box.hidden) return;
    clip = c; box.hidden = false; note('');
    if (!now) {
      now = c.id; const b = document.getElementById('clipPlay'); b.disabled = true;
      api().then(() => { player = new YT.Player('clipPlayer', {videoId: c.id, playerVars: {playsinline: 1, rel: 0, start: c.t, origin: location.origin}, events: {
        onReady() { b.disabled = false; if (clip && clip.id !== now) { now = clip.id; player.cueVideoById({videoId: clip.id, startSeconds: clip.t}) } },
        onError(e) { note(e.data === 101 || e.data === 150 ? '이 영상은 앱 안에서 재생할 수 없습니다. 유튜브 앱에서 봐 주세요.' : '영상을 재생하지 못했습니다. (오류 ' + e.data + ')') }}}) })
        .catch(() => { making = null; now = null; note('영상을 불러오지 못했습니다. 인터넷 연결을 확인해 주세요.') });
    } else if (player?.cueVideoById && now !== c.id) { now = c.id; player.cueVideoById({videoId: c.id, startSeconds: c.t}) }
  },
  play() { if (!clip || !player?.playVideo) return; self.speechSynthesis?.cancel(); player.seekTo(clip.t, true); player.playVideo() },
  pause() { try { player?.pauseVideo?.() } catch {} }
};
}
