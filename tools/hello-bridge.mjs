#!/usr/bin/env node
// 零依赖，node tools/hello-bridge.mjs 直接运行
import process from 'node:process';

const now = new Date();

const pad = (n) => String(n).padStart(2, '0');

const localParts =
  `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
  `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

const offsetMinutes = -now.getTimezoneOffset(); // 东八区为 +480
const sign = offsetMinutes >= 0 ? '+' : '-';
const absOffset = Math.abs(offsetMinutes);
const offset = `UTC${sign}${pad(Math.floor(absOffset / 60))}:${pad(absOffset % 60)}`;

process.stdout.write(
  [
    '三个 AI 已互通',
    `当前时间: ${localParts} (${offset})`,
    `ISO 8601: ${now.toISOString()}`,
    `时间戳: ${now.getTime()}`,
  ].join('\n') + '\n'
);
