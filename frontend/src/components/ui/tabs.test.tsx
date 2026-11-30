import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter, useNavigate, useSearchParams } from 'react-router';
import { Tabs, TabsList, TabsTrigger } from './tabs';

// In a browser the URL-driven value re-renders only after the click's
// mousedown and focus have both run; the deferred navigate reproduces that.
function UrlTabs() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  return (
    <Tabs
      value={params.get('tab') ?? 'one'}
      onValueChange={(tab) => setTimeout(() => navigate(`?tab=${tab}`))}
    >
      <TabsList>
        <TabsTrigger value="one">One</TabsTrigger>
        <TabsTrigger value="two">Two</TabsTrigger>
      </TabsList>
    </Tabs>
  );
}

describe('Tabs', () => {
  it('pushes one history entry per mouse click on a URL-driven tab', async () => {
    const user = userEvent.setup();
    render(
      <BrowserRouter>
        <UrlTabs />
      </BrowserRouter>,
    );
    const before = window.history.length;
    await user.click(screen.getByRole('tab', { name: 'Two' }));
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: 'Two' })).toHaveAttribute('aria-selected', 'true'),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(window.history.length).toBe(before + 1);

    await user.click(screen.getByRole('tab', { name: 'One' }));
    await waitFor(() => expect(window.location.search).toBe('?tab=one'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(window.history.length).toBe(before + 2);
  });
});
