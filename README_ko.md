# krx-js-client

Node.js용 KRX(한국거래소) 데이터 클라이언트 및 오전 트리거 배치 도구입니다.

- 라이브러리: `KRXDataClient` (OHLCV/시총/종목명 조회)
- CLI: `krx-trigger` (오전 트리거 JSON 출력)

## 설치

```bash
npm install krx-js-client playwright
npx playwright install chromium
```

## 환경변수

라이브러리는 호출자가 환경변수를 로드하는 방식이 권장됩니다. CLI는 `.env`를 자동 로드합니다.

```
KRX_ID=your_id
KRX_PW=your_password
```

## 라이브러리 사용

```js
import { KRXDataClient } from 'krx-js-client';

const client = new KRXDataClient({
  krxId: process.env.KRX_ID,
  krxPw: process.env.KRX_PW,
});

const rows = await client.get_market_ohlcv_by_ticker('20240102');
console.log(rows.slice(0, 5));
```

### 종목명 맵

```js
import { get_market_ticker_name_map } from 'krx-js-client';

const nameMap = await get_market_ticker_name_map(null, 'ALL');
console.log(nameMap['005930']);
```

## CLI 사용

```bash
# CLI는 .env를 자동 로드합니다
npx krx-trigger morning INFO --output /tmp/trigger_batch.json
```

## 비고

- `krx-trigger`는 현재 morning 모드만 지원합니다.
- Playwright 설치와 Chromium 다운로드가 필요합니다.

## 라이선스

`LICENSE` 파일을 참고하세요.
