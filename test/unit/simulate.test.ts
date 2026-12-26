import { expect, test } from 'vitest';
import { Ledger } from '../../scripts/simulate/ledger.js';
import { readEvents } from '../../scripts/simulate/run.js';

const ledger = (capacity = 2) => new Ledger(new Map([['r1', capacity], ['r2', capacity]]));
const NONE: ReadonlySet<string> = new Set();

test('a normal delivery breaks nothing', () => {
  const l = ledger();
  l.offered('r1', ['a', 'b'], NONE);
  l.accepted('a', 'r1');
  l.accepted('a', 'r1'); // tapped twice
  l.accepted('b', 'r1');
  l.delivering('a', 'r1');
  l.accepted('c', 'r1');
  l.sameKey(['a', 'a']);
  l.tracked('a', ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED']);
  l.finished('a', 'DELIVERED', 'r1');
  expect(l.violations).toEqual([]);
  expect(l.assignedCount).toBe(3);
});

test.each<[string, (l: Ledger) => void]>([
  ['Double assignment', (l) => { l.accepted('a', 'r1'); l.accepted('a', 'r2'); }],
  ['Over capacity', (l) => { for (const id of ['a', 'b', 'c']) l.accepted(id, 'r1'); }],
  ['Over capacity', (l) => l.offered('r1', ['a', 'b', 'c'], NONE)],
  ['Over capacity', (l) => { l.accepted('a', 'r1'); l.accepted('b', 'r1'); l.offered('r1', ['c'], l.holding('r1')); }],
  ['Late accept', (l) => l.lateAccept('a', 'r1')],
  ['Duplicate order', (l) => l.sameKey(['a', 'b'])],
  ['Tracking went backwards', (l) => l.tracked('a', ['READY', 'ACCEPTED'])],
  ['Not delivered', (l) => l.finished('a', 'READY', null)],
  ['Wrong rider', (l) => { l.accepted('a', 'r1'); l.finished('a', 'DELIVERED', 'r2'); }],
])('reports: %s (case %#)', (kind, act) => {
  const l = ledger();
  act(l);
  expect(l.violations).toEqual([expect.stringMatching(`^${kind}: `)]);
});

test('an order that changed hands while offers were being read is not counted', () => {
  const l = ledger();
  l.accepted('a', 'r1');
  l.accepted('b', 'r1');
  const before = l.holding('r1');
  l.delivering('a', 'r1'); // its slot may already be free when the server answers
  l.offered('r1', ['c'], before);
  l.offered('r2', ['x', 'y'], NONE);
  expect(l.violations).toEqual([]);
});

test('events are read whole, however the network cuts them up', async () => {
  const bytes = new TextEncoder().encode(
    'event: snapshot\ndata: {"status":"PLACED","note":"₹"}\n\nevent: status\ndata: {"status":"ACCEPTED"}\n\n',
  );
  const stream = (size: number) => ReadableStream.from((function* () {
    for (let i = 0; i < bytes.length; i += size) yield bytes.slice(i, i + size);
  })());
  for (const size of [1, 7, bytes.length]) {
    const events = [];
    for await (const event of readEvents(stream(size))) events.push(`${event.type} ${event.status}`);
    expect(events).toEqual(['snapshot PLACED', 'status ACCEPTED']);
  }
});
