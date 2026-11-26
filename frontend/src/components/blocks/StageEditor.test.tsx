import { beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { StageEditor, type StageForm } from './StageEditor';

beforeEach(() => {
  // Radix Select uses browser APIs that jsdom does not implement.
  window.HTMLElement.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
  window.HTMLElement.prototype.setPointerCapture = vi.fn();
  window.HTMLElement.prototype.releasePointerCapture = vi.fn();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});

describe('StageEditor', () => {
  it('offers the phases by display name and stores the slug', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<StageEditor value={{ phase: 'inception' }} onChange={onChange} />);

    const phase = screen.getByRole('combobox', { name: 'Phase' });
    expect(phase).toHaveTextContent('Inception');
    expect(phase).not.toHaveTextContent('inception');
    expect(screen.queryByPlaceholderText('ideation')).not.toBeInTheDocument();

    await user.click(phase);
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Initialization',
      'Ideation',
      'Inception',
      'Construction',
      'Operation',
    ]);
    await user.click(screen.getByRole('option', { name: 'Construction' }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ phase: 'construction' }));
  });

  it('keeps a saved phase outside the standard set selectable, by display name', async () => {
    const user = userEvent.setup();
    render(<StageEditor value={{ phase: '02-mine' }} onChange={vi.fn()} />);

    const phase = screen.getByRole('combobox', { name: 'Phase' });
    expect(phase).toHaveTextContent('Mine');
    await user.click(phase);
    expect(screen.getByRole('option', { name: 'Mine' })).toBeInTheDocument();
    expect(screen.getAllByRole('option')).toHaveLength(6);
  });

  it('asks for a phase when none is set', () => {
    render(<StageEditor value={{}} onChange={vi.fn()} />);
    expect(screen.getByRole('combobox', { name: 'Phase' })).toHaveTextContent('Choose a phase');
  });

  it('names picked agents without reference options instead of showing the id', () => {
    render(
      <StageEditor
        value={{ leadAgent: 'aidlc-developer-agent', supportAgents: ['aidlc-qa-agent'] }}
        onChange={vi.fn()}
      />,
    );

    expect(screen.getByText('AI-DLC Developer Agent')).toBeInTheDocument();
    expect(screen.getByText('AI-DLC QA Agent')).toBeInTheDocument();
    expect(screen.queryByText('aidlc-developer-agent')).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Remove AI-DLC Developer Agent' }),
    ).toBeInTheDocument();
  });

  it('prefers the referenced block display name for picked agents', () => {
    render(
      <StageEditor
        value={{ leadAgent: 'aidlc-developer-agent' }}
        onChange={vi.fn()}
        referenceOptions={{ agents: [{ id: 'aidlc-developer-agent', label: 'Developer agent' }] }}
      />,
    );

    expect(screen.getByText('Developer agent')).toBeInTheDocument();
    expect(screen.queryByText('AI-DLC Developer Agent')).not.toBeInTheDocument();
  });

  it('shows one disabled branch switch with the seeded value in Run', async () => {
    const user = userEvent.setup();
    render(
      <StageEditor
        value={{ forEach: 'unit-of-work', phase: 'construction' }}
        onChange={vi.fn()}
        disabled
      />,
    );

    await user.click(screen.getByRole('tab', { name: /run/i }));
    const branchSwitch = screen.getByRole('switch', { name: /branch by unit of work/i });
    expect(branchSwitch).toBeDisabled();
    expect(branchSwitch).toBeChecked();
  });

  it('updates forEach through the branch switch when editable', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<StageEditor value={{ forEach: null }} onChange={onChange} />);

    await user.click(screen.getByRole('tab', { name: /run/i }));
    await user.click(screen.getByRole('switch', { name: /branch by unit of work/i }));

    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ forEach: 'unit-of-work' }));
  });

  it('uses one three-state control for human validation and exposes labeled text fields', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <StageEditor
        value={{ phase: 'construction', humanValidation: 'conditional' }}
        onChange={onChange}
      />,
    );

    expect(screen.getByRole('combobox', { name: 'Phase' })).toHaveTextContent('Construction');
    expect(screen.queryByRole('switch', { name: /human validation/i })).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Verify' }));
    expect(screen.getByRole('combobox', { name: 'Human validation mode' })).toHaveTextContent(
      'Asked for when the stage needs it',
    );
  });

  it('has no Advanced tab and no raw forEach field', () => {
    render(<StageEditor value={{ forEach: 'unit-of-work' }} onChange={vi.fn()} />);

    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Phase & agents',
      'Flow',
      'Run',
      'Verify',
    ]);
    expect(screen.queryByLabelText(/raw forEach/i)).not.toBeInTheDocument();
  });

  it('lists each Flow relation once, with Required and Remove per consumed artifact', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const value: StageForm = {
      consumes: [
        { artifact: 'requirements', required: true },
        { artifact: 'stories', required: false },
      ],
      produces: ['components'],
      requires: ['requirements-analysis'],
    };
    render(
      <StageEditor
        value={value}
        onChange={onChange}
        referenceOptions={{
          artifacts: [
            { id: 'requirements', label: 'Requirements' },
            { id: 'stories', label: 'Stories' },
          ],
        }}
      />,
    );

    await user.click(screen.getByRole('tab', { name: 'Flow' }));

    const consumed = screen.getByRole('list', { name: 'Artifacts consumed' });
    expect(within(consumed).getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getAllByText('Requirements')).toHaveLength(1);
    expect(within(consumed).getAllByRole('switch', { name: /required/i })).toHaveLength(2);
    expect(within(consumed).getByRole('switch', { name: 'Required: Stories' })).not.toBeChecked();

    await user.click(within(consumed).getByRole('button', { name: 'Remove Stories' }));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ consumes: [{ artifact: 'requirements', required: true }] }),
    );

    expect(screen.queryByLabelText('Dependency stages as text')).not.toBeInTheDocument();
    const dependencies = screen.getByRole('group', { name: 'Dependency stages' });
    await user.click(within(dependencies).getByRole('button', { name: 'Edit as text' }));
    const asText = screen.getByLabelText('Dependency stages as text');
    expect(asText).toHaveValue('requirements-analysis');
    await user.type(asText, ', refined-mockups');
    await user.tab();
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ requires: ['requirements-analysis', 'refined-mockups'] }),
    );
  });

  it('names a variant stage in Flow rows like the library does: name plus a badge, no "(collab-dev)"', async () => {
    const user = userEvent.setup();
    render(
      <StageEditor
        value={{ requires: ['collab-dev-stage-code-generation'] }}
        onChange={vi.fn()}
        referenceOptions={{
          stages: [
            {
              id: 'collab-dev-stage-code-generation',
              label: 'Code Generation',
              variant: 'Collab-dev',
              source: 'library',
            },
          ],
        }}
      />,
    );

    await user.click(screen.getByRole('tab', { name: 'Flow' }));
    const dependencies = screen.getByRole('group', { name: 'Dependency stages' });
    const row = within(dependencies).getByRole('listitem');
    expect(within(row).getByText('Code Generation')).toBeInTheDocument();
    expect(within(row).getByText('Collab-dev')).toBeInTheDocument();
    expect(row).not.toHaveTextContent('(collab-dev)');
    expect(row).not.toHaveTextContent('collab-dev-stage-code-generation');
    expect(row).toHaveTextContent('Shared library');
    expect(
      within(row).getByRole('button', { name: 'Remove Code Generation (Collab-dev)' }),
    ).toBeInTheDocument();
  });

  it('shows the manual dependency and output fields with their saved ids once opened as text', async () => {
    const user = userEvent.setup();
    const value: StageForm = {
      requires: ['scope-definition'],
      produces: ['scope-document'],
    };
    render(<StageEditor value={value} onChange={vi.fn()} />);

    await user.click(screen.getByRole('tab', { name: 'Flow' }));
    expect(screen.queryByLabelText('Dependency stages as text')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Artifacts produced as text')).not.toBeInTheDocument();

    for (const group of ['Dependency stages', 'Artifacts produced']) {
      await user.click(
        within(screen.getByRole('group', { name: group })).getByRole('button', {
          name: 'Edit as text',
        }),
      );
    }
    expect(screen.getByLabelText('Dependency stages as text')).toHaveValue('scope-definition');
    expect(screen.getByLabelText('Artifacts produced as text')).toHaveValue('scope-document');
  });

  it('renders a read-only stage as labelled values without inputs or switches', () => {
    const { container } = render(
      <StageEditor
        value={{
          phase: 'inception',
          leadAgent: 'aidlc-architect-agent',
          consumes: [{ artifact: 'stories', required: false }],
          forEach: 'unit-of-work',
          humanValidation: 'required',
        }}
        onChange={vi.fn()}
        readOnly
        referenceOptions={{ agents: [{ id: 'aidlc-architect-agent', label: 'Architect agent' }] }}
      />,
    );

    expect(
      container.querySelectorAll('input, textarea, [role="switch"], [role="combobox"]'),
    ).toHaveLength(0);
    expect(screen.getByText('Lead agent').nextElementSibling).toHaveTextContent('Architect agent');
    expect(screen.getByText('Phase').nextElementSibling).toHaveTextContent('Inception');
    expect(screen.getByText(/Stories \(optional\)/)).toBeInTheDocument();
    expect(screen.getByText(/once per unit of work/)).toBeInTheDocument();
  });

  it('shows the support agents picker so a stale reference can be fixed', () => {
    render(<StageEditor value={{ supportAgents: ['aidlc-qa-agent'] }} onChange={vi.fn()} />);

    expect(screen.getByText('Support agents')).toBeInTheDocument();
  });
  it('names where each agent option comes from, and accepts a typed id', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <StageEditor
        value={{}}
        onChange={onChange}
        referenceOptions={{
          agents: [
            { id: 'security-reviewer', label: 'Security reviewer', source: 'AI-DLC 2.11.0' },
            { id: 'team-reviewer', label: 'Team reviewer', source: 'library' },
          ],
        }}
      />,
    );

    await user.type(screen.getAllByPlaceholderText('Search agents')[0], 'reviewer');

    expect(
      screen.getByRole('button', { name: /Security reviewer.*AI-DLC 2\.11\.0/ }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Team reviewer.*library/ })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Security reviewer/ }));
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ leadAgent: 'security-reviewer' }),
    );
  });
});
