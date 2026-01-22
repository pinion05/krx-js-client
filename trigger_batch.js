#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  get_market_ohlcv_by_ticker,
  get_nearest_business_day_in_a_week,
  get_market_cap_by_ticker,
  get_market_ticker_name_map,
} from './krx_data_client.js';

const LOG_LEVELS = {
  DEBUG: 10,
  INFO: 20,
  WARNING: 30,
  ERROR: 40,
};

let currentLogLevel = LOG_LEVELS.INFO;

const log = (level, message) => {
  const numeric = LOG_LEVELS[level] ?? LOG_LEVELS.INFO;
  if (numeric < currentLogLevel) return;
  const timestamp = new Date().toISOString();
  process.stdout.write(`${timestamp} - ${level} - ${message}\n`);
};

const formatDate = (date) => {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
};

const mapByTicker = (rows) => {
  const map = new Map();
  for (const row of rows || []) {
    if (row?.ticker) map.set(row.ticker, row);
  }
  return map;
};

const getSnapshot = async (tradeDate) => {
  log('DEBUG', `getSnapshot: ${tradeDate}`);
  const rows = await get_market_ohlcv_by_ticker(tradeDate);
  if (!rows || rows.length === 0) {
    throw new Error(`No OHLCV data for ${tradeDate}`);
  }
  return rows;
};

const getPreviousSnapshot = async (tradeDate) => {
  const baseDate = new Date(
    Number(tradeDate.slice(0, 4)),
    Number(tradeDate.slice(4, 6)) - 1,
    Number(tradeDate.slice(6, 8)),
  );
  baseDate.setDate(baseDate.getDate() - 1);
  const prevDateStr = formatDate(baseDate);
  const prevDate = await get_nearest_business_day_in_a_week(prevDateStr, true);
  log('DEBUG', `Previous trade date: ${prevDate}`);
  const rows = await getSnapshot(prevDate);
  return { rows, prevDate };
};

const getMarketCapRows = async (tradeDate, market = 'ALL') => {
  const rows = await get_market_cap_by_ticker(tradeDate, market);
  if (!rows || rows.length === 0) {
    throw new Error(`No market cap data for ${tradeDate}`);
  }
  return rows;
};

const applyAbsoluteFilters = (rows, minValue = 500000000) => {
  const volumes = rows.map((row) => row.Volume).filter(Number.isFinite);
  const avgVolume = volumes.length ? volumes.reduce((a, b) => a + b, 0) / volumes.length : 0;
  const minVolume = avgVolume * 0.2;
  return rows.filter(
    (row) => Number.isFinite(row.Amount) && row.Amount >= minValue && row.Volume >= minVolume,
  );
};

const normalizeAndScore = (
  rows,
  ratioCol,
  absCol,
  ratioWeight = 0.6,
  absWeight = 0.4,
  ascending = false,
) => {
  if (!rows.length) return [];
  const ratioValues = rows.map((row) => row[ratioCol]).filter(Number.isFinite);
  const absValues = rows.map((row) => row[absCol]).filter(Number.isFinite);
  const ratioMax = ratioValues.length ? Math.max(...ratioValues) : 0;
  const ratioMin = ratioValues.length ? Math.min(...ratioValues) : 0;
  const absMax = absValues.length ? Math.max(...absValues) : 0;
  const absMin = absValues.length ? Math.min(...absValues) : 0;
  const ratioRange = ratioMax > ratioMin ? ratioMax - ratioMin : 1;
  const absRange = absMax > absMin ? absMax - absMin : 1;
  const scored = rows.map((row) => {
    const ratioNorm = Number.isFinite(row[ratioCol]) ? (row[ratioCol] - ratioMin) / ratioRange : 0;
    const absNorm = Number.isFinite(row[absCol]) ? (row[absCol] - absMin) / absRange : 0;
    return {
      ...row,
      [`${ratioCol}_norm`]: ratioNorm,
      [`${absCol}_norm`]: absNorm,
      compositeScore: ratioNorm * ratioWeight + absNorm * absWeight,
    };
  });
  scored.sort((a, b) => (ascending ? a.compositeScore - b.compositeScore : b.compositeScore - a.compositeScore));
  return scored;
};

const applyCompositeScore = (rows, weights, scoreKey = 'compositeScore') => {
  if (!rows.length) return [];
  const ranges = new Map();
  for (const { key } of weights) {
    const values = rows.map((row) => row[key]).filter(Number.isFinite);
    const max = values.length ? Math.max(...values) : 0;
    const min = values.length ? Math.min(...values) : 0;
    const range = max > min ? max - min : 1;
    ranges.set(key, { min, range });
  }
  const scored = rows.map((row) => {
    const next = { ...row };
    let score = 0;
    for (const { key, weight } of weights) {
      const { min, range } = ranges.get(key);
      const value = Number.isFinite(row[key]) ? (row[key] - min) / range : 0;
      next[`${key}_norm`] = value;
      score += value * weight;
    }
    next[scoreKey] = score;
    return next;
  });
  scored.sort((a, b) => b[scoreKey] - a[scoreKey]);
  return scored;
};

const enhanceRows = (rows, tickerMap) => {
  return rows.map((row) => ({
    ...row,
    name: tickerMap?.[row.ticker] || '',
  }));
};

const mergeMarketCap = (rows, capRows) => {
  if (!capRows || capRows.length === 0) return rows;
  const capMap = mapByTicker(capRows);
  return rows
    .filter((row) => capMap.has(row.ticker))
    .map((row) => ({
      ...row,
      MarketCap: capMap.get(row.ticker).MarketCap,
    }));
};

const triggerMorningVolumeSurge = async (
  tradeDate,
  snapshot,
  prevSnapshot,
  capRows = [],
  tickerMap = {},
  topN = 10,
) => {
  log('DEBUG', 'triggerMorningVolumeSurge start');
  const prevMap = mapByTicker(prevSnapshot);
  let rows = snapshot.filter((row) => prevMap.has(row.ticker));
  if (capRows.length) {
    rows = mergeMarketCap(rows, capRows).filter((row) => row.MarketCap >= 500000000000);
    if (!rows.length) return [];
  }

  rows = applyAbsoluteFilters(rows, 10000000000);

  rows = rows.map((row) => {
    const prev = prevMap.get(row.ticker);
    const volumeRatio = prev?.Volume > 0 ? row.Volume / prev.Volume : null;
    const volumeIncreaseRate = Number.isFinite(volumeRatio) ? (volumeRatio - 1) * 100 : null;
    const intradayChange = row.Open > 0 ? (row.Close / row.Open - 1) * 100 : null;
    const changeRate = prev?.Close > 0 ? ((row.Close - prev.Close) / prev.Close) * 100 : null;
    return {
      ...row,
      volumeRatio,
      volumeIncreaseRate,
      intradayChange,
      changeRate,
      rising: row.Close > row.Open,
    };
  });

  rows = rows.filter(
    (row) =>
      Number.isFinite(row.changeRate) &&
      row.changeRate <= 20.0 &&
      Number.isFinite(row.volumeIncreaseRate) &&
      row.volumeIncreaseRate >= 30.0,
  );

  if (!rows.length) return [];

  const scored = normalizeAndScore(rows, 'volumeIncreaseRate', 'Volume', 0.6, 0.4);
  const candidates = scored.slice(0, topN);
  const result = candidates.filter((row) => row.rising);
  if (!result.length) return [];
  const sorted = [...result].sort((a, b) => b.compositeScore - a.compositeScore).slice(0, 10);
  return enhanceRows(sorted, tickerMap);
};

const triggerMorningGapUpMomentum = async (
  tradeDate,
  snapshot,
  prevSnapshot,
  capRows = [],
  tickerMap = {},
  topN = 15,
) => {
  log('DEBUG', 'triggerMorningGapUpMomentum start');
  const prevMap = mapByTicker(prevSnapshot);
  let rows = snapshot.filter((row) => prevMap.has(row.ticker));
  if (capRows.length) {
    rows = mergeMarketCap(rows, capRows).filter((row) => row.MarketCap >= 500000000000);
    if (!rows.length) return [];
  }

  rows = applyAbsoluteFilters(rows, 10000000000);

  rows = rows.map((row) => {
    const prev = prevMap.get(row.ticker);
    const gapRate = prev?.Close > 0 ? (row.Open / prev.Close - 1) * 100 : null;
    const intradayChange = row.Open > 0 ? (row.Close / row.Open - 1) * 100 : null;
    const changeRate = prev?.Close > 0 ? ((row.Close - prev.Close) / prev.Close) * 100 : null;
    return {
      ...row,
      gapRate,
      intradayChange,
      changeRate,
      rising: row.Close > row.Open,
    };
  });

  rows = rows.filter(
    (row) =>
      Number.isFinite(row.gapRate) &&
      row.gapRate >= 1.0 &&
      Number.isFinite(row.changeRate) &&
      row.changeRate <= 15.0,
  );

  if (!rows.length) return [];

  const scored = applyCompositeScore(rows, [
    { key: 'gapRate', weight: 0.5 },
    { key: 'intradayChange', weight: 0.3 },
    { key: 'Amount', weight: 0.2 },
  ]);
  const candidates = scored.slice(0, topN);
  let result = candidates.filter((row) => row.rising);
  if (!result.length) return [];
  result = result.map((row) => ({
    ...row,
    combinedMomentum: (row.gapRate ?? 0) + (row.intradayChange ?? 0),
  }));
  const sorted = [...result].sort((a, b) => b.compositeScore - a.compositeScore).slice(0, 10);
  return enhanceRows(sorted, tickerMap);
};

const triggerMorningValueToCapRatio = async (
  tradeDate,
  snapshot,
  prevSnapshot,
  capRows,
  tickerMap = {},
  topN = 10,
) => {
  log('INFO', 'triggerMorningValueToCapRatio start');
  if (!snapshot.length || !prevSnapshot.length || !capRows?.length) {
    log('ERROR', 'Missing snapshot data for value-to-cap trigger');
    return [];
  }
  const prevMap = mapByTicker(prevSnapshot);
  let rows = snapshot.filter((row) => prevMap.has(row.ticker));
  rows = mergeMarketCap(rows, capRows);
  if (!rows.length) return [];

  rows = applyAbsoluteFilters(rows, 10000000000);
  if (!rows.length) return [];

  rows = rows.map((row) => {
    const prev = prevMap.get(row.ticker);
    const tradeValueRatio = row.MarketCap > 0 ? (row.Amount / row.MarketCap) * 100 : null;
    const intradayChange = row.Open > 0 ? (row.Close / row.Open - 1) * 100 : null;
    const changeRate = prev?.Close > 0 ? ((row.Close - prev.Close) / prev.Close) * 100 : null;
    return {
      ...row,
      tradeValueRatio,
      intradayChange,
      changeRate,
      rising: row.Close > row.Open,
    };
  });

  rows = rows.filter(
    (row) =>
      Number.isFinite(row.changeRate) &&
      row.changeRate <= 20.0 &&
      Number.isFinite(row.MarketCap) &&
      row.MarketCap >= 500000000000,
  );
  if (!rows.length) return [];

  const scored = applyCompositeScore(rows, [
    { key: 'tradeValueRatio', weight: 0.5 },
    { key: 'Amount', weight: 0.3 },
    { key: 'intradayChange', weight: 0.2 },
  ]);
  const candidates = scored.slice(0, topN);
  const result = candidates.filter((row) => row.rising);
  if (!result.length) return [];
  const sorted = [...result].sort((a, b) => b.compositeScore - a.compositeScore).slice(0, 10);
  return enhanceRows(sorted, tickerMap);
};

const buildOutputData = (triggers, metadata) => {
  const output = {};
  for (const [triggerName, rows] of Object.entries(triggers)) {
    output[triggerName] = rows.map((row) => {
      const base = {
        code: row.ticker,
        name: row.name || '',
        current_price: Number.isFinite(row.Close) ? row.Close : 0,
        change_rate: Number.isFinite(row.changeRate) ? row.changeRate : 0,
        volume: Number.isFinite(row.Volume) ? row.Volume : 0,
        trade_value: Number.isFinite(row.Amount) ? row.Amount : 0,
      };
      if (Number.isFinite(row.volumeIncreaseRate)) {
        base.volume_increase = row.volumeIncreaseRate;
      }
      if (Number.isFinite(row.gapRate)) {
        base.gap_rate = row.gapRate;
      }
      if (Number.isFinite(row.tradeValueRatio)) {
        base.trade_value_ratio = row.tradeValueRatio;
        base.market_cap = Number.isFinite(row.MarketCap) ? row.MarketCap : 0;
      }
      return base;
    });
  }
  output.metadata = metadata;
  return output;
};

const runBatch = async (mode, logLevel = 'INFO', outputPath = null, injectedFunctions = {}) => {
  const {
    getSnapshotFn = getSnapshot,
    getPreviousSnapshotFn = getPreviousSnapshot,
    getMarketCapRowsFn = getMarketCapRows,
    getTickerNameMapFn = get_market_ticker_name_map,
    getNearestBusinessDayFn = get_nearest_business_day_in_a_week,
  } = injectedFunctions;

  const numeric = LOG_LEVELS[logLevel?.toUpperCase?.()] ?? LOG_LEVELS.INFO;
  currentLogLevel = numeric;
  log('INFO', `Log level: ${logLevel.toUpperCase()}`);

  const todayStr = formatDate(new Date());
  let tradeDate = await getNearestBusinessDayFn(todayStr, true);
  log('INFO', `Trade date: ${tradeDate}`);

  let snapshot;
  try {
    snapshot = await getSnapshotFn(tradeDate);
  } catch (error) {
    log('WARNING', `Snapshot failed for ${tradeDate}: ${error?.message || error}`);
    tradeDate = await getNearestBusinessDayFn(tradeDate, true);
    log('INFO', `Retry trade date: ${tradeDate}`);
    snapshot = await getSnapshotFn(tradeDate);
  }

  const { rows: prevSnapshot, prevDate } = await getPreviousSnapshotFn(tradeDate);
  log('DEBUG', `Previous trade date: ${prevDate}`);
  const capRows = await getMarketCapRowsFn(tradeDate, 'ALL');

  let tickerMap = {};
  try {
    tickerMap = await getTickerNameMapFn(null, 'ALL');
  } catch (error) {
    log('WARNING', `Failed to fetch ticker map: ${error?.message || error}`);
  }

  let triggers;
  if (mode === 'morning') {
    log('INFO', '=== Morning batch ===');
    const volumeSurge = await triggerMorningVolumeSurge(tradeDate, snapshot, prevSnapshot, capRows, tickerMap);
    const gapUp = await triggerMorningGapUpMomentum(tradeDate, snapshot, prevSnapshot, capRows, tickerMap);
    const valueToCap = await triggerMorningValueToCapRatio(tradeDate, snapshot, prevSnapshot, capRows, tickerMap);
    triggers = {
      '거래량 급증 상위주': volumeSurge,
      '갭 상승 모멘텀 상위주': gapUp,
      '시총 대비 집중 자금 유입 상위주': valueToCap,
    };
  } else if (mode === 'afternoon') {
    log('ERROR', 'Afternoon mode not implemented in this JS batch.');
    throw new Error('Afternoon mode not implemented');
  } else {
    throw new Error(`Invalid mode: ${mode}`);
  }

  for (const [name, rows] of Object.entries(triggers)) {
    if (!rows.length) {
      log('INFO', `${name}: no candidates`);
      continue;
    }
    log('INFO', `${name} (${rows.length}): ${rows.map((row) => row.ticker).join(', ')}`);
  }

  const metadata = {
    run_time: new Date().toISOString(),
    trigger_mode: mode,
    trade_date: tradeDate,
    selection_mode: 'direct',
    lookback_days: 10,
  };
  const outputData = buildOutputData(triggers, metadata);

  if (outputPath) {
    await fs.writeFile(outputPath, JSON.stringify(outputData, null, 2), 'utf8');
    log('INFO', `Saved output to ${outputPath}`);
  }

  return outputData;
};

const usage = () => `Usage:
  node trigger_batch.js morning [INFO] --output path.json

Options:
  --help            Show this message
  --output <path>   Output JSON file
`;

const parseCliArgs = (argv) => {
  const args = [...argv];
  if (args.includes('--help') || args.includes('-h')) {
    return { help: true };
  }
  if (!args.length) {
    return { error: 'Missing mode' };
  }
  const mode = args.shift();
  let logLevel = 'INFO';
  if (args.length && !args[0].startsWith('--')) {
    logLevel = args.shift();
  }
  let outputPath = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--output') {
      outputPath = args[i + 1];
      i += 1;
    } else {
      return { error: `Unknown option: ${args[i]}` };
    }
  }
  if (!outputPath) {
    outputPath = null;
  }
  return { mode, logLevel, outputPath };
};

const main = async () => {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    process.exit(0);
  }
  if (args.error || !args.mode) {
    process.stdout.write(`${usage()}\n`);
    if (args.error) process.stderr.write(`${args.error}\n`);
    process.exit(1);
  }
  try {
    await runBatch(args.mode, args.logLevel, args.outputPath);
  } catch (error) {
    process.stderr.write(`Error: ${error?.message || error}\n`);
    process.exit(1);
  }
};

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFilePath) {
  void main();
}

export {
  runBatch,
  triggerMorningVolumeSurge,
  triggerMorningGapUpMomentum,
  triggerMorningValueToCapRatio,
  applyAbsoluteFilters,
  normalizeAndScore,
  enhanceRows,
  getSnapshot,
  getPreviousSnapshot,
  getMarketCapRows,
};
