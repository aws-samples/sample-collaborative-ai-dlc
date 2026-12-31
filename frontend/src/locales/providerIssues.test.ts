import { describe, expect, it } from 'vitest';
import { createUiI18n } from '@/lib/i18n';
import en from '@/locales/en.json';
import ja from '@/locales/ja.json';

describe('wizard.providerIssues translation', () => {
  it('keeps the English heading and translates the Japanese heading', () => {
    expect(en.wizard.providerIssues).toBe('{{provider}} Issues');
    expect(ja.wizard.providerIssues).not.toBe(en.wizard.providerIssues);
    expect(ja.wizard.providerIssues).toContain('{{provider}}');
    expect(ja.wizard.providerIssues).not.toMatch(/Issues/);
    expect(ja.wizard.providerIssues).toMatch(/[\u3040-\u30ff\u4e00-\u9faf]/);
  });

  it('embeds the provider name in both languages', async () => {
    const english = createUiI18n('en');
    const japanese = createUiI18n('ja');
    expect(english.t('wizard.providerIssues', { provider: 'GitHub' })).toBe('GitHub Issues');
    const jaText = japanese.t('wizard.providerIssues', { provider: 'GitHub' });
    expect(jaText).toContain('GitHub');
    expect(jaText).not.toContain('Issues');
    expect(jaText).not.toBe('GitHub Issues');
  });
});
