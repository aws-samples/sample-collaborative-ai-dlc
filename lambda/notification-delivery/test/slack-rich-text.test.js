import { describe, expect, it } from 'vitest';
import { slackRichText } from '../slack-rich-text.js';

const text = (value, style) => ({ type: 'text', text: value, ...(style ? { style } : {}) });
const section = (...elements) => ({ type: 'rich_text_section', elements });

describe('Markdown as Slack rich text', () => {
  it('shows headings, emphasis and code without their Markdown characters', () => {
    expect(
      slackRichText("## Survey load\n\n**I'd set a number**, not *a* `percentage` ~~at all~~."),
    ).toEqual({
      type: 'rich_text',
      elements: [
        section(
          text('Survey load', { bold: true }),
          text('\n\n'),
          text("I'd set a number", { bold: true }),
          text(', not '),
          text('a', { italic: true }),
          text(' '),
          text('percentage', { code: true }),
          text(' '),
          text('at all', { strike: true }),
          text('.'),
        ),
      ],
    });
  });

  it('keeps the numbering of a list around the options below each item', () => {
    const { elements } = slackRichText(
      '1. Which region?\n  - Ireland\n  - Frankfurt\n2. Which day?',
    );
    expect(elements).toEqual([
      {
        type: 'rich_text_list',
        style: 'ordered',
        indent: 0,
        elements: [section(text('Which region?'))],
      },
      {
        type: 'rich_text_list',
        style: 'bullet',
        indent: 1,
        elements: [section(text('Ireland')), section(text('Frankfurt'))],
      },
      {
        type: 'rich_text_list',
        style: 'ordered',
        indent: 0,
        offset: 1,
        elements: [section(text('Which day?'))],
      },
    ]);
  });

  it('keeps code and tables as they were written', () => {
    const { elements } = slackRichText('```js\nconst a_b = 2 * 3;\n```\n| a | b |\n|---|---|');
    expect(elements).toEqual([
      { type: 'rich_text_preformatted', elements: [text('const a_b = 2 * 3;')] },
      { type: 'rich_text_preformatted', elements: [text('| a | b |\n|---|---|')] },
    ]);
  });

  it('cannot mention anyone or hide the address of a link', () => {
    const block = slackRichText('<!channel> <@U123> [Sign in](https://other.test/login)');
    expect(block.elements).toEqual([
      section(text('<!channel> <@U123> '), text('Sign in (https://other.test/login)')),
    ]);
  });

  it('leaves names with underscores and products alone', () => {
    expect(slackRichText('snake_case_name is 2 * 3 * 4').elements).toEqual([
      section(text('snake_case_name is 2 * 3 * 4')),
    ]);
  });

  it.each(['', '   \n\n', '---', '```\n```', '#  #'])('gives no empty block for %j', (markdown) => {
    expect(slackRichText(markdown)).toBeUndefined();
  });
});
