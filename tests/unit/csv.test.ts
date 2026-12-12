import { describe, expect, it } from 'vitest';
import { MAX_CSV_BYTES, parseCsv, parseShareId } from '../../src/csv.js';

describe('parseCsv', () => {
  it('accepts every unit spelling LighterPack accepts and skips the header', () => {
    const rows = parseCsv(
      ['Item Name,Category,desc,qty,weight,unit', 'A,C,,1,1,ounces', 'B,C,,1,1,lbs', 'C,C,,1,1,grams', 'D,C,,1,1,kgs'].join('\r\n'),
    );
    expect(rows.map((r) => r.unit)).toEqual(['oz', 'lb', 'g', 'kg']);
  });

  it('applies LighterPack row rules: <6 columns, non-numeric qty/weight and unknown units are skipped', () => {
    const rows = parseCsv(['Good,C,,2,10,g', 'Short,C,,1,10', 'BadQty,C,,x,10,g', 'BadWeight,C,,1,y,g', 'BadUnit,C,,1,10,stone'].join('\n'));
    expect(rows.map((r) => r.name)).toEqual(['Good']);
    expect(rows[0]).toMatchObject({ qty: 2, weight: 10, price: 0, worn: false, consumable: false, url: '' });
  });

  it('handles quoted fields with commas, quotes and newlines, and a UTF-8 BOM', () => {
    const rows = parseCsv('﻿"Tent, big","Shel""ter","multi\nline",1,1,g,,$12.50,Worn,Consumable');
    expect(rows[0]).toMatchObject({ name: 'Tent, big', category: 'Shel"ter', description: 'multi\nline', price: 12.5, worn: true, consumable: false });
  });

  it('refuses oversized input', () => {
    expect(() => parseCsv('x'.repeat(MAX_CSV_BYTES + 1))).toThrow(/too large/);
  });
});

describe('parseShareId', () => {
  it.each([
    ['abc123', 'abc123'],
    ['https://lighterpack.com/r/abc123', 'abc123'],
    ['https://lighterpack.com/r/abc123?foo=1', 'abc123'],
    ['lighterpack.com/csv/Zz9', 'Zz9'],
    ['https://lighterpack.com/e/abc123', 'abc123'],
  ])('%s → %s', (input, expected) => {
    expect(parseShareId(input)).toBe(expected);
  });

  it('rejects junk', () => {
    expect(() => parseShareId('../etc/passwd')).toThrow();
    expect(() => parseShareId('')).toThrow();
  });
});
