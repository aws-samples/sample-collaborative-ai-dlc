import { useTranslation } from 'react-i18next';
import { isUiLanguage, uiLanguageLabels } from '@/lib/i18n';

export function UiLanguagePicker() {
  const { i18n, t } = useTranslation();
  return (
    <select
      aria-label={t('navigation.displayLanguage')}
      value={i18n.resolvedLanguage ?? 'en'}
      onChange={(event) => {
        const value = event.currentTarget.value;
        if (isUiLanguage(value)) void i18n.changeLanguage(value);
      }}
      className="h-7 max-w-24 rounded-md border bg-background px-1 text-xs"
    >
      {Object.entries(uiLanguageLabels).map(([language, label]) => (
        <option key={language} value={language} lang={language}>
          {label}
        </option>
      ))}
    </select>
  );
}
