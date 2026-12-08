# Regime Switch Strategy

Regime Switch automatically switches between Grid and Neutral Carry based on market conditions. It uses the ADX indicator (14, 4h) to detect trend versus range: below 20 is range (Grid), above 25 is trend (Carry if funding is positive), otherwise flat. The agent rebalances inside your Phoenix account without stopping and deploying again.
