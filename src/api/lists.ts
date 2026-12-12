import { listToCsv, parseCsv, parseShareId, type CsvRow } from '../csv.js';
import type { LighterPackHttpClient } from '../http-client.js';
import {
  addCategory,
  addItemToCategory,
  copyList,
  createList,
  deleteList,
  getList,
  renameList,
  setListDescription,
  setListExternalId,
  setListOptionalFields,
} from '../mutations.js';
import type { SyncEngine } from '../sync-engine.js';
import type { Library, List, ListOptionalFields } from '../types.js';
import { formatListDetail, formatListSummary, type ListDetailView, type ListSummaryView } from '../views.js';
import { weightToMg } from '../weight.js';

export interface CreateListInput {
  name?: string;
  description?: string;
  optionalFields?: Partial<ListOptionalFields>;
}

export interface ImportCsvOptions {
  /** Name for the new list. @default 'Imported list' */
  name?: string;
  description?: string;
}

export class ListsApi {
  constructor(
    private readonly engine: SyncEngine,
    private readonly http: Pick<LighterPackHttpClient, 'baseUrl' | 'fetchSharedListCsv'>,
  ) {}

  /** Creates a new, empty packing list. */
  create(input: CreateListInput = {}): Promise<ListSummaryView> {
    return this.engine.mutate((lib) => formatListSummary(lib, createList(lib, input)));
  }

  /** Summary of every list in the account (name, category count, totals). */
  list(): Promise<ListSummaryView[]> {
    return this.engine.read((lib) => lib.lists.map((l) => formatListSummary(lib, l)));
  }

  /** Full detail for one list: categories, items, computed totals. */
  get(listId: number): Promise<ListDetailView> {
    return this.engine.read((lib) => formatListDetail(lib, getList(lib, listId)));
  }

  /** Renames a list. */
  rename(listId: number, name: string): Promise<ListSummaryView> {
    return this.engine.mutate((lib) => formatListSummary(lib, renameList(lib, listId, name)));
  }

  /** Sets a list's description. */
  setDescription(listId: number, description: string): Promise<ListSummaryView> {
    return this.engine.mutate((lib) => formatListSummary(lib, setListDescription(lib, listId, description)));
  }

  /** Toggles which optional columns show for a list (images, price, worn, consumable, description, pack weight). Only the given keys change. */
  setOptionalFields(listId: number, fields: Partial<ListOptionalFields>): Promise<ListSummaryView> {
    return this.engine.mutate((lib) => formatListSummary(lib, setListOptionalFields(lib, listId, fields)));
  }

  /** Duplicates a list and its categories. The copy references the SAME item rows as the original (shared items — editing one updates both); use items.fork() to detach a specific item afterwards. */
  copy(listId: number, newName?: string): Promise<ListSummaryView> {
    return this.engine.mutate((lib) => formatListSummary(lib, copyList(lib, listId, newName)));
  }

  /** Deletes a list and its categories. Throws if it's the only remaining list. Items also referenced by other lists are left intact. */
  async delete(listId: number): Promise<void> {
    await this.engine.mutate((lib) => deleteList(lib, listId));
  }

  /**
   * Returns the list's public, read-only share link (`<baseUrl>/r/<code>`), minting
   * one only if the list doesn't have one yet — so links already handed out keep working.
   */
  async generateShareLink(listId: number): Promise<string> {
    const existing = await this.engine.read((lib) => getList(lib, listId).externalId);
    if (existing) return this.shareUrl(existing);
    const slug = await this.engine.mintShareSlug();
    await this.engine.mutate((lib) => setListExternalId(lib, listId, slug));
    return this.shareUrl(slug);
  }

  /** Exports one list as CSV, byte-compatible with lighterpack.com's own "Export to CSV". */
  exportCsv(listId: number): Promise<string> {
    return this.engine.read((lib) => listToCsv(lib, getList(lib, listId)));
  }

  /**
   * Creates a new list from LighterPack-format CSV (the format lighterpack.com
   * exports and imports) in a single save. Categories keep first-seen order.
   */
  async importCsv(csv: string, options: ImportCsvOptions = {}): Promise<ListDetailView> {
    const rows = parseCsv(csv);
    return this.engine.mutate((lib) => formatListDetail(lib, importRows(lib, rows, options)));
  }

  /**
   * Copies a publicly shared list (a `/r/<code>` link or bare code) into your
   * library as a new, independent list. Makes exactly one unauthenticated request
   * for that list's public CSV — meant for lists the user chose, not bulk scraping
   * (which LighterPack's terms forbid).
   */
  async importShared(idOrUrl: string, options: ImportCsvOptions = {}): Promise<ListDetailView> {
    const id = parseShareId(idOrUrl);
    const csv = await this.http.fetchSharedListCsv(id);
    return this.importCsv(csv, { name: options.name ?? `Imported ${id}`, description: options.description });
  }

  private shareUrl(slug: string): string {
    return `${this.http.baseUrl}/r/${slug}`;
  }
}

function importRows(lib: Library, rows: CsvRow[], options: ImportCsvOptions): List {
  const list = createList(lib, {
    name: options.name ?? 'Imported list',
    description: options.description,
    optionalFields: {
      price: rows.some((r) => r.price > 0),
      worn: rows.some((r) => r.worn),
      consumable: rows.some((r) => r.consumable),
    },
  });
  const categoryIds = new Map<string, number>();
  for (const row of rows) {
    let categoryId = categoryIds.get(row.category);
    if (categoryId === undefined) {
      categoryId = addCategory(lib, list.id, { name: row.category }).id;
      categoryIds.set(row.category, categoryId);
    }
    addItemToCategory(lib, categoryId, {
      name: row.name,
      description: row.description,
      weightMg: weightToMg(row.weight, row.unit),
      authorUnit: row.unit,
      price: row.price,
      url: row.url,
      qty: row.qty,
      worn: row.worn,
      consumable: row.consumable,
    });
  }
  return list;
}
