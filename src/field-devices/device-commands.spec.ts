import {
  childPicker,
  parseDeviceCommand,
  parseDeviceListReply,
  parseDeviceText,
  type PickerChild,
} from './device-commands';

const child = (name: string, age: number | null, homePhone: string | null) => ({
  kind: 'child',
  name,
  age,
  homePhone,
});

describe('parseDeviceText', () => {
  it.each([
    ['Swap', { kind: 'swap', page: 0 }],
    [' swap ', { kind: 'swap', page: 0 }],
    ['New Child', { kind: 'guest' }],
    ['new  child', { kind: 'guest' }],
    ['Child Insha 6', child('Insha', 6, null)],
    ['child insha khan 6', child('insha khan', 6, null)],
    ['CHILD इंशा ६', child('इंशा', 6, null)],
    ['Child Insha', child('Insha', null, null)],
    ['Child Insha 6 9876543210', child('Insha', 6, '919876543210')],
    ['Child Insha 6 +91 98765 43210', child('Insha', 6, '919876543210')],
    ['Child Insha 6 09876543210', child('Insha', 6, '919876543210')],
    ['Child Insha 98765 43210', child('Insha', null, '919876543210')],
    ["Child D'Souza Mary-Ann 8", child("D'Souza Mary-Ann", 8, null)],
  ])('%j', (body, expected) => {
    expect(parseDeviceText(body)).toEqual(expected);
  });

  it.each([
    'child',
    'Child 6',
    'Child Insha 2',
    'Child Insha 45',
    'Child Insha 6 12345',
    'Child Insha 6 1234567890',
    'Child Insha 6 Ravi 7',
    `Child ${'x'.repeat(41)} 6`,
  ])('explains itself for %j', (body) => {
    expect(parseDeviceText(body)).toEqual({ kind: 'child-help' });
  });

  it.each(['', 'hello', 'children', 'swap now', 'level5', 'timer10'])(
    'leaves %j alone',
    (body) => {
      expect(parseDeviceText(body)).toBeNull();
    },
  );
});

describe('list replies', () => {
  const id = '11111111-1111-4111-8111-111111111111';

  it('reads back only the ids we send', () => {
    expect(parseDeviceListReply(`device-child:pick:${id}`)).toEqual({
      kind: 'pick',
      childId: id,
    });
    expect(parseDeviceListReply('device-child:page:2')).toEqual({
      kind: 'swap',
      page: 2,
    });
    for (const bad of [
      '',
      id,
      "device-child:pick:' OR 1",
      'device-child:page:x',
    ])
      expect(parseDeviceListReply(bad)).toBeNull();
  });

  it('ignores voice notes and comprehension answers', () => {
    expect(parseDeviceCommand({ type: 'audio' })).toBeNull();
    expect(
      parseDeviceCommand({ type: 'interactive', interactive: {} }),
    ).toBeNull();
  });
});

describe('childPicker', () => {
  const kids = (n: number): PickerChild[] =>
    Array.from({ length: n }, (_, i) => ({
      id: `id${i}`,
      name: `Child ${i}`,
      age: i === 0 ? null : 6,
    }));

  it('fits 10 on one list', () => {
    const { rows } = childPicker(kids(10));
    expect(rows).toHaveLength(10);
    expect(rows[0]).not.toHaveProperty('description');
    expect(rows[9].id).toBe('device-child:pick:id9');
  });

  it('pages beyond 10 without losing anyone, and comes back round', () => {
    const seen = new Set<string>();
    let page = 0;
    for (let i = 0; i < 3; i++) {
      const { rows } = childPicker(kids(23), page);
      expect(rows.length).toBeLessThanOrEqual(10);
      rows.slice(0, -1).forEach((r) => seen.add(r.id));
      page = Number(rows[rows.length - 1].id.split(':')[2]);
    }
    expect(seen.size).toBe(23);
    expect(page).toBe(0);
  });

  it('keeps within WhatsApp’s 24-character titles', () => {
    const { rows, button } = childPicker([
      { id: 'a', name: 'मोहम्मद अब्दुल रहमान अंसारी साहब', age: 6 },
    ]);
    expect(rows[0].title.length).toBeLessThanOrEqual(24);
    expect(button.length).toBeLessThanOrEqual(20);
  });
});
