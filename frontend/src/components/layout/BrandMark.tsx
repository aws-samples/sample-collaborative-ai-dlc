import { getBranding } from '@/lib/branding';
import { cn } from '@/lib/utils';

interface Props {
  /** Height classes for the wordmark, e.g. "h-5". */
  wordmarkClassName: string;
  /** Rendered when the deployment sets no wordmark. */
  fallback: React.ReactNode;
  /**
   * The brand name is already visible as text next to the mark, so the images
   * carry no alt text (otherwise the name is announced twice).
   */
  decorative?: boolean;
}

/** The app's mark. The built-in one has a variant for the dark theme. */
export function BrandLogo({
  className,
  decorative = false,
}: {
  /** Size classes for the image, e.g. "h-6 w-6". */
  className: string;
  /** See `decorative` of BrandMark. */
  decorative?: boolean;
}) {
  const { name, logo, logoDark } = getBranding();
  const alt = decorative ? '' : name;
  if (!logoDark) return <img src={logo} alt={alt} className={className} />;
  return (
    <>
      <img src={logo} alt={alt} className={cn(className, 'dark:hidden')} />
      <img src={logoDark} alt={alt} className={cn(className, 'hidden dark:block')} />
    </>
  );
}

/** The deployment's wordmark (light and dark), or the fallback. */
export function BrandMark({ wordmarkClassName, fallback, decorative = false }: Props) {
  const { name, wordmark, wordmarkDark } = getBranding();
  if (!wordmark) return <>{fallback}</>;
  const alt = decorative ? '' : name;
  return (
    <>
      <img src={wordmark} alt={alt} className={cn(wordmarkClassName, 'w-auto dark:hidden')} />
      <img
        src={wordmarkDark ?? wordmark}
        alt={alt}
        className={cn(wordmarkClassName, 'hidden w-auto dark:block')}
      />
    </>
  );
}
