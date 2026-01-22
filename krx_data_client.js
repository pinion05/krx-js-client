import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export class KRXAuthError extends Error {}
export class KRX2FARequiredError extends KRXAuthError {}
export class KRXSessionExpiredError extends KRXAuthError {}
export class KRXDataError extends Error {}

export class KRXAuthManager {
  constructor({
    kakaoId,
    kakaoPw,
    krxId,
    krxPw,
    loginMethod,
    headless = true,
    cookiePath,
    lockPath,
    loginProvider,
    fetchImpl,
  } = {}) {
    this.login_method = (loginMethod || process.env.KRX_LOGIN_METHOD || 'krx').toLowerCase();
    this.kakao_id = kakaoId ?? process.env.KAKAO_ID;
    this.kakao_pw = kakaoPw ?? process.env.KAKAO_PW;
    this.krx_id = krxId ?? process.env.KRX_ID;
    this.krx_pw = krxPw ?? process.env.KRX_PW;
    this.headless = headless;
    this.cookiePath = cookiePath || path.join(os.homedir(), '.krx_session.json');
    this.lockPath = lockPath || path.join(os.homedir(), '.krx_session.lock');
    this.loginProvider = loginProvider;
    this.fetchImpl = fetchImpl || globalThis.fetch;
    this.cookieJar = new CookieJar();
    this._session_info = null;
    this._last_validated = null;

    this.SESSION_TIMEOUT_MS = 4 * 60 * 60 * 1000;
    this.VALIDATION_SKIP_THRESHOLD_MS = 5 * 60 * 1000;
    this.LOCK_WAIT_TIMEOUT_MS = 120 * 1000;

    if (this.login_method === 'krx') {
      if (!this.krx_id || !this.krx_pw) {
        throw new KRXAuthError('KRX direct login requires KRX_ID and KRX_PW.');
      }
    } else {
      if (!this.kakao_id || !this.kakao_pw) {
        throw new KRXAuthError('Kakao login requires KAKAO_ID and KAKAO_PW.');
      }
    }
  }

  async _load_session() {
    try {
      const data = await readSessionFile(this.cookiePath);
      const cookies = data?.cookies || {};
      const lastLogin = data?.last_login ? new Date(data.last_login) : null;
      if (!lastLogin || Date.now() - lastLogin.getTime() > this.SESSION_TIMEOUT_MS) {
        return false;
      }
      for (const [name, value] of Object.entries(cookies)) {
        this.cookieJar.setFromResponse(`${name}=${value}`);
      }
      this._session_info = { cookies, last_login: lastLogin };
      this._last_validated = data?.last_validated ? new Date(data.last_validated) : null;
      return Object.keys(cookies).length > 0;
    } catch {
      return false;
    }
  }

  async _save_session(krxCookies = []) {
    const cookieDict = {};
    for (const cookie of krxCookies) {
      if (cookie?.name && cookie?.value) {
        cookieDict[cookie.name] = cookie.value;
      }
    }
    const now = new Date().toISOString();
    await writeSessionFile(this.cookiePath, {
      cookies: cookieDict,
      krx_cookies: krxCookies,
      last_login: now,
      last_validated: now,
    });
    this._session_info = { cookies: cookieDict, last_login: new Date(now) };
    this._last_validated = new Date(now);
  }

  async login({ force = false } = {}) {
    if (!force) {
      const loaded = await this._load_session();
      if (loaded) return true;
    }

    const lock = new FileLock(this.lockPath, this.LOCK_WAIT_TIMEOUT_MS);
    const acquired = await lock.acquire();
    if (!acquired) {
      throw new KRXAuthError('로그인 락 획득 타임아웃');
    }

    try {
      if (!force) {
        const loaded = await this._load_session();
        if (loaded) return true;
      }
      const result = await this._perform_login();
      const cookies = result?.cookies || [];
      for (const cookie of cookies) {
        if (cookie?.name && cookie?.value) {
          this.cookieJar.setFromResponse(`${cookie.name}=${cookie.value}`);
        }
      }
      await this._save_session(cookies);
      return true;
    } finally {
      await lock.release();
    }
  }

  async _perform_login() {
    if (this.loginProvider) return this.loginProvider();
    if (this.login_method === 'krx') return this._login_playwright_krx();
    return this._login_playwright_kakao();
  }

  async _login_playwright_kakao() {
    let playwright;
    try {
      playwright = await import('playwright');
    } catch {
      throw new KRXAuthError('playwright가 설치되지 않았습니다. npm install playwright');
    }
    const { chromium } = playwright;
    const browser = await chromium.launch({
      headless: this.headless,
      args: ['--disable-blink-features=AutomationControlled'],
    });
    const context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      viewport: { width: 1920, height: 1080 },
      locale: 'ko-KR',
    });
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
    const page = await context.newPage();
    page.on('dialog', async (dialog) => {
      try {
        await dialog.accept();
      } catch {
        // ignore dialog errors
      }
    });
    try {
      await page.goto('https://data.krx.co.kr/contents/MDC/COMS/client/MDCCOMS001.cmd', {
        waitUntil: 'networkidle',
      });
      const iframe = await page.waitForSelector('iframe');
      const frame = await iframe.contentFrame();
      const kakaoBtn = await frame.waitForSelector('a.ms-kakao, a:has-text("카카오로 로그인")');
      await kakaoBtn.click();
      await page.waitForURL('**/accounts.kakao.com/**');
      await page.fill('input[name="loginId"], input#loginId', this.kakao_id);
      await page.fill('input[name="password"], input#password', this.kakao_pw);
      await page.click('button[type="submit"], button.submit');
      await page.waitForLoadState('networkidle');
      await page.waitForURL('**data.krx.co.kr/**', { timeout: 120000 });

      const dataPageUrl =
        'https://data.krx.co.kr/contents/MDC/MDI/mdiLoader/index.cmd?menuId=MDC0201010105';
      await page.goto(dataPageUrl, { waitUntil: 'networkidle' });
      await page.waitForTimeout(3000);

      const cookies = await collectCookies(context, page);
      const krxCookies = cookies.filter((c) => c.domain.includes('krx.co.kr') || c.domain === '');
      ensureClientSessionCookie(krxCookies);
      return { cookies: krxCookies };
    } catch (err) {
      if (err instanceof KRXSessionExpiredError || err instanceof KRX2FARequiredError) {
        throw err;
      }
      throw new KRXAuthError(`카카오 로그인 실패: ${err?.message || err}`);
    } finally {
      await browser.close();
    }
  }

  async _login_playwright_krx() {
    let playwright;
    try {
      playwright = await import('playwright');
    } catch {
      throw new KRXAuthError('playwright가 설치되지 않았습니다. npm install playwright');
    }
    const { chromium } = playwright;
    const runLoginFlow = async (headlessOverride) => {
      const browser = await chromium.launch({
        headless: headlessOverride,
        args: ['--disable-blink-features=AutomationControlled'],
      });
      const context = await browser.newContext({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        viewport: { width: 1920, height: 1080 },
        locale: 'ko-KR',
      });
      await context.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        Object.defineProperty(navigator, 'languages', { get: () => ['ko-KR', 'ko', 'en-US', 'en'] });
        Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
        window.chrome = { runtime: {} };
      });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      page.setDefaultNavigationTimeout(15000);
      page.on('dialog', async (dialog) => {
        try {
          await dialog.accept();
        } catch {
          // ignore dialog errors
        }
      });
      try {
        const logoutUrl = 'https://data.krx.co.kr/contents/MDC/COMS/client/MDCCOMS001D2.cmd';
        await page.goto(logoutUrl, { waitUntil: 'networkidle' });
        await page.waitForTimeout(5000);

        const loginUrl = 'https://data.krx.co.kr/contents/MDC/COMS/client/MDCCOMS001.cmd';
        const homeUrl = 'https://data.krx.co.kr/contents/MDC/MAIN/main/index.cmd';
        const dataPageUrl =
          'https://data.krx.co.kr/contents/MDC/MDI/mdiLoader/index.cmd?menuId=MDC0201010105';
        const isLoginRedirect = () => page.url().includes('MDCCOMS001');

        const performLoginAttempt = async () => {
          await page.goto(loginUrl, { waitUntil: 'networkidle' });
          const iframe = await page.waitForSelector('iframe');
          const frame = await iframe.contentFrame();
          const confirmText = '이미 로그인된 계정입니다.';
          const clickDuplicateLoginConfirm = async (root) => {
            const dialog = root
              .locator('.ci-dialog-message.confirm')
              .filter({ hasText: confirmText })
              .first();
            const visible = await dialog.isVisible({ timeout: 3000 }).catch(() => false);
            if (!visible) return false;
            const confirmButton = dialog
              .locator('button.btn-confirm, .btn-confirm, button:has-text("확인"), a:has-text("확인")')
              .first();
            await confirmButton.click();
            return true;
          };
          const handleDuplicateLoginConfirm = async () => {
            const frameConfirmed = await clickDuplicateLoginConfirm(frame);
            if (frameConfirmed) return true;
            return clickDuplicateLoginConfirm(page);
          };
          await frame.click('#mbrId');
          await frame.fill('#mbrId', '');
          await frame.type('#mbrId', this.krx_id, { delay: 50 });
          await frame.click('input[name="pw"]');
          await frame.fill('input[name="pw"]', '');
          await frame.type('input[name="pw"]', this.krx_pw, { delay: 50 });
          const awaitLoginResponse = async () =>
            page
              .waitForResponse(
                (res) => res.url().includes('MDCCOMS001D1') && res.request().method() === 'POST',
                { timeout: 15000 },
              )
              .catch(() => null);
          const parseLoginResponse = async (response) => {
            if (!response) return null;
            const text = await response.text();
            try {
              return JSON.parse(text);
            } catch {
              return null;
            }
          };
          const getErrorCode = (data) => data?._error_code || data?.errorCode;
          const getErrorMessage = (data) => data?._error_message || data?.errorMessage;
          const isSuccessCode = (code) => !code || code === 'CD001';
          const loginResponsePromise = awaitLoginResponse();
          await frame.click('a.jsLoginBtn');
          const loginResponse = await loginResponsePromise;
          const loginData = await parseLoginResponse(loginResponse);
          const loginError = getErrorCode(loginData);
          const loginMessage = getErrorMessage(loginData);
          if (loginError === 'CD011') {
            const confirmed = await handleDuplicateLoginConfirm();
            if (!confirmed) {
              throw new KRXAuthError('KRX 로그인 실패: 중복 로그인 확인 필요');
            }
            const retryResponse = await awaitLoginResponse();
            const retryData = await parseLoginResponse(retryResponse);
            const retryError = getErrorCode(retryData);
            const retryMessage = getErrorMessage(retryData);
            if (!isSuccessCode(retryError)) {
              throw new KRXAuthError(`KRX 로그인 실패: ${retryError}${retryMessage ? ` ${retryMessage}` : ''}`);
            }
          } else if (!isSuccessCode(loginError)) {
            throw new KRXAuthError(`KRX 로그인 실패: ${loginError}${loginMessage ? ` ${loginMessage}` : ''}`);
          }
          await page.waitForURL('**/MAIN/main/index.cmd', { timeout: 15000 }).catch(() => null);
          await page.waitForTimeout(1000);
          await page.waitForTimeout(2000);
        };

        const probeApiSession = async (cookies) => {
          const cookieHeader = (cookies || []).map((c) => `${c.name}=${c.value}`).join('; ');
          const headers = { ...DEFAULT_HEADERS };
          if (cookieHeader) headers.Cookie = cookieHeader;
          headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
          const body = new URLSearchParams({
            bld: BLD.finder_stkisu,
            locale: 'ko_KR',
            mktsel: 'ALL',
            searchText: '',
            typeNo: 0,
          });
          const response = await this.fetchImpl(API_URL, { method: 'POST', headers, body });
          const text = await response.text();
          if (!text || !text.trim()) return false;
          try {
            const data = JSON.parse(text);
            const output = extractOutput(data);
            return Array.isArray(output);
          } catch {
            return false;
          }
        };

        const validateSession = async () => {
          await page.goto(homeUrl, { waitUntil: 'networkidle' });
          await page.waitForTimeout(1000);
          if (isLoginRedirect()) return false;

          await page.goto(dataPageUrl, { waitUntil: 'networkidle' });
          await page.waitForTimeout(1500);
          if (isLoginRedirect()) return false;

          const menuSelector = 'a.CI-MDI-MENU[data-menu-id="MDC0201010101"]';
          const menuItem = page.locator(menuSelector).first();
          const menuVisible = await menuItem.isVisible({ timeout: 2000 }).catch(() => false);
          if (menuVisible) {
            await menuItem.click();
            await page.waitForTimeout(5000);
          }

          const cookies = await collectCookiesWithRetries(context, page, { maxRetries: 2, waitMs: 1000 });
          const hasClientSession = cookies.some((c) => c?.name === 'mdc.client_session');
          if (hasClientSession) return cookies;
          const probeOk = await probeApiSession(cookies);
          return probeOk ? cookies : false;
        };

        const maxLoginAttempts = 2;
        let cookies = null;
        for (let attempt = 0; attempt < maxLoginAttempts; attempt += 1) {
          await performLoginAttempt();
          const validated = await validateSession();
          if (validated) {
            cookies = validated;
            break;
          }
          await page.waitForTimeout(1000 + attempt * 500);
        }

        if (!cookies) {
          throw new KRXSessionExpiredError('로그인 세션 검증 실패');
        }

        const krxCookies = cookies.filter((c) => c.domain.includes('krx.co.kr') || c.domain === '');
        ensureClientSessionCookie(krxCookies);
        return { cookies: krxCookies };
      } catch (err) {
        if (err instanceof KRXSessionExpiredError) throw err;
        throw new KRXAuthError(`KRX 로그인 실패: ${err?.message || err}`);
      } finally {
        await browser.close();
      }
    };

    return runLoginFlow(this.headless);
  }
}

const parseNumber = (value) => {
  if (value === null || value === undefined) return null;
  const str = String(value).replace(/,/g, '').trim();
  if (!str) return null;
  const num = Number(str);
  return Number.isFinite(num) ? num : null;
};

const parseDate = (value) => {
  if (!value) return null;
  const str = String(value).trim();
  const parts = str.includes('/')
    ? str.split('/')
    : [str.slice(0, 4), str.slice(4, 6), str.slice(6, 8)];
  const [y, m, d] = parts.map((p) => Number(p));
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d);
};

const isValidIsin = (value) => {
  const str = typeof value === 'string' ? value.trim() : '';
  if (!str) return false;
  if (str.length !== 12) return false;
  if (!str.startsWith('KR')) return false;
  if (str.startsWith('KRX')) return false;
  return true;
};

class CookieJar {
  constructor() {
    this.cookies = new Map();
  }

  setFromResponse(setCookie) {
    if (!setCookie) return;
    const [pair] = String(setCookie).split(';');
    const [name, value] = pair.split('=');
    if (name && value) this.cookies.set(name.trim(), value.trim());
  }

  getCookieHeader() {
    return Array.from(this.cookies.entries())
      .map(([key, value]) => `${key}=${value}`)
      .join('; ');
  }
}

const extractOutput = (data) => {
  if (data && typeof data === 'object') {
    if (Array.isArray(data)) return data;
    if (data.output) return data.output;
    if (data.OutBlock_1) return data.OutBlock_1;
    if (data.block1) return data.block1;
    return data ? [data] : [];
  }
  return [];
};

const SPECIAL_HOLIDAYS_2025 = new Set(['20250127', '20250303', '20250506', '20250603', '20251008']);

const isMarketDay = (yyyymmdd) => {
  const y = Number(yyyymmdd.slice(0, 4));
  const m = Number(yyyymmdd.slice(4, 6));
  const d = Number(yyyymmdd.slice(6, 8));
  const dt = new Date(y, m - 1, d);
  const dow = dt.getDay();
  if (dow === 0 || dow === 6) return false;
  if ((m === 5 && d === 1) || (m === 12 && d === 31)) return false;
  if (y === 2025 && SPECIAL_HOLIDAYS_2025.has(yyyymmdd)) return false;
  return true;
};

const getNearestBusinessDay = (targetDate) => {
  const d = targetDate ? String(targetDate) : null;
  const toDate = d
    ? parseDate(d.includes('/') ? d : `${d.slice(0, 4)}/${d.slice(4, 6)}/${d.slice(6, 8)}`)
    : new Date();
  let cursor = new Date(toDate.getTime());
  for (let i = 0; i < 10; i += 1) {
    const y = cursor.getFullYear();
    const m = String(cursor.getMonth() + 1).padStart(2, '0');
    const day = String(cursor.getDate()).padStart(2, '0');
    const yyyymmdd = `${y}${m}${day}`;
    if (isMarketDay(yyyymmdd)) return yyyymmdd;
    cursor.setDate(cursor.getDate() - 1);
  }
  const y = cursor.getFullYear();
  const m = String(cursor.getMonth() + 1).padStart(2, '0');
  const day = String(cursor.getDate()).padStart(2, '0');
  return `${y}${m}${day}`;
};

const readSessionFile = async (filePath) => {
  const raw = await fs.readFile(filePath, 'utf8');
  return JSON.parse(raw);
};

const writeSessionFile = async (filePath, data) => {
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8');
};

const createTempSessionFile = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'krx-session-'));
  return path.join(dir, 'session.json');
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class FileLock {
  constructor(lockPath, timeoutMs = 120000, intervalMs = 1000) {
    this.lockPath = lockPath;
    this.timeoutMs = timeoutMs;
    this.intervalMs = intervalMs;
    this._handle = null;
  }

  async acquire() {
    const start = Date.now();
    while (true) {
      try {
        this._handle = await fs.open(this.lockPath, 'wx');
        await this._handle.write(`${process.pid}`);
        return true;
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
        try {
          const stat = await fs.stat(this.lockPath);
          if (Date.now() - stat.mtimeMs > this.timeoutMs) {
            await fs.unlink(this.lockPath);
            continue;
          }
        } catch {
          // ignore stat/unlink errors
        }
        if (Date.now() - start > this.timeoutMs) return false;
        await sleep(this.intervalMs);
      }
    }
  }

  async release() {
    try {
      if (this._handle) await this._handle.close();
    } finally {
      this._handle = null;
      try {
        await fs.unlink(this.lockPath);
      } catch {
        // ignore
      }
    }
  }
}

const ensureClientSessionCookie = (cookies) => {
  const hasClientSession = (cookies || []).some((c) => c?.name === 'mdc.client_session');
  if (!hasClientSession) {
    throw new KRXSessionExpiredError('mdc.client_session 쿠키가 없습니다.');
  }
};

const collectCookies = async (context, page) => {
  const cookies = [...(await context.cookies(['https://data.krx.co.kr']))];
  const jsCookiesStr = await page.evaluate('document.cookie');
  if (jsCookiesStr) {
    for (const pair of jsCookiesStr.split(';')) {
      const trimmed = pair.trim();
      if (!trimmed) continue;
      const [name, value] = trimmed.split('=');
      if (!name || !value) continue;
      if (!cookies.some((c) => c.name === name)) {
        cookies.push({ name, value, domain: 'data.krx.co.kr', path: '/' });
      }
    }
  }
  return cookies;
};

const collectCookiesWithRetries = async (context, page, options = {}) => {
  const maxRetries = Number.isFinite(options.maxRetries) ? options.maxRetries : 3;
  const waitMs = Number.isFinite(options.waitMs) ? options.waitMs : 3000;
  let cookies = [];
  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    cookies = await collectCookies(context, page);
    if (cookies.some((c) => c?.name === 'mdc.client_session')) return cookies;
    if (attempt < maxRetries - 1) {
      try {
        await page.reload({ waitUntil: 'networkidle' });
      } catch {
        // ignore reload errors
      }
      await page.waitForTimeout(waitMs);
    }
  }
  return cookies;
};

const API_URL = 'http://data.krx.co.kr/comm/bldAttendant/getJsonData.cmd';

const DEFAULT_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Accept: 'application/json, text/javascript, */*; q=0.01',
  'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
  Origin: 'http://data.krx.co.kr',
  Referer: 'http://data.krx.co.kr/',
};

const BLD = {
  finder_stkisu: 'dbms/comm/finder/finder_stkisu',
  ohlcv: 'dbms/MDC/STAT/standard/MDCSTAT01701',
  ohlcv_all: 'dbms/MDC/STAT/standard/MDCSTAT01501',
  fundamental_all: 'dbms/MDC/STAT/standard/MDCSTAT03501',
  fundamental: 'dbms/MDC/STAT/standard/MDCSTAT03502',
  investor_summary: 'dbms/MDC/STAT/standard/MDCSTAT02301',
  investor_daily: 'dbms/MDC/STAT/standard/MDCSTAT02302',
  investor_daily_detail: 'dbms/MDC/STAT/standard/MDCSTAT02303',
  index_ohlcv: 'dbms/MDC/STAT/standard/MDCSTAT00301',
  finder_index: 'dbms/comm/finder/finder_equidx',
};

const MARKET_CODE = {
  KOSPI: 'STK',
  KOSDAQ: 'KSQ',
  KONEX: 'KNX',
  ALL: 'ALL',
};

const mapDateRows = (items, columnMap) =>
  (items || []).map((row) => {
    const mapped = {};
    if (row.TRD_DD) mapped.date = parseDate(row.TRD_DD);
    for (const [src, dest] of Object.entries(columnMap)) {
      if (src === 'TRD_DD') continue;
      if (row[src] !== undefined) {
        mapped[dest] = parseNumber(row[src]);
      }
    }
    return mapped;
  });

export class KRXDataClient {
  constructor({ autoLogin = true, requestImpl = null, fetchImpl = null, authManager = null } = {}) {
    this._requestImpl = requestImpl;
    this._fetchImpl = fetchImpl || globalThis.fetch;
    this._auth_manager = authManager || (requestImpl ? null : new KRXAuthManager());
    this._cookieJar = this._auth_manager?.cookieJar || new CookieJar();
    if (this._auth_manager) this._auth_manager.cookieJar = this._cookieJar;
    this._isin_cache = {};
    this._isin_cache_date = null;
    this._isin_cache_path = path.join(os.homedir(), '.krx_isin_cache.json');
    void autoLogin;
  }

  async _request(bld, params) {
    if (this._requestImpl) return this._requestImpl(bld, params);
    if (!this._fetchImpl) throw new KRXDataError('fetchImpl not configured');

    const attemptRequest = async () => {
      if (this._auth_manager && this._auth_manager.login) {
        await this._auth_manager.login();
      }

      const body = new URLSearchParams({ bld, ...params });
      const headers = { ...DEFAULT_HEADERS };
      const cookieHeader = this._cookieJar.getCookieHeader();
      if (cookieHeader) headers.Cookie = cookieHeader;
      headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';

      const response = await this._fetchImpl(API_URL, {
        method: 'POST',
        headers,
        body,
      });

      const setCookies = response.headers?.getSetCookie
        ? response.headers.getSetCookie()
        : response.headers?.get('set-cookie')
          ? [response.headers.get('set-cookie')]
          : [];

      for (const setCookie of setCookies) {
        this._cookieJar.setFromResponse(setCookie);
      }

      const contentType = response.headers?.get?.('content-type') || '';
      const text = await response.text();

      const isHtmlResponse =
        contentType.includes('text/html') && /<!doctype html|<html/i.test(text || '');
      if (isHtmlResponse) {
        throw new KRXSessionExpiredError('HTML response - session expired');
      }

      if (!text || !text.trim()) {
        throw new KRXSessionExpiredError('Empty response - session expired');
      }

      let data;
      try {
        data = JSON.parse(text);
      } catch {
        throw new KRXSessionExpiredError('JSON parse failed - session expired');
      }

      if (data?.RESULT === 'LOGOUT') {
        throw new KRXSessionExpiredError('Session expired');
      }

      return extractOutput(data);
    };

    const maxRetries = 3;
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      try {
        return await attemptRequest();
      } catch (err) {
        if (err instanceof KRXSessionExpiredError && attempt < maxRetries - 1) {
          if (this._auth_manager?.login) {
            await this._auth_manager.login({ force: true });
          }
          await sleep(1000 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    throw new KRXSessionExpiredError('Session expired');
  }

  async get_market_ohlcv(fromdate, todate, ticker, adjusted = true) {
    const isin = this._get_isin ? await this._get_isin(ticker, todate) : ticker;
    if (!isin) throw new KRXDataError(`종목을 찾을 수 없습니다: ${ticker}`);
    const items = await this._request(BLD.ohlcv, {
      isuCd: isin,
      strtDd: fromdate,
      endDd: todate,
      adjStkPrc: adjusted ? 2 : 1,
    });
    return (items || []).map((row) => ({
      date: parseDate(row.TRD_DD),
      Open: parseNumber(row.TDD_OPNPRC),
      High: parseNumber(row.TDD_HGPRC),
      Low: parseNumber(row.TDD_LWPRC),
      Close: parseNumber(row.TDD_CLSPRC),
      Volume: parseNumber(row.ACC_TRDVOL),
      Amount: parseNumber(row.ACC_TRDVAL),
      MarketCap: parseNumber(row.MKTCAP),
    }));
  }

  async get_market_fundamental(fromdate, todate, ticker) {
    const isin = this._get_isin ? await this._get_isin(ticker, todate) : ticker;
    if (!isin) throw new KRXDataError(`종목을 찾을 수 없습니다: ${ticker}`);
    const items = await this._request(BLD.fundamental, {
      isuCd: isin,
      mktId: 'ALL',
      strtDd: fromdate,
      endDd: todate,
    });
    const columnMap = {
      TRD_DD: 'date',
      TDD_CLSPRC: 'Close',
      EPS: 'EPS',
      PER: 'PER',
      BPS: 'BPS',
      PBR: 'PBR',
      DPS: 'DPS',
      DVD_YLD: 'DIV',
    };
    return mapDateRows(items, columnMap).map((row) => ({
      date: row.date,
      BPS: row.BPS,
      PER: row.PER,
      PBR: row.PBR,
      EPS: row.EPS,
      DIV: row.DIV,
      DPS: row.DPS,
    }));
  }

  async get_market_trading_volume_by_date(fromdate, todate, ticker, detail = false) {
    const isin = this._get_isin ? await this._get_isin(ticker, todate) : ticker;
    if (!isin) throw new KRXDataError(`종목을 찾을 수 없습니다: ${ticker}`);
    const bldKey = detail ? BLD.investor_daily_detail : BLD.investor_daily;
    const items = await this._request(bldKey, {
      isuCd: isin,
      strtDd: fromdate,
      endDd: todate,
      inqTpCd: 2,
      trdVolVal: 1,
      askBid: 3,
    });
    const columnMap = detail
      ? {
          TRD_DD: 'date',
          TRDVAL1: '금융투자',
          TRDVAL2: '보험',
          TRDVAL3: '투신',
          TRDVAL4: '사모',
          TRDVAL5: '은행',
          TRDVAL6: '기타금융',
          TRDVAL7: '연기금',
          TRDVAL8: '기타법인',
          TRDVAL9: '개인',
          TRDVAL10: '외국인',
          TRDVAL11: '기타외국인',
          TRDVAL_TOT: '전체',
        }
      : {
          TRD_DD: 'date',
          TRDVAL1: '기관합계',
          TRDVAL2: '기타법인',
          TRDVAL3: '개인',
          TRDVAL4: '외국인합계',
          TRDVAL_TOT: '전체',
        };
    return mapDateRows(items, columnMap);
  }

  async get_index_ohlcv(fromdate, todate, ticker, freq = 'd') {
    const tickerStr = String(ticker);
    const indIdx = tickerStr[0];
    const idxCode = tickerStr.slice(1);
    const items = await this._request(BLD.index_ohlcv, {
      indIdx2: idxCode,
      indIdx,
      strtDd: fromdate,
      endDd: todate,
    });
    const columnMap = {
      TRD_DD: 'date',
      OPNPRC_IDX: 'Open',
      HGPRC_IDX: 'High',
      LWPRC_IDX: 'Low',
      CLSPRC_IDX: 'Close',
      ACC_TRDVOL: 'Volume',
      ACC_TRDVAL: 'Amount',
    };
    return mapDateRows(items, columnMap);
  }

  async get_market_ohlcv_by_ticker(date, market = 'ALL') {
    const queryDate = this.get_nearest_business_day ? this.get_nearest_business_day(date) : date;
    const mktId = MARKET_CODE[market?.toUpperCase?.() || 'ALL'] || 'ALL';
    const items = await this._request(BLD.ohlcv_all, { mktId, trdDd: queryDate });
    return (items || []).map((row) => ({
      ticker: row.ISU_SRT_CD,
      Open: parseNumber(row.TDD_OPNPRC),
      High: parseNumber(row.TDD_HGPRC),
      Low: parseNumber(row.TDD_LWPRC),
      Close: parseNumber(row.TDD_CLSPRC),
      Volume: parseNumber(row.ACC_TRDVOL),
      Amount: parseNumber(row.ACC_TRDVAL),
    }));
  }

  async get_market_cap_by_ticker(date, market = 'ALL') {
    const queryDate = this.get_nearest_business_day ? this.get_nearest_business_day(date) : date;
    const mktId = MARKET_CODE[market?.toUpperCase?.() || 'ALL'] || 'ALL';
    const items = await this._request(BLD.ohlcv_all, { mktId, trdDd: queryDate });
    return (items || []).map((row) => ({
      ticker: row.ISU_SRT_CD,
      MarketCap: parseNumber(row.MKTCAP),
      Volume: parseNumber(row.ACC_TRDVOL),
      Amount: parseNumber(row.ACC_TRDVAL),
      ListedShares: parseNumber(row.LIST_SHRS),
    }));
  }

  async _get_ticker_info(market = 'ALL') {
    const mktsel = MARKET_CODE[market?.toUpperCase?.() || 'ALL'] || 'ALL';
    return this._request(BLD.finder_stkisu, {
      locale: 'ko_KR',
      mktsel,
      searchText: '',
      typeNo: 0,
    });
  }

  async get_market_ticker_name(date = null, market = 'ALL') {
    const items = await this._get_ticker_info(market);
    const map = {};
    for (const item of items || []) {
      if (item.short_code) {
        map[item.short_code] = item.codeName;
      }
    }
    return map;
  }

  async get_market_ticker_list(date = null, market = 'KOSPI') {
    const tickers = await this.get_market_ticker_name(date, market);
    return Object.keys(tickers);
  }

  async get_market_cap(fromdate, todate, ticker) {
    const rows = await this.get_market_ohlcv(fromdate, todate, ticker);
    return (rows || []).map((row) => ({
      date: row.date,
      MarketCap: row.MarketCap ?? row.MKTCAP,
      Volume: row.Volume,
      Amount: row.Amount,
    }));
  }

  get_nearest_business_day(targetDate = null) {
    return getNearestBusinessDay(targetDate);
  }

  get_nearest_business_day_in_a_week(targetDate = null, prev = true) {
    return this.get_nearest_business_day(targetDate);
  }

  is_market_day(targetDate = null) {
    const d = targetDate ? String(targetDate) : null;
    const dateStr = d
      ? d
      : (() => {
          const now = new Date();
          const y = now.getFullYear();
          const m = String(now.getMonth() + 1).padStart(2, '0');
          const day = String(now.getDate()).padStart(2, '0');
          return `${y}${m}${day}`;
        })();
    return isMarketDay(dateStr);
  }

  async get_market_ohlcv_by_date(fromdate, todate, ticker, adjusted = true) {
    return this.get_market_ohlcv(fromdate, todate, ticker, adjusted);
  }

  async get_market_cap_by_date(fromdate, todate, ticker) {
    return this.get_market_cap(fromdate, todate, ticker);
  }

  async get_market_fundamental_by_date(fromdate, todate, ticker) {
    return this.get_market_fundamental(fromdate, todate, ticker);
  }

  async get_index_ohlcv_by_date(fromdate, todate, ticker, freq = 'd') {
    return this.get_index_ohlcv(fromdate, todate, ticker, freq);
  }

  async get_market_trading_value_by_date(fromdate, todate, ticker, on = '순매수') {
    return this.get_market_trading_value_by_investor(fromdate, todate, ticker);
  }

  async get_market_trading_value_by_investor(fromdate, todate, ticker, detail = false) {
    const isin = this._get_isin ? await this._get_isin(ticker, todate) : ticker;
    if (!isin) throw new KRXDataError(`종목을 찾을 수 없습니다: ${ticker}`);
    const bldKey = detail ? BLD.investor_daily_detail : BLD.investor_daily;
    const items = await this._request(bldKey, {
      isuCd: isin,
      strtDd: fromdate,
      endDd: todate,
    });
    const result = [];
    for (const row of items || []) {
      const entry = { date: parseDate(row.TRD_DD) };
      const investors = detail
        ? [
            ['금융투자', 'TRDVAL1'],
            ['보험', 'TRDVAL2'],
            ['투신', 'TRDVAL3'],
            ['사모', 'TRDVAL4'],
            ['은행', 'TRDVAL5'],
            ['기타금융', 'TRDVAL6'],
            ['연기금', 'TRDVAL7'],
            ['기관합계', 'TRDVAL_INST'],
            ['기타법인', 'TRDVAL8'],
            ['개인', 'TRDVAL9'],
            ['외국인', 'TRDVAL10'],
            ['기타외국인', 'TRDVAL11'],
          ]
        : [
            ['기관합계', 'TRDVAL_INST'],
            ['기타법인', 'TRDVAL1'],
            ['개인', 'TRDVAL2'],
            ['외국인합계', 'TRDVAL3'],
            ['전체', 'TRDVAL4'],
          ];

      for (const [name, prefix] of investors) {
        const buyKey = row[`BID_${prefix}`] !== undefined ? `BID_${prefix}` : prefix;
        const sellKey = row[`ASK_${prefix}`] !== undefined ? `ASK_${prefix}` : null;
        if (row[buyKey] !== undefined) {
          const buy = parseNumber(row[buyKey]) || 0;
          const sell = sellKey ? parseNumber(row[sellKey]) || 0 : 0;
          entry[name] = buy - sell;
        }
      }
      result.push(entry);
    }
    return result;
  }

  async _load_isin_cache() {
    try {
      const data = await readSessionFile(this._isin_cache_path);
      if (!data?.cache || !data?.date) return false;
      this._isin_cache = Object.fromEntries(
        Object.entries(data.cache).filter(([, isin]) => isValidIsin(isin)),
      );
      this._isin_cache_date = data.date;
      return true;
    } catch {
      return false;
    }
  }

  async _save_isin_cache(date) {
    await writeSessionFile(this._isin_cache_path, {
      date,
      cached_at: new Date().toISOString(),
      cache: this._isin_cache,
    });
  }

  async _build_isin_cache(date) {
    if (this._isin_cache_date === date && Object.keys(this._isin_cache).length > 0) return;
    if (this._isin_cache_date === null) {
      await this._load_isin_cache();
      if (this._isin_cache_date === date) return;
    }
    const items = await this._request(BLD.fundamental_all, { mktId: 'ALL', trdDd: date });
    this._isin_cache = {};
    for (const item of items || []) {
      if (item.ISU_SRT_CD && item.ISU_CD && isValidIsin(item.ISU_CD)) {
        this._isin_cache[item.ISU_SRT_CD] = item.ISU_CD;
      }
    }
    this._isin_cache_date = date;
    await this._save_isin_cache(date);
  }

  async _get_isin(ticker, date) {
    const cacheDate = this.get_nearest_business_day(date);
    await this._build_isin_cache(cacheDate);
    if (isValidIsin(this._isin_cache[ticker])) return this._isin_cache[ticker];
    if (this._isin_cache[ticker]) delete this._isin_cache[ticker];
    const items = await this._request(BLD.finder_stkisu, {
      locale: 'ko_KR',
      mktsel: 'ALL',
      searchText: ticker,
      typeNo: 0,
    });
    for (const item of items || []) {
      if (item.short_code === ticker && item.full_code && isValidIsin(item.full_code)) {
        this._isin_cache[ticker] = item.full_code;
        return item.full_code;
      }
    }
    return null;
  }
}

let _default_client = null;
let _last_session_check_time = null;
const FRESH_SESSION_THRESHOLD_MS = 5 * 60 * 1000;

const _get_client = () => {
  if (!_default_client) {
    _default_client = new KRXDataClient();
  }
  return _default_client;
};

export const ensure_session_valid = async () => {
  const now = Date.now();
  if (_last_session_check_time && now - _last_session_check_time < FRESH_SESSION_THRESHOLD_MS) {
    return true;
  }
  try {
    const client = _get_client();
    if (client._auth_manager?.login) {
      await client._auth_manager.login();
    }
    _last_session_check_time = now;
    return true;
  } catch {
    return false;
  }
};

export const reset_session_freshness = () => {
  _last_session_check_time = null;
};

export const get_market_ohlcv_by_date = async (fromdate, todate, ticker, adjusted = true) =>
  _get_client().get_market_ohlcv_by_date(fromdate, todate, ticker, adjusted);

export const get_market_ohlcv_by_ticker = async (date, market = 'ALL') =>
  _get_client().get_market_ohlcv_by_ticker(date, market);

export const get_market_cap_by_ticker = async (date, market = 'ALL') =>
  _get_client().get_market_cap_by_ticker(date, market);

export const get_market_cap_by_date = async (fromdate, todate, ticker) =>
  _get_client().get_market_cap_by_date(fromdate, todate, ticker);

export const get_market_fundamental_by_date = async (fromdate, todate, ticker) =>
  _get_client().get_market_fundamental_by_date(fromdate, todate, ticker);

export const get_market_trading_volume_by_date = async (fromdate, todate, ticker, detail = false) =>
  _get_client().get_market_trading_volume_by_date(fromdate, todate, ticker, detail);

export const get_market_trading_value_by_date = async (fromdate, todate, ticker, on = '순매수') =>
  _get_client().get_market_trading_value_by_date(fromdate, todate, ticker, on);

export const get_market_trading_value_by_investor = async (
  fromdate,
  todate,
  ticker,
  detail = false,
) => _get_client().get_market_trading_value_by_investor(fromdate, todate, ticker, detail);

export const get_market_ticker_list = async (date = null, market = 'KOSPI') =>
  _get_client().get_market_ticker_list(date, market);

export const get_market_ticker_name = async (ticker) => {
  const tickers = await _get_client().get_market_ticker_name(null, 'ALL');
  return tickers[ticker] || '';
};

export const get_market_ticker_name_map = async (date = null, market = 'ALL') =>
  _get_client().get_market_ticker_name(date, market);

export const get_index_ohlcv_by_date = async (fromdate, todate, ticker, freq = 'd') =>
  _get_client().get_index_ohlcv_by_date(fromdate, todate, ticker, freq);

export const get_nearest_business_day_in_a_week = async (target_date = null, prev = true) =>
  _get_client().get_nearest_business_day_in_a_week(target_date, prev);

export const __test = {
  parseNumber,
  parseDate,
  CookieJar,
  extractOutput,
  getNearestBusinessDay,
  FileLock,
  ensureClientSessionCookie,
  readSessionFile,
  writeSessionFile,
  createTempSessionFile,
};
