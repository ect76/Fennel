// Percy's server: runs his world nonstop, serves the town page and its side pages, and the keeper's tools.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { loadJSON, saveJSON, dailyBackup } from './store.js';
import { canCall, setBudgetSource, status as claudeStatus, budget, usage, thinkingNow } from './claude.js';
import * as W from './world.js';
import * as Agent from './agent.js';
import * as Mem from './memory.js';
import * as C from './create.js';
import * as Sessions from './sessions.js';
import * as Code from './code.js';
import * as WS from './workshop.js';
import * as B from './browser.js';
import * as Search from './search.js';
import * as Pub from './publish.js';
import { str, uid } from './util.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, '..', 'public');
const SAVE = path.join(config.dataDir, 'world.json');
const MEDIA = path.join(config.dataDir, 'media');
for (const d of ['drawings', 'graffiti', 'uploads']) fs.mkdirSync(path.join(MEDIA, d), { recursive: true });
function writeMedia(rel, data) { try { fs.writeFileSync(path.join(MEDIA, rel), data); } catch (e) { console.warn('[percy] could not save ' + rel + ':', e.message); } }
function parseDataURL(u) {
  const m = /^data:(image\/(png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(u || '')); if (!m) return null;
  const buf = Buffer.from(m[3], 'base64'); if (buf.length > 4 * 1024 * 1024) return null;
  return { mediaType: m[1], ext: m[2] === 'jpeg' ? 'jpg' : m[2], buf, data: m[3] };
}

/* ---------- load the world (P0: anything older is archived, never deleted) ---------- */
let S = loadJSON(SAVE);
if (!S && fs.existsSync(SAVE)) {
  const bdir = path.join(config.dataDir, 'backups');
  const tries = [SAVE + '.tmp', ...(fs.existsSync(bdir) ? fs.readdirSync(bdir).filter(f => f.startsWith('world-')).sort().reverse().map(f => path.join(bdir, f)) : [])];
  for (const f of tries) { S = loadJSON(f); if (S) { console.warn('[percy] world.json could not be read; restored from ' + f); break; } }
  try { fs.copyFileSync(SAVE, path.join(config.dataDir, 'world-unreadable-' + Date.now() + '.json')); } catch {}
}
if (S && (S.v || 1) < W.SCHEMA) {
  // an earlier design: kept whole in an archive folder, and a new instance begins (the keeper asked for a fresh start)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-'), adir = path.join(config.dataDir, 'archive-v' + (S.v || 1) + '-' + stamp);
  fs.mkdirSync(adir, { recursive: true });
  saveJSON(path.join(adir, 'world.json'), S);
  try { if (fs.existsSync(MEDIA)) fs.cpSync(MEDIA, path.join(adir, 'media'), { recursive: true }); } catch (e) { console.warn('[percy] could not archive media:', e.message); }
  for (const d of ['drawings', 'graffiti']) { try { for (const f of fs.readdirSync(path.join(MEDIA, d))) fs.rmSync(path.join(MEDIA, d, f)); } catch {} }
  console.log('[percy] the previous world (schema v' + (S.v || 1) + ') is archived in ' + adir + '; a new Percy begins');
  S = null;
}
if (!S) { S = W.newWorld(); W.setState(S); console.log('[percy] a new world begins'); }
else { W.migrate(S); W.setState(S); S.deciding = false; console.log('[percy] world loaded: day ' + W.dayOf(S.t) + ', ' + W.hhmm(S.t)); }
// today's calls, spending and searches survive restarts, so updating the container never resets the daily limits
setTimeout(() => { try { shopChanged(true); } catch {} }, 5000); // make sure everything in his shop has its picture online
if (S.meters) { const today = new Date().toISOString().slice(0, 10); if (S.meters.usage && S.meters.usage.day === today) Object.assign(usage, S.meters.usage); if (S.meters.local && S.meters.local.day === today) Object.assign(Search.local, S.meters.local); }
function save() { S.lastSeenReal = Date.now(); S.meters = { usage: { ...usage, byPurpose: { ...usage.byPurpose }, costBy: { ...(usage.costBy || {}) } }, local: { ...Search.local } }; try { saveJSON(SAVE, S); dailyBackup(config.dataDir, S); } catch (e) { console.error('[percy] save failed:', e.message); } }

/* ---------- the keeper's live settings ---------- */
setBudgetSource(() => S.settings);
const searchVia = () => Search.via(S.settings.searchVia || 'auto');
function permissions() {
  const via = searchVia();
  return { web_search: config.webResearch && (via !== 'claude' || !!config.apiKey), run_code: true, browser: B.available(), publish_site: Pub.enabled() && (config.autoPublish || !!S.settings.publishApproved), requests: true };
}

/* ---------- his website ---------- */
function shopData(base = '../../') {
  const items = S.shop.filter(x => !x.withdrawn && (!x.sold || W.dayOf(S.t) - (x.soldDay || 0) < 30)).slice(-60).map(x => {
    const pr = x.kind === 'project' ? S.projects.find(p => p.id === x.ref) : null, pg = x.kind === 'page' ? S.pages.find(p => p.id === x.ref) : null;
    return { code: x.code, title: x.title, blurb: x.blurb || '', price: x.price, pounds: W.pounds(x.price), kind: x.kind, img: x.kind === 'drawing' ? base + 'drawings/' + x.ref + '.svg' : '', link: pr && pr.url ? pr.url : pg && pg.published ? base + 'pages/' + Pub.slug(pg.title) + '.html' : '', sold: !!x.sold };
  });
  return { items, kofi: config.kofiUrl, townUrl: config.publicUrl, coinsPerPound: config.coinsPerPound, updated: 'day ' + W.dayOf(S.t) };
}
// the generated list of everything he has published; if he has chosen one of his projects as his front page,
// that project is the site's root and this list lives at everything.html instead
function siteIndex() {
  if (!Pub.enabled()) return;
  const home = S.siteHome && S.projects.find(p => p.slug === S.siteHome);
  if (home) Pub.queueFile('everything.html', Pub.indexHTML(S, { asArchive: true }), 'update the list of everything');
  else Pub.queueFile('index.html', Pub.indexHTML(S), 'update index');
}
function publishProject(pr, { asHome = false } = {}) {
  if (!permissions().publish_site) return { error: 'publishing is not permitted' };
  if (asHome) S.siteHome = pr.slug;
  const files = WS.readAll(pr.slug), r = Pub.publishFiles(pr.slug, files, shopData(), 'percy published ' + pr.title);
  let home = '';
  if (S.siteHome === pr.slug) { Pub.publishFiles('', files, shopData(''), 'percy updated his front page'); home = Pub.siteUrl(); }
  pr.url = r.url; pr.publishedDay = W.dayOf(S.t); siteIndex(); W.wlog('published project ' + pr.title + (home ? ' (his front page)' : ''));
  return { url: r.url, ...(home ? { frontPage: home, everythingList: home + 'everything.html' } : {}), files: r.files, note: 'queued for upload; usually live within a couple of minutes' };
}
function publishPage(page) {
  if (!permissions().publish_site) return '';
  Pub.queueFile('pages/' + Pub.slug(page.title) + '.html', Pub.pageHTML(page), 'percy wrote ' + page.title); page.published = true; siteIndex();
  return 'published it on his website';
}
// when his listings change: drawings in the shop need their pictures online, and pages with a shop slot need fresh stock
// what he knows about his own website, for coding sittings
function siteInfo() {
  return { url: Pub.enabled() ? Pub.siteUrl() : '', frontPage: S.siteHome || '', published: S.projects.filter(p => p.url).map(p => ({ id: p.id, title: p.title, path: S.siteHome === p.slug ? '/ (front page) and /projects/' + p.slug + '/' : '/projects/' + p.slug + '/' })),
    pages: S.pages.filter(p => p.published).map(p => ({ title: p.title, path: '/pages/' + Pub.slug(p.title) + '.html' })) };
}
// the keeper's last resort: take a subject out of his mind entirely (removed memories are kept in forgotten.jsonl, not lost)
function forget(words, dry) {
  const list = String(words || '').split(/[,;\n]/).map(w => w.trim()).filter(w => w.length >= 3).slice(0, 20);
  if (!list.length) return { error: 'Give at least one word or name (3+ letters).' };
  const re = new RegExp(list.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*')).join('|'), 'i');
  const hit = x => re.test(JSON.stringify(x)), M = S.mind, gone = [], counts = {};
  const sweep = (name, arr, keepIf = () => false) => { if (!Array.isArray(arr)) return arr; const out = []; for (const x of arr) { if (hit(x) && !keepIf(x)) { gone.push({ ...(typeof x === 'object' ? x : { text: x }), forgottenAs: name }); counts[name] = (counts[name] || 0) + 1; } else out.push(x); } return out; };
  const next = {
    episodic: sweep('experiences', M.episodic), semantic: sweep('things he knows', M.semantic), personal: sweep('views of himself', M.personal), procedural: sweep('skills', M.procedural),
    intentions: sweep('intentions', M.intentions), questions: sweep('questions', M.questions), ideas: sweep('ideas', M.ideas), sIdeas: sweep('ideas', S.ideas),
    research: sweep('investigations', S.researchLog), pages: sweep('private notes', S.pages, p => p.published)
  };
  const strip = t => String(t || '').split(/(?<=[.!?])\s+/).filter(s => !re.test(s)).join(' ');
  const sums = (M.summaries || []).filter(s => re.test(s.text)); if (sums.length) counts['day summaries trimmed'] = sums.length;
  const kt = Object.entries(M.knownThings || {}).filter(([id, v]) => hit(v) || hit(W.thingById(id) || {})); if (kt.length) counts['things he remembers seeing'] = kt.length;
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const sample = gone.slice(0, 8).map(g => g.forgottenAs + ': ' + String(g.text || g.what || g.question || g.title || '').slice(0, 140));
  if (dry || !total) return { counts, total, sample, words: list };
  try { fs.appendFileSync(path.join(config.dataDir, 'forgotten.jsonl'), gone.concat(sums.map(s => ({ kind: 'summary', ...s })), kt.map(([id, v]) => ({ kind: 'knownThing', id, v }))).map(x => JSON.stringify({ forgotten: new Date().toISOString(), words: list, ...x })).join('\n') + '\n'); } catch {}
  Object.assign(M, { episodic: next.episodic, semantic: next.semantic, personal: next.personal, procedural: next.procedural, intentions: next.intentions, questions: next.questions, ideas: next.ideas });
  S.ideas = next.sIdeas; S.researchLog = next.research; S.pages = next.pages;
  for (const s of sums) s.text = strip(s.text);
  for (const [id] of kt) delete M.knownThings[id];
  for (const i of M.intentions) if (i.notes && Array.isArray(i.notes)) i.notes = i.notes.filter(n => !hit(n));
  if (S.thought && re.test(S.thought.text || '')) S.thought = null;
  W.wlog('the keeper took ' + list.join(', ') + ' out of his memory (' + total + ' memories)'); save(); W.bump();
  return { counts, total, sample, words: list, done: true };
}
// the library's shelves: books on many subjects, plain text from Wikipedia (free to reuse), read a part at a time
const SHELF = ['Honey bee', 'Lighthouse', 'Knot', 'Volcano', 'Octopus', 'Cipher', 'Origami', 'Bridge', 'Mushroom', 'Tea', 'Chess', 'Shipwreck', 'Antarctica', 'Printing press', 'Bread', 'Music box', 'Cartography', 'Moon', 'Comet', 'Bird migration', 'Owl', 'Snail', 'Beekeeping', 'Kite', 'Hot air balloon', 'Paper', 'Ink', 'Glass', 'Bell', 'Lock and key', 'Magic (illusion)', 'Puppetry', 'Circus', 'Pirate', 'Treasure', 'Dinosaur', 'Fossil', 'Coral reef', 'Whale', 'Penguin', 'Aurora', 'Rainbow', 'Snowflake', 'Tide', 'Canal', 'Steam locomotive', 'Bicycle', 'Telescope', 'Microscope', 'Camera obscura', 'Lantern', 'Automaton', 'Labyrinth', 'Folklore', 'Riddle', 'Tarot', 'Cheese', 'Chocolate', 'Ice cream', 'Gardening', 'Apple', 'Sunflower', 'Hedgehog', 'Fox', 'Moth', 'Firefly', 'Clockwork', 'Typewriter', 'Radio', 'Theatre', 'Poetry', 'Fairy tale', 'Calligraphy', 'Pottery', 'Weaving', 'Boat', 'Sailing', 'Mountain', 'Cave', 'Desert', 'Rainforest', 'Island', 'Star', 'Planet', 'Black hole', 'Time', 'Map projection', 'Board game', 'Jigsaw puzzle', 'Kaleidoscope', 'Firework', 'Cloud', 'Lightning', 'Wind', 'Garden gnome', 'Scarecrow'];
async function wikiText(title) {
  const u = 'https://en.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&exsectionformat=wiki&redirects=1&format=json&formatversion=2&titles=' + encodeURIComponent(title);
  if (process.env.WIKI_STUB) return { title, text: ( ('== Introduction ==\n' + title + ' is a subject with a long history. ').repeat(80)).trim() };
  let r;
  for (let i = 0; i < 4; i++) { r = await fetch(u, { headers: { 'user-agent': 'Fennel/1.0 (https://github.com/ect76/Fennel; a small village simulation filling its library)' } }); if (r.status !== 429 && r.status < 500) break; await new Promise(res => setTimeout(res, 5000 * (i + 1))); }
  if (!r.ok) throw new Error('Wikipedia said ' + r.status);
  const pg = ((await r.json()).query || {}).pages || []; const p = pg[0]; if (!p || p.missing || !p.extract) throw new Error('no article called ' + title);
  let t = p.extract.split(/\n==\s*(See also|References|Notes|Further reading|External links|Bibliography|Sources|Citations|Footnotes)\s*==/i)[0];
  t = t.replace(/\n={2,}\s*(.+?)\s*={2,}\n/g, (m, h) => '\n\n' + h.toUpperCase() + '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { title: p.title, text: t.slice(0, 120000) };
}
// a day when everyone in Mossbrook is back: one person in every building, gone again the next day
const PEOPLE_TYPES = ['home', 'house', 'bakery', 'library', 'market', 'cafe', 'post', 'station', 'tower', 'shop', 'workshop', 'museum', 'hall'];
let crowding = false;
async function bringEveryoneBack(day) {
  if (crowding) return { error: 'Already arranging it.' }; crowding = true;
  try {
    const places = S.town.places.filter(p => PEOPLE_TYPES.includes(p.type) && p.type !== 'home' && p.door && !S.visitors.some(v => v.day === day && v.place === p.id));
    let n = 0;
    // anyone he has already met comes back to the same place
    for (const p of places) { const old = S.visitors.filter(v => v.place === p.id && v.talks.length).slice(-1)[0]; if (old) { if (!W.addVisitor({ day, place: p.id, who: old.who, name: old.name, role: old.role, knows: old.knows }).error) n++; } }
    const rest = places.filter(p => !S.visitors.some(v => v.day === day && v.place === p.id));
    for (let i = 0; i < rest.length; i += 20) {
      const batch = rest.slice(i, i + 20); let got = [];
      for (let k = 0; k < 2 && !got.length; k++) { try { got = await C.townsfolk(batch); } catch (e) { console.warn('[percy] townsfolk: ' + e.message); } }
      for (const p of batch) { const x = got.find(g => g.id === p.id); if (!W.addVisitor({ day, place: p.id, who: x ? x.who : 'someone who belongs here', name: x ? x.name : '', role: x ? x.role : '', knows: x ? x.knows : '' }).error) n++; }
    }
    S.crowdDays = [...new Set([...(S.crowdDays || []), day])];
    W.wlog('the keeper brought everyone in Mossbrook back for day ' + day + ' (' + n + ' people)'); save(); W.bump();
    return { people: n };
  } finally { crowding = false; }
}
// his diary: each night, what he did and what he learned that day, on his website
// the night's diary to the keeper's phone, through a webhook (Keeper settings notifyUrl, or NOTIFY_URL); posts {title, message, url}
function notifyDiary(x) {
  const url = (S.settings && S.settings.notifyUrl) || process.env.NOTIFY_URL || ''; if (!url) return;
  const bits = [x.text];
  if (x.made.length || x.drawings.length) bits.push('Made: ' + [...x.made, ...x.drawings.map(d => d.title)].join('; '));
  if (x.met.length) bits.push('Met: ' + x.met.join('; '));
  if (x.learned.length) bits.push('Learned: ' + x.learned.slice(0, 3).map(l => l.text || l).join('; '));
  const here = (S.settings.buyBase || config.publicUrl || 'http://192.168.0.15:' + config.port).replace(/\/$/, '') + '/diary';
  const site = Pub.enabled() && !Pub.pubStatus.lastError ? Pub.siteUrl() + 'diary/' : here; // his website is only up to date when publishing works
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: "Percy's diary, day " + x.day, message: bits.join('\n\n').slice(0, 1800), url: site }), signal: AbortSignal.timeout(15000) })
    .catch(e => console.warn('[percy] diary notification failed:', e.message));
}
// his diary as a page: on his website (img/, ../) or served here at /diary (/media/drawings/, /)
function diaryHTML(imgBase, back, backText) {
  const e = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const entries = S.diary.slice().reverse().map(x => `<article><h2>Day ${x.day}</h2><p>${e(x.text)}</p>${x.met.length ? '<p class="meta">Met: ' + e(x.met.join('; ')) + '</p>' : ''}${x.learned.length ? '<h3>What I learned</h3><ul>' + x.learned.map(l => '<li>' + e(l) + '</li>').join('') + '</ul>' : ''}${x.made.length ? '<h3>What I made</h3><ul>' + x.made.map(m => '<li>' + e(m) + '</li>').join('') + '</ul>' : ''}${x.drawings.length ? '<div class="grid">' + x.drawings.map(d => `<figure><img src="${imgBase}${d.id}.svg" alt="${e(d.title)}" loading="lazy"><figcaption>${e(d.title)}</figcaption></figure>`).join('') + '</div>' : ''}</article>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Percy's diary</title><style>:root{--bg:#f7f3ea;--fg:#2a2620;--muted:#7a7266;--line:#e3dccd;--accent:#b5562b}@media (prefers-color-scheme:dark){:root{--bg:#1d1b18;--fg:#ece6da;--muted:#a59d8f;--line:#3a352e;--accent:#e08a5c}}body{margin:0;background:var(--bg);color:var(--fg);font:17px/1.6 Georgia,serif;padding:24px max(16px,env(safe-area-inset-left))}main{max-width:720px;margin:0 auto}h1{font-size:2.2rem;margin:0 0 4px}h2{border-top:1px solid var(--line);padding-top:24px;margin-top:32px;color:var(--accent)}h3{font-size:1rem;text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}.meta{color:var(--muted);font-size:.95rem}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:12px}figure{margin:0}img{width:100%;border:1px solid var(--line);border-radius:6px;background:#fff}figcaption{font-size:.85rem;color:var(--muted)}a{color:var(--accent)}</style></head><body><main><p><a href="${back}">← ${backText}</a></p><h1>Percy's diary</h1><p class="meta">What I did, and what I learned, each day in Mossbrook. Written each night.</p>${entries}</main></body></html>`;
}
function writeDiary(day) {
  const sum = S.mind.summaries.find(s => s.day === day); if (!sum) return;
  const learned = S.mind.semantic.filter(s => s.day === day && !s.superseded && ['read', 'told', 'worked it out', 'inferred', 'observed', 'source'].some(p => String(s.provenance).includes(p.split(' ')[0]))).sort((a, b) => (b.confidence || 0) - (a.confidence || 0)).slice(0, 8).map(s => s.text);
  const drawings = S.drawings.filter(d => d.day === day).map(d => ({ id: d.id, title: d.title }));
  const made = S.things.filter(t => t.by === 'percy' && t.day === day && t.status === 'ready').map(t => t.name);
  const met = (S.visitors || []).filter(v => v.day === day && v.talks.length).map(v => (v.name || 'someone') + ' at ' + ((W.placeById(v.place) || {}).name || 'a shop'));
  S.diary = (S.diary || []).filter(e => e.day !== day).concat({ day, text: sum.diary || sum.text, learned, drawings, made, met }).sort((a, b) => a.day - b.day).slice(-400);
  save();
  notifyDiary({ day, text: sum.diary || sum.text, learned, drawings, made, met });
  if (!Pub.enabled() || !permissions().publish_site) return;
  for (const d of drawings) { try { Pub.queueFile('diary/img/' + d.id + '.svg', fs.readFileSync(path.join(MEDIA, 'drawings', d.id + '.svg'), 'utf8'), 'a drawing for the diary'); } catch {} }
  Pub.queueFile('diary/index.html', diaryHTML('img/', '../', 'Percy\'s site'), 'diary: day ' + day);
  siteIndex();
}
let shelving = false;
async function fillShelves(titles) {
  if (shelving) return; shelving = true;
  const lib = S.town.places.find(pl => pl.type === 'library'); if (!lib) { shelving = false; return; }
  lib.inside = lib.inside || { feel: 'tall shelves, light from the windows, the smell of paper', items: [] }; lib.inside.shelf = lib.inside.shelf || [];
  let added = 0;
  for (const t of titles) {
    if (lib.inside.shelf.some(b => b.wiki === t || b.title.toLowerCase() === t.toLowerCase())) continue;
    try { const w = await wikiText(t); if (w.text.length < 800) continue; const parts = Math.ceil(w.text.length / 15000);
      lib.inside.shelf.push({ id: 'sb' + uid().slice(0, 6), wiki: t, title: w.title, name: 'a book: ' + w.title, book: true, look: 'a ' + (parts > 4 ? 'thick ' : parts > 1 ? '' : 'slim ') + 'book with "' + w.title + '" on the spine', text: w.text });
      added++; if (added % 5 === 0) save(); }
    catch (e) { console.warn('[percy] shelf book ' + t + ': ' + e.message); }
    await new Promise(r => setTimeout(r, 800));
  }
  if (added) W.wlog('the library shelves filled up: ' + added + ' new books'); save(); W.bump(); shelving = false;
}
function shopChanged(all = false) {
  if (!Pub.enabled()) return;
  for (const l of W.openListings()) if (l.kind === 'drawing') { const d = S.drawings.find(x => x.id === l.ref); if (d && (all || !d.published)) { try { Pub.queueFile('drawings/' + d.id + '.svg', fs.readFileSync(path.join(MEDIA, 'drawings', d.id + '.svg'), 'utf8'), 'drawing for the shop'); d.published = true; } catch {} } }
  for (const pr of S.projects) if (pr.url) { const files = WS.readAll(pr.slug).filter(f => /\.html?$/i.test(f.path) && Pub.SHOP_SLOT.test(f.content)); if (files.length) { Pub.publishFiles(pr.slug, files, shopData(), 'shop stock'); if (S.siteHome === pr.slug) Pub.publishFiles('', files, shopData(''), 'shop stock'); } }
  siteIndex();
}
// a title from a description: the first clause, cut at a word boundary
function shortTitle(t) { t = String(t || '').trim().split(/[.;\n]/)[0]; if (t.length <= 70) return t; const cut = t.slice(0, 70); return cut.slice(0, cut.lastIndexOf(' ') > 30 ? cut.lastIndexOf(' ') : 70).replace(/[,\s]+$/, '') + '…'; }
// buyers for the keeper's sales: ordinary people from ordinary places
const BUYER_FIRST = ['Margaret', 'Tom', 'Priya', 'Sam', 'Aileen', 'Jonah', 'Ruth', 'Callum', 'Nadia', 'Hugh', 'Isla', 'Dev', 'Fiona', 'Ollie', 'Bea', 'Marek', 'Joan', 'Kofi', 'Elspeth', 'Rory'];
const BUYER_PLACE = ['Leeds', 'Perth', 'Bristol', 'Inverness', 'Cardiff', 'Norwich', 'Belfast', 'York', 'Aberdeen', 'Brighton', 'Galway', 'Toronto', 'Melbourne', 'Bergen', 'Ohio', 'Stirling', 'Bath', 'Hull'];
const pickOne = a => a[Math.floor(Math.random() * a.length)];
const pickBuyer = () => pickOne(BUYER_FIRST) + (Math.random() < 0.6 ? ' in ' + pickOne(BUYER_PLACE) : '');
const pickNote = t0 => { const t = String(t0).replace(/…$/, ''); return pickOne(['Couldn\'t resist "' + t + '". It\'s going on the fridge.', 'Bought "' + t + '" for my daughter, she loves it. Keep drawing!', '"' + t + '" made me smile on a grey day. Thank you.', 'I don\'t usually buy art online, but "' + t + '" got me.', 'For my mum\'s birthday. She\'ll love "' + t + '".', 'This is exactly the kind of odd little thing I like. More please!']); };
async function buyerNote(title, buyer) {
  if (!canCall()) return '';
  const { ask } = await import('./claude.js'), { modelFor } = await import('./claude.js');
  const r = await ask({ model: modelFor('person'), system: 'You write as an ordinary member of the public. Reply with JSON only.', prompt: `${buyer} has just paid real money online for a drawing by Percy, a small penguin who draws the village he lives in. The drawing is called "${String(title).replace(/…$/, '')}". Write the short, friendly note they typed into the message box when paying (one to three sentences, natural, specific to the drawing, no emojis). JSON: {"note": ""}`, maxTokens: 300, purpose: 'world' });
  return str(r && r.note, 400);
}
// a drawing sold to someone "out there": to Percy it arrives like any real sale, an envelope at the post office with money and a note
async function sellDrawing(b) {
  const d = S.drawings.find(x => x.id === b.id); if (!d) return { error: 'That drawing isn\'t here any more.' };
  if (d.sold) return { error: 'That one has already gone.' };
  if (!d.listed && !d.onStall && !W.openListings().some(x => x.ref === d.id)) return { error: 'Percy hasn\'t put that one up for sale.' }; // selling is his choice
  const l0 = W.openListings().find(x => x.kind === 'drawing' && x.ref === d.id);
  const pounds = Math.min(500, Math.max(1, Number(b.pounds) || (l0 ? W.pounds(l0.price) : [3, 4, 5, 6, 8][Math.floor(Math.random() * 5)])));
  const coins = Math.round(pounds * config.coinsPerPound), buyer = str(b.from, 40) || pickBuyer();
  d.sold = true; // claimed now, so a second click can't sell it twice while the note is being written
  let note = str(b.message, 500); if (!note) note = await buyerNote(d.title, buyer).catch(() => '') || pickNote(d.title);
  d.sold = false; d.onStall = false;
  const l = l0 || W.setListing({ kind: 'drawing', ref: d.id, title: d.title, price: coins });
  const r = payIn({ coins, from: buyer, message: note, code: l.code, amount: '£' + pounds.toFixed(2), source: 'kofi', ref: 'sale-' + uid() });
  if (Pub.enabled()) siteIndex();
  return { ok: true, from: buyer, message: note, coins, pounds, title: d.title, envelope: !!r.envelope };
}
function saveDrawing({ subject, svg, atStall, order }) {
  const d = { id: 'd' + uid(), day: W.dayOf(S.t), time: W.hhmm(S.t), title: shortTitle(subject), subject: str(subject, 300), offerAtStall: !!atStall, forOrder: order || '', sold: false };
  writeMedia('drawings/' + d.id + '.svg', svg); S.drawings.push(d); if (S.drawings.length > 400) S.drawings.shift();
  if (Pub.enabled() && permissions().publish_site) { Pub.queueFile('drawings/' + d.id + '.svg', svg, 'a new drawing'); d.published = true; siteIndex(); } // every drawing goes on his website
  return { facts: ['finished a drawing: "' + d.title + '" (' + d.id + ')' + (atStall ? '; it is to go out on the stall next time he is there' : '')], refs: { drawing: [d.id] }, lifeExtra: { drawing: d.id } };
}
function saveWall(g, svg) { if (typeof svg !== 'string') return; writeMedia('graffiti/' + g.id + '.svg', svg); g.img = '/media/graffiti/' + g.id + '.svg'; g.h = g.w * 840 / 800; W.bump(); }

/* ---------- connect the parts ---------- */
const streams = new Set();
Agent.init(S, {
  save, permissions, watchers: () => streams.size, saveDrawing, saveWall, shopChanged,
  searchFree: () => searchVia() !== 'claude',
  bookText: async item => { // a book he carries with nothing in it yet: decide what it is about, and fill it from Wikipedia
    const { ask, modelFor } = await import('./claude.js');
    const pulls = (S.mind.pulls || []).map(x => x.what).join('; ');
    let title = '';
    try { const r = await ask({ model: modelFor('decide'), system: 'You pick the subject of a book in a small village in the United Kingdom.', prompt: 'A book: ' + item.name + '. It looks like: ' + (item.look || '') + (item.desc ? ' (' + item.desc + ')' : '') + (item.use ? ' Inside: ' + item.use : '') + '\nWhat the penguin who owns it has been curious about lately: ' + (pulls || 'nothing in particular') + '.\nName the English Wikipedia article this book is most plausibly about: a real, existing article title, on a general subject that fits how the book looks and, if it fits, what he has been curious about (for a field guide to British plants, say "Flora of Great Britain"). Reply {"title": ""}', maxTokens: 200, purpose: 'book' }); title = str(r && r.title, 120); } catch {}
    for (const t of [title, 'Wildflower', SHELF[Math.floor(Math.random() * SHELF.length)]].filter(Boolean)) { try { const b = await wikiText(t); if (b.text && b.text.length > 800) return b; } catch {} }
    return null;
  },
  research: o => Sessions.research({ ...o, how: searchVia(), siteInfo }),
  code: o => Code.code({ ...o, how: searchVia(), permissions: permissions(), publishProject, shopChanged, siteInfo }),
  writePage: o => Sessions.writePage({ ...o, publishPage }),
  readText: o => Sessions.readText(o),
  closerLook: (p, it, building) => C.closerLook(p, it, building),
  tryOut: (it, how, where) => C.tryOut(it, how, where),
  personReply: o => C.personReply(o),
  // design and print a real object at home: it becomes a thing in the village, on the grass by his cottage
  printObject: async (what, size) => {
    const home = S.town.places.find(p => p.type === 'home'); let x = home.door.x, z = home.door.z, spot = null;
    for (let r = 2.5; r < 14 && !spot; r += 1.5) for (let a = 0; a < 12 && !spot; a++) { const tx = home.door.x + Math.cos(a * 0.52 + r) * r, tz = home.door.z + Math.sin(a * 0.52 + r) * r; if (!W.spotProblem(tx, tz, size * 0.5)) spot = [tx, tz]; }
    if (spot) [x, z] = spot;
    const th = W.addThing({ name: what, desc: what, x, z, size, by: 'percy' });
    try { const mm = await C.buildModel(what + ' (designed and 3D-printed by a penguin at home, in printed plastic filament)', null, size); th.model = mm.parts; th.look = mm.look; th.label = mm.label; th.status = 'ready'; }
    catch (e) { th.status = 'failed'; S.things = S.things.filter(t => t !== th); W.bump(); throw e; }
    S.mind.knownThings[th.id] = { firstSeen: W.dayOf(S.t), made: true }; W.bump(); save(); return th;
  },
  diary: day => writeDiary(day),
});
W.setHooks({ onComplete: Agent.onComplete, onArrive: Agent.onArrive });
B.setOwnPort(config.port);

let lastDecision = 0;
function requestDecision() {
  if (S.deciding) return;
  if (Date.now() - lastDecision < 1500) return; // never more than one decision every 1.5 seconds
  lastDecision = Date.now(); S.deciding = true;
  Promise.resolve().then(() => Agent.decide()).catch(e => { console.warn('[percy] decision error:', e.message); if (!S.act) Agent.continuity({ id: 'j' + uid(), t: S.t, day: W.dayOf(S.t), time: W.hhmm(S.t), trigger: 'error' }, 'error: ' + e.message); })
    .finally(() => { S.deciding = false; W.bump(); });
}

/* ---------- the clock ---------- */
let last = Date.now(), lastSave = Date.now(), lastGlance = 0;
setInterval(() => {
  const now = Date.now(); const dt = Math.min(5, (now - last) / 1000); last = now;
  try { W.tick(dt, requestDecision); } catch (e) { console.error('[percy] tick error:', e); }
  if (S.act && S.act.phase === 'walk' && now - lastGlance > 2000) { lastGlance = now; try { Agent.glance(); } catch {} }
  if (now - lastSave > 30000) { lastSave = now; save(); }
}, 250);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { save(); B.stop(); process.exit(0); });

/* ---------- what the pages show ---------- */
function publicState() {
  const m = S.mind, day = W.dayOf(S.t);
  return {
    t: S.t, day, time: W.hhmm(S.t), hour: W.hourOf(S.t), weather: S.weather.kind, season: W.seasonOf(day), scale: W.timeScale(), waiting: W.villageWaiting(), rev: S.rev,
    pos: S.pos, face: S.face, inside: S.inside, act: S.act ? { type: S.act.type, id: actId(S.act), phase: S.act.phase, caption: S.act.caption, place: S.act.place, inside: S.act.phase === 'do' && S.inside ? S.inside : null } : null,
    doing: doingText(), thought: S.thought, feeling: S.feeling, feelings: (S.feelings || []).slice(-80), body: S.body, coins: S.coins, pantry: S.pantry,
    town: W.publicTown(), things: S.things.map(t => ({ id: t.id, name: t.name, x: t.x, z: t.z, size: t.size, model: t.model, status: t.status, day: t.day, companion: !!t.companion, by: t.by || 'keeper', known: !!m.knownThings[t.id], hisName: (m.knownThings[t.id] || {}).name || '' })),
    graffiti: S.graffiti, items: S.items.filter(i => !i.sold).map(i => ({ id: i.id, shop: i.shop, name: i.name, price: i.price, model: i.model, img: i.img || '', status: i.status })), inventory: S.inventory,
    drawings: S.drawings.slice(-400).map(d => ({ id: d.id, day: d.day, title: d.title, onStall: !!d.onStall, sold: !!d.sold, price: d.price || 0, listed: !!d.listed, forOrder: d.forOrder })),
    pages: S.pages.slice(-80).map(p => p.kind === 'notes' ? { id: p.id, day: p.day, title: p.title, kind: 'notes', private: true } : p),
    projects: S.projects.map(p => ({ id: p.id, slug: p.slug, title: p.title, goal: p.goal, status: p.status, day: p.day, sittings: p.sittings, files: p.files, url: p.url, lastTest: p.lastTest, next: p.next, notes: p.notes.slice(-30), history: p.history.slice(-30) })),
    mind: { intentions: m.intentions.filter(i => i.status === 'active' || i.status === 'paused').concat(m.intentions.filter(i => ['done', 'abandoned'].includes(i.status)).slice(-12)), questions: m.questions.slice(-40), semantic: m.semantic.filter(s => !s.superseded).slice(-120), personal: m.personal.slice(-60), procedural: m.procedural.slice(-40), summaries: m.summaries.slice(-10), counts: Mem.counts(), named: Object.entries(m.knownThings).filter(([, k]) => k.name).map(([id, k]) => ({ id, name: k.name })), placesKnown: Object.keys(m.knownPlaces).length, roadsWalked: m.roadsWalked },
    life: S.life.slice(-200), requests: S.requests.slice(-60), ideas: S.ideas.slice(-30), researchLog: S.researchLog.slice(-120),
    notes: S.notes.map(n => ({ id: n.id, text: n.text, from: n.from, day: n.day, read: !!n.read })), percyNotes: S.percyNotes.slice(-30),
    shop: S.shop.filter(x => !x.withdrawn).slice(-60).map(x => ({ ...x, pounds: W.pounds(x.price) })), commissions: S.commissions.slice(0, 40), coinsPerPound: config.coinsPerPound,
    post: S.post.slice(-20).map(e => ({ coins: e.coins, from: e.public ? e.from : '', message: e.public ? e.message : '', day: e.day, collected: e.collected, forTitle: e.forTitle || '' })), earned: S.earned,
    mindStatus: claudeStatus(), watchers: streams.size, keeper: !!config.keeperKey, siteUrl: Pub.enabled() ? Pub.siteUrl() : '', publicUrl: config.publicUrl, kofiUrl: config.kofiUrl, kofiOn: !!config.kofiToken, printShopUrl: config.printShopUrl,
  };
}
function doingText() {
  const a = S.act;
  if (!a) return S.deciding ? 'thinking about what to do' : 'pausing';
  const p = a.place ? W.placeById(a.place) : null;
  if (a.phase === 'walk') return a.caption && /^walking|^going/.test(a.caption) ? a.caption : 'walking' + (p ? ' to ' + (S.mind.knownPlaces[p.id] ? p.name : 'somewhere') : '') + (a.caption ? ' (' + a.caption + ')' : '');
  return a.caption || a.type;
}
function buildThing(th, desc, img) {
  if (!config.apiKey) { th.status = 'failed'; W.bump(); return; }
  C.buildModel(desc || 'the thing in this picture', img ? { mediaType: img.mediaType, data: img.data } : null, th.size)
    .then(mm => { th.model = mm.parts; if (mm.name) th.name = mm.name; th.look = mm.look; th.label = mm.label; th.status = 'ready'; const q = th.forRequest && S.requests.find(r => r.id === th.forRequest); if (q) { q.status = 'fulfilled'; q.updatedDay = W.dayOf(S.t); } })
    .catch(e => { th.status = 'failed'; th.error = String(e.message || e).slice(0, 200); console.warn('[percy] building a model failed:', th.error); })
    .finally(() => { W.bump(); save(); });
}
const actId = a => a.type === 'paint_wall' ? 'graffiti' : a.type;
function live() {
  return { t: S.t, day: W.dayOf(S.t), time: W.hhmm(S.t), pos: S.pos, face: S.face, inside: S.inside, act: S.act ? { type: S.act.type, id: actId(S.act), phase: S.act.phase, inside: S.act.phase === 'do' && S.inside ? S.inside : null } : null,
    doing: doingText(), thought: S.thought, feeling: S.feeling, body: S.body, coins: S.coins, weather: S.weather.kind, season: W.seasonOf(W.dayOf(S.t)), rev: S.rev, watchers: streams.size, deciding: S.deciding, scale: W.timeScale() };
}
// shops fill their shelves, one at a time, the first time the world has the budget for it
let stocking = false;
async function stockNext(all = false) {
  if (stocking || !canCall()) return;
  const p = S.town.places.find(x => W.STOCKED_TYPES.includes(x.type) && !x.stocked && (x.stockTries || 0) < 3); if (!p) return;
  stocking = true;
  try { const list = await C.shopStock(p); W.addStock(p.id, list); W.wlog('new stock on the shelves at ' + p.name + ': ' + list.map(i => i.name).join(', ')); save(); }
  catch (e) { p.stockTries = (p.stockTries || 0) + 1; console.warn('[percy] stocking ' + p.name + ' failed: ' + e.message); }
  finally { stocking = false; }
  if (all) setTimeout(() => stockNext(true), 2000); // keep going until every shop is done
}
W.setOutOfThought(() => !!config.apiKey && !canCall());
W.setThinking(thinkingNow);
// a printer, filament and boxes of paint for sale (Pim's Hardware, or the post office if there's no hardware shop)
{ const shopP = S.town.places.find(p => /pim|hardware/i.test(p.name)) || S.town.places.find(p => p.type === 'post');
  if (shopP && !S.items.some(i => i.tool === 'printer')) {
    S.items.push({ id: uid(), shop: shopP.id, name: '3D printer', look: 'a squat metal box with a glass front, a nozzle on a little gantry and a reel holder on the side', desc: 'Prints small objects from a design, layer by layer, in coloured plastic filament. Comes with filament for three small prints.', price: 30, tool: 'printer', filament: 3, day: W.dayOf(S.t), seen: false, sold: false, status: 'ready', restock: false, stocked: true });
    S.items.push({ id: uid(), shop: shopP.id, name: 'spool of printing filament', look: 'a reel of thin coloured plastic thread', desc: 'Enough for five small prints, or two bigger ones.', price: 3, filament: 5, day: W.dayOf(S.t), seen: false, sold: false, status: 'ready', restock: true, stocked: true });
    S.items.push({ id: uid(), shop: shopP.id, name: 'box of spray paint, four colours', look: 'a cardboard box holding four spray cans with coloured caps', desc: 'Four cans of spray paint in different colours, one wall each.', price: 4, cans: 4, day: W.dayOf(S.t), seen: false, sold: false, status: 'ready', restock: true, stocked: true });
  } }
// the keeper asked for everyone to be back on day 61
setTimeout(() => { if (!S.crowdSeed61 && W.dayOf(S.t) <= 61 && canCall()) bringEveryoneBack(61).then(r => { if (r && r.people) { S.crowdSeed61 = true; save(); } }); }, 15000);
setTimeout(stockNext, Number(process.env.STOCK_DELAY) || 20000); setInterval(stockNext, 3 * 60 * 1000);
setInterval(() => { const msg = 'data: ' + JSON.stringify(live()) + '\n\n'; for (const r of streams) r.write(msg); }, 1000);

/* ---------- web server ---------- */
const TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.avif': 'image/avif', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf', '.webp': 'image/webp', '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.csv': 'text/plain; charset=utf-8', '.xml': 'text/xml' };
const ipOf = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
const isLoopback = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && !req.headers['x-forwarded-for'];
const lastNoteBy = new Map(), lastBuyBy = new Map(), jobsBy = new Map();
function readRaw(req, limit = 65536) { return new Promise((resolve, reject) => { let data = ''; req.on('data', c => { data += c; if (data.length > limit) { reject(new Error('too large')); req.destroy(); } }); req.on('end', () => resolve(data)); req.on('error', reject); }); }
function readBody(req, limit = 10000) { return readRaw(req, limit).then(d => { try { return d ? JSON.parse(d) : {}; } catch { throw new Error('bad json'); } }); }
const eq = (a, b) => { if (!b || typeof a !== 'string') return false; const x = crypto.createHash('sha256').update(a).digest(), y = crypto.createHash('sha256').update(b).digest(); return crypto.timingSafeEqual(x, y); };
function send(res, code, body, type = 'application/json') { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); }
function payIn(opts) { const r = W.receivePayment(opts); if (!r.duplicate) { try { Mem.episode({ what: r.envelope.coins + ' coins went into his purse: ' + (r.envelope.forTitle ? 'someone paid for ' + r.envelope.forTitle : 'a payment arrived') + (r.envelope.from ? ' (from ' + r.envelope.from + ')' : '') + '; any note with it waits at the post office', kind: 'paid', importance: 3 }); } catch {} save(); if (r.listing) shopChanged(); } return r; }
// someone played one of his games and put a coin in: it goes straight into his purse
const playsBy = new Map();
function payForPlay(slug, ip, n) {
  const proj = S.projects.find(x => x.slug === slug); if (!proj) return { error: 'no such game' };
  const now = Date.now(), mine = (playsBy.get(ip) || []).filter(t => now - t < 86400000);
  if (mine.length && now - mine[mine.length - 1] < 5000) return { error: 'One coin at a time.' };
  if (mine.length >= 60) return { error: 'That is plenty of coins for today. Thank you!' };
  mine.push(now); playsBy.set(ip, mine);
  const coins = Math.max(1, Math.min(5, Math.round(Number(n) || 1)));
  S.coins += coins; S.earned.real = (S.earned.real || 0) + coins; proj.plays = (proj.plays || 0) + 1; proj.coinsIn = (proj.coinsIn || 0) + coins;
  const today = W.dayOf(S.t); proj.playsToday = proj.lastPlayDay === today ? (proj.playsToday || 0) + 1 : 1; proj.lastPlayDay = today;
  if (proj.playsToday === 1 || proj.playsToday % 5 === 0) { try { Mem.episode({ what: 'someone played his ' + (proj.title || slug) + ' and put ' + coins + ' coin' + (coins > 1 ? 's' : '') + ' in; it went straight into his purse (' + proj.playsToday + ' play' + (proj.playsToday > 1 ? 's' : '') + ' today, ' + proj.plays + ' ever)', kind: 'paid', importance: proj.playsToday === 1 ? 3 : 2, refs: { project: [proj.id] } }); } catch {} }
  W.wlog('someone played ' + (proj.title || slug) + ': +' + coins + ' coin' + (coins > 1 ? 's' : '')); W.bump(); save();
  return { ok: true, coins, total: S.coins };
}
// added to every page of his projects served here: a coin slot that really pays him
const COIN_SLOT = `<script>(function(){var slug=(location.pathname.match(/\/projects\/([a-z0-9-]+)/)||[])[1];if(!slug)return;
window.percyCoin=function(n){return fetch('/api/play',{method:'POST',headers:{'content-type':'text/plain'},body:JSON.stringify({slug:slug,coins:n||1})}).then(function(r){return r.json()}).catch(function(){return{error:'offline'}})};
document.addEventListener('click',function(e){var b=e.target&&e.target.closest&&e.target.closest('[data-percy-coin],button,a,input[type=button],input[type=submit]');if(!b)return;var t=(b.getAttribute('data-percy-coin')!==null?'coin':'')+' '+(b.textContent||b.value||'');
if(b.getAttribute('data-percy-coin')===null&&!/insert\s+(a\s+)?coins?|\bpay\b.*\bcoin|\(\s*\d+\s+coins?\s*\)|coin\s*(&|and)\s*play|play\s+again/i.test(t))return;
var m=t.match(/(\d+)\s+coins?/i);window.percyCoin(Number(b.getAttribute('data-percy-coin'))||(m?Number(m[1]):1));},true);})();</script>`;
function addCoinSlot(html) { return /<\/body>/i.test(html) ? html.replace(/<\/body>/i, COIN_SLOT + '</body>') : html + COIN_SLOT; }
// his project files, served with a sandbox policy so their scripts can never touch this site's storage or the keeper's key
function serveProjectFile(res, req, slugPart, rest) {
  const base = WS.dir(slugPart), file = path.normalize(path.join(base, decodeURIComponent(rest || 'index.html')));
  if (!file.startsWith(base) || file.includes(path.sep + '.git')) return send(res, 403, 'no', 'text/plain');
  fs.stat(file, (err, st) => {
    const f = !err && st.isDirectory() ? path.join(file, 'index.html') : file;
    fs.readFile(f, (e2, data) => {
      if (e2) return send(res, 404, 'not found', 'text/plain');
      if (/\.html?$/i.test(f)) { data = Pub.fillShop(data.toString('utf8'), shopData()); if (/^\/projects\//.test(req.url)) data = addCoinSlot(data); }
      res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': 'sandbox allow-scripts allow-forms allow-popups allow-modals', 'x-content-type-options': 'nosniff' });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'); const p = url.pathname;
  try {
    if (req.method === 'GET' && p === '/api/state') return send(res, 200, publicState());
    if (req.method === 'GET' && p === '/api/live') return send(res, 200, live());
    if (req.method === 'GET' && p === '/api/health') return send(res, 200, { ok: true, build: (process.env.BUILD_REF || 'dev').slice(0, 7), day: W.dayOf(S.t), time: W.hhmm(S.t), ...claudeStatus(), freeSearch: { via: searchVia(), health: Search.searchHealth(), ...Search.local }, browser: B.available(), git: await WS.hasGit(), website: Pub.pubStatus, kofi: { on: !!config.kofiToken } });
    if (req.method === 'GET' && p === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      res.write('retry: 3000\n\n'); streams.add(res); req.on('close', () => streams.delete(res)); return;
    }
    if (req.method === 'POST' && p === '/api/notes') {
      const b = await readBody(req); const text = str(b.text, 1000), from = str(b.from, 30);
      if (!text) return send(res, 400, { error: 'Write something first.' });
      const ip = ipOf(req); if (Date.now() - (lastNoteBy.get(ip) || 0) < 90000) return send(res, 429, { error: 'One note at a time. Try again in a minute or two.' });
      if (S.notes.filter(n => !n.read).length >= 15) return send(res, 429, { error: 'The stone is full of unread notes. Try again later.' });
      lastNoteBy.set(ip, Date.now()); S.notes.unshift({ id: uid(), text, from, day: W.dayOf(S.t), read: false }); if (S.notes.length > 100) S.notes.pop();
      W.wlog('a visitor left a note under the stone'); W.bump(); save(); return send(res, 200, { ok: true });
    }
    if (req.method === 'OPTIONS' && p === '/api/play') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type' }); return res.end(); }
    if (req.method === 'POST' && p === '/api/play') {
      const b = await readBody(req, 2000); const r = payForPlay(String(b.slug || ''), ipOf(req), b.coins);
      res.writeHead(r.error ? 429 : 200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); return res.end(JSON.stringify(r));
    }
    if (req.method === 'POST' && p === '/api/buy') {
      const b = await readBody(req); const ip = ipOf(req);
      if (Date.now() - (lastBuyBy.get(ip) || 0) < 20000) return send(res, 429, { error: 'One at a time. Try again in a moment.' });
      lastBuyBy.set(ip, Date.now());
      const r = await sellDrawing({ id: String(b.id || ''), pounds: b.pounds, from: b.from, message: b.message }); if (r.error) return send(res, 400, { error: r.error });
      save(); return send(res, 200, { ...r, img: '/media/drawings/' + b.id + '.svg' });
    }
    if (req.method === 'POST' && p === '/api/commissions') {
      const b = await readBody(req); const ip = ipOf(req), now = Date.now(); const mine = (jobsBy.get(ip) || []).filter(t => now - t < 86400000);
      if (mine.length && now - mine[mine.length - 1] < 600000) return send(res, 429, { error: 'One letter at a time. Try again in a few minutes.' });
      if (mine.length >= 3) return send(res, 429, { error: 'That\'s three letters today. Give him a chance to catch up.' });
      const r = W.postCommission(b); if (r.error) return send(res, 400, { error: r.error });
      jobsBy.set(ip, mine.concat([now])); save(); return send(res, 200, { ok: true, id: r.commission.id, code: r.commission.code });
    }
    if (req.method === 'POST' && p === '/api/kofi') {
      if (!config.kofiToken) return send(res, 404, { error: 'not found' });
      const raw = await readRaw(req); let d = null;
      try { d = JSON.parse(new URLSearchParams(raw).get('data') || raw); } catch { try { d = JSON.parse(raw); } catch {} }
      if (!d || !eq(d.verification_token, config.kofiToken)) return send(res, 403, { error: 'bad token' });
      const amount = Number.parseFloat(d.amount) || 0;
      if (amount > 0) { const r = payIn({ coins: Math.round(amount * config.coinsPerPound), from: d.from_name, message: d.message, amount: amount.toFixed(2) + ' ' + (d.currency || ''), ref: d.message_id || d.kofi_transaction_id, isPublic: d.is_public !== false, source: 'kofi' }); console.log('[percy] ko-fi: ' + amount.toFixed(2) + ' ' + (d.currency || '') + (r.duplicate ? ' (already counted)' : ' became coins')); }
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p.startsWith('/api/keeper/')) return keeper(req, res, p.slice(12));
    if ((req.method === 'GET' || req.method === 'HEAD') && p.startsWith('/media/')) {
      const file = path.normalize(path.join(MEDIA, decodeURIComponent(p.slice(7)))); if (!file.startsWith(MEDIA)) return send(res, 403, 'no', 'text/plain');
      return fs.readFile(file, (err, data) => { if (err) return send(res, 404, 'not found', 'text/plain'); res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'public, max-age=86400', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:", 'x-content-type-options': 'nosniff' }); res.end(req.method === 'HEAD' ? undefined : data); });
    }
    let m;
    if ((req.method === 'GET' || req.method === 'HEAD') && (m = p.match(/^\/__preview\/([a-z0-9-]+)\/?(.*)$/))) { if (!isLoopback(req)) return send(res, 403, 'preview is only for his own browser', 'text/plain'); return serveProjectFile(res, req, m[1], m[2]); }
    if ((req.method === 'GET' || req.method === 'HEAD') && (m = p.match(/^\/projects\/([a-z0-9-]+)\/?(.*)$/))) { if (!S.projects.some(x => x.slug === m[1])) return send(res, 404, 'not found', 'text/plain'); return serveProjectFile(res, req, m[1], m[2]); }
    if ((req.method === 'GET' || req.method === 'HEAD') && /^\/diary\/?$/.test(p)) return send(res, 200, diaryHTML('/media/drawings/', '/', 'Mossbrook'), 'text/html; charset=utf-8');
    if (req.method === 'GET' || req.method === 'HEAD') {
      const route = { '/': 'index.html', '/shop': 'shop.html', '/requests': 'requests.html', '/research': 'research.html', '/buy': 'buy.html' }[p.replace(/(.)\/$/, '$1')];
      const file = path.normalize(path.join(PUBLIC, route || p)); if (!file.startsWith(PUBLIC)) return send(res, 403, 'no', 'text/plain');
      return fs.readFile(file, (err, data) => { if (err) return send(res, 404, 'not found', 'text/plain'); res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' }); res.end(req.method === 'HEAD' ? undefined : data); });
    }
    send(res, 404, { error: 'not found' });
  } catch (e) { send(res, 400, { error: e.message === 'too large' ? 'That was too long.' : 'Something about that request was off.' }); }
});

/* ---------- the keeper's tools: environment, budget, requests; never his choices ---------- */
async function keeper(req, res, what) {
  const b = await readBody(req, 7 * 1024 * 1024);
  if (!config.keeperKey) return send(res, 403, { error: 'Keeper tools are off. Set KEEPER_KEY in the container settings to use them.' });
  if (!eq(b.key, config.keeperKey)) return send(res, 403, { error: 'That keeper key is wrong.' });
  const ok = (extra = {}) => { save(); W.bump(); return send(res, 200, { ok: true, ...extra }); };
  switch (what) {
    case 'check': return send(res, 200, { ok: true });
    case 'private': // the keeper's view: budget, journal, world log, permissions
      return send(res, 200, { budget: budget(), usage: claudeStatus(), settings: S.settings, permissions: permissions(), betterUsed: S.betterUse && S.betterUse.day === new Date().toISOString().slice(0, 10) ? S.betterUse.n : 0, build: (process.env.BUILD_REF || 'dev').slice(0, 7), publishing: Pub.enabled(), timeScale: Number.isFinite(S.settings.timeScale) ? S.settings.timeScale : config.timeScale, fastSleep: S.settings.fastSleep === true, searchHealth: Search.searchHealth(), rooms: S.town.places.filter(p => p.inside && p.inside.items && p.inside.items.length).map(p => ({ id: p.id, name: p.name, items: p.inside.items.map(i => ({ id: i.id, name: i.name, text: (i.text || '').slice(0, 160), taken: !!i.taken, book: !!i.book })) })), searchVia: searchVia(), searxng: !!config.searxngUrl, browser: B.available(), freeSearch: Search.local,
        journal: S.journal.slice(-120), worldLog: S.worldLog, agent: Agent.state(), tools: S.tools, filament: S.filament, companion: (pet => pet ? { name: pet.name, hisName: (S.mind.knownThings[pet.id] || {}).name || '', status: pet.status, fed: pet.fed, look: pet.look } : null)(S.things.find(t => t.companion)), shelf: ((S.town.places.find(p => p.type === 'library') || {}).inside || {}).shelf ? S.town.places.find(p => p.type === 'library').inside.shelf.map(b => ({ title: b.title, read: !!b.readPos })) : [], shelving, visitors: (S.visitors || []).map(v => ({ ...v, placeName: (W.placeById(v.place) || {}).name || '?' })), coins: { lying: (S.looseCoins || []).length, found: S.earned.found || 0, perDay: Number.isFinite(S.settings.coinsPerDay) ? S.settings.coinsPerDay : 3 }, defaults: { callsPerDay: config.maxCallsPerDay, searchesPerDay: config.maxSearchesPerDay, spendPerDay: config.maxSpendPerDay } });
    case 'settings': {
      const s = S.settings, n = (v, lo, hi) => { const x = Number(v); return Number.isFinite(x) ? Math.max(lo, Math.min(hi, x)) : undefined; };
      if ('callsPerDay' in b) s.callsPerDay = n(b.callsPerDay, 0, 5000);
      if ('searchesPerDay' in b) s.searchesPerDay = n(b.searchesPerDay, 0, 500);
      if ('spendPerDay' in b) s.spendPerDay = n(b.spendPerDay, 0, 200);
      if ('paused' in b) s.paused = !!b.paused;
      if ('fastSleep' in b) s.fastSleep = !!b.fastSleep;
      if ('coinsPerDay' in b) s.coinsPerDay = n(b.coinsPerDay, 0, 20);
      if ('growEveryDays' in b) s.growEveryDays = Math.round(n(b.growEveryDays, 0, 60));
      if ('pauseWhenOut' in b) s.pauseWhenOut = !!b.pauseWhenOut;
      if ('buyBase' in b) s.buyBase = /^https?:\/\/[^\s]+$/.test(String(b.buyBase || '')) ? String(b.buyBase).replace(/\/$/, '') : ''; // where the Buy links on his website point (this server, as the keeper reaches it)
      if ('notifyUrl' in b) s.notifyUrl = /^https?:\/\/[^\s]+$/.test(String(b.notifyUrl || '')) ? String(b.notifyUrl) : ''; // a webhook (e.g. Home Assistant) that sends his diary to the keeper's phone
      if ('timeScale' in b) s.timeScale = n(b.timeScale, 0.25, 60);
      if ('betterPerDay' in b) s.betterPerDay = n(b.betterPerDay, 0, 200);
      if ('sessionSteps' in b) s.sessionSteps = n(b.sessionSteps, 2, 20);
      if ('quality' in b) s.quality = ['better', 'mixed'].includes(b.quality) ? b.quality : 'economy';
      if ('searchVia' in b) s.searchVia = ['auto', 'searxng', 'browser', 'claude'].includes(b.searchVia) ? b.searchVia : 'auto';
      if ('publishApproved' in b) s.publishApproved = !!b.publishApproved;
      for (const k of Object.keys(s)) if (s[k] === undefined) delete s[k];
      W.wlog('keeper changed settings: ' + JSON.stringify(s)); return ok({ settings: s, budget: budget() });
    }
    case 'respond': { // answer one of Percy's requests: a letter goes to the post office; approvals change nothing by themselves
      const q = S.requests.find(x => x.id === b.id); if (!q) return send(res, 400, { error: 'No such request.' });
      const st = ['approved', 'declined', 'modified', 'fulfilled', 'open'].includes(b.status) ? b.status : 'open';
      q.status = st; q.response = str(b.note, 600); q.updatedDay = W.dayOf(S.t);
      if (b.letter !== false) W.keeperLetter((st === 'open' ? 'About your request' : 'Your request') + ' ("' + q.what.slice(0, 80) + '"): ' + ({ approved: 'yes.', declined: 'no.', modified: 'yes, but not quite as you asked.', fulfilled: 'it\'s done.', open: 'still thinking about it.' })[st] + (q.response ? ' ' + q.response : ''), 'request ' + q.id);
      return ok({ request: q });
    }
    case 'make': {
      const desc = str(b.description, 200), img = b.image ? parseDataURL(b.image) : null;
      if (!desc && !img) return send(res, 400, { error: 'Describe it or add a picture.' });
      if (b.image && !img) return send(res, 400, { error: 'That picture couldn\'t be read. Try a JPEG or PNG under 4 MB.' });
      const size = Math.max(1, Math.min(8, Number(b.size) || 3)), x = Number(b.x), z = Number(b.z);
      const prob = W.spotProblem(x, z, size * 0.7); if (prob) return send(res, 400, { error: prob });
      const th = W.addThing({ name: desc || 'something from a picture', desc, x, z, size, forRequest: str(b.forRequest, 20) });
      if (img) { th.file = 'uploads/' + th.id + '.' + img.ext; writeMedia(th.file, img.buf); }
      save(); send(res, 200, { ok: true, id: th.id });
      buildThing(th, desc, img); return;
    }
    case 'retry-thing': { // try building a model again (e.g. after the budget ran out)
      const th = S.things.find(t => t.id === b.id); if (!th) return send(res, 400, { error: 'It isn\'t there any more.' });
      let img = null; if (th.file) { try { const buf = fs.readFileSync(path.join(MEDIA, th.file)); img = { mediaType: /\.png$/.test(th.file) ? 'image/png' : /\.webp$/.test(th.file) ? 'image/webp' : 'image/jpeg', data: buf.toString('base64') }; } catch {} }
      th.status = 'building'; W.bump(); send(res, 200, { ok: true }); buildThing(th, th.desc || th.name, img); return;
    }
    case 'graffiti': {
      const img = parseDataURL(b.image); if (!img) return send(res, 400, { error: 'Draw something or add a picture first.' });
      const x = Number(b.x), y = Number(b.y), z = Number(b.z), nx = Number(b.nx), nz = Number(b.nz);
      if (![x, y, z, nx, nz].every(Number.isFinite)) return send(res, 400, { error: 'Tap a wall to paint on.' });
      const w = Math.max(0.6, Math.min(5, Number(b.w) || 2)), h = Math.max(0.4, Math.min(5, Number(b.h) || w));
      const g = { id: uid(), by: 'keeper', x, y, z, nx, nz, w, h, text: str(b.text, 80), look: 'paint on the wall' + (str(b.text, 80) ? ' with the words "' + str(b.text, 80) + '"' : ''), day: W.dayOf(S.t) };
      g.file = 'graffiti/' + g.id + '.' + img.ext; g.img = '/media/' + g.file; writeMedia(g.file, img.buf);
      S.graffiti.push(g); W.wlog('the keeper painted on a wall'); return ok({ id: g.id });
    }
    case 'stock': {
      const img = b.image ? parseDataURL(b.image) : null;
      const r = W.stockItem({ shop: b.shop, name: b.name, price: b.price, desc: b.desc }); if (r.error) return send(res, 400, { error: r.error });
      const it = r.item; if (img) { it.file = 'uploads/' + it.id + '.' + img.ext; it.img = '/media/' + it.file; writeMedia(it.file, img.buf); }
      save(); send(res, 200, { ok: true, id: it.id });
      if (!canCall()) { it.status = 'ready'; it.look = it.desc; W.bump(); return; }
      C.buildModel(it.name + (it.desc ? ', ' + it.desc : '') + ' (an item in a shop window)', img ? { mediaType: img.mediaType, data: img.data } : null, 0.9)
        .then(mm => { it.model = mm.parts; it.look = mm.look; it.status = 'ready'; }).catch(() => { it.status = 'ready'; it.look = it.desc; }).finally(() => { W.bump(); save(); });
      return;
    }
    case 'book': { // a book left in the library: an object he may or may not ever read
      const lib = S.town.places.find(pl => pl.type === 'library'); if (!lib) return send(res, 400, { error: 'There is no library.' });
      let topic = str(b.topic, 80), text = String(b.text || '').slice(0, 400000).trim();
      const url = str(b.url, 500);
      if (url && !text) { // fetch the page's text for him (the keeper's choice of material)
        if (!/^https?:\/\//i.test(url)) return send(res, 400, { error: 'That link should start with https://' });
        if (!B.available()) return send(res, 400, { error: 'The browser isn\'t available to fetch that page. Paste the text instead.' });
        try { const r = await B.read(url, 400000); text = String(r.text || '').trim(); if (!topic) topic = str(String(r.title || '').replace(/\s+[-|–]\s+Wikipedia$/i, ''), 80); }
        catch (e) { return send(res, 400, { error: 'Couldn\'t fetch that page: ' + e.message }); }
        if (text.length < 200) return send(res, 400, { error: 'That page had almost no text to read.' });
      }
      if (!topic) return send(res, 400, { error: 'What is the book called?' });
      lib.inside = lib.inside || { feel: 'tall shelves, light from the windows, the smell of paper', items: [] };
      const parts = Math.max(1, Math.ceil(text.length / 15000));
      lib.inside.items.push({ id: 'bk' + uid().slice(0, 5), name: 'a book: ' + topic, look: 'a book left on a reading table; the cover says "' + topic + '"' + (parts > 2 ? ', and it is ' + (parts > 6 ? 'thick' : 'fairly long') : ''), text: text || topic, canTake: true, examined: false, taken: false, book: true });
      W.wlog('the keeper left a book in the library: ' + topic + (text ? ' (' + Math.round(text.length / 1000) + 'k characters)' : '')); return ok({ title: topic, chars: text.length, parts });
    }
    case 'print-sold': { const r = W.buyDrawing(String(b.id || ''), { print: true, coins: config.printCoins }); if (r.error) return send(res, 400, { error: r.error }); return ok(); }
    case 'remove-graffiti': S.graffiti = S.graffiti.filter(g => g.id !== b.id); return ok();
    case 'journal-export': {
      const days = Math.max(0, Math.round(Number(b.days) || 0)), today = W.dayOf(S.t), from = days ? today - days + 1 : 0;
      let rows = []; try { rows = fs.readFileSync(path.join(config.dataDir, 'journal.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch {}
      const ids = new Set(rows.map(r => r.id)); rows = rows.concat(S.journal.filter(j => !ids.has(j.id))).filter(j => (j.day || W.dayOf(j.t || 0)) >= from).sort((a, c) => (a.t || 0) - (c.t || 0));
      const f = j => { const ch = j.choice || {}, o = j.outcome; const L = ['Day ' + j.day + ' · ' + j.time + ' · ' + (ch.type || '?') + (j.src === 'rules' ? ' (simple rules' + (j.reason ? ': ' + j.reason : '') + ')' : j.model ? ' (' + (/sonnet/i.test(j.model) ? 'Sonnet' : 'Haiku') + (j.modelWhy ? ': ' + j.modelWhy : '') + (j.cost ? ', $' + Number(j.cost).toFixed(4) : '') + ')' : '')];
        for (const [k, v] of [['Trigger', j.trigger], ['Intent', j.intent && (j.intent.text ? j.intent.op + ': ' + j.intent.text : j.intent.op)], ['Choice', ch.type ? ch.type + ' ' + JSON.stringify(ch.args || {}) : ''], ['Expected', j.expectation], ['Thought', j.thought], ['Outcome', o ? (o.ok === false ? '[did not work] ' : '') + ((o.facts || []).join('; ') || 'done') + (o.error ? ' (error: ' + o.error + ')' : '') : '(still in progress)'], ['Memories used', (j.memories || []).length ? String(j.memories.length) : ''], ['Perceived', j.perceived]]) if (v) L.push(k + ': ' + String(v).replace(/\n/g, '\n    '));
        return L.join('\n'); };
      const text = 'Percy\'s decision journal · ' + (days ? 'days ' + Math.max(1, from) + ' to ' + today : 'everything') + ' · ' + rows.length + ' decisions · exported ' + new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC\n\n' + rows.map(f).join('\n\n---\n\n') + '\n';
      return ok({ text, name: 'percy-journal-' + (days ? 'days-' + Math.max(1, from) + '-' + today : 'all') + '.txt', count: rows.length });
    }
    case 'forget': { const r = forget(b.words, !b.confirm); if (r.error) return send(res, 400, { error: r.error }); return ok(r); }
    case 'remove-inside': { // take something out of a room (it was left there when the room was first described)
      const pl = W.placeById(b.place); const items = pl && pl.inside && pl.inside.items; if (!items) return send(res, 400, { error: 'No such room.' });
      const it = items.find(i => i.id === b.id); if (!it) return send(res, 400, { error: 'It isn\'t there.' });
      pl.inside.items = items.filter(i => i !== it); W.wlog('the keeper took ' + (it.name || 'something') + ' out of ' + pl.name); return ok();
    }
    case 'remove-item': S.items = S.items.filter(i => i.id !== b.id || i.sold); return ok();
    case 'remove-thing': W.removeThing(b.id); return ok();
    case 'remove-building': { const r = W.removeBuilding(String(b.id || '')); if (r.error) return send(res, 400, { error: r.error }); return ok(); }
    case 'letter': { const text = str(b.text, 1500); if (!text) return send(res, 400, { error: 'Write something first.' }); const from = str(b.from, 40); W.keeperLetter(text + (from ? ' — ' + from : ''), 'letter'); save(); return ok(); }
    case 'give': { const coins = Math.round(Number(b.coins) || 0); if (coins < 1 || coins > 1000) return send(res, 400, { error: 'Between 1 and 1000 coins.' }); payIn({ coins, from: str(b.from, 40), message: str(b.message, 500), source: 'keeper', code: str(b.code, 10) }); return send(res, 200, { ok: true }); }
    case 'visitor-add': { const r = W.addVisitor(b); if (r.error) return send(res, 400, { error: r.error }); return ok({ id: r.visitor.id }); }
    case 'visitor-remove': { S.visitors = (S.visitors || []).filter(v => v.id !== b.id); W.bump(); return ok(); }
    case 'give-tool': { const t = str(b.tool, 30); if (t === 'printer') { if (!S.tools.includes('printer')) S.tools.push('printer'); S.filament += Math.max(0, Math.min(50, Number(b.filament) || 10)); }
      else if (t === 'paint') { for (let k = 0; k < 6; k++) S.inventory.push({ id: uid(), name: 'can of spray paint (' + ['red', 'blue', 'yellow', 'green', 'white', 'black'][k] + ')', look: 'a spray can', desc: '', price: 1, day: W.dayOf(S.t) }); }
      else return send(res, 400, { error: 'Unknown tool.' });
      W.keeperLetter(t === 'printer' ? 'A 3D printer has been set up in your cottage, with filament for ' + S.filament + ' small prints. Describe a design and it will print it; what you print will stand outside your cottage. More filament is at Pim\'s Hardware.' : 'A box of six spray cans in different colours is waiting for you. There are plenty of walls in Mossbrook.', 'tool');
      W.wlog('the keeper gave Percy ' + (t === 'printer' ? 'a 3D printer' : 'six cans of spray paint')); save(); W.bump(); return ok(); }
    case 'companion': {
      const desc = str(b.description, 200); if (!desc) return send(res, 400, { error: 'Describe the companion.' });
      if (S.things.some(t => t.companion)) return send(res, 400, { error: 'He already has a companion.' });
      const home = S.town.places.find(p => p.type === 'home');
      const th = W.addThing({ name: desc, desc, x: home.door.x + 1.5, z: home.door.z + 1.5, size: 1, companion: true }); th.fed = 100; th.ways = { moments: [], play: [] };
      save(); ok({ id: th.id });
      C.buildModel(desc + ' (a small living animal companion, standing on all fours, about the height of a penguin\'s knee; friendly, cute, simple shapes)', null, 1).then(mm => { th.model = mm.parts; th.look = mm.look; th.status = 'ready'; }).catch(e => { th.status = 'failed'; th.error = String(e.message || e).slice(0, 200); }).finally(() => { W.bump(); save(); });
      C.companionWays(desc).then(w => { th.ways = w; save(); }).catch(() => {});
      return;
    }
    case 'crowd': { const d = Math.round(Number(b.day)); if (!(d >= W.dayOf(S.t))) return send(res, 400, { error: 'Pick today or a day still to come.' }); bringEveryoneBack(d); return ok({ day: d }); }
    case 'shelves': { const list = String(b.titles || '').split('\n').map(t => t.trim()).filter(Boolean).slice(0, 200); fillShelves(list.length ? list : SHELF); return ok({ queued: (list.length || SHELF.length) }); }
    case 'fill-shops': { const more = !!b.more; let n = 0; for (const p of S.town.places) if (W.STOCKED_TYPES.includes(p.type) && (more || !p.stocked)) { p.stocked = false; p.stockTries = 0; n++; } stockNext(true); return ok({ shops: n }); }
    case 'scatter': { const k = Math.round(Number(b.coins) || 0); if (k < 1 || k > 50) return send(res, 400, { error: 'Between 1 and 50.' }); W.scatterCoins(k); return ok({ lying: S.looseCoins.length }); }
    case 'publish-drawings': { if (!Pub.enabled()) return send(res, 400, { error: 'His website is not set up (GITHUB_TOKEN / GITHUB_REPO).' }); let n = 0;
      for (const d of S.drawings) if (!d.published) { try { Pub.queueFile('drawings/' + d.id + '.svg', fs.readFileSync(path.join(MEDIA, 'drawings', d.id + '.svg'), 'utf8'), 'his drawings'); d.published = true; n++; } catch {} }
      siteIndex(); return ok({ queued: n }); }
    case 'sell-drawing': { const r = await sellDrawing(b); if (r.error) return send(res, 400, r); return ok(r); }
    case 'record-sale': { const l = S.shop.find(x => x.id === b.id && !x.sold); if (!l) return send(res, 400, { error: 'That isn\'t for sale any more.' }); payIn({ coins: l.price, from: str(b.from, 40), code: l.code, source: 'keeper' }); return send(res, 200, { ok: true }); }
    case 'remove-commission': S.commissions = S.commissions.filter(c => c.id !== b.id); return ok();
    case 'remove-note': S.notes = S.notes.filter(n => n.id !== b.id); return ok();
    case 'build': { const r = W.addBuilding({ kind: b.kind, name: b.name, desc: b.desc, x: Number(b.x), z: Number(b.z) }); if (r.error) return send(res, 400, { error: r.error }); return ok({ id: r.place.id }); }
    case 'skip-sleep': { // fast-forward this one sleep (asleep he decides nothing, so it costs nothing)
      if (!(S.act && S.act.phase === 'do' && ['sleep', 'nap'].includes(S.act.type))) return send(res, 400, { error: 'He isn\'t asleep.' });
      W.skipSleep(); W.wlog('the keeper skipped to the end of his sleep'); W.bump(); return ok();
    }
    case 'grow': { const g = W.growTown('keeper'); return ok({ road: g.road }); }
  }
  return send(res, 404, { error: 'Unknown keeper action.' });
}

server.listen(config.port, async () => {
  console.log(`[percy] Mossbrook is open on port ${config.port}`);
  const b = budget();
  console.log('[percy] mind: ' + (config.apiKey ? `${config.localModel ? 'local model at ' + config.apiBase + (config.localThinking ? ', thinking on' : ', thinking off') : 'Claude'} (decisions ${config.modelDecide}, work ${config.modelWork}); today's limits: ${b.callsPerDay} calls, $${b.spendPerDay || '∞'}` : 'continuity rules only (no ANTHROPIC_API_KEY set)'));
  console.log('[percy] search: ' + searchVia() + (config.searxngUrl ? ' (SearXNG at ' + config.searxngUrl + ')' : '') + ' · browser: ' + (B.available() ? config.chromiumPath : 'none') + ' · git: ' + (await WS.hasGit() ? 'yes' : 'no'));
  console.log('[percy] website: ' + (Pub.enabled() ? 'publishing to ' + config.githubRepo + (config.autoPublish ? ' (he may publish on his own)' : ' (publishing needs approval)') : 'off'));
  console.log('[percy] keeper tools: ' + (config.keeperKey ? 'on' : 'off (set KEEPER_KEY)') + ' · ko-fi: ' + (config.kofiToken ? 'on' : 'off'));
  siteIndex();
});
