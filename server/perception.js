// What Percy can plausibly perceive right now: never the world's full truth, never analytics.
// Things are described by how they look until he has learned what they are or named them himself.
import * as W from './world.js';
import * as Town from './town.js';
import { str } from './util.js';

const SIGHT = 26, NEAR_THING = 16, HEAR = 30;
// how a building looks from outside (a sign gives its name; the rest is appearance)
const LOOK = {
  home: 'a small timber-framed cottage', bakery: 'a shop with a striped awning and a window full of shelves', library: 'a tall stone building with steps and big arched windows',
  market: 'a wooden stall with a canopy, standing on its own', cafe: 'a little shop with tables in the window and a teapot painted on the sign',
  post: 'a brick building with a red box by the door and a lamp in the window', station: 'a long low building beside two iron rails that run off into the fog',
  green: 'an open patch of grass with a pond in the middle', lookout: 'a grassy hill with a bench on top', stone: 'a tall grey standing stone, taller than a door',
  tower: 'a narrow tower with a clock face near the top', house: 'a house', shop: 'a shop with a painted sign and a display window', workshop: 'a workshop with wide doors',
  garden: 'a walled garden', museum: 'a grand building with columns', hall: 'a large hall with tall windows',
};
const SIGN = { home: 'a name painted on the door', green: 'a small sign', stone: 'a weathered plaque at its foot', lookout: 'a signpost', market: 'a board on the canopy', house: '' };
function bearing(from, to) {
  const dx = to.x - from.x, dz = to.z - from.z, d = Math.hypot(dx, dz);
  if (d < 3.5) return 'right here';
  const a = (Math.atan2(dx, -dz) * 180 / Math.PI + 360) % 360; // -z is north
  const dir = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'][Math.round(a / 45) % 8];
  const far = d < 12 ? 'close by' : d < 22 ? 'a short walk' : 'further off';
  return far + ', to the ' + dir;
}
const mind = () => W.S.mind;
// what he notices while walking past: buildings within sight of the path that he had never seen
export function seeAlong(path) {
  const S = W.S; if (!Array.isArray(path) || path.length < 2) return [];
  const h = W.hourOf(S.t), r = W.isDark(h) ? SIGHT * 0.5 : S.weather.kind === 'fog' ? SIGHT * 0.4 : SIGHT * 0.8, pts = [], seen = [];
  for (let i = 1; i < path.length; i++) { const A = path[i - 1], B = path[i], n = Math.max(1, Math.ceil(Math.hypot(B.x - A.x, B.z - A.z) / 3)); for (let k = 0; k <= n; k++) pts.push({ x: A.x + (B.x - A.x) * k / n, z: A.z + (B.z - A.z) * k / n }); }
  for (const p of S.town.places) {
    if (mind().knownPlaces[p.id] || !p.door) continue;
    if (!pts.some(q => Math.hypot(p.door.x - q.x, p.door.z - q.z) <= r + Math.max(p.w || 0, p.d || 0) / 2)) continue;
    noteSeen(p, 'knownPlaces', p.id, { name: p.name }); if (!p.known) { p.known = true; S.town.ver++; }
    const sign = SIGN[p.type] === '' ? '' : (p.signText || p.name), road = W.roadAt(p.door.x, p.door.z);
    seen.push('place ' + p.id + ': ' + (LOOK[p.type] || W.TYPES[p.type].label) + (sign ? ' with a sign reading "' + sign + '"' : '') + (road ? ' (on ' + road + ')' : ''));
  }
  return seen.slice(0, 12);
}
export const petName = pet => ((W.S.mind.knownThings || {})[pet.id] || {}).name || '';
export function knowsPlace(id) { return !!mind().knownPlaces[id]; }
export function thingName(th) { const k = mind().knownThings[th.id]; return (k && k.name) || null; }
export function thingWords(th) { const n = thingName(th); return n ? n + ' (' + (th.look || 'an object') + ')' : (th.look || 'an object about ' + (th.size || 2) + ' units tall'); }

// mark what he can see as seen (this is what makes a place "known" to him), and say what's newly seen
function noteSeen(list, key, id, extra = {}) { const m = mind()[key]; if (!m[id]) { m[id] = { firstSeen: W.S.t, firstDay: W.dayOf(W.S.t), ...extra }; return true; } return false; }

export function perceive({ sinceT = 0, watchers = 0 } = {}) {
  const S = W.S, pos = S.pos, h = W.hourOf(S.t), dark = W.isDark(h), out = { newly: [] };
  const inside = S.inside ? W.placeById(S.inside) : null;
  out.when = 'day ' + W.dayOf(S.t) + ', ' + W.hhmm(S.t) + (dark ? ' (dark outside)' : '') + ', ' + W.seasonOf(W.dayOf(S.t));
  out.weather = S.weather.kind;
  out.where = W.whereWords();
  out.body = W.bodySense();
  out.coins = S.coins;
  // inside a building: what's in the room
  if (inside) {
    noteSeen(inside, 'knownPlaces', inside.id, { name: inside.name }); inside.known = true;
    const km = mind().knownPlaces[inside.id]; km.entered = (km.entered || 0) + (km.lastInT === S.t ? 0 : 1); km.lastInT = S.t;
    if (inside.type === 'home') {
      out.room = [S.initial.cottage, 'food in the cupboard: ' + S.pantry + (S.pantry === 1 ? ' thing' : ' things') + ' to eat (tins, loaves or fish he has kept)', ...(S.tools.includes('printer') ? ['his 3D printer on the desk, with filament for ' + S.filament + ' small print' + (S.filament === 1 ? '' : 's')] : []), ...(S.inventory.length ? ['things he keeps here: ' + S.inventory.map(i => i.name).join(', ')] : []),
        ...(S.drawings.filter(d => !d.sold).length ? [S.drawings.filter(d => !d.sold).length + ' of his drawings lying about'] : []),
        ...(W.postWaiting() ? ['a card on the doormat: "There is post waiting for you at the post office."'] : [])];
    } else if (inside.inside && inside.inside.items) {
      out.room = [inside.inside.feel || ''].concat(inside.inside.items.filter(i => !i.taken).map(i => 'item ' + i.id + ': ' + (i.examined && i.name ? i.name + ' (' + i.look + ')' : i.look) + ((i.book || /^a book/i.test(i.name || '')) && i.text && i.text.length > 300 ? ' [a book he can read, a part at a time' + (i.readPos ? (i.readPos >= i.text.length ? '; he has read it' : '; his bookmark is in it') : '') + ']' : i.text && i.examined ? ' [writing on it: "' + String(i.text).slice(0, 300) + (i.text.length > 300 ? '…' : '') + '"]' : i.text ? ' [there is writing on it]' : '') + ((i.looks || 0) >= 2 ? ' [looked at closely ' + i.looks + ' times already; looking again shows nothing new]' : '')));
    } else out.room = ['he has not looked around in here yet'];
    const items = S.items.filter(it => it.shop === inside.id && !it.sold && it.status !== 'building');
    if (items.length) { out.forSale = items.map(it => ({ id: it.id, what: it.name, look: it.look || '', price: it.price })); for (const it of items) it.seen = true; }
    { const v = W.visitorAt(inside.id); if (v) out.person = (v.name && v.talks.length ? v.name + ', ' : 'someone: ') + v.who + (v.role ? ', ' + v.role : ', standing behind the counter') + (v.knows ? '; the things about the place suggest they know a great deal about ' + v.knows : '') + (v.talks.length ? ' (he has talked with them today)' : (S.visitors || []).filter(z => z.day === v.day).length >= 4 ? ' (one of the many people about in Mossbrook today)' : ' (another living person)'); }
    if (inside.inside && inside.inside.shelf && inside.inside.shelf.length) { const sh = inside.inside.shelf, hr = W.dayOf(S.t) * 24 + Math.floor(W.hourOf(S.t)), seed = id => { let h = hr; for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 9973; return h; };
      const marked = sh.filter(b => b.readPos && b.readPos < b.text.length).slice(0, 2), rest = sh.filter(b => !marked.includes(b)).sort((a, b) => seed(a.id) - seed(b.id)).slice(0, 7 - marked.length);
      out.shelf = 'shelves of ' + sh.length + ' books; the spines in front of him: ' + marked.concat(rest).map(b => 'book ' + b.id + ' "' + b.title + '"' + (b.readPos ? (b.readPos >= b.text.length ? ' (read it)' : ' (his bookmark is in it)') : '')).join('; ') + ' (looking along the shelves would show others)'; }
    if (inside.type === 'post') out.post = W.postWaiting() ? 'there is post waiting at the counter for him' : 'nothing waiting at the counter';
  }
  // the street: buildings, things, roads, fog, within sight
  if (!inside || inside.type === 'home') {
    const seeR = inside ? 12 : (dark ? SIGHT * 0.6 : S.weather.kind === 'fog' ? SIGHT * 0.5 : SIGHT);
    out.places = [];
    for (const p of S.town.places) {
      if (p.type === 'home' && inside) continue;
      const d = Math.hypot(p.door.x - pos.x, p.door.z - pos.z); if (d > seeR + Math.max(p.w, p.d) / 2) continue;
      const fresh = noteSeen(p, 'knownPlaces', p.id, { name: p.name }); if (!p.known) { p.known = true; S.town.ver++; }
      if (fresh) out.newly.push('place:' + p.id);
      const o = W.TYPES[p.type].open, near = Math.hypot(p.door.x - pos.x, p.door.z - pos.z) < 12;
      const lit = o ? (W.isOpen(p, h) ? 'lights on, door open' : 'dark, door locked') + (near ? '; a sign on the door: open ' + o[0] + ':00 to ' + o[1] + ':00' : '') : '';
      const vis = W.visitorAt(p.id) && Math.hypot(p.door.x - pos.x, p.door.z - pos.z) < 26 ? 'someone is moving about inside; the door is open and anyone may walk in' : '';
      const wares = near ? S.items.filter(it => it.shop === p.id && !it.sold && it.status !== 'building').slice(0, 4) : [];
      const window = wares.length ? wares.map(it => it.name + ' (' + it.price + (it.price === 1 ? ' coin' : ' coins') + ')').join(', ') : '';
      out.places.push({ window, vis, looks: ((k => k.looksDay && W.dayOf(S.t) - k.looksDay <= 7 ? k.looks || 0 : 0)(mind().knownPlaces[p.id] || {})), id: p.id, sign: SIGN[p.type] === '' ? '' : (p.signText || p.name), look: LOOK[p.type] || W.TYPES[p.type].label, where: bearing(pos, p.door), lit, firstTime: fresh });
    }
    if (!inside) {
      out.things = [];
      for (const th of S.things) {
        if (th.status !== 'ready' || th.companion) continue;
        const d = Math.hypot(th.x - pos.x, th.z - pos.z); if (d > (dark ? NEAR_THING * 0.6 : NEAR_THING)) continue;
        const fresh = noteSeen(th, 'knownThings', th.id, { stage: 'noticed' }); if (fresh) out.newly.push('thing:' + th.id);
        out.things.push({ looks: (mind().knownThings[th.id] || {}).looks || 0, id: th.id, what: thingWords(th) + (th.by === 'percy' ? ' (he designed and printed this himself, on day ' + th.day + ')' : ''), where: bearing(pos, th), firstTime: fresh, label: th.label && d < 6 ? th.label : '' });
      }
      out.graffiti = S.graffiti.filter(g => Math.hypot(g.x - pos.x, g.z - pos.z) < 12).map(g => ({ id: g.id, where: g.where, by: g.by === 'percy' ? 'he painted this himself' + (g.day ? ' on day ' + g.day : '') : 'someone else painted this, not him', what: g.look || (g.by === 'percy' ? g.subject : 'paint on the wall: shapes and colours') }));
      // roads by their signs, and where they run into the fog
      const roads = new Set();
      for (const e of S.town.edges) { if (e.path) continue; const A = S.town.nodes[e.a], B = S.town.nodes[e.b]; const s = Town.segInfo(pos.x, pos.z, A.x, A.z, B.x, B.z); if (s.d < 20) roads.add(e.name); }
      out.roads = [...roads].map(r => ({ name: r, walked: mind().roadsWalked.includes(r) }));
      out.fog = Town.endNodes(S.town).map(id => S.town.nodes[id]).filter(n => Math.hypot(n.x - pos.x, n.z - pos.z) < 22).map(n => { const e = S.town.edges.find(x => !x.path && (S.town.nodes[x.a] === n || S.town.nodes[x.b] === n)); return (e ? e.name : 'a road') + ' runs into thick fog ' + bearing(pos, n); });
      const stone = S.town.places.find(p => p.type === 'stone');
      if (stone) { // up close he can count them; from down the lane a new paper still catches the eye
        const unread = S.notes.filter(n => !n.read).length, d = Math.hypot(stone.x - pos.x, stone.z - pos.z);
        if (d < 6) out.stone = unread ? unread + ' folded paper' + (unread > 1 ? 's' : '') + ' tucked under the stone' : 'nothing under the stone';
        else if (unread && d < 34 && !W.isDark(h)) out.stone = 'from here he can see something pale, like folded paper, tucked under the standing stone (' + bearing(pos, stone) + ')';
      }
      const market = S.town.places.find(p => p.type === 'market');
      if (market && Math.hypot(market.door.x - pos.x, market.door.z - pos.z) < 6) { const on = S.drawings.filter(d => d.onStall && !d.sold).length; out.stall = 'the stall has ' + (on ? on + ' of his drawings on it' : 'nothing on it') + ' and the honesty tin'; }
      const post = S.town.places.find(p => p.type === 'post');
      if (post && Math.hypot(post.door.x - pos.x, post.door.z - pos.z) < 16 && W.postWaiting()) out.postLamp = 'the lamp in the post office window is lit, and a card beneath it reads: "Lamp lit: post waiting to be collected"';
      for (const v of S.vanished) if (!v.noticed && Math.hypot(v.x - pos.x, v.z - pos.z) < 10 && (mind().knownPlaces[v.id] || mind().knownThings[v.id])) { v.noticed = true; (out.absences = out.absences || []).push((v.name || 'the ' + (thingName(v) || 'object he had seen there')) + ' is no longer where it was'); }
    }
  }
  // a cue, not an analytic: the stone hums while people outside are watching
  const stone = S.town.places.find(p => p.type === 'stone');
  if (watchers > 0 && stone && Math.hypot(stone.x - pos.x, stone.z - pos.z) < HEAR) out.hum = 'the standing stone is humming';
  { const pet = S.things.find(t => t.companion && t.status === 'ready');
    if (pet && !mind().knownThings[pet.id]) mind().knownThings[pet.id] = { firstSeen: W.dayOf(S.t), stage: 'noticed' };
    if (pet) { const nm = petName(pet) ? petName(pet) + ' (thing ' + pet.id + ')' : 'his companion, thing ' + pet.id + ' (' + (pet.look || pet.name) + '; it has no name yet, he could give it one)', w = (pet.ways && pet.ways.moments) || [], fed = pet.fed ?? 100;
      const where = S.act && ['sleep', 'nap'].includes(S.act.type) && S.act.phase === 'do' ? 'curled up beside him' : S.inside && S.inside !== (S.town.places.find(p => p.type === 'home') || {}).id ? 'waiting for him just outside the door' : 'with him';
      { const k = mind().knownThings[pet.id], told = (k.told || 0) + 1; // the first few times, it is news: someone new has come into his life
        if (told <= 3 && !petName(pet)) out.petNew = 'NEW IN HIS LIFE: ' + (told === 1 ? 'a ' : 'the ') + (pet.name || 'creature').replace(/^an? /i, '') + ' has arrived for him, sent by the keeper. It is his now, to look after, name and get to know; it has not left his side since it came.'; }
      out.pet = nm + ' is ' + where + (w.length ? '; ' + w[Math.floor(Math.random() * w.length)] : '') + (fed < 15 ? '; it looks thin and very hungry' : fed < 40 ? '; it seems hungry' : ''); } }
  // a note waiting under the stone changes its hum, and the change carries across the whole village (even indoors, faintly)
  { const stone = S.town.places.find(p => p.type === 'stone'), waiting = S.notes.filter(n => !n.read).length;
    if (stone && waiting && Math.hypot(stone.x - pos.x, stone.z - pos.z) >= 6) out.stoneCall = (S.inside ? 'faintly, even in here, ' : '') + 'the Humming Stone\'s hum has changed: louder and higher, with a new note in it, the way it sounds when something has been left under it (' + bearing(pos, stone) + ')'; }
  // someone is in the village today: it carries across the whole village (smell of baking, voices, a light)
  const hereToday = (S.visitors || []).filter(v => W.visitorAt(v.place));
  if (hereToday.length >= 4) out.news = 'The whole village is alive today: doors standing open, lights in every window, voices and footsteps, people in the shops and at the doors of the houses, all of Mossbrook awake at once. He has never seen anything like it.';
  else for (const v of S.visitors || []) { const vp = W.placeById(v.place); if (!vp || !W.visitorAt(vp.id) || S.inside === vp.id) continue;
    const d = Math.hypot(vp.door.x - pos.x, vp.door.z - pos.z); if (d > 90) continue;
    out.news = (out.news ? out.news + ' ' : '') + (vp.type === 'bakery' ? 'The smell of fresh baking, warm and new, is drifting across the village from ' + vp.name : 'There are lights and movement at ' + vp.name) + ' (' + bearing(pos, vp.door) + '); someone seems to be in there today, which has never happened before.'; }
  // things that happened since he last took stock, that he could have seen or heard
  out.events = S.events.filter(e => e.t > sinceT && (e.where === 'anywhere' || (e.where === 'outdoors' && (!inside || e.kind === 'weather')) || (e.where === 'near' && Math.hypot(e.x - pos.x, e.z - pos.z) < SIGHT))).map(e => W.hhmm(e.t) + ' ' + e.text);
  return out;
}

// a compact text form for the decision prompt
export function describe(p) {
  const L = [];
  L.push('Time: ' + p.when + '. Weather: ' + p.weather + '.');
  L.push('Where: ' + p.where + '.');
  { const here = (p.places || []).find(x => /right here/.test(x.where) && x.lit && !W.S.inside); if (here) L.push('The door right in front of him: ' + (here.sign || 'this building') + ' is ' + (/door open/.test(here.lit) ? 'OPEN now; he could walk straight in' : 'locked now') + '.'); }
  L.push('Body: stomach ' + p.body.stomach + '; energy ' + p.body.energy + '. Coins in pocket: ' + p.coins + '.');
  if (p.room) L.push('In the room: ' + p.room.filter(Boolean).join('; ') + '.');
  if (p.shelf) L.push('Bookshelves: ' + p.shelf + '.');
  if (p.person) L.push('A person here: ' + p.person + '.');
  if (p.forSale) L.push('For sale here (nobody serves; anyone may buy by leaving the coins and taking it): ' + p.forSale.map(f => 'item ' + f.id + ': ' + f.what + (f.look ? ' (' + f.look + ')' : '') + ', ' + f.price + ' coins').join('; ') + '.');
  if (p.post) L.push(p.post + '.');
  if (p.places && p.places.length) L.push('Buildings in view: ' + p.places.map(x => 'place ' + x.id + ': ' + x.look + (x.sign ? ' with a sign reading "' + x.sign + '"' : '') + ' (' + x.where + (x.lit ? ', ' + x.lit : '') + ')' + (x.window ? ' [in the window: ' + x.window + ']' : '') + (x.vis ? ' [' + x.vis + ']' : '') + (x.firstTime ? ' [first time seeing it]' : '') + (x.looks >= 2 ? ' [he has taken a long look at it ' + x.looks + ' times this week already]' : '')).join('; ') + '.');
  if (p.things && p.things.length) L.push('Objects in view: ' + p.things.map(x => 'thing ' + x.id + ': ' + x.what + ' (' + x.where + ')' + (x.label ? ' with lettering: "' + x.label + '"' : '') + (x.firstTime ? ' [first time seeing it]' : '') + (x.looks >= 2 ? ' [looked at closely ' + x.looks + ' times already; looking again shows nothing new]' : '')).join('; ') + '.');
  if (p.graffiti && p.graffiti.length) L.push('Painted walls: ' + p.graffiti.map(g => g.where + ' (' + g.by + '): ' + g.what).join('; ') + '.');
  if (p.roads && p.roads.length) L.push('Street signs nearby: ' + p.roads.map(r => r.name + (r.walked ? '' : ' (not walked yet)')).join(', ') + '.');
  if (p.fog && p.fog.length) L.push('Fog: ' + p.fog.join('; ') + '.');
  if (p.stone) L.push((/^from here/.test(p.stone) ? 'Looking towards the stone: ' : 'At the stone: ') + p.stone + '.');
  if (p.stall) L.push('At the market: ' + p.stall + '.');
  if (p.postLamp) L.push(p.postLamp + '.');
  if (p.absences) L.push('Missing: ' + p.absences.join('; ') + '.');
  if (p.hum) L.push('Sound: ' + p.hum + '.');
  if (p.petNew) L.push(p.petNew);
  if (p.pet) L.push('Companion: ' + p.pet + '.');
  if (p.stoneCall) L.push('Sound: ' + p.stoneCall + '.');
  if (p.news) L.push('Something new: ' + p.news);
  if (p.events && p.events.length) L.push('Since he last took stock: ' + p.events.join('; ') + '.');
  return L.join('\n');
}
