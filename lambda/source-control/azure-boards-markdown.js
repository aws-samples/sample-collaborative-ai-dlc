import { createDocument } from '@mixmark-io/domino';
import TurndownService from 'turndown';

const converter = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
});

converter.remove(['script', 'style', 'template', 'iframe', 'object', 'embed', 'svg', 'math']);
converter.addRule('safeLink', {
  filter: 'a',
  replacement: (text, node) => {
    if (!text) return '';
    try {
      const url = new URL(node.getAttribute('href'));
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return text;
      return `[${text}](<${url.href}>)`;
    } catch {
      return text;
    }
  },
});
converter.addRule('imageAlt', {
  filter: 'img',
  replacement: (_, node) => converter.escape(node.getAttribute('alt') || ''),
});

export function azureHtmlToMarkdown(html, imageFilename) {
  if (typeof html !== 'string' || !html.trim()) return '';
  if (!imageFilename) return converter.turndown(html).trim();

  const { body } = createDocument(html);
  for (const image of body.querySelectorAll('img[src]')) {
    const filename = imageFilename(image.getAttribute('src'));
    if (filename) image.setAttribute('alt', filename.replace(/\s+/g, ' ').trim());
  }
  return converter.turndown(body).trim();
}
