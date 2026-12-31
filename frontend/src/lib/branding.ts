// Optional deployment branding, set at build time through VITE_BRAND_*
// variables (see docs/getting-started/setup.md#branding). Unset, the app
// looks exactly as it does without it.

export interface Branding {
  /** Alt text for the logo and wordmark. */
  name: string;
  /** The app's mark: the header icon when there is no wordmark, the Spaces
   * page header and, unless `favicon` is set, the browser tab icon. */
  logo: string;
  /** The mark for the dark theme. Only the built-in logo has one: a
   * deployment's own `logo` is shown in both themes. */
  logoDark?: string;
  /** Header and sign-in wordmark (light theme). Replaces the icon when set. */
  wordmark?: string;
  /** Wordmark for the dark theme. Falls back to `wordmark`. */
  wordmarkDark?: string;
  /** Extra stylesheet loaded after the app's own CSS. */
  stylesheet?: string;
  /** Browser tab icon. Defaults to a custom `logo`. */
  favicon?: string;
  /** Document title. */
  title?: string;
  /** Web app manifest: the name and icons of the installed app. */
  manifest?: string;
  /** Home-screen icon on iOS: a square PNG of 180 px or more. iOS puts a
   * transparent one on a tile of its own, light or dark. */
  appIcon?: string;
}

const setting = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

/** Read at call time so tests can stub the environment. */
export const getBranding = (): Branding => {
  const env = import.meta.env;
  const logo = setting(env.VITE_BRAND_LOGO);
  const name = setting(env.VITE_BRAND_NAME);
  // The built-in manifest and home-screen icon carry the default name and
  // mark. A deployment with its own name or logo brings its own, or installs
  // without them rather than under the default identity.
  const ownIdentity = Boolean(logo ?? name);
  return {
    name: name ?? 'AI-DLC',
    logo: logo ?? '/logo.svg',
    logoDark: logo ? undefined : '/logo-dark.svg',
    wordmark: setting(env.VITE_BRAND_WORDMARK),
    wordmarkDark: setting(env.VITE_BRAND_WORDMARK_DARK),
    stylesheet: setting(env.VITE_BRAND_STYLESHEET),
    favicon: setting(env.VITE_BRAND_FAVICON) ?? logo,
    title: setting(env.VITE_BRAND_TITLE),
    manifest:
      setting(env.VITE_BRAND_MANIFEST) ?? (ownIdentity ? undefined : '/manifest.webmanifest'),
    appIcon:
      setting(env.VITE_BRAND_APP_ICON) ?? (ownIdentity ? undefined : '/apple-touch-icon.png'),
  };
};

/** Point a `<link>` of index.html at `href`, or drop it when there is none. */
const setLink = (doc: Document, rel: string, href: string | undefined) => {
  const link = doc.querySelector<HTMLLinkElement>(`link[rel="${rel}"]`);
  if (!link) return;
  if (!href) link.remove();
  else if (link.getAttribute('href') !== href) link.href = href;
};

/**
 * Apply the document-level branding before the first render: title, favicon,
 * the installed app's manifest and icon, and the brand stylesheet. The
 * stylesheet is appended after the app's CSS so its rules win at equal
 * specificity. Resolves once it loads, fails or `timeoutMs` passes, so a
 * missing file never blocks the app.
 */
export const applyBranding = (
  branding: Branding = getBranding(),
  doc: Document = document,
  timeoutMs = 3000,
): Promise<void> => {
  if (branding.title) doc.title = branding.title;
  if (branding.favicon) {
    const icon = doc.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (icon) {
      icon.href = branding.favicon;
      icon.removeAttribute('type');
    }
  }
  setLink(doc, 'manifest', branding.manifest);
  setLink(doc, 'apple-touch-icon', branding.appIcon);
  if (!branding.stylesheet) return Promise.resolve();

  const link = doc.createElement('link');
  link.rel = 'stylesheet';
  link.href = branding.stylesheet;
  link.dataset.brand = 'true';
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    link.addEventListener('load', done, { once: true });
    link.addEventListener('error', done, { once: true });
    doc.head.appendChild(link);
  });
};
