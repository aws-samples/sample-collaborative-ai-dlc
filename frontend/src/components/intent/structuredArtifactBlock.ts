export type StructuredValue = string | string[] | Record<string, string>;
export type StructuredItem = Record<string, StructuredValue>;

const KV_RE = /^([A-Za-z_][\w-]*):(?:\s+(.*))?$/;

function unquote(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2) {
    const first = value[0];
    const lastChar = value[value.length - 1];
    if ((first === "'" && lastChar === "'") || (first === '"' && lastChar === '"')) {
      return value.slice(1, -1).replace(first === "'" ? /''/g : /\\"/g, first);
    }
  }
  return value;
}

function parseScalar(raw: string): StructuredValue | null {
  const value = raw.trim();
  if (value === '') return '';
  if (value.startsWith('[') && value.endsWith(']')) {
    return value
      .slice(1, -1)
      .split(',')
      .map((part) => unquote(part))
      .filter(Boolean)
      .join(', ');
  }
  if (value === '|' || value === '>' || value.startsWith('{')) return null;
  return unquote(value);
}

interface ItemState {
  item: StructuredItem;
  fieldIndent: number;
  pendingField: string | null;
}

function setField(state: ItemState, key: string, raw: string): boolean {
  const value = parseScalar(raw);
  if (value === null) return false;
  state.item[key] = value;
  state.pendingField = value === '' ? key : null;
  return true;
}

function startItem(text: string, indent: number): ItemState | null {
  const state: ItemState = { item: {}, fieldIndent: -1, pendingField: null };
  const rest = text.slice(1).trim();
  if (!rest) return state;
  const kv = KV_RE.exec(rest);
  if (!kv || !setField(state, kv[1], kv[2] ?? '')) return null;
  state.fieldIndent = indent + 2;
  return state;
}

function appendListEntry(state: ItemState, text: string, indent: number): boolean {
  const { item, pendingField, fieldIndent } = state;
  if (!pendingField || indent <= fieldIndent) return false;
  const current = item[pendingField];
  const value = unquote(text.slice(1).trim());
  if (Array.isArray(current)) current.push(value);
  else if (current === '') item[pendingField] = [value];
  else return false;
  return true;
}

function setNestedField(state: ItemState, key: string, raw: string): boolean {
  const { item, pendingField } = state;
  if (!pendingField) return false;
  const current = item[pendingField];
  if (Array.isArray(current)) return false;
  if (typeof current !== 'object' && current !== '') return false;
  const value = parseScalar(raw);
  if (typeof value !== 'string') return false;
  const nested = current === '' ? {} : current;
  nested[key] = value;
  item[pendingField] = nested;
  return true;
}

function appendItemField(
  state: ItemState,
  text: string,
  indent: number,
  itemIndent: number,
): boolean {
  const kv = KV_RE.exec(text);
  if (!kv) return false;
  if (state.fieldIndent === -1 && indent > itemIndent) state.fieldIndent = indent;
  if (indent === state.fieldIndent) return setField(state, kv[1], kv[2] ?? '');
  if (indent > state.fieldIndent) return setNestedField(state, kv[1], kv[2] ?? '');
  return false;
}

/**
 * Parses the subset of YAML the structure contracts emit: one top-level key
 * holding a list of flat mappings (scalars, inline lists, nested string lists
 * or one-level mappings). Anything else returns null so the raw block stays.
 */
export function parseStructuredBlock(
  source: string,
): { key: string; items: StructuredItem[] } | null {
  const [first = '', ...lines] = source
    .replace(/\r/g, '')
    .split('\n')
    .filter((line) => line.trim() !== '' && !line.trim().startsWith('#'));
  const head = KV_RE.exec(first.trim());
  if (!head || head[2] !== undefined || first.search(/\S/) !== 0) return null;
  const items: StructuredItem[] = [];
  let state: ItemState | null = null;
  let itemIndent = -1;

  for (const line of lines) {
    const indent = line.search(/\S/);
    const text = line.trim();
    const isListEntry = text === '-' || text.startsWith('- ');
    if (isListEntry && (itemIndent === -1 || indent === itemIndent)) {
      itemIndent = indent;
      state = startItem(text, indent);
      if (!state) return null;
      items.push(state.item);
      continue;
    }
    if (!state) return null;
    const valid = isListEntry
      ? appendListEntry(state, text, indent)
      : appendItemField(state, text, indent, itemIndent);
    if (!valid) return null;
  }
  return items.length > 0 ? { key: head[1], items } : null;
}
