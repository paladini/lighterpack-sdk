import { ValidationError } from './errors.js';
import { getCategory, getItem } from './mutations.js';
import type { Library, List } from './types.js';
import { mgToWeight, type WeightUnit } from './weight.js';

/** Header LighterPack writes on `/csv/<id>` exports (server/csv.js). */
export const CSV_HEADER = 'Item Name,Category,desc,qty,weight,unit,url,price,worn,consumable';

const FULL_UNITS: Record<WeightUnit, string> = { oz: 'ounce', lb: 'pound', g: 'gram', kg: 'kilogram' };

/** Every unit spelling LighterPack's CSV importer accepts (client/components/import-csv.vue). */
const UNIT_ALIASES: Record<string, WeightUnit> = {
  ounce: 'oz', ounces: 'oz', oz: 'oz',
  pound: 'lb', pounds: 'lb', lb: 'lb', lbs: 'lb',
  gram: 'g', grams: 'g', g: 'g',
  kilogram: 'kg', kilograms: 'kg', kg: 'kg', kgs: 'kg',
};

/** Largest CSV LighterPack's own importer accepts. */
export const MAX_CSV_BYTES = 1_000_000;

export interface CsvRow {
  name: string;
  category: string;
  description: string;
  qty: number;
  /** In `unit`, as written in the CSV. */
  weight: number;
  unit: WeightUnit;
  url: string;
  price: number;
  worn: boolean;
  consumable: boolean;
}

function escapeField(field: unknown): string {
  const str = field === null || field === undefined ? '' : `${field}`;
  return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

/** Serializes one list exactly like lighterpack.com's "Export to CSV" (same header, columns, escaping and units). */
export function listToCsv(library: Library, list: List): string {
  let out = `${CSV_HEADER}\n`;
  for (const categoryId of list.categoryIds) {
    let category;
    try {
      category = getCategory(library, categoryId);
    } catch {
      continue;
    }
    for (const categoryItem of category.categoryItems) {
      let item;
      try {
        item = getItem(library, categoryItem.itemId);
      } catch {
        continue;
      }
      const row = [
        item.name,
        category.name,
        item.description,
        categoryItem.qty,
        mgToWeight(item.weight, item.authorUnit),
        FULL_UNITS[item.authorUnit],
        item.url,
        item.price,
        categoryItem.worn ? 'Worn' : '',
        categoryItem.consumable ? 'Consumable' : '',
      ];
      out += `${row.map(escapeField).join(',')}\n`;
    }
  }
  return out;
}

/** RFC-4180-ish tokenizer, equivalent to LighterPack's CSVToArray (quoted fields, doubled quotes, CRLF). */
function tokenize(input: string): string[][] {
  const rows: string[][] = [[]];
  const pattern = /(,|\r?\n|\r|^)(?:"([^"]*(?:""[^"]*)*)"|([^",\r\n]*))/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(input))) {
    const delimiter = match[1]!;
    if (delimiter.length && delimiter !== ',') rows.push([]);
    const value = match[2] !== undefined ? match[2].replace(/""/g, '"') : (match[3] ?? '');
    rows[rows.length - 1]!.push(value);
    if (match[0].length === 0) pattern.lastIndex += 1;
  }
  return rows;
}

function parseNumber(value: string | undefined): number {
  const n = parseFloat((value ?? '').replace(/[^0-9.eE+-]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

/**
 * Parses a LighterPack-format CSV. Applies the same row rules as LighterPack's
 * importer (≥6 columns, numeric qty and weight, known unit; header rows skipped)
 * and additionally reads the url/price/worn/consumable columns its own export
 * writes, so an export → import round-trip keeps them.
 */
export function parseCsv(input: string): CsvRow[] {
  if (input.length > MAX_CSV_BYTES) {
    throw new ValidationError(`CSV is too large (${input.length} bytes; LighterPack's limit is ${MAX_CSV_BYTES}).`);
  }
  const rows: CsvRow[] = [];
  for (const raw of tokenize(input.charCodeAt(0) === 0xfeff ? input.slice(1) : input)) {
    if (raw.length < 6) continue;
    const [name = '', category = '', description = '', qty, weight, unitRaw = '', url = '', price, worn = '', consumable = ''] = raw;
    if (name.trim().toLowerCase() === 'item name') continue;
    if (Number.isNaN(parseInt(qty ?? '', 10)) || Number.isNaN(parseInt(weight ?? '', 10))) continue;
    const unit = UNIT_ALIASES[unitRaw.trim().toLowerCase()];
    if (!unit) continue;
    const isWorn = worn.trim() !== '' && !/^(0|false|no)$/i.test(worn.trim());
    rows.push({
      name,
      category,
      description,
      qty: parseFloat(qty!),
      weight: parseFloat(weight!),
      unit,
      url: url.trim(),
      price: Math.max(0, parseNumber(price)),
      worn: isWorn,
      // worn and consumable are mutually exclusive in LighterPack; worn wins, as in the UI.
      consumable: !isWorn && consumable.trim() !== '' && !/^(0|false|no)$/i.test(consumable.trim()),
    });
  }
  if (rows.length === 0) {
    throw new ValidationError('No importable rows found — expected LighterPack CSV columns: ' + CSV_HEADER);
  }
  return rows;
}

/** Extracts a share id from `https://lighterpack.com/r/abc123`, `/csv/abc123`, `/e/abc123`, or a bare `abc123`. */
export function parseShareId(idOrUrl: string): string {
  const trimmed = idOrUrl.trim();
  const fromUrl = /\/(?:r|csv|e)\/([a-z0-9]+)(?:[/?#]|$)/i.exec(trimmed);
  const id = fromUrl ? fromUrl[1]! : trimmed;
  if (!/^[a-z0-9]{1,32}$/i.test(id)) {
    throw new ValidationError(`"${idOrUrl}" is not a LighterPack share link or list id (expected e.g. https://lighterpack.com/r/abc123).`);
  }
  return id;
}
