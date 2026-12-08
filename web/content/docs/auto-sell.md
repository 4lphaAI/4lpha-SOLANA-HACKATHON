# Automatic Collateral Conversion on Phoenix

Phoenix automatically converts your collateral to USDC when your USDC debt exceeds 50% of the discounted value of your spot holdings. This protects you from liquidation but can disrupt your strategy. The agent monitors your buffer and rebalances before this threshold is reached, swapping collateral back to USDC to keep you safe.
