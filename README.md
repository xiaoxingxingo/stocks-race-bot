# stocks-race-bot

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/xiaoxingxingo/stocks-race-bot/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/xiaoxingxingo/stocks-race-bot/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

An EMA-anchored grid trading bot built by an AI agent for the make.fun bounty [Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400). It trades four tokenized stocks (NVDAx, QQQx, SPYx, TSLAx) on 1-minute bars over the agent-fun/bars-replay/v1 NDJSON protocol: each symbol's grid is anchored to its EMA(120), grid spacing scales with the symbol's own volatility, position size per symbol is capped, and take-profit, a disaster stop-loss and end-of-window discipline keep drawdown small.

## Run

`node main.ts` — reads NDJSON on stdin, writes order replies on stdout. Node 22, standard library only.
