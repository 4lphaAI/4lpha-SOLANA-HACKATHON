import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ManualAccountNotice } from '../components/manual/ManualAccountNotice';

function render(account: Parameters<typeof ManualAccountNotice>[0]['account']) {
  return renderToStaticMarkup(createElement(ManualAccountNotice, { account }));
}
const emptyMain = { registered: true, manualLocked: true, lockedByAgentId: null, availableMicro: '0' };

describe('manual account notices', () => {
  it('shows just the delegation notice while a zero-margin account is locked', () => {
    expect(render(emptyMain)).toBe('<p>Trading is delegated. Revoke access or switch wallets.</p>');
  });
  it('only asks to stop an agent when the backend identifies one', () => {
    expect(render({ ...emptyMain, lockedByAgentId: 'agent-1' })).toContain('Stop your agent');
    expect(render({ ...emptyMain, lockedByAgentId: undefined })).toContain(
      'Check your agent and wallet permissions',
    );
    expect(render({ ...emptyMain, manualLocked: false })).toBe('<p>Add USDC to open a position.</p>');
  });
  it('keeps activation distinct from a funded, owner-controlled account', () => {
    expect(render({ ...emptyMain, registered: false, manualLocked: false })).toContain(
      'Open your Phoenix account',
    );
    expect(render({ ...emptyMain, registered: true, depositEnabled: false, manualLocked: false })).toContain(
      'Open your Phoenix account',
    );
    expect(render({ ...emptyMain, manualLocked: false, availableMicro: '1000000' })).toBe('');
    expect(render(null)).toBe('');
  });
});
