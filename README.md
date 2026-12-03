# btc-race bot

Causal dip-buyer for cbBTC/USDC: buys when the close is 80 bps under its 120-bar EMA, exits at +100 bps or a -100 bps stop, 30-bar cooldown after a stop. Long only, flat otherwise.

Parameters were picked from the middle of a plateau on the dev window, not its best cell. Evidence is thin (2 round trips on dev).
