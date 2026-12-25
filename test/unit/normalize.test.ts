import { expect, test } from 'vitest';
import { normalizeOrderBody } from '../../src/modules/orders/normalize.js';
import { createOrderSchema } from '../../src/modules/orders/schemas.js';

const restaurant = '3f0e9f4e-6d0c-4c8b-9a55-0d8a4b8f7f10';
const parse = (body: unknown) => createOrderSchema.safeParse(normalizeOrderBody(body));
const canonical = {
  restaurant_id: restaurant,
  items: [{ name: 'Dosa', quantity: 2, price: 80 }],
  drop: { lat: 12.9, lng: 77.5 },
};

test.each([
  ['our own spelling', canonical],
  ['camelCase and qty', { restaurantId: restaurant, items: [{ name: 'Dosa', qty: 2, unitPrice: 80 }], deliveryLocation: { latitude: 12.9, longitude: 77.5 } }],
  ['flat coordinates', { restaurant_id: restaurant, items: canonical.items, drop_lat: 12.9, drop_lng: 77.5 }],
  ['top-level coordinates', { restaurant_id: restaurant, items: canonical.items, lat: 12.9, lng: 77.5 }],
])('%s means the same order', (_name, body) => {
  expect(parse(body).data).toEqual(canonical);
});

test('optional details get defaults', () => {
  const result = parse({ restaurant_id: restaurant, items: [{ menu_item_id: 7 }], delivery_address: '12 MG Road' });
  expect(result.data).toEqual({ restaurant_id: restaurant, items: [{ name: '7', quantity: 1, price: 100 }] });
});

test.each([
  ['nothing', undefined],
  ['a list', []],
  ['no restaurant', { items: canonical.items }],
  ['no items', { restaurant_id: restaurant }],
  ['empty items', { ...canonical, items: [] }],
  ['negative quantity', { ...canonical, items: [{ name: 'A', quantity: -1, price: 1 }] }],
  ['negative price', { ...canonical, items: [{ name: 'A', quantity: 1, price: -1 }] }],
  ['price as text', { ...canonical, items: [{ name: 'A', quantity: 1, price: '80' }] }],
  ['impossible drop', { ...canonical, drop: { lat: 999, lng: 0 } }],
  ['half a drop point', { ...canonical, drop: { lat: 12 } }],
])('still refused: %s', (_name, body) => {
  expect(parse(body).success).toBe(false);
});
