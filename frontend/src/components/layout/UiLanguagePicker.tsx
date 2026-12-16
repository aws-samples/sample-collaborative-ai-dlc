import { isUiLanguage, useUiLanguage } from '@/lib/uiLanguage';

export function UiLanguagePicker() {
  const { language, setLanguage, t } = useUiLanguage();
  return (
    <select
      aria-label={t('Display language')}
      value={language}
      onChange={(event) => {
        const value = event.currentTarget.value;
        if (isUiLanguage(value)) setLanguage(value);
      }}
      className="h-7 max-w-24 rounded-md border bg-background px-1 text-xs"
    >
      <option value="en" lang="en">
        English
      </option>
      <option value="ja" lang="ja">
        日本語
      </option>
    </select>
  );
}
