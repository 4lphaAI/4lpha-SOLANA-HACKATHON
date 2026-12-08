// The Grid screen opens the Trade ticket's deposit popup: the Available line's plus clicks the account card's
// FundingControl button, and falls back to the Manual tab when that button is not there.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDeposit } from '../components/design/GridTicket';

afterEach(() => vi.unstubAllGlobals());

function page(button: { disabled: boolean; click: () => void } | null) {
  const assign = vi.fn();
  const query = vi.fn(() => button);
  vi.stubGlobal('document', { querySelector: query });
  vi.stubGlobal('window', { location: { assign } });
  return { assign, query };
}

describe('Grid deposit popup', () => {
  it("clicks the account card's Deposit USDC button (the Trade popup)", () => {
    const click = vi.fn();
    const p = page({ disabled: false, click });
    openDeposit('/trade/hype/manual');
    expect(p.query).toHaveBeenCalledWith('[data-grid-funding] .ticket-account-heading button');
    expect(click).toHaveBeenCalledTimes(1);
    expect(p.assign).not.toHaveBeenCalled();
  });
  it('goes to the Manual tab when there is no button, or it is busy', () => {
    for (const button of [null, { disabled: true, click: vi.fn() }]) {
      const p = page(button);
      openDeposit('/trade/hype/manual');
      expect(p.assign).toHaveBeenCalledWith('/trade/hype/manual');
      if (button) expect(button.click).not.toHaveBeenCalled();
    }
  });
});
