#!/usr/bin/env node
import 'dotenv/config';
import { runBatch } from '../trigger_batch.js';
import process from 'node:process';

const usage = () => `Usage:
  krx-trigger <mode> [LOG_LEVEL] [--output <path>]

Arguments:
  mode              'morning' (afternoon not implemented)

Options:
  --help, -h        Show this message
  --output <path>   Output JSON file path

Log Levels:
  DEBUG | INFO | WARNING (default: INFO)
`;

const allowedModes = new Set(['morning']);
const allowedLogLevels = new Set(['DEBUG', 'INFO', 'WARNING']);

const parseCliArgs = (argv) => {
  const args = [...argv];
  if (args.includes('--help') || args.includes('-h')) {
    return { help: true };
  }

  let outputPath = null;
  const cleanArgs = [];

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--output') {
      const nextValue = args[i + 1];
      if (!nextValue || nextValue.startsWith('-')) {
        return { error: 'Missing value for --output' };
      }
      outputPath = nextValue;
      i++;
    } else {
      cleanArgs.push(args[i]);
    }
  }

  if (cleanArgs.length === 0) {
    return { error: 'Missing mode argument' };
  }
  if (cleanArgs.length > 2) {
    return { error: 'Too many arguments' };
  }

  const mode = cleanArgs[0];
  if (!allowedModes.has(mode)) {
    return { error: `Invalid mode: ${mode}` };
  }

  const logLevel = (cleanArgs[1] || 'INFO').toUpperCase();
  if (!allowedLogLevels.has(logLevel)) {
    return { error: `Invalid log level: ${logLevel}` };
  }

  return { mode, logLevel, outputPath };
};

const main = async () => {
  const args = parseCliArgs(process.argv.slice(2));

  if (args.help) {
    process.stdout.write(usage() + '\n');
    process.exit(0);
  }

  if (args.error) {
    process.stderr.write(`Error: ${args.error}\n`);
    process.stdout.write(usage() + '\n');
    process.exit(1);
  }

  try {
    await runBatch(args.mode, args.logLevel, args.outputPath);
  } catch (error) {
    process.stderr.write(`Error: ${error.message || error}\n`);
    process.exit(1);
  }
};

main();
