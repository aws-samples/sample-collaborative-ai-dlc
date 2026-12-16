import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@/test/query';
import { BrandLogo, BrandMark } from './BrandMark';

describe('BrandLogo', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('renders the built-in logo for the light and the dark theme', () => {
    render(<BrandLogo className="h-6 w-6" />);
    const [light, dark] = screen.getAllByRole('img', { name: 'AI-DLC' });
    expect(light).toHaveAttribute('src', '/logo.svg');
    expect(light).toHaveClass('h-6', 'w-6', 'dark:hidden');
    expect(dark).toHaveAttribute('src', '/logo-dark.svg');
    expect(dark).toHaveClass('h-6', 'w-6', 'hidden', 'dark:block');
  });

  it("renders a deployment's logo once, for both themes", () => {
    vi.stubEnv('VITE_BRAND_LOGO', '/branding/logo.svg');
    vi.stubEnv('VITE_BRAND_NAME', 'Example Corp');
    render(<BrandLogo className="h-6 w-6" />);
    const logo = screen.getByRole('img', { name: 'Example Corp' });
    expect(logo).toHaveAttribute('src', '/branding/logo.svg');
    expect(logo).not.toHaveClass('dark:hidden');
  });

  it('drops the alt text when the brand name is already visible as text (decorative)', () => {
    render(<BrandLogo className="h-6 w-6" decorative />);
    expect(screen.queryByRole('img', { name: 'AI-DLC' })).not.toBeInTheDocument();
    const images = document.querySelectorAll('img');
    expect(images).toHaveLength(2);
    images.forEach((img) => expect(img).toHaveAttribute('alt', ''));
  });
});

describe('BrandMark', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('renders the fallback without a wordmark', () => {
    render(<BrandMark wordmarkClassName="h-5" fallback={<span>default logo</span>} />);
    expect(screen.getByText('default logo')).toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });

  it('renders the light and dark wordmarks', () => {
    vi.stubEnv('VITE_BRAND_NAME', 'Example Corp');
    vi.stubEnv('VITE_BRAND_WORDMARK', '/branding/wordmark.svg');
    vi.stubEnv('VITE_BRAND_WORDMARK_DARK', '/branding/wordmark-dark.svg');
    render(<BrandMark wordmarkClassName="h-5" fallback={<span>default logo</span>} />);
    const [light, dark] = screen.getAllByRole('img', { name: 'Example Corp' });
    expect(light).toHaveAttribute('src', '/branding/wordmark.svg');
    expect(light).toHaveClass('h-5', 'dark:hidden');
    expect(dark).toHaveAttribute('src', '/branding/wordmark-dark.svg');
    expect(dark).toHaveClass('hidden', 'dark:block');
    expect(screen.queryByText('default logo')).not.toBeInTheDocument();
  });

  it('drops the alt text when the brand name is already visible as text (decorative)', () => {
    vi.stubEnv('VITE_BRAND_NAME', 'Example Corp');
    vi.stubEnv('VITE_BRAND_WORDMARK', '/branding/wordmark.svg');
    render(<BrandMark wordmarkClassName="h-5" fallback={null} decorative />);
    expect(screen.queryByRole('img', { name: 'Example Corp' })).not.toBeInTheDocument();
    const images = document.querySelectorAll('img');
    expect(images).toHaveLength(2);
    images.forEach((img) => expect(img).toHaveAttribute('alt', ''));
  });

  it('uses the light wordmark in dark mode when there is no dark one', () => {
    vi.stubEnv('VITE_BRAND_WORDMARK', '/branding/wordmark.svg');
    render(<BrandMark wordmarkClassName="h-5" fallback={null} />);
    const images = screen.getAllByRole('img');
    expect(images.map((i) => i.getAttribute('src'))).toEqual([
      '/branding/wordmark.svg',
      '/branding/wordmark.svg',
    ]);
  });
});
