import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';

// Mock the agents service
const getSettings = vi.fn();
const getCapabilities = vi.fn();
const updateSettings = vi.fn();

vi.mock('@/services/agents', () => ({
  agentsService: {
    getSettings: (...a: unknown[]) => getSettings(...a),
    getCapabilities: (...a: unknown[]) => getCapabilities(...a),
    updateSettings: (...a: unknown[]) => updateSettings(...a),
  },
}));

vi.mock('@/lib/settingsQueries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/settingsQueries')>();
  return {
    ...actual,
    agentsSettingsQuery: () => ({ ...actual.agentsSettingsQuery(), queryFn: () => getSettings() }),
  };
});

import { DefaultModelsCard } from './DefaultModelsCard';

const defaultSettings = (over: Record<string, unknown> = {}) => ({
  bedrockBearerTokenSet: false,
  kiroApiKeySet: false,
  cliModels: {},
  ...over,
});

const defaultCapabilities = (over: Record<string, unknown> = {}) => ({
  available: ['kiro', 'claude', 'opencode', 'codex'],
  models: {
    kiro: [{ id: 'kiro-model-1', name: 'Kiro Model 1' }],
    claude: [
      { id: 'us.anthropic.claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
      { id: 'us.anthropic.claude-opus-4-6', name: 'Claude Opus 4.6' },
    ],
    opencode: [{ id: 'amazon-bedrock/us.anthropic.claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
    codex: [{ id: 'openai.gpt-5.5', name: 'GPT-5.5' }],
    // The default fixture is a runtime that read the region's catalogue (#674);
    // tests about the fallback override this.
    codexSource: 'catalog',
  },
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
});

// jsdom implements no pointer capture, and Radix Select calls it the moment the
// trigger is pressed: without the shim the dropdown never opens in a test.
function shimPointerCapture() {
  const proto = Element.prototype as unknown as Record<string, () => unknown>;
  proto.hasPointerCapture = () => false;
  proto.releasePointerCapture = () => {};
  proto.setPointerCapture = () => {};
  proto.scrollIntoView = () => {};
}

const tierToggle = () => screen.getByRole('button', { name: 'Per-tier overrides' });

function renderExpandedDefaultModelsCard() {
  const result = render(<DefaultModelsCard />);
  fireEvent.click(screen.getByRole('button', { name: 'Default Models' }));
  return result;
}

describe('DefaultModelsCard', () => {
  it('says "Using CLI defaults" only while no default is set', async () => {
    getSettings.mockResolvedValue(defaultSettings());
    getCapabilities.mockResolvedValue(defaultCapabilities());
    render(<DefaultModelsCard />);
    expect(await screen.findByText('Using CLI defaults')).toHaveAttribute('data-tone', 'neutral');
  });

  it('summarizes saved defaults and exposes the model selectors through one disclosure', async () => {
    getSettings.mockResolvedValue(
      defaultSettings({ cliModels: { claude: 'us.anthropic.claude-sonnet-4-6' } }),
    );
    getCapabilities.mockResolvedValue(defaultCapabilities());

    const user = userEvent.setup();
    render(<DefaultModelsCard />);

    expect(await screen.findByTestId('default-model-select-kiro')).not.toBeVisible();
    expect(screen.queryByText('Using CLI defaults')).toBeNull();

    const summary = screen.getByRole('button', { name: 'Default Models' });
    expect(summary).not.toBeNull();
    await user.click(summary!);
    expect(await screen.findByTestId('default-model-select-claude')).toHaveTextContent(
      'Claude Sonnet 4.6',
    );
  });

  it('renders skeletons while loading settings', () => {
    getSettings.mockReturnValue(new Promise(() => {}));
    getCapabilities.mockReturnValue(new Promise(() => {}));

    renderExpandedDefaultModelsCard();

    const skeletons = document.querySelectorAll('.animate-pulse');
    expect(skeletons.length).toBeGreaterThan(0);
  });

  it('renders Select dropdowns once capabilities load successfully', async () => {
    getSettings.mockResolvedValue(defaultSettings());
    getCapabilities.mockResolvedValue(defaultCapabilities());

    renderExpandedDefaultModelsCard();

    await waitFor(() => {
      expect(screen.getByTestId('default-model-select-kiro')).toBeInTheDocument();
    });
    expect(screen.getByTestId('default-model-select-claude')).toBeInTheDocument();
    expect(screen.getByTestId('default-model-select-opencode')).toBeInTheDocument();
    expect(screen.getByTestId('default-model-select-codex')).toBeInTheDocument();
  });

  it('disables dropdowns while models are loading', async () => {
    getSettings.mockResolvedValue(defaultSettings());
    let resolveCapabilities: (v: unknown) => void;
    getCapabilities.mockReturnValue(
      new Promise((resolve) => {
        resolveCapabilities = resolve;
      }),
    );

    renderExpandedDefaultModelsCard();

    await waitFor(() => {
      expect(screen.getByTestId('default-model-input-kiro')).toBeInTheDocument();
    });
    expect(screen.getByTestId('default-model-input-kiro')).toBeDisabled();
    expect(screen.getByTestId('default-model-input-claude')).toBeDisabled();
    expect(screen.getByTestId('default-model-input-opencode')).toBeDisabled();

    resolveCapabilities!(defaultCapabilities());

    await waitFor(() => {
      expect(screen.getByTestId('default-model-select-kiro')).toBeInTheDocument();
    });
  });

  it('falls back to Input when model list is empty for a CLI', async () => {
    getSettings.mockResolvedValue(defaultSettings());
    getCapabilities.mockResolvedValue(
      defaultCapabilities({
        models: {
          kiro: [],
          claude: [{ id: 'some-model', name: 'Some Model' }],
          opencode: [],
        },
      }),
    );

    renderExpandedDefaultModelsCard();

    await waitFor(() => {
      expect(screen.getByTestId('default-model-input-kiro')).toBeInTheDocument();
    });
    expect(screen.getByTestId('default-model-select-claude')).toBeInTheDocument();
    expect(screen.getByTestId('default-model-input-opencode')).toBeInTheDocument();
  });

  it('falls back to Input fields when getCapabilities fails', async () => {
    getSettings.mockResolvedValue(defaultSettings());
    getCapabilities.mockRejectedValue(new Error('Network error'));

    renderExpandedDefaultModelsCard();

    await waitFor(() => {
      expect(screen.getByTestId('default-model-input-kiro')).toBeInTheDocument();
    });
    expect(screen.getByTestId('default-model-input-claude')).toBeInTheDocument();
    expect(screen.getByTestId('default-model-input-opencode')).toBeInTheDocument();
    expect(screen.getByTestId('default-model-input-kiro')).not.toBeDisabled();
  });

  it('shows one warning with Retry when every model list fails, then recovers the lists', async () => {
    getSettings.mockResolvedValue(defaultSettings());
    getCapabilities.mockRejectedValueOnce(new Error('Network error'));
    getCapabilities.mockResolvedValue(defaultCapabilities());
    const user = userEvent.setup();

    renderExpandedDefaultModelsCard();

    const notice = await screen.findByTestId('model-lists-unavailable');
    expect(notice).toHaveTextContent("Model lists couldn't be loaded");
    expect(screen.getAllByTestId('model-lists-unavailable')).toHaveLength(1);
    expect(screen.queryByText(/Could not read the/)).not.toBeInTheDocument();

    await user.click(within(notice).getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(screen.getByTestId('default-model-select-kiro')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('model-lists-unavailable')).not.toBeInTheDocument();
    expect(getCapabilities).toHaveBeenCalledTimes(2);
  });

  it('shows the sentinel default text in Select trigger when no model is set', async () => {
    getSettings.mockResolvedValue(defaultSettings());
    getCapabilities.mockResolvedValue(defaultCapabilities());

    renderExpandedDefaultModelsCard();

    await waitFor(() => {
      expect(screen.getByTestId('default-model-select-kiro')).toBeInTheDocument();
    });

    const kiroTrigger = screen.getByTestId('default-model-select-kiro');
    expect(kiroTrigger).toHaveTextContent('Default · CLI built-in');
  });

  it('shows the saved model name in Select trigger when a model is already set', async () => {
    getSettings.mockResolvedValue(
      defaultSettings({ cliModels: { claude: 'us.anthropic.claude-sonnet-4-6' } }),
    );
    getCapabilities.mockResolvedValue(defaultCapabilities());

    renderExpandedDefaultModelsCard();

    await waitFor(() => {
      expect(screen.getByTestId('default-model-select-claude')).toBeInTheDocument();
    });

    const claudeTrigger = screen.getByTestId('default-model-select-claude');
    expect(claudeTrigger).toHaveTextContent('Claude Sonnet 4.6');
  });

  it('enables text input for editing when capabilities fail', async () => {
    getSettings.mockResolvedValue(defaultSettings());
    getCapabilities.mockRejectedValue(new Error('Network error'));

    const user = userEvent.setup();
    renderExpandedDefaultModelsCard();

    await waitFor(() => {
      expect(screen.getByTestId('default-model-input-claude')).toBeInTheDocument();
    });

    const claudeInput = screen.getByTestId('default-model-input-claude');
    await user.type(claudeInput, 'us.anthropic.claude-sonnet-4-6');

    expect(claudeInput).toHaveValue('us.anthropic.claude-sonnet-4-6');

    const saveButton = screen.getByRole('button', { name: /Save models/ });
    expect(saveButton).not.toBeDisabled();
  });

  it('renders the override table (three tiers + quorum, no fallback row) once expanded', async () => {
    getSettings.mockResolvedValue(defaultSettings());
    getCapabilities.mockResolvedValue(defaultCapabilities());

    const user = userEvent.setup();
    renderExpandedDefaultModelsCard();

    await waitFor(() => {
      expect(tierToggle()).toBeInTheDocument();
    });
    // Collapsed by default when nothing is configured.
    expect(screen.queryByTestId('admin-tier-model-judgment-claude')).not.toBeInTheDocument();

    await user.click(tierToggle());
    for (const row of ['judgment', 'balanced', 'templated', 'quorum']) {
      expect(screen.getByTestId(`admin-tier-model-${row}-claude`)).toBeInTheDocument();
    }
    // The legacy fallback row is not authored here — the default model is the fallback.
    expect(screen.queryByTestId('admin-tier-model-fallback-claude')).not.toBeInTheDocument();
  });

  it('auto-expands when the saved config already carries overrides, and shows them', async () => {
    getSettings.mockResolvedValue(
      defaultSettings({
        tierModels: { judgment: { claude: 'us.anthropic.claude-opus-4-6' } },
      }),
    );
    getCapabilities.mockResolvedValue(defaultCapabilities());

    renderExpandedDefaultModelsCard();

    await waitFor(() => {
      expect(screen.getByTestId('admin-tier-model-judgment-claude')).toBeInTheDocument();
    });
    expect(screen.getByTestId('admin-tier-model-judgment-claude')).toHaveTextContent(
      'Claude Opus 4.6',
    );
    expect(tierToggle()).toHaveAccessibleDescription('1 set');
  });

  it('unset cells show the inherited default model as their placeholder', async () => {
    getSettings.mockResolvedValue(
      defaultSettings({ cliModels: { claude: 'us.anthropic.claude-sonnet-4-6' } }),
    );
    getCapabilities.mockRejectedValue(new Error('no models')); // input mode

    const user = userEvent.setup();
    renderExpandedDefaultModelsCard();

    await waitFor(() => {
      expect(tierToggle()).toBeInTheDocument();
    });
    await user.click(tierToggle());
    // The inherited model is named like everywhere else (displayModel), with
    // the same "Default · …" wording as the per-CLI pickers.
    expect(screen.getByTestId('admin-tier-model-judgment-claude')).toHaveAttribute(
      'placeholder',
      'Default · Claude Sonnet 4.6',
    );
    // No default configured for kiro → the CLI's own default.
    expect(screen.getByTestId('admin-tier-model-judgment-kiro')).toHaveAttribute(
      'placeholder',
      'Default · CLI built-in',
    );
  });

  it('saves the edited tier config (canonicalized) alongside the flat models', async () => {
    getSettings.mockResolvedValue(defaultSettings());
    getCapabilities.mockRejectedValue(new Error('no models')); // input mode
    updateSettings.mockResolvedValue({});

    const user = userEvent.setup();
    renderExpandedDefaultModelsCard();

    await waitFor(() => {
      expect(tierToggle()).toBeInTheDocument();
    });
    await user.click(tierToggle());
    await user.type(
      screen.getByTestId('admin-tier-model-quorum-claude'),
      'us.anthropic.claude-sonnet-4-6',
    );
    await user.click(screen.getByRole('button', { name: /Save models/ }));

    await waitFor(() => expect(updateSettings).toHaveBeenCalled());
    expect(updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        tierModels: { quorum: { claude: 'us.anthropic.claude-sonnet-4-6' } },
      }),
    );
  });

  it('keeps the saved models when the read-back after a save fails', async () => {
    getSettings
      .mockResolvedValueOnce(defaultSettings())
      .mockRejectedValue(new Error('Network error'));
    getCapabilities.mockRejectedValue(new Error('Network error'));
    updateSettings.mockResolvedValue({});

    const user = userEvent.setup();
    renderExpandedDefaultModelsCard();
    const claudeInput = await screen.findByTestId('default-model-input-claude');
    await user.type(claudeInput, 'us.anthropic.claude-sonnet-4-6');
    await user.click(screen.getByRole('button', { name: /Save models/ }));

    expect(await screen.findByText('Saved')).toBeInTheDocument();
    await waitFor(() => expect(getSettings).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('default-model-input-claude')).toHaveValue(
      'us.anthropic.claude-sonnet-4-6',
    );
    expect(screen.getByRole('button', { name: /Save models/ })).toBeDisabled();
  });

  it('lets a model ID the catalogue does not list be typed in (#674)', async () => {
    shimPointerCapture();
    getSettings.mockResolvedValue(defaultSettings());
    getCapabilities.mockResolvedValue(defaultCapabilities());
    updateSettings.mockResolvedValue({});

    const user = userEvent.setup();
    renderExpandedDefaultModelsCard();

    await waitFor(() => {
      expect(screen.getByTestId('default-model-select-codex')).toBeInTheDocument();
    });

    await user.click(screen.getByTestId('default-model-select-codex'));
    await user.click(await screen.findByText('Other model ID…'));

    const input = await screen.findByTestId('default-model-input-codex');
    expect(input).not.toBeDisabled();
    await user.type(input, 'openai.gpt-6.1-sol');

    await user.click(screen.getByRole('button', { name: /Save models/ }));

    await waitFor(() => expect(updateSettings).toHaveBeenCalled());
    expect(updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        cliModels: expect.objectContaining({ codex: 'openai.gpt-6.1-sol' }),
      }),
    );
  });

  it('goes back to the dropdown with the typed ID kept as a custom choice', async () => {
    shimPointerCapture();
    getSettings.mockResolvedValue(defaultSettings());
    getCapabilities.mockResolvedValue(defaultCapabilities());

    const user = userEvent.setup();
    renderExpandedDefaultModelsCard();

    await waitFor(() => {
      expect(screen.getByTestId('default-model-select-codex')).toBeInTheDocument();
    });

    await user.click(screen.getByTestId('default-model-select-codex'));
    await user.click(await screen.findByText('Other model ID…'));
    await user.type(await screen.findByTestId('default-model-input-codex'), 'openai.gpt-6.1-sol');

    await user.click(screen.getByTestId('default-model-list-codex'));

    // The typed id is kept as a selectable choice and named like every other model.
    const trigger = await screen.findByTestId('default-model-select-codex');
    expect(trigger).toHaveTextContent(/^GPT-6\.1 Sol$/);
    await user.click(trigger);
    expect(await screen.findByRole('option', { name: /GPT-6\.1 Sol/ })).toHaveTextContent(
      'openai.gpt-6.1-sol',
    );
  });

  it('says so when the regional Codex catalogue could not be read (#674)', async () => {
    getSettings.mockResolvedValue(defaultSettings({ cliModels: { codex: 'openai.gpt-5.5' } }));
    getCapabilities.mockResolvedValue(
      defaultCapabilities({
        models: {
          kiro: [],
          claude: [],
          opencode: [],
          codex: [{ id: 'openai.gpt-5.5', name: 'GPT-5.5' }],
          codexSource: 'cached',
        },
      }),
    );

    renderExpandedDefaultModelsCard();

    // A backend that predates `sources` reports the Codex source only.
    await waitFor(() => {
      expect(screen.getByTestId('default-model-source-codex')).toHaveTextContent(
        'showing the last list read',
      );
    });
    // The saved selection is still the value in the field: the cached list is
    // what the picker offers, not a reset of the configured model.
    expect(screen.getByTestId('default-model-select-codex')).toHaveTextContent('GPT-5.5');
    expect(screen.queryByTestId('model-lists-unavailable')).not.toBeInTheDocument();
  });

  it('says which lists are the last ones read, in the default and the per-tier pickers', async () => {
    getSettings.mockResolvedValue(
      defaultSettings({ tierModels: { judgment: { codex: 'openai.gpt-5.5' } } }),
    );
    getCapabilities.mockResolvedValue(
      defaultCapabilities({
        models: {
          ...defaultCapabilities().models,
          sources: { kiro: 'cached', claude: 'cached', opencode: 'catalog', codex: 'cached' },
          codexSource: 'cached',
        },
      }),
    );

    renderExpandedDefaultModelsCard();

    for (const cli of ['kiro', 'claude', 'codex']) {
      expect(await screen.findByTestId(`default-model-source-${cli}`)).toHaveTextContent(
        'showing the last list read',
      );
      expect(screen.getByTestId(`admin-tier-model-source-${cli}`)).toHaveTextContent(
        'last list read',
      );
    }
    expect(screen.queryByTestId('default-model-source-opencode')).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-tier-model-source-opencode')).not.toBeInTheDocument();
  });

  it('shows no cached-list note when every list was read now', async () => {
    getSettings.mockResolvedValue(
      defaultSettings({ tierModels: { judgment: { codex: 'openai.gpt-5.5' } } }),
    );
    getCapabilities.mockResolvedValue(
      defaultCapabilities({
        models: {
          ...defaultCapabilities().models,
          sources: { kiro: 'catalog', claude: 'catalog', opencode: 'catalog', codex: 'catalog' },
        },
      }),
    );

    renderExpandedDefaultModelsCard();

    await screen.findByTestId('default-model-select-codex');
    for (const cli of ['kiro', 'claude', 'opencode', 'codex']) {
      expect(screen.queryByTestId(`default-model-source-${cli}`)).not.toBeInTheDocument();
      expect(screen.queryByTestId(`admin-tier-model-source-${cli}`)).not.toBeInTheDocument();
    }
  });

  it.each(['error', 'unavailable'] as const)(
    'offers no built-in list and asks for a model ID when the catalogue is %s',
    async (codexSource) => {
      getSettings.mockResolvedValue(defaultSettings({ cliModels: { codex: 'openai.gpt-5.5' } }));
      getCapabilities.mockResolvedValue(
        defaultCapabilities({
          models: { kiro: [], claude: [], opencode: [], codex: [], codexSource },
        }),
      );

      renderExpandedDefaultModelsCard();

      // One notice for the card, not one error line per CLI.
      const notice = await screen.findByTestId('model-lists-unavailable');
      expect(notice).toHaveTextContent("The Codex model list couldn't be loaded");
      expect(notice).toHaveTextContent('You can still enter model IDs below.');
      expect(within(notice).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
      expect(screen.queryByText(/Could not read the/)).not.toBeInTheDocument();
      // The saved id stays in the field and another one can be typed.
      expect(screen.getByTestId('default-model-input-codex')).toHaveValue('openai.gpt-5.5');
    },
  );

  it('shows the cost note below a selected model that has no price', async () => {
    getSettings.mockResolvedValue(
      defaultSettings({
        cliModels: { codex: 'openai.gpt-7-nova', claude: 'us.anthropic.claude-sonnet-4-6' },
        tierModels: { judgment: { codex: 'openai.gpt-7-nova' } },
      }),
    );
    getCapabilities.mockResolvedValue(
      defaultCapabilities({
        models: {
          kiro: [],
          claude: [{ id: 'us.anthropic.claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
          opencode: [],
          codex: [
            { id: 'openai.gpt-6.1-terra', name: 'openai.gpt-6.1-terra' },
            { id: 'openai.gpt-7-nova', name: 'openai.gpt-7-nova', priced: false },
          ],
          codexSource: 'catalog',
        },
      }),
    );

    renderExpandedDefaultModelsCard();

    await waitFor(() => {
      expect(screen.getByTestId('default-model-unpriced-codex')).toHaveTextContent(
        'Cost estimate unavailable for this model',
      );
    });
    // The trigger shows the human name (CF20); the raw id stays in the list.
    expect(screen.getByTestId('default-model-select-codex')).toHaveTextContent(/^GPT-7 Nova$/);
    expect(screen.queryByTestId('default-model-unpriced-claude')).not.toBeInTheDocument();
    // The per-tier override of the same model carries the note too.
    expect(screen.getByTestId('admin-tier-model-judgment-codex-unpriced')).toBeInTheDocument();
  });

  it('drops the cost note when a priced model is selected instead', async () => {
    shimPointerCapture();
    getSettings.mockResolvedValue(defaultSettings({ cliModels: { codex: 'openai.gpt-7-nova' } }));
    getCapabilities.mockResolvedValue(
      defaultCapabilities({
        models: {
          kiro: [],
          claude: [],
          opencode: [],
          codex: [
            { id: 'openai.gpt-6.1-terra', name: 'openai.gpt-6.1-terra' },
            { id: 'openai.gpt-7-nova', name: 'openai.gpt-7-nova', priced: false },
          ],
          codexSource: 'catalog',
        },
      }),
    );
    const user = userEvent.setup();
    renderExpandedDefaultModelsCard();
    await screen.findByTestId('default-model-unpriced-codex');

    await user.click(screen.getByTestId('default-model-select-codex'));
    await user.click(await screen.findByRole('option', { name: /GPT-6\.1 Terra/ }));

    await waitFor(() => {
      expect(screen.queryByTestId('default-model-unpriced-codex')).not.toBeInTheDocument();
    });
  });

  it('keeps the saved selection when the region lists no Codex model (#674)', async () => {
    getSettings.mockResolvedValue(defaultSettings({ cliModels: { codex: 'openai.gpt-6.1-sol' } }));
    getCapabilities.mockResolvedValue(
      defaultCapabilities({
        models: { kiro: [], claude: [], opencode: [], codex: [], codexSource: 'catalog' },
      }),
    );

    renderExpandedDefaultModelsCard();

    // An empty regional catalogue means no dropdown to choose from — the saved
    // id stays in the field and a region-specific id can still be typed.
    await waitFor(() => {
      expect(screen.getByTestId('default-model-input-codex')).toHaveValue('openai.gpt-6.1-sol');
    });
    expect(screen.queryByTestId('model-lists-unavailable')).not.toBeInTheDocument();
  });

  it('shows no catalogue warning when the regional list was read', async () => {
    getSettings.mockResolvedValue(defaultSettings());
    getCapabilities.mockResolvedValue(
      defaultCapabilities({
        models: {
          kiro: [],
          claude: [],
          opencode: [],
          codex: [{ id: 'openai.gpt-6.1-sol', name: 'openai.gpt-6.1-sol' }],
          codexSource: 'catalog',
        },
      }),
    );

    renderExpandedDefaultModelsCard();

    await waitFor(() => {
      expect(screen.getByTestId('default-model-select-codex')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('model-lists-unavailable')).not.toBeInTheDocument();
  });

  it('labels every CLI by its product name and offers one Select per CLI with human model names (CF20)', async () => {
    shimPointerCapture();
    getSettings.mockResolvedValue(defaultSettings());
    getCapabilities.mockResolvedValue(
      defaultCapabilities({
        models: {
          ...defaultCapabilities().models,
          codex: [{ id: 'openai.gpt-5.5', name: 'openai.gpt-5.5' }],
        },
      }),
    );

    const user = userEvent.setup();
    renderExpandedDefaultModelsCard();
    await screen.findByTestId('default-model-select-codex');

    for (const name of ['Kiro', 'Claude Code', 'OpenCode', 'Codex']) {
      expect(screen.getByRole('combobox', { name })).toBeInTheDocument();
    }
    // No free-text inputs and no per-CLI documentation links while a list exists.
    expect(screen.queryAllByTestId(/^default-model-input-/)).toHaveLength(0);
    expect(screen.queryByRole('link', { name: /model IDs/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('combobox', { name: 'Codex' }));
    const option = await screen.findByRole('option', { name: /GPT-5\.5/ });
    // The raw id stays readable inside the option, never as the primary label.
    expect(option).toHaveTextContent('openai.gpt-5.5');
    await user.click(option);
    expect(screen.getByRole('combobox', { name: 'Codex' })).toHaveTextContent(/^GPT-5\.5$/);
  });

  it('keeps the documentation link only where an ID has to be typed', async () => {
    getSettings.mockResolvedValue(defaultSettings());
    getCapabilities.mockResolvedValue(
      defaultCapabilities({
        models: { ...defaultCapabilities().models, kiro: [] },
      }),
    );

    renderExpandedDefaultModelsCard();

    const input = await screen.findByTestId('default-model-input-kiro');
    expect(input).toHaveAccessibleName('Kiro');
    expect(screen.getByRole('link', { name: /Kiro model IDs/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Bedrock model IDs/ })).not.toBeInTheDocument();
  });

  it('uses the same "Default" wording for the override summary', async () => {
    getSettings.mockResolvedValue(defaultSettings());
    getCapabilities.mockResolvedValue(defaultCapabilities());

    renderExpandedDefaultModelsCard();

    await screen.findByTestId('default-model-select-codex');
    expect(tierToggle()).toHaveAccessibleDescription('None set');
  });
});
