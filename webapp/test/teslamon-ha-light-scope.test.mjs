import assert from 'node:assert/strict';
import test from 'node:test';
import { createHaLightScopeResolver, MAX_HOME_LIGHT_SCOPE } from '../src/lib/teslamon-ha-light-scope.js';

const individuals = [
  { label: 'Game Room Bulb 1', entityId: 'light.bulb_a' },
  { label: 'Monitor Bar 2', entityId: 'light.bar_b' },
  { label: 'Desk Lamp', entityId: 'light.desk' },
  { label: 'Study Bulb 1', entityId: 'light.study' },
];
const inventory = [
  { entity_id: 'light.bar_b', friendly_name: 'Screen Lamp 2' },
  { entity_id: 'light.desk', friendly_name: 'Desk Lamp', area: 'Gaming room' },
  { entity_id: 'light.study', friendly_name: 'Study Bulb 1', area: 'Study' },
  { entity_id: 'light.unknown', friendly_name: 'Study Lamp', area: 'Study' },
  { entity_id: 'lock.front', friendly_name: 'Front', area: 'Gaming room' },
];
const groups = [
  { label: 'Gaming room', entityIds: ['light.bulb_a', 'light.bar_b', 'light.bar_b', 'switch.socket', 'light.unknown'] },
];
const resolver = createHaLightScopeResolver({ individuals, inventory, groups });

test('room requests use HA membership, not bulb names', () => {
  for (const phrase of ['all the game room lights', 'all lights in the gaming room', 'gaming room lights']) {
    assert.equal(resolver.resolve(phrase).kind, 'room', phrase);
    assert.deepEqual(resolver.resolve(phrase).entityIds, ['light.bar_b', 'light.bulb_a', 'light.desk'], phrase);
  }
  assert.deepEqual(resolver.resolve('all study lights').entityIds, ['light.study']);
});
test('named lights, numbered speech, and room-qualified bulbs resolve exactly', () => {
  assert.deepEqual(resolver.resolve('the screen lamp two').entityIds, ['light.bar_b']);
  assert.deepEqual(resolver.resolve('bulb one in the game room').entityIds, ['light.bulb_a']);
  assert.equal(resolver.resolve('bulb one'), null);
  assert.equal(resolver.resolve('the nonexistent light'), null);
  assert.equal(resolver.resolve('all garage lights'), null);
});
test('only explicit whole-home light commands select all existing approved IDs', () => {
  for (const phrase of ['all lights', 'all the lights', 'all the lights in my home', 'every light in the house']) {
    const out = resolver.resolve(phrase);
    assert.equal(out.kind, 'home');
    assert.deepEqual(out.entityIds, ['light.bar_b', 'light.bulb_a', 'light.desk', 'light.study']);
  }
  for (const phrase of ['everything', 'all devices', 'all lights except Study', 'all lights and the lock']) {
    assert.equal(resolver.resolve(phrase), null, phrase);
  }
  const tooMany = Array.from({ length: MAX_HOME_LIGHT_SCOPE + 1 }, (_, i) => ({
    label: 'Light ' + i, entityId: 'light.item_' + i,
  }));
  assert.equal(createHaLightScopeResolver({ individuals: tooMany }).resolve('all lights'), null);
});
test('duplicate labels never guess, and overlapping unrelated rooms never broaden scope', () => {
  const candidate = createHaLightScopeResolver({
    individuals: [...individuals, { label: 'Desk Lamp', entityId: 'light.second_desk' }],
    groups,
  });
  assert.equal(candidate.resolve('desk lamp'), null);
  assert.deepEqual(candidate.resolve('all gaming room lights').entityIds, ['light.bar_b', 'light.bulb_a']);
});
