// Markdown of a discussion or a question as a Slack rich text block. The block
// is built from text elements only, so the text of a person can be bold or a
// list, but can never mention anyone, and a link always shows its address.
const INLINE =
  /`([^`\n]+)`|\*\*(\S(?:[^\n]*?\S)?)\*\*|~~(\S(?:[^\n]*?\S)?)~~|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(?<![\w*])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?![\w*])|(?<!\w)_([^\s_](?:[^_\n]*[^\s_])?)_(?!\w)/g;
const FENCE = /^\s*(```|~~~)/;
const TABLE_ROW = /^\s*\|/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*$/;
const RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const LIST_ITEM = /^(\s*)(?:[-*+]|(\d{1,4})[.)])\s+(\S.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const MAX_INDENT = 4;

const textElement = (text, style) => ({
  type: 'text',
  text,
  ...(Object.keys(style).length > 0 ? { style } : {}),
});

const inline = (source, style = {}) => {
  const elements = [];
  const add = (text) => {
    if (text) elements.push(textElement(text, style));
  };
  let end = 0;
  for (const match of source.matchAll(INLINE)) {
    add(source.slice(end, match.index));
    end = match.index + match[0].length;
    const [, code, bold, strike, label, url, star, underscore] = match;
    if (code) elements.push(textElement(code, { ...style, code: true }));
    else if (bold) elements.push(...inline(bold, { ...style, bold: true }));
    else if (strike) elements.push(...inline(strike, { ...style, strike: true }));
    else if (label) add(label === url ? url : `${label} (${url})`);
    else elements.push(...inline(star ?? underscore, { ...style, italic: true }));
  }
  add(source.slice(end));
  return elements;
};

const createBuilder = () => {
  const blocks = [];
  let isAfterBlank = false;
  const last = () => blocks.at(-1);
  // Lines of the same kind share one element, as in a message typed in Slack.
  const addLine = (type, elements) => {
    if (elements.length === 0) return;
    if (last()?.type === type) {
      last().elements.push(textElement(isAfterBlank ? '\n\n' : '\n', {}), ...elements);
    } else {
      blocks.push({ type, elements: [...elements] });
    }
    isAfterBlank = false;
  };
  const addItem = ({ style, indent, number, elements }) => {
    const item = { type: 'rich_text_section', elements };
    const list = last();
    if (list?.type === 'rich_text_list' && list.style === style && list.indent === indent) {
      list.elements.push(item);
    } else {
      const offset = number > 1 ? { offset: number - 1 } : {};
      blocks.push({ type: 'rich_text_list', style, indent, ...offset, elements: [item] });
    }
    isAfterBlank = false;
  };
  const addPreformatted = (lines) => {
    const text = lines.join('\n');
    if (text.trim())
      blocks.push({ type: 'rich_text_preformatted', elements: [textElement(text, {})] });
    isAfterBlank = false;
  };
  // An indented line right below a list item belongs to that item.
  const continueItem = (line) => {
    if (last()?.type !== 'rich_text_list' || isAfterBlank || !/^\s+\S/.test(line)) return false;
    last()
      .elements.at(-1)
      .elements.push(textElement(' ', {}), ...inline(line.trim()));
    return true;
  };
  return {
    blocks,
    addLine,
    addItem,
    addPreformatted,
    continueItem,
    addBlank: () => {
      isAfterBlank = true;
    },
  };
};

// Reads the lines from `start` while `accept` takes them.
const linesWhile = (lines, start, accept) => {
  let end = start;
  while (end < lines.length && accept(lines[end])) end += 1;
  return lines.slice(start, end);
};

const addTextLine = (builder, line) => {
  const heading = HEADING.exec(line);
  const item = LIST_ITEM.exec(line);
  const quote = QUOTE.exec(line);
  if (!line.trim() || RULE.test(line)) builder.addBlank();
  else if (heading) {
    builder.addBlank();
    builder.addLine('rich_text_section', inline(heading[1], { bold: true }));
  } else if (item) {
    const [, spaces, number, text] = item;
    builder.addItem({
      style: number ? 'ordered' : 'bullet',
      indent: Math.min(MAX_INDENT, Math.floor(spaces.replaceAll('\t', '  ').length / 2)),
      number: Number(number ?? 0),
      elements: inline(text),
    });
  } else if (quote) builder.addLine('rich_text_quote', inline(quote[1]));
  else if (!builder.continueItem(line)) builder.addLine('rich_text_section', inline(line.trim()));
};

// The block, or `undefined` for text that shows nothing: Slack refuses a
// message with an empty element.
export const slackRichText = (markdown) => {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const builder = createBuilder();
  for (let at = 0; at < lines.length; at += 1) {
    if (FENCE.test(lines[at])) {
      const code = linesWhile(lines, at + 1, (line) => !FENCE.test(line));
      builder.addPreformatted(code);
      at += code.length + 1;
    } else if (TABLE_ROW.test(lines[at])) {
      const rows = linesWhile(lines, at, (line) => TABLE_ROW.test(line));
      builder.addPreformatted(rows);
      at += rows.length - 1;
    } else addTextLine(builder, lines[at]);
  }
  return builder.blocks.length > 0 ? { type: 'rich_text', elements: builder.blocks } : undefined;
};
