# Neutral Carry Strategy

Neutral Carry is a delta-neutral strategy: you hold the spot collateral long while shorting the same notional size on the perp. You earn funding (the hourly payment) while your price risk cancels out. The agent enters when funding averages above 5% per year and exits when it falls below zero or after one week minimum. A USDC buffer protects you from automatic conversion and liquidation.
