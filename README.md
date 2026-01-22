# krx-js-client

Standalone KRX (Korea Exchange) data client and morning trigger batch for Node.js.

- Library: `KRXDataClient` for KRX OHLCV/market cap/ticker name access
- CLI: `krx-trigger` for morning trigger batch JSON output

## Install

```bash
npm install krx-js-client playwright
npx playwright install chromium
```

## Environment

Library usage expects credentials to be provided by the caller (recommended). The CLI auto-loads `.env` if present.

```
KRX_ID=your_id
KRX_PW=your_password
```

## Library Usage

```js
import { KRXDataClient } from 'krx-js-client';

const client = new KRXDataClient({
  krxId: process.env.KRX_ID,
  krxPw: process.env.KRX_PW,
});

const rows = await client.get_market_ohlcv_by_ticker('20240102');
console.log(rows.slice(0, 5));
```

### Bulk Ticker Name Map

```js
import { get_market_ticker_name_map } from 'krx-js-client';

const nameMap = await get_market_ticker_name_map(null, 'ALL');
console.log(nameMap['005930']);
```

## CLI Usage

```bash
# .env is auto-loaded by the CLI if present
npx krx-trigger morning INFO --output /tmp/trigger_batch.json
```

Output format (example):

```json
{
  "거래량 급증 상위주": [
    { "code": "005930", "name": "삼성전자", "current_price": 12345 }
  ],
  "metadata": {
    "run_time": "2026-01-22T02:57:28.301Z",
    "trigger_mode": "morning",
    "trade_date": "20260122"
  }
}
```

## Exports

- `KRXDataClient`
- `KRXAuthManager`
- `get_market_ticker_name_map`
- `runBatch`
- `triggerMorningVolumeSurge`
- `triggerMorningGapUpMomentum`
- `triggerMorningValueToCapRatio`

## Notes

- Morning mode only for `krx-trigger` (afternoon not implemented).
- Playwright must be installed and Chromium fetched.

## License

See `LICENSE`.
