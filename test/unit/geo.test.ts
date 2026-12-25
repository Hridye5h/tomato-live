import { expect, test } from 'vitest';
import { pointSchema, randomPointNear } from '../../src/shared/geo.js';

test.each([
  ['Bengaluru', { lat: 12.9716, lng: 77.5946 }],
  ['far north', { lat: 60, lng: 25 }],
])('random points stay within the radius (%s)', (_name, center) => {
  for (let i = 0; i < 1000; i++) {
    const p = randomPointNear(center, 1000);
    const dy = (p.lat - center.lat) * 111_320;
    const dx = (p.lng - center.lng) * 111_320 * Math.cos((center.lat * Math.PI) / 180);
    expect(Math.hypot(dx, dy)).toBeLessThanOrEqual(1000.001);
  }
});

test.each([{ lat: 90, lng: 0 }, { lat: -90, lng: 0 }, { lat: 0, lng: 180 }, { lat: 0, lng: -180 }])(
  'points stay valid at the edge of the map: %o',
  (center) => {
    for (let i = 0; i < 200; i++) pointSchema.parse(randomPointNear(center, 1000));
  },
);
