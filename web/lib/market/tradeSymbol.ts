import { phoenixCryptoSymbols } from './phoenix';
import { MARKETS } from './types';

/** URLs are lower case. Use the venue's symbol casing in both trading panels. */
export async function resolveTradeSymbol(param: string): Promise<string | null> {
  if (!/^[a-z0-9]{1,16}$/i.test(param)) return null;
  let symbols: Iterable<string> = MARKETS;
  try {
    symbols = await phoenixCryptoSymbols();
  } catch {
    console.error('[trade] Phoenix market list unavailable');
  }
  for (const symbol of symbols) if (symbol.toLowerCase() === param.toLowerCase()) return symbol;
  return null;
}
