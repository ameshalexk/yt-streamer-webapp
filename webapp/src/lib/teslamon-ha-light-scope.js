// Resolve spoken light scopes only into exact, already-authorized light IDs.
// Home Assistant metadata describes targets; it never authorizes a write.
const LIGHT_ID = /^light\.[a-z0-9_]{1,100}$/;
const NAME = /^[\p{L}\p{M}\p{N} '\u2019_-]{2,100}$/u;
const EXCLUDED_ROOM = /\b(?:garage|security|alarm|locks?|all\s+lights|whole\s+(?:home|house))\b/iu;
const COUNTS = ['zero','one','two','three','four','five','six','seven','eight','nine','ten',
  'eleven','twelve','thirteen','fourteen','fifteen','sixteen','seventeen','eighteen','nineteen','twenty'];

export const MAX_HOME_LIGHT_SCOPE = 128;

function labelKey(value) {
  if (typeof value !== 'string') return '';
  const clean = value.normalize('NFKC').trim().replace(/[_-]+/g, ' ')
    .replace(/\u2019/g, "'").replace(/\s+/g, ' ');
  if (!NAME.test(clean)) return '';
  return clean.toLowerCase().split(' ').map(word => {
    const n = COUNTS.indexOf(word);
    return n < 0 ? word : String(n);
  }).join(' ');
}

function roomKey(value) {
  return labelKey(value).replace(/^(?:the|my)\s+/, '').replace(/\s+lights?$/, '');
}

function lightRoomStem(value) {
  return value.split(' ').map(word => word.length > 4 && word.endsWith('ing')
    ? word.slice(0, -3) : word.length > 3 && word.endsWith('e') ? word.slice(0, -1) : word).join(' ');
}

export function parseHaLightScopePhrase(phrase) {
  const key = labelKey(phrase).replace(/^(?:the|my)\s+/, '');
  if (!key) return null;
  if (/^(?:all|every)\s+(?:the\s+|my\s+)?(?:lights?|light bulbs?)(?:\s+in\s+(?:the\s+|my\s+)?(?:home|house))?$/u.test(key) ||
      /^(?:all\s+(?:the\s+)?|whole\s+)(?:home|house)\s+lights$/u.test(key)) {
    return { kind: 'home' };
  }
  const inRoom = /^(?:all\s+(?:the\s+)?|every\s+)?(?:lights?|light bulbs?)\s+in\s+(.+)$/u.exec(key);
  const roomLights = /^(?:all\s+(?:the\s+)?|every\s+)?(.+?)\s+lights$/u.exec(key);
  if (inRoom || roomLights) {
    const room = roomKey((inRoom || roomLights)[1]);
    return room && !EXCLUDED_ROOM.test(room) ? { kind: 'room', room } : null;
  }
  const namedInRoom = /^(.+?)\s+in\s+(.+)$/u.exec(key);
  if (namedInRoom) {
    const room = roomKey(namedInRoom[2]);
    return room && !EXCLUDED_ROOM.test(room) ? { kind: 'individual', name: namedInRoom[1], room } : null;
  }
  return { kind: 'individual', name: key };
}

function matchingRoom(room, rooms) {
  const populated = [...rooms].filter(([, ids]) => ids.size > 0);
  const exact = populated.find(([key]) => key === room);
  if (exact) return exact[1];
  const stem = lightRoomStem(room);
  const aliases = populated.filter(([key]) => lightRoomStem(key) === stem);
  if (aliases.length === 1) return aliases[0][1];
  if (!aliases.length) return null;
  const first = [...aliases[0][1]].sort().join(',');
  return aliases.every(([, ids]) => [...ids].sort().join(',') === first) ? aliases[0][1] : null;
}

export function createHaLightScopeResolver({ individuals, inventory = [], groups = [], roomLimit = 16 } = {}) {
  const authorized = new Map();
  const names = new Map();
  const rooms = new Map();
  const add = (index, key, entityId) => {
    if (!key || !authorized.has(entityId)) return;
    if (!index.has(key)) index.set(key, new Set());
    index.get(key).add(entityId);
  };
  for (const entry of individuals ?? []) {
    const id = entry?.entityId;
    if (!LIGHT_ID.test(id)) continue;
    if (!authorized.has(id)) authorized.set(id, entry.label);
    add(names, labelKey(entry.label), id);
  }
  for (const item of inventory) {
    const id = item?.entity_id;
    if (!authorized.has(id) || item.hidden === true || item.enabled === false) continue;
    add(names, labelKey(item.friendly_name), id);
    const room = roomKey(item.area);
    if (!EXCLUDED_ROOM.test(room)) add(rooms, room, id);
  }
  for (const group of groups) {
    const key = roomKey(group?.label);
    if (!key || EXCLUDED_ROOM.test(key) || !Array.isArray(group.entityIds) || group.entityIds.length > 32) continue;
    for (const id of group.entityIds) add(rooms, key, id);
  }
  function result(kind, label, ids, max) {
    const entityIds = [...ids].sort();
    if (!entityIds.length || entityIds.length > max) return null;
    return Object.freeze({ kind, label, entityIds: Object.freeze(entityIds) });
  }
  return Object.freeze({
    resolve(phrase) {
      const parsed = parseHaLightScopePhrase(phrase);
      if (!parsed) return null;
      if (parsed.kind === 'home') return result('home', 'All Home Lights', authorized.keys(), MAX_HOME_LIGHT_SCOPE);
      const exactName = labelKey(phrase).replace(/^(?:the|my)\s+/, '');
      if (!/^(?:all|every)\s/u.test(exactName) && names.has(exactName)) {
        const matches = [...names.get(exactName)];
        return matches.length === 1 ? result('individual', authorized.get(matches[0]), matches, 1) : null;
      }
      if (parsed.kind === 'room') {
        const ids = matchingRoom(parsed.room, rooms);
        const label = parsed.room.replace(/\b\p{L}/gu, c => c.toUpperCase()) + ' Lights';
        return ids ? result('room', label, ids, roomLimit) : null;
      }
      const room = parsed.room ? matchingRoom(parsed.room, rooms) : null;
      if (parsed.room && !room) return null;
      let ids = [...(names.get(parsed.name) ?? [])].filter(id => !room || room.has(id));
      if (!ids.length && room) {
        const candidates = new Set();
        for (const [name, aliases] of names) {
          if (name.endsWith(' ' + parsed.name)) {
            for (const id of aliases) if (room.has(id)) candidates.add(id);
          }
        }
        ids = [...candidates];
      }
      return ids.length === 1 ? result('individual', authorized.get(ids[0]), ids, 1) : null;
    },
  });
}

// Read a bounded authoritative inventory inside the owner session. This is not
// a model tool: the model never supplies MCP method names, filters or entity IDs.
async function readHaLightInventory({ call, options, maxBytes }) {
  const inventory = [];
  let offset = 0;
  for (let page = 0; page < 8; page++) {
    const raw = await call('list_entities', { domain: 'light', limit: 32, offset }, options);
    if (!raw || Buffer.byteLength(JSON.stringify(raw)) > maxBytes || !Array.isArray(raw.items) ||
        raw.items.length > 32 || raw.offset !== offset || typeof raw.has_more !== 'boolean') {
      throw new Error('invalid_ha_light_registry');
    }
    inventory.push(...raw.items);
    if (!raw.has_more) break;
    if (raw.next_offset !== offset + raw.items.length || !raw.items.length || page === 7) {
      throw new Error('invalid_ha_light_registry');
    }
    offset = raw.next_offset;
  }
  return inventory;
}

export async function readHaLightScopeInventory({ call, options, phrase, maxBytes = 32768 }) {
  const parse = parseHaLightScopePhrase(phrase);
  if (!parse || parse.kind === 'home') return { inventory: [], groups: [] };
  const inventory = await readHaLightInventory({ call, options, maxBytes });
  if (!parse.room) return { inventory, groups: [] };
  const room = lightRoomStem(parse.room);
  const candidates = inventory.filter(item => LIGHT_ID.test(item?.entity_id) &&
    item.hidden !== true && item.enabled !== false &&
    lightRoomStem(roomKey(item.friendly_name)) === room);
  if (candidates.length > 8) throw new Error('ambiguous_ha_light_registry');
  if (!candidates.length) return { inventory, groups: [] };
  const ids = [...new Set(candidates.map(item => item.entity_id))];
  const raw = await call('get_entity_state', { entity_id: ids }, options);
  if (!raw || Buffer.byteLength(JSON.stringify(raw)) > maxBytes) throw new Error('invalid_ha_light_registry');
  const states = raw.data?.states ?? raw.states;
  if (!states || typeof states !== 'object' || Array.isArray(states) ||
      Object.keys(states).some(id => !ids.includes(id))) throw new Error('invalid_ha_light_registry');
  const groups = [];
  for (const candidate of candidates) {
    const state = states[candidate.entity_id];
    if (state?.entity_id !== candidate.entity_id || !Array.isArray(state.attributes?.entity_id)) continue;
    const entityIds = state.attributes.entity_id;
    if (entityIds.length > 32 || entityIds.some(id => !LIGHT_ID.test(id))) continue;
    // Ignore cross-room lists and unknown individual lights. Authority is
    // checked again against the local allowlist in the resolver and preflight.
    groups.push({ label: candidate.friendly_name, entityIds });
  }
  return { inventory, groups };
}

/** Return bounded room counts, using only authorized physical light IDs. */
export async function readHaLightSummary({ call, options, individuals, maxBytes, resultBudget }) {
  const authorized = new Set(individuals.filter(entry => !entry.isRoomAlias)
    .map(entry => entry.entityId).filter(id => LIGHT_ID.test(id)));
  const inventory = await readHaLightInventory({ call, options, maxBytes });
  const seen = new Set(), rooms = new Map();
  const counts = () => ({ on: 0, off: 0, unknown: 0, total: 0 });
  const totals = counts();
  for (const item of inventory) {
    const id = item?.entity_id;
    if (!authorized.has(id) || seen.has(id) || item.hidden === true || item.enabled === false) continue;
    // Group state is not bulb state. Explicit grouped entities, if supplied, are
    // excluded in addition to filtering to individually authorized IDs.
    if (Array.isArray(item.attributes?.entity_id) || item.is_group === true) continue;
    const name = typeof item.area === 'string' ? item.area.normalize('NFKC').trim() : '';
    const key = roomKey(name);
    if (EXCLUDED_ROOM.test(key)) continue;
    seen.add(id);
    const bucket = key || 'unassigned';
    if (!rooms.has(bucket)) rooms.set(bucket, { room: key && NAME.test(name) ? name : 'Unassigned', ...counts() });
    const state = item.state === 'on' || item.state === 'off' ? item.state : 'unknown';
    for (const group of [totals, rooms.get(bucket)]) {
      group[state]++;
      group.total++;
    }
  }
  const ordered = [...rooms.values()].sort((a,b) => b.on - a.on || a.room.localeCompare(b.room));
  const result = { ok: true, untrustedData: true, source: 'approved_home_lights', totals,
    rooms: ordered, truncated: false };
  while (result.rooms.length && Buffer.byteLength(JSON.stringify(result), 'utf8') > resultBudget) {
    result.rooms.pop();
    result.truncated = true;
  }
  return result;
}
